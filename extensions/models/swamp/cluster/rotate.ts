/**
 * Rotation: a cluster's credentials replaced on its running machines, with
 * the old ones revoked and shown to be refused where that can be shown. A
 * person starts it. The workflow `cluster-rotate` runs these under the
 * cluster's claim:
 *
 * - `rotatePlan` reads: what would be rotated and why not, what restarts, and
 *   the fingerprint `rotateStart` is held to.
 * - `rotateKey`, one machine each: a new SSH key, through its provider. The
 *   provider proves it with a login before the old one goes.
 * - `rotateTrust`, one worker each, when the serve's CA is another one: the
 *   worker trusts both, so that it finds the serve before and after.
 * - `rotateServe`: the member's files and its own tokens are exchanged, in one
 *   restart of the serve. `bootstrap` verifies it, `rotateCheck` runs the
 *   smoke. When any of that fails, `rotateBack` puts the old files back.
 * - The `worker` steps, one replica each ({@link rotateWorker}): drained, new
 *   tokens, connected. A worker that is offline keeps what it has.
 * - The apply's placements and smoke, then `rotateFinish`.
 *
 * No value is in a record, an argument or the journal: the vault has the new
 * ones, serve and the worker package deliver them, and the member makes its
 * own tokens itself. A rotation that stopped stays open, and the same command
 * goes on with it.
 */
import {
  checkCertificate,
  compareMember,
  exchangeBack,
  exchangeDone,
  ExchangeError,
  exchangeFiles,
  Unavailable,
  vaultSecrets,
  Waiting,
} from "../serve/serve.ts";
import { id } from "../serve/state.ts";
import { sshTarget } from "../../provider/contract/contract.ts";
import { listBackups, reasonOf } from "./backup.ts";
import {
  attempt,
  type Context,
  place,
  propose,
  publicPlan,
  runtime,
  smoke,
  unplaced,
} from "./controller.ts";
import { provider } from "./provider.ts";
import { type Controller, current, simulatedAt } from "./setup.ts";
import {
  checksum,
  empty,
  locked,
  type Observation,
  owns,
  readinessWaits,
  Refusal,
  requireApply,
  type Rotating,
  type RotationKind,
  rotationKinds,
  type RotationPart,
  type RotationPlan,
  rotationPlan,
  type RotationRecord,
  rotationRecord,
  save,
  type State,
  type WorkerCheck,
} from "./state.ts";
import {
  applyWorker,
  dropTrust,
  leavers,
  putTrust,
  replicas,
  runWorker,
  uuid,
  workerSettings,
} from "./workers.ts";
import { serveIdentity } from "./validation.ts";

/** What one restart takes, about: for the plan. */
const RESTART_SECONDS = { serve: 30, worker: 60 };
const TRUST_LIMIT = 16384;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const words: Record<string, string> = {
  "certificate-unreadable": "the vault's certificate or CA is not one",
  "certificate-expired": "the vault's certificate or CA has ended",
  "certificate-not-yet-valid": "the vault's certificate is not valid yet",
  "certificate-key": "the vault's TLS key is not the certificate's",
  "certificate-names":
    "the vault's certificate does not name localhost and the member's address",
  "certificate-ca": "the vault's CA did not issue the vault's certificate",
  "old-token-accepted": "the serve still takes a token that was replaced",
  "tokens-unclear": "the serve did not say whether it refuses the old tokens",
  "not-staged": "the new files are not on the machine",
  "other-run": "the machine keeps the files of another rotation",
  space: "no room on the machine",
  stop: "the member serve did not stop",
  "not-installed": "the machine carries no serve",
};
const why = (error: unknown) =>
  (error instanceof ExchangeError
    ? words[error.code] ?? "member: " + error.code
    : reasonOf(error)).slice(0, 160);
/** What the next run of the same command may find passed. */
const outage = (error: unknown) =>
  error instanceof Unavailable || error instanceof Waiting ||
  error instanceof Refusal && error.message.includes("still-draining");

/** The workers a step can be placed on, by what the rotation knows. */
export const present = (s: State, o: Observation) =>
  o.workers.filter((w) => !s.rotating?.away.includes(w.name));
/** The plan's pools that have one. */
export const placeable = (c: Controller, s: State, o: Observation) =>
  unplaced(c).filter((p) => present(s, o).some((w) => w.pool === p.pool));

/** What of a rotation cannot be shown, or is left to a person. */
function notes(
  parts: RotationPart[],
  backups: number,
  certificateEnd: string | null,
) {
  const has = (kind: RotationKind) =>
    parts.some((p) =>
      p.kind === kind && (p.result === "planned" || p.result === "rotated")
    );
  return [
    ...has("swamp-club")
      ? [
        "the old Swamp Club key and sign-in token work until a person revokes " +
        "them at Swamp Club",
      ]
      : [],
    ...has("certificate")
      ? [
        "a certificate cannot be revoked here: the old one is valid until " +
        (certificateEnd ?? "its end") + ", and its key is deleted",
      ]
      : [],
    ...(has("member-tokens") || has("worker-tokens")) && backups
      ? [
        backups + " backup(s) hold the tokens from before: restoring one " +
        "brings them back, so rotate again after it",
      ]
      : [],
  ];
}

const certificatesIn = (pem: string) =>
  (pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ??
    []).map((block) => block.replace(/\s+/g, ""));
/** Whether the new CA file is without one the old file has. */
export const dropsCa = (old: string, next: string) =>
  certificatesIn(old).some((c) => !certificatesIn(next).includes(c));
const ofClub = (file: string) => file === "club" || file === "signin";
/**
 * Each kind of each machine: planned, or skipped with why. `differ` are the
 * secret files the vault has another value for.
 */
export function partsOf(
  kinds: readonly RotationKind[],
  workers: readonly string[],
  features: readonly string[],
  differ: readonly string[],
): RotationPart[] {
  const same = (what: string) =>
    "the member runs with the vault's " + what +
    " already: put a new one there first";
  const skipped: Partial<Record<RotationKind, string | false>> = {
    "ssh-keys": !features.includes("rotate-key") &&
      "not supported: its provider uses keys of the operator",
    "swamp-club": !differ.some(ofClub) && same("key and sign-in token"),
    "certificate": differ.every(ofClub) && same("certificate"),
  };
  return kinds.flatMap((kind) =>
    (kind === "worker-tokens"
      ? workers
      : kind === "ssh-keys"
      ? ["serve", ...workers]
      : ["serve"]).map((of) => ({
        kind,
        of,
        result: skipped[kind] ? "skipped" as const : "planned" as const,
        reason: skipped[kind] || "",
      }))
  );
}

/** The plan as things are now, and what its execution needs. */
async function compute(
  c: Controller,
  s: State,
  context: Context,
  kinds: readonly RotationKind[],
) {
  requireApply(
    s.initialization === "ready" && s.memberId && s.binding,
    "no enrolled member to rotate for",
  );
  const { proposal } = await propose(c, s, context);
  requireApply(
    proposal.action === "reuse" &&
      proposal.workers.every((w) =>
        w.action === "reuse" && s.workers?.[w.name]?.target
      ),
    "the cluster is not whole: run cluster-apply first",
  );
  requireApply(
    !leavers(c, s).length,
    "workers wait to be taken out: run cluster-scale first",
  );
  const chosen = rotationKinds.filter((k) => kinds.includes(k));
  requireApply(chosen.length, "nothing chosen to rotate");
  const workers = replicas(c).map((w) => w.name);
  const holder = s.owner;
  const r = await runtime(
    c,
    s,
    empty(crypto.randomUUID()),
    context,
    (actual) =>
      JSON.stringify(actual.owner) === JSON.stringify(holder) &&
      actual.scope === c.scope,
  );
  const found = await compareMember(
    { ...s.binding, target: r.config.target },
    r,
  );
  const { features } = await provider(context, c.target.behavior)
    .capabilities();
  const club = found.differ.filter(ofClub);
  const tls = found.differ.filter((f) => !ofClub(f));
  const parts = partsOf(chosen, workers, features, found.differ);

  const certificate = chosen.includes("certificate") && tls.length > 0;
  const secret = vaultSecrets(context, c.sources).secret;
  let next = found.certificateEnd;
  if (certificate) {
    next = await checkCertificate(
      secret,
      workers.length ? s.listen ?? undefined : undefined,
    ).catch((error) => {
      throw new Refusal(why(error));
    });
  }
  const newCa = certificate && tls.includes("ca");
  const nextCa = newCa ? new TextDecoder().decode(await secret("ca")) : "";
  const ended = found.certificateEnd !== null &&
    Date.parse(found.certificateEnd) <= Date.now();
  // No worker finds a serve whose certificate has ended: there is nothing to
  // keep up by trusting both.
  const both = newCa && workers.length > 0 && !ended
    ? (found.ca.trimEnd() + "\n" +
      nextCa.trimEnd() + "\n")
    : null;
  requireApply(!both || both.length <= TRUST_LIMIT, "the CAs are too large");
  const files = [
    ...chosen.includes("swamp-club") ? club : [],
    ...certificate ? tls : [],
  ];
  const tokens = chosen.includes("member-tokens");
  const backups = (await listBackups(c.root)).backups.length;
  const each = (both ? 1 : 0) +
    (newCa || chosen.includes("worker-tokens") ? 1 : 0);
  const plan: Omit<RotationPlan, "fingerprint"> = {
    simulated: !c.live,
    kinds: chosen,
    parts,
    rotates: parts.some((p) => p.result === "planned"),
    restarts: {
      serve: files.length || tokens ? 1 : 0,
      workers: workers.map((name) => ({ name, restarts: each })),
      seconds: RESTART_SECONDS,
    },
    newCa,
    certificateEnd: { now: found.certificateEnd, next },
    backups,
    notes: [
      ...notes(parts, backups, found.certificateEnd),
      ...newCa && dropsCa(found.ca, nextCa)
        ? [
          "the new CA file leaves out a CA of the old one: the member trusts " +
          "the Hub with this file too, so keep the Hub's private CA in it",
        ]
        : [],
    ],
  };
  return {
    files,
    both,
    plan: rotationPlan.parse({
      ...plan,
      fingerprint: await checksum([
        "rotation",
        proposal.fingerprint,
        // What the plan says, but for what a backup or a day changes.
        chosen,
        parts,
        plan.restarts,
        files,
        plan.certificateEnd,
        // The CAs as they are: public, and what the workers will trust.
        both,
      ]),
    }),
  };
}

/** Nothing else may be under way. */
function idle(s: State) {
  requireApply(!s.owner, "controller busy");
  requireApply(!s.destroying, "destroy in progress");
  requireApply(!s.destroyed, "cluster destroyed");
  requireApply(!s.restoring, "restore in progress");
  requireApply(!s.upgrading, "upgrade in progress");
  requireApply(
    !s.repairing || s.repairing.done,
    "a repair is not finished: run cluster-inspect and cluster-repair first",
  );
}

/** What a rotation of these kinds would do. Reads only. */
export async function rotatePlan(
  root: string,
  kinds: readonly RotationKind[],
  context: Context,
): Promise<RotationPlan> {
  return await locked(root, async (s) => {
    idle(s);
    requireApply(
      !s.rotating,
      "a rotation is open: go on with its fingerprint",
    );
    return (await compute(await current(root, s.scope), s, context, kinds))
      .plan;
  }).catch((error) => {
    throw error instanceof ExchangeError ? new Refusal(why(error)) : error;
  });
}

function record(
  c: Controller,
  s: State,
  phase: RotationRecord["phase"],
  fields: Partial<RotationRecord> = {},
): RotationRecord {
  const u = s.rotating;
  return rotationRecord.parse({
    simulated: !c.live,
    run: u?.run,
    generation: s.owner?.generation ?? null,
    status: "progress",
    phase,
    reason: "",
    parts: u?.parts ?? [],
    resumed: false,
    workers: replicas(c).map((w) => w.name),
    downSeconds: u?.downSeconds ?? null,
    notes: [],
    at: new Date().toISOString(),
    ...fields,
    ...fields.reason ? { reason: fields.reason.slice(0, 160) } : {},
  });
}
/** What stopped the run, on its observation: blocked, or pending. */
function stopped(o: Observation, error: unknown) {
  o.status = outage(error) ? "pending" : "blocked";
  o.reason = why(error);
}
/** A run that stopped, as this step's record. */
const halted = (c: Controller, s: State, phase: RotationRecord["phase"]) => {
  const { status, reason } = s.attempt!;
  return record(c, s, phase, {
    status: status === "pending" ? "pending" : "blocked",
    reason,
  });
};

/** Accept the reviewed plan, or go on with the open rotation, and claim. */
export async function rotateStart(
  root: string,
  input: { run: string; fingerprint: string; kinds: readonly RotationKind[] },
  context: Context,
): Promise<RotationRecord> {
  const run = id.parse(input.run);
  const live = !await simulatedAt(root);
  try {
    return await locked(root, async (s) => {
      idle(s);
      const c = await current(root, s.scope);
      const open = s.rotating;
      if (open) {
        requireApply(
          open.fingerprint === input.fingerprint,
          "another rotation is open: go on with its fingerprint",
        );
        open.run = run;
        // Another try for what an earlier run had to leave.
        open.away = [];
        for (const p of open.parts) {
          if (p.result !== "left") continue;
          Object.assign(p, { result: "planned", reason: "" });
          open.settled = open.settled.filter((name) => name !== p.of);
        }
      } else {
        const { plan, files, both } = await compute(
          c,
          s,
          context,
          input.kinds,
        );
        requireApply(plan.fingerprint === input.fingerprint, "stale plan");
        requireApply(plan.rotates, "nothing to rotate: read the plan");
        s.rotating = {
          run,
          id: crypto.randomUUID(),
          fingerprint: input.fingerprint,
          parts: plan.parts,
          files,
          newCa: plan.newCa,
          trusting: [],
          serve: plan.restarts.serve ? "waiting" : "none",
          reason: "",
          pool: null,
          settled: [],
          away: [],
          touched: false,
          downSeconds: null,
          certificateEnd: plan.certificateEnd.now,
        };
        if (both) {
          await putTrust(c, context, both);
          s.trust = true;
        }
      }
      const generation = crypto.randomUUID();
      const o = attempt(s, run, "propose");
      Object.assign(o, publicPlan(c, s), { generation });
      o.fingerprint = input.fingerprint;
      o.workers = replicas(c).map(({ identity: _, ...w }) => ({
        ...w,
        action: "reuse" as const,
        providerId: s.workers?.[w.name]?.providerId ?? null,
        machineId: null,
        digest: null,
        binary: null,
        unit: null,
        token: null,
        serverToken: null,
        start: null,
        status: "unchecked" as const,
        reason: "",
      }));
      o.placements = unplaced(c);
      s.owner = { run, generation };
      // What comes now is not in a stopped destroy's final backup.
      delete s.finalBackup;
      s.attempt = o;
      s.challenge = null;
      await save(root, s);
      return record(c, s, "start", { resumed: !!open });
    });
  } catch (error) {
    return rotationRecord.parse({
      simulated: !live,
      run,
      generation: null,
      status: "refused",
      phase: "start",
      reason: why(error),
      parts: [],
      resumed: false,
      workers: [],
      downSeconds: null,
      notes: [],
      at: new Date().toISOString(),
    });
  }
}

type Step = { run: string; generation: string };
type Slot = Step & { slot: number };
/** One step under this run's claim of the open rotation. */
function step(
  root: string,
  input: Step,
  use: (
    c: Controller,
    s: State,
    o: Observation,
    u: Rotating,
  ) => Promise<RotationRecord>,
) {
  return locked(root, async (s) => {
    const u = s.rotating;
    requireApply(
      owns(s, input.run, input.generation) && s.attempt && u?.run === input.run,
      "stale claim",
    );
    return await use(await current(root, s.scope), s, s.attempt, u);
  });
}
/** The member as serve's own calls take it. */
async function member(
  c: Controller,
  s: State,
  o: Observation,
  context: Context,
) {
  const r = await runtime(c, s, o, context);
  return [
    { ...s.binding, target: r.config.target },
    { ...r, deadlineMs: 900000 },
  ] as const;
}
/** The part of one kind and one machine that is still to do. */
const todo = (u: Rotating, kind: RotationKind, of: string) =>
  u.parts.find((p) => p.kind === kind && p.of === of && p.result === "planned");

/** One machine's SSH key: slot 0 the serve's, then a worker's each. */
export function rotateKey(root: string, input: Slot, context: Context) {
  return step(root, input, async (c, s, o, u) => {
    if (o.status !== "progress") return halted(c, s, "key");
    const machines = [
      { name: "serve", identity: serveIdentity(c.plan) },
      ...replicas(c),
    ];
    const m = machines[input.slot];
    const part = m && todo(u, "ssh-keys", m.name);
    if (!part) return record(c, s, "key");
    u.touched = true;
    await save(root, s);
    const p = provider(context, c.target.behavior);
    // The same one at every try: the provider goes on with it.
    const rotation = uuid(await checksum(["rotate-key", u.id, m.name]));
    try {
      let { operation } = await p.rotateKey(m.identity, rotation);
      for (const wait of readinessWaits(c.live)) {
        if (operation?.kind !== "rotate-key") break;
        await sleep(wait);
        const now = await p.inspectOperation(operation);
        requireApply(
          now.status !== "failed",
          "provider: " + (now.diagnostic ?? "no diagnostic"),
        );
        if (now.status === "succeeded") operation = undefined;
      }
      if (operation) {
        throw new Refusal(
          "the provider is still at work: " + operation.kind,
        );
      }
      part.result = "rotated";
    } catch (error) {
      // Undone, or not begun: the machine has the key it had. An open one is
      // gone on with, by the same command: one key works all the while.
      const now = await p.inspectMachine(m.identity).catch(() => null);
      if (!now || now.operation) {
        o.status = "pending";
        o.reason = ("SSH key of " + m.name + ": " + why(error)).slice(0, 160);
      } else {
        part.result = "left";
        part.reason = why(error);
      }
    }
    await save(root, s);
    return o.status === "progress" ? record(c, s, "key") : halted(c, s, "key");
  });
}

/** One worker trusts both CAs. One that does not is set up after the serve. */
export function rotateTrust(root: string, input: Slot, context: Context) {
  return step(root, input, async (c, s, o, u) => {
    if (o.status !== "progress") return halted(c, s, "trust");
    const w = o.workers[input.slot];
    if (
      !w || !u.newCa || !s.trust || u.serve !== "waiting" ||
      u.trusting.includes(w.name)
    ) return record(c, s, "trust");
    u.touched = true;
    await save(root, s);
    try {
      const target = sshTarget.parse(s.workers?.[w.name]?.target);
      const settings = workerSettings(c, s, w, target);
      for (const method of ["drain", "install", "connect"] as const) {
        await runWorker(c, context, method, settings);
      }
      u.trusting.push(w.name);
    } catch (error) {
      if (outage(error)) {
        stopped(o, error);
        o.reason = ("worker " + w.name + ": " + o.reason).slice(0, 160);
      }
    }
    await save(root, s);
    return o.status === "progress"
      ? record(c, s, "trust")
      : halted(c, s, "trust");
  });
}

/**
 * The pool whose worker runs the check of the exchanged serve: one with a
 * worker that works now, and will find the serve again. Null when none does.
 */
async function checkPool(
  c: Controller,
  s: State,
  o: Observation,
  u: Rotating,
  context: Context,
) {
  for (const w of o.workers) {
    if (u.newCa && !u.trusting.includes(w.name)) continue;
    try {
      const target = sshTarget.parse(s.workers?.[w.name]?.target);
      const { summary } = await runWorker(
        c,
        context,
        "health",
        workerSettings(c, s, w, target),
      );
      const end = Date.parse(String(summary.serverTokenExpiresAt));
      if (summary.healthy === true && !(end <= Date.now())) return w.pool;
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
    }
  }
  return null;
}

/** The new files and tokens in place of the member's, in one restart. */
export function rotateServe(root: string, input: Step, context: Context) {
  return step(root, input, async (c, s, o, u) => {
    requireApply(
      o.status === "progress" && o.phase === "ensure",
      "unexpected phase",
    );
    if (["none", "checked", "returned"].includes(u.serve)) {
      return record(c, s, "serve");
    }
    try {
      const [at, r] = await member(c, s, o, context);
      if (u.serve === "back") {
        // An earlier run stopped on the way back.
        const { running } = await exchangeBack(at, r, u.id);
        requireApply(running, "the serve does not run with its old files");
        return record(c, s, "serve", { reason: u.reason });
      }
      if (u.serve === "waiting") {
        u.pool = await checkPool(c, s, o, u, context);
        u.serve = "switching";
        u.touched = true;
        await save(root, s);
      }
      let up = false;
      try {
        const done = await exchangeFiles(at, r, {
          run: u.id,
          files: u.files,
          tokens: !!todo(u, "member-tokens", "serve"),
        });
        // A repeat of a finished exchange stops nothing.
        u.downSeconds = Math.max(u.downSeconds ?? 0, done.seconds);
        up = done.running;
        u.serve = done.exchanged ? "switched" : "back";
        if (!done.exchanged) {
          u.reason = "the serve did not come up with the new files";
        }
      } catch (error) {
        // Not begun, or its answer was lost: it goes back, whatever it was.
        u.reason = why(error);
        const back = await exchangeBack(at, r, u.id).catch(() => {
          throw error;
        });
        u.serve = "back";
        up = back.running;
      }
      await save(root, s);
      requireApply(up, "the serve does not run: " + (u.reason || "stopped"));
      return record(c, s, "serve", { reason: u.reason });
    } catch (error) {
      stopped(o, error);
      await save(root, s);
      return halted(c, s, "serve");
    }
  });
}

/** After `bootstrap`, whatever it said: the smoke run on the serve. */
export function rotateCheck(root: string, input: Step, context: Context) {
  return step(root, input, async (c, s, o, u) => {
    if (o.status !== "progress") return halted(c, s, "check");
    requireApply(o.phase === "bootstrap", "unexpected phase");
    try {
      if (u.serve === "switched" || u.serve === "back") {
        const slot = o.placements.findIndex((p) => p.pool === u.pool);
        if (slot >= 0) {
          await place(c, s, o, slot, context);
          o.placements = unplaced(c);
        } else if (!c.plan.workerPools.length) await smoke(c, s, o, context);
        u.serve = u.serve === "back" ? "returned" : "checked";
      }
      await save(root, s);
      return record(c, s, "check");
    } catch (error) {
      stopped(o, error);
      await save(root, s);
      return halted(c, s, "check");
    }
  });
}

/**
 * The member's old files in place again, when the serve did not pass with the
 * new ones. Anything else that stopped the run stays as it is, and open.
 */
export function rotateBack(root: string, input: Step, context: Context) {
  return step(root, input, async (c, s, o, u) => {
    if (
      o.status === "progress" || u.serve !== "switched" ||
      o.phase !== "bootstrap"
    ) return halted(c, s, "back");
    u.serve = "back";
    u.reason = o.reason;
    // As a run that went back from the start: `bootstrap` comes next.
    Object.assign(o, {
      ...attempt(s, o.applyRunId, "ensure"),
      ...publicPlan(c, s),
      generation: o.generation,
      fingerprint: o.fingerprint,
      guest: "verified",
      workers: o.workers,
      placements: unplaced(c),
    });
    await save(root, s);
    try {
      const { running } = await exchangeBack(
        ...await member(c, s, o, context),
        u.id,
      );
      requireApply(running, "the serve does not run with its old files");
      return record(c, s, "back", { reason: u.reason });
    } catch (error) {
      stopped(o, error);
      await save(root, s);
      return halted(c, s, "back");
    }
  });
}

/**
 * One worker's new tokens, and the CA the serve has now. One workflow slot. A
 * worker that cannot be reached, or does not come up, is left and named: the
 * others go on.
 */
export async function rotateWorker(
  c: Controller,
  s: State,
  o: Observation,
  w: WorkerCheck,
  request: { image: string; network?: string },
  context: Context,
) {
  const u = s.rotating!;
  const part = todo(u, "worker-tokens", w.name);
  const ca = u.newCa && u.serve === "checked";
  if (u.settled.includes(w.name)) {
    w.status = u.away.includes(w.name) ? "failed" : "verified";
    w.reason = "done before";
    return;
  }
  u.touched = true;
  await save(c.root, s);
  try {
    const target = sshTarget.parse(s.workers?.[w.name]?.target);
    const settings = workerSettings(c, s, w, target);
    // Its running steps end first. The unit stays.
    if (part || ca) await runWorker(c, context, "drain", settings);
    if (part) {
      await runWorker(c, context, "install", settings);
      const { summary } = await runWorker(c, context, "rotate", settings);
      requireApply(
        summary.newServerToken === "accepted" &&
          ["refused", "none"].includes(String(summary.oldServerToken)),
        "its old token was not shown to be refused",
      );
      part.result = "rotated";
      await save(c.root, s);
    }
    if (part || ca) {
      requireApply(
        await applyWorker(c, s, w, request, context),
        w.reason || "worker not ready",
      );
    } else {
      const { summary } = await runWorker(c, context, "health", settings);
      requireApply(summary.healthy === true, "unhealthy");
    }
    w.status = w.reason = "verified";
    u.settled.push(w.name);
  } catch (error) {
    w.reason = why(error);
    if (outage(error)) {
      w.status = o.status = "pending";
      o.reason = ("worker " + w.name + ": " + w.reason).slice(0, 160);
      return;
    }
    w.status = "failed";
    u.settled.push(w.name);
    u.away.push(w.name);
    if (part?.result === "planned") {
      Object.assign(part, { result: "left", reason: w.reason });
    }
  }
}

/** The end of a rotation's run: over, or open for the same command. */
export function rotateFinish(root: string, input: Step, context: Context) {
  return step(root, input, async (c, s, o, u) => {
    const verified = o.status === "progress" && o.phase === "smoke" &&
      o.smoke === "verified" && o.placement === "verified";
    if (o.status === "progress" && !verified) {
      o.status = "blocked";
      o.reason = "rotation stopped after " + o.phase;
    }
    const close = async (status: RotationRecord["status"], reason: string) => {
      const { backups } = await listBackups(root);
      const out = record(c, s, "finish", {
        status,
        reason,
        notes: status === "unchanged"
          ? []
          : notes(u.parts, backups.length, u.certificateEnd),
      });
      delete s.rotating;
      await save(root, s);
      return out;
    };
    if (!u.touched) return await close("unchanged", o.reason);
    // No worker is up: every pool's smoke is left out, and that is said.
    const alone = o.phase === "smoke" && c.plan.workerPools.length > 0 &&
      !placeable(c, s, o).length;
    if (!verified && !alone) {
      await save(root, s);
      return halted(c, s, "finish");
    }
    if (u.serve !== "none") {
      try {
        const tokens = await exchangeDone(
          ...await member(c, s, o, context),
          u.id,
        );
        for (const p of u.parts) {
          if (p.of !== "serve" || p.kind === "ssh-keys") continue;
          if (p.result !== "planned") continue;
          // New tokens stay when the files go back.
          const kept = u.serve === "checked" ||
            p.kind === "member-tokens" && tokens === "refused";
          p.result = kept ? "rotated" : "rolled-back";
          p.reason = kept ? "" : u.reason;
        }
      } catch (error) {
        stopped(o, error);
        await save(root, s);
        return halted(c, s, "finish");
      }
    }
    if (s.trust && u.newCa && u.serve === "checked") {
      await dropTrust(c, context);
      delete s.trust;
    }
    if (
      u.parts.some((p) => p.result === "rotated" && p.kind.endsWith("tokens"))
    ) s.rotatedAt = new Date().toISOString();
    const short = u.parts.filter((p) =>
      p.result === "left" || p.result === "rolled-back"
    );
    if (!short.length && !u.away.length) return await close("rotated", "");
    const names = [
      ...new Set([...short.map((p) => p.of + " " + p.kind), ...u.away]),
    ];
    return await close(
      "partly",
      ("not rotated, or not up: " + names.join(", ")).slice(0, 160),
    );
  });
}
