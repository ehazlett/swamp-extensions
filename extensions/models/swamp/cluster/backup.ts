/**
 * Back up the cluster's member serve to the Hub's disk, and restore it from
 * there. What goes over SSH and how a file is encrypted is serve's
 * (serve/backup.ts, serve/seal.ts); here is what is the cluster's: its lock
 * and claim, the vault key, which backups are kept, and what has to be
 * verified before a restored state stays.
 *
 * - `backup` is one method, under the journal's lock from start to end: an
 *   apply, a destroy or a restore finds the controller busy.
 * - A restore is a claim, as an apply's: `restoreStart` proves the backup,
 *   then takes it. `propose` and `ensure` of the apply follow, then
 *   `restoreState`, which puts the state in place, then the apply's own
 *   `bootstrap`, workers, placements and `smoke`, which verify it, then
 *   `restoreFinish`, which accepts the restored state or puts the replaced
 *   one back, then `finalize`.
 *
 * `takeClusterBackup` is for a caller that holds the lock and a claim of its
 * own (an upgrade, a destroy).
 */
import {
  acceptRestore,
  BackupError,
  type Manifest,
  readManifest,
  restoreMember,
  revertRestore,
  SealError,
  takeBackup,
  verifySeal,
} from "../serve/backup.ts";
import { id } from "../serve/state.ts";
import {
  attempt,
  type Context,
  hubAccess,
  offered,
  publicPlan,
  reason as said,
  runtime,
} from "./controller.ts";
import { inventory } from "./hub.ts";
import { provider } from "./provider.ts";
import { type Controller, current, simulatedAt } from "./setup.ts";
import {
  type BackupContents,
  type backupList,
  type BackupRecord,
  backupRecord,
  locked,
  owns,
  readinessWaits,
  requireApply,
  type RestoreRecord,
  restoreRecord,
  runs,
  save,
  type State,
} from "./state.ts";
import { replica, replicas, reshaped, workerRequest } from "./workers.ts";

/** How many backups of a cluster are kept. */
export const KEEP = 3;
const SUFFIX = ".backup";
const directory = (root: string) => root + "/backups";
export const backupFile = (root: string, backup: string) =>
  directory(root) + "/" + id.parse(backup) + SUFFIX;

const words: Record<string, string> = {
  space: "no room on the member's disk",
  copy: "the copy on the member failed",
  "copy-and-start":
    "the copy on the member failed, and the serve did not start",
  stop: "the member serve did not stop",
  "not-installed": "the machine has no serve installation of this cluster",
  interrupted: "the connection to the member ended",
  "interrupted-and-stopped":
    "the connection to the member ended, and the serve may be stopped",
  "hub-space": "no room on the Hub's disk",
  "hub-write": "the backup file could not be written on the Hub",
  damaged: "the backup is damaged",
  "wrong-key": "the backup is encrypted with another key",
  "another-member": "the backup is another member's",
  "another-build": "the backup is of another swamp build",
  unfinished: "the machine holds an unfinished restore",
};
/** Why, in words: ours, serve's, or nothing of what was caught. */
export function reasonOf(error: unknown) {
  if (error instanceof BackupError || error instanceof SealError) {
    return words[error.code] ?? "member: " + error.code;
  }
  return said(error);
}

/** The Hub vault and key a member's backups are encrypted with. */
export const backupKey = (c: Controller) => ({
  vault: c.federation?.vault ?? c.sources.key.vault,
  key: "backup-" + c.member,
});
/** That key's value: read, or made when the cluster has no backup yet. */
export async function vaultKey(c: Controller, context: Context, make: boolean) {
  const { vault, key } = backupKey(c);
  const v = context.vaultService;
  requireApply(v, "no vault service: run this step without a placement");
  const read = () => v.get(vault, key).then((x) => x || null, () => null);
  const found = await read();
  if (found) return found;
  // A new key would open none of the backups there are.
  requireApply(
    make && (await files(c.root)).length === 0,
    "the backup key is not in the Hub's vault",
  );
  requireApply(v.put, "the Hub's vault cannot be written here");
  await v.put(
    vault,
    key,
    crypto.getRandomValues(new Uint8Array(32)).toHex(),
  );
  const made = await read();
  requireApply(made, "the backup key was not stored in the Hub's vault");
  return made;
}

async function files(root: string) {
  const out: string[] = [];
  try {
    for await (const e of Deno.readDir(directory(root))) {
      if (e.isFile && e.name.endsWith(SUFFIX)) out.push(e.name);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return out;
}
/** What the files say they are, newest first. A restore proves its own. */
async function listed(root: string) {
  const backups: Manifest[] = [];
  let unreadable = 0;
  for (const name of await files(root)) {
    try {
      const m = await readManifest(directory(root) + "/" + name);
      requireApply(m.id + SUFFIX === name, "misnamed");
      backups.push(m);
    } catch {
      unreadable++;
    }
  }
  backups.sort((a, b) => a.createdAt < b.createdAt ? 1 : -1);
  return { backups, unreadable };
}
const contents = (m: Manifest): BackupContents => ({
  id: m.id,
  createdAt: m.createdAt,
  version: m.build.version,
  memberId: m.memberId,
  machineId: m.machineId,
  size: m.size,
  sha256: m.sha256,
  keyId: m.keyId,
  workers: Array.isArray(m.about.workers) ? m.about.workers : [],
});
/** Read only: the cluster's backups, newest first. */
export async function listBackups(
  root: string,
): Promise<ReturnType<typeof backupList.parse>> {
  const { backups, unreadable } = await listed(root);
  return {
    backups: backups.map(contents),
    unreadable,
    listedAt: new Date().toISOString(),
  };
}

/**
 * Every file a destroy may be asked to delete, by name: the backups, the
 * damaged ones and what a killed run left half written. Newest first.
 */
export async function backupFiles(root: string) {
  const { backups } = await listed(root);
  const known = new Map(backups.map((m) => [m.id + SUFFIX, m]));
  const names = [...known.keys()];
  try {
    for await (const e of Deno.readDir(directory(root))) {
      if (
        e.isFile && !known.has(e.name) &&
        (e.name.endsWith(SUFFIX) || e.name.endsWith(SUFFIX + ".part"))
      ) names.push(e.name);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return [
    ...names.slice(0, known.size),
    ...names.slice(known.size).sort(),
  ].map((file) => ({
    file,
    id: known.get(file)?.id ?? null,
    createdAt: known.get(file)?.createdAt ?? null,
  }));
}
/** Delete one of {@link backupFiles}. One that is gone already is fine. */
export async function deleteBackup(root: string, file: string) {
  requireApply(
    /^[^/]+$/.test(file) &&
      (file.endsWith(SUFFIX) || file.endsWith(SUFFIX + ".part")),
    "not a backup file",
  );
  await Deno.remove(directory(root) + "/" + file).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  });
}

export type ClusterBackup = Pick<
  BackupRecord,
  "backup" | "serve" | "downSeconds" | "kept" | "pruned"
>;
/**
 * Back up the member and keep the newest {@link KEEP}. For a caller that
 * holds the journal's lock; `s` is the journal as saved, and stays so. It
 * throws when there is no new backup: the serve was started again, or the
 * reason says that it was not.
 */
export async function takeClusterBackup(
  c: Controller,
  s: State,
  context: Context,
  /** An upgrade's own, while it is open; a destroy's last, deletes none. */
  { upgrade = false, keepAll = false } = {},
): Promise<ClusterBackup> {
  requireApply(
    s.initialization === "ready" && s.memberId && s.binding && s.target,
    "no enrolled member to back up",
  );
  requireApply(!s.restoring, "restore in progress");
  // An upgrade takes its own, before it switches.
  requireApply(!s.upgrading || upgrade, "upgrade in progress");
  requireApply(!s.rotating, "rotation in progress");
  const secret = await vaultKey(c, context, true);
  const dir = directory(c.root);
  await Deno.mkdir(dir, { mode: 0o700, recursive: true });
  // What a run that was killed left half written.
  for await (const e of Deno.readDir(dir)) {
    if (e.name.endsWith(SUFFIX + ".part")) {
      await Deno.remove(dir + "/" + e.name);
    }
  }
  const run = s.owner?.run ?? null;
  const r = await runtime(
    c,
    s,
    attempt(s, crypto.randomUUID(), "validate"),
    context,
    (actual) => (actual.owner?.run ?? null) === run,
  );
  const backup = crypto.randomUUID();
  const taken = await takeBackup(
    { ...s.binding, target: r.config.target },
    { ...r, deadlineMs: 900000 },
    {
      id: backup,
      settled: true,
      path: backupFile(c.root, backup),
      secret,
      about: {
        environment: c.plan.environment,
        cluster: c.plan.cluster,
        workers: Object.keys(s.workers ?? {}),
      },
    },
  );
  const { backups } = await listed(c.root);
  // By what the files say, and never the one just made.
  const old = keepAll
    ? []
    : backups.filter((m) => m.id !== backup).slice(KEEP - 1);
  for (const m of old) await Deno.remove(backupFile(c.root, m.id));
  return {
    backup: contents(taken.manifest),
    serve: taken.down ? "down" : taken.running ? "running" : "stopped",
    downSeconds: taken.seconds,
    kept: backups.filter((m) => !old.includes(m)).map((m) => m.id),
    pruned: old.map((m) => m.id),
  };
}

/** One backup, under the cluster's lock. What stops it is a record. */
export async function backup(
  root: string,
  input: { run: string },
  context: Context,
): Promise<BackupRecord> {
  const base = {
    simulated: await simulatedAt(root),
    run: id.parse(input.run),
    backup: null,
    serve: "unknown" as const,
    downSeconds: null,
    kept: [],
    pruned: [],
    startedAt: new Date().toISOString(),
  };
  const end = (record: Partial<BackupRecord>) =>
    backupRecord.parse({
      ...base,
      reason: "",
      ...record,
      finishedAt: new Date().toISOString(),
    });
  let started = false;
  try {
    return await locked(root, async (s) => {
      requireApply(!s.owner, "controller busy");
      requireApply(!s.destroying, "destroy in progress");
      requireApply(!s.destroyed, "cluster destroyed");
      const c = await current(root, s.scope);
      started = true;
      const done = await takeClusterBackup(c, s, context);
      return end({
        status: "stored",
        ...done,
        reason: done.serve === "down"
          ? "the backup is stored, but the serve did not come back"
          : "",
      });
    });
  } catch (error) {
    return end({
      status: started ? "failed" : "refused",
      reason: reasonOf(error).slice(0, 160),
      kept: (await listed(root)).backups.map((m) => m.id),
    });
  }
}

function record(
  c: { live: boolean },
  s: State,
  phase: RestoreRecord["phase"],
  fields: Partial<RestoreRecord>,
): RestoreRecord {
  return restoreRecord.parse({
    simulated: !c.live,
    run: s.restoring?.run,
    generation: s.owner?.generation ?? null,
    status: "progress",
    phase,
    reason: "",
    newMachine: s.restoring?.newMachine ?? false,
    backup: null,
    memberId: s.memberId,
    at: new Date().toISOString(),
    ...fields,
    ...fields.reason ? { reason: fields.reason.slice(0, 160) } : {},
  });
}

/**
 * Before a restore onto a new machine claims the cluster: refuse what
 * `propose` would refuse of a worker. A scale, which would settle it, needs
 * the serve that is gone, and is itself refused while a restore is open.
 */
export function settleWorkers(
  c: Controller,
  s: State,
  request: { image: string; network?: string },
) {
  for (const w of replicas(c)) {
    const saved = s.workers?.[w.name];
    const { size } = workerRequest(c, request, w.identity);
    const what = reshaped(saved, size, replica(c, w).pool.labels);
    requireApply(
      !what,
      "worker " + w.name + ": its " + what +
        " changed: put the spec back, restore, then scale",
    );
    // A scale stopped after it revoked the tokens: the worker stays, and is
    // given what the restored member knows.
    delete saved?.retired;
  }
}

/**
 * Prove the backup is this cluster's, whole, and of the build in use; then
 * claim the cluster for the restore. With `newMachine` the serve's machine
 * has to be gone at its provider: the binding to it is dropped, and `ensure`
 * makes the next one. A restore that was left open goes on from here.
 */
export async function restoreStart(
  root: string,
  input: { run: string; backup: string; newMachine: boolean },
  context: Context,
): Promise<RestoreRecord> {
  const run = id.parse(input.run);
  const mode = { live: !await simulatedAt(root) };
  let found: BackupContents | null = null;
  try {
    return await locked(root, async (s) => {
      requireApply(!s.owner, "controller busy");
      requireApply(!s.destroying, "destroy in progress");
      requireApply(!s.destroyed, "cluster destroyed");
      requireApply(!s.upgrading, "upgrade in progress");
      requireApply(!s.rotating, "rotation in progress");
      requireApply(
        s.initialization === "ready" && s.memberId,
        "no enrolled member to restore",
      );
      const c = await current(root, s.scope);
      const path = backupFile(root, input.backup);
      requireApply(
        await Deno.lstat(path).then((i) => i.isFile, () => false),
        "no such backup",
      );
      const m = await verifySeal(path, await vaultKey(c, context, false));
      found = contents(m);
      requireApply(
        m.id === input.backup && m.hub === c.hub && m.member === c.member &&
          m.memberId === s.memberId,
        words["another-member"],
      );
      requireApply(m.build.version === runs(s), words["another-build"]);
      // The state holds the member's credential. Once the Hub has removed
      // the member, that credential joins nothing.
      const hub = await inventory(c, hubAccess(c, context));
      requireApply(
        hub.member === s.memberId,
        "the Hub no longer has this member: its backups cannot join",
      );
      const p = provider(context, c.target.behavior);
      const request = offered(c, await p.capabilities());
      const open = s.restoring;
      const newMachine = input.newMachine || open?.newMachine === true;
      let replaced = open?.replaced ?? null;
      if (newMachine) {
        settleWorkers(c, s, request);
        let machine = await p.inspectMachine(request.machine);
        // A delete the operator started: some providers finish one only as
        // its operation is read.
        if (machine.operation?.kind === "delete") {
          for (const wait of readinessWaits(c.live).slice(0, 5)) {
            await new Promise((r) => setTimeout(r, wait));
            const step = await p.inspectOperation(machine.operation);
            requireApply(step.status !== "failed", "machine deletion failed");
            if (step.status === "succeeded") break;
          }
          machine = await p.inspectMachine(request.machine);
        }
        if (machine.state === "absent") {
          s.binding = null;
          s.providerId = null;
          s.operation = null;
          s.target = null;
          s.listen = null;
          replaced = null;
        } else {
          // The one an earlier run of this restore made, or is making.
          requireApply(
            open?.newMachine,
            "the serve's machine is still there: delete it at its provider " +
              "first, or restore onto it",
          );
        }
      }
      const o = attempt(s, run, "claim");
      const generation = crypto.randomUUID();
      Object.assign(o, publicPlan(c, s), { generation });
      s.owner = { run, generation };
      delete s.finalBackup;
      s.attempt = o;
      s.challenge = null;
      s.restoring = { run, backup: m.id, newMachine, replaced };
      await save(root, s);
      return record(c, s, "start", { backup: found });
    });
  } catch (error) {
    return restoreRecord.parse({
      simulated: !mode.live,
      run,
      generation: null,
      status: "refused",
      phase: "start",
      reason: reasonOf(error).slice(0, 160),
      newMachine: input.newMachine,
      backup: found,
      memberId: null,
      at: new Date().toISOString(),
    });
  }
}

/** The restore this run holds the claim for. */
function under(s: State, run: string, generation: string) {
  requireApply(
    owns(s, run, generation) && s.attempt && s.restoring?.run === run,
    "stale claim",
  );
  return { o: s.attempt, restoring: s.restoring };
}

/**
 * After `ensure`: the backup's state in place of the member's, with the
 * serve stopped. The apply's own `bootstrap` starts and verifies it.
 */
export async function restoreState(
  root: string,
  input: { run: string; generation: string },
  context: Context,
): Promise<RestoreRecord> {
  return await locked(root, async (s) => {
    const { o, restoring } = under(s, input.run, input.generation);
    requireApply(
      o.status === "progress" && o.phase === "ensure",
      "unexpected phase",
    );
    const c = await current(root, s.scope);
    try {
      const r = await runtime(c, s, o, context);
      const m = await restoreMember(
        { ...s.binding, target: r.config.target },
        { ...r, deadlineMs: 900000 },
        {
          path: backupFile(root, restoring.backup),
          secret: await vaultKey(c, context, false),
          run: input.run,
          unfinished: restoring.replaced,
          replacing: async () => {
            restoring.replaced = input.run;
            await save(root, s);
          },
        },
      );
      return record(c, s, "state", { backup: contents(m) });
    } catch (error) {
      o.status = "blocked";
      o.reason = ("restore: " + reasonOf(error)).slice(0, 160);
      await save(root, s);
      return record(c, s, "state", { status: "blocked", reason: o.reason });
    }
  });
}

/**
 * After the apply's steps, whatever they said. Verified (readiness, the
 * member's check-in at the Hub, the smoke): the replaced state is deleted.
 * Anything else: it is put back and started. On a machine made for the
 * restore there is nothing to put back: the restore stays open, and running
 * it again goes on.
 */
export async function restoreFinish(
  root: string,
  input: { run: string; generation: string },
  context: Context,
): Promise<RestoreRecord> {
  return await locked(root, async (s) => {
    const { o, restoring } = under(s, input.run, input.generation);
    const c = await current(root, s.scope);
    const { replaced, newMachine } = restoring;
    const reach = async () => {
      const r = await runtime(c, s, o, context);
      return [{ ...s.binding, target: r.config.target }, r] as const;
    };
    const finish = async (
      status: RestoreRecord["status"],
      reason: string,
      open = false,
    ) => {
      const out = record(c, s, "finish", { status, reason });
      if (!open) delete s.restoring;
      await save(root, s);
      return out;
    };
    if (
      o.status === "progress" && o.phase === "smoke" &&
      o.smoke === "verified" && o.placement === "verified"
    ) {
      // Verified, so it stays: a replaced state that cannot be deleted now
      // only takes room, and the next backup deletes it.
      const cleared = await reach().then(([at, r]) =>
        acceptRestore(at, r, input.run)
      ).then(() => true, () => false);
      // The report a stopped repair accepted was of the serve before this.
      delete s.repairing;
      const from = (await listBackups(root)).backups
        .find((b) => b.id === restoring.backup)?.createdAt;
      return await finish(
        "restored",
        [
          ...cleared ? [] : ["the replaced state is still on the machine"],
          // Its state has the tokens a rotation revoked since, as good as new.
          ...s.rotatedAt && !(from && from > s.rotatedAt)
            ? ["it is from before a rotation: run cluster-rotate again"]
            : [],
        ].join("; "),
      );
    }
    if (o.status === "progress") {
      o.status = "blocked";
      o.reason = "restore stopped after " + o.phase;
    }
    const why = o.reason;
    if (newMachine) {
      return await finish(
        o.status === "pending" ? "pending" : "blocked",
        why,
        true,
      );
    }
    if (!replaced) return await finish("unchanged", why);
    try {
      const [at, r] = await reach();
      const back = await revertRestore(at, r, replaced);
      return await finish(
        "reverted",
        back.running ? why : "the replaced state is back, but its serve did " +
          "not start; " + why,
      );
    } catch (error) {
      return await finish(
        "blocked",
        "not put back (" + reasonOf(error) + "); " + why,
        true,
      );
    }
  });
}
