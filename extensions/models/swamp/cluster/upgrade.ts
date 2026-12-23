/**
 * Upgrade: move a cluster from the swamp build it runs to the one its plan
 * names, and back again when something fails. The workflow `cluster-upgrade`
 * runs these between the steps of an apply, under the cluster's claim:
 *
 * - `upgradeStart` holds the reviewed plan's fingerprint to the plan as it is
 *   now, and claims the cluster. An open upgrade goes on with the same
 *   fingerprint, or, with `back`, goes back.
 * - `upgradeServe`: the new binary is copied beside the old one and checked,
 *   with the serve running. Then the member is backed up, and the binaries
 *   change places. `bootstrap` starts the serve and holds it to readiness and
 *   its check-in at the Hub, with the new version in both.
 * - `upgradeCheck`: the smoke run, on the workers of the old build.
 * - `upgradeBack`, when any of that failed: the old binary, and, once the new
 *   build was started, the backup's state: a build changes swamp's own
 *   databases at its first start. `bootstrap` verifies the serve again.
 * - The `worker` steps, one replica each ({@link upgradeWorker}): drained,
 *   installed, connected. One that does not come up goes back to the old
 *   build, and the upgrade stays open.
 * - The apply's placements and smoke, then `upgradeFinish`.
 *
 * The serve is always first. A new serve with old workers and an old serve
 * with new workers both work with the builds there are, so the pools are
 * served in between.
 */
import { acceptRestore, restoreMember } from "../serve/backup.ts";
import {
  builds,
  discardBuild,
  mendMember,
  switchBack,
  switchBuild,
  Unavailable,
  UpgradeError,
  Waiting,
} from "../serve/serve.ts";
import { id } from "../serve/state.ts";
import { sshTarget } from "../../provider/contract/contract.ts";
import { backupFile, reasonOf, takeClusterBackup, vaultKey } from "./backup.ts";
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
import {
  type Controller,
  current,
  resolvedRelease,
  simulatedAt,
} from "./setup.ts";
import {
  locked,
  type Observation,
  owns,
  Refusal,
  requireApply,
  runs,
  save,
  setBuild,
  type State,
  type UpgradeRecord,
  upgradeRecord,
  type WorkerCheck,
} from "./state.ts";
import {
  applyWorker,
  leavers,
  measureMachine,
  replicas,
  runWorker,
  workerSettings,
} from "./workers.ts";

const words: Record<string, string> = {
  "another-build": "the machine runs another swamp build than the cluster",
  "binary-digest": "the new binary is not the pinned one",
  keep: "the old binary could not be kept",
  switch: "the binaries could not be exchanged",
  stop: "the member serve did not stop",
};
const why = (error: unknown) =>
  (error instanceof UpgradeError
    ? words[error.code] ?? "member: " + error.code
    : reasonOf(error)).slice(0, 160);

const order = (version: string) =>
  builds.findIndex((b) => b.version === version);

function record(
  c: { live: boolean },
  s: State,
  phase: UpgradeRecord["phase"],
  fields: Partial<UpgradeRecord> = {},
): UpgradeRecord {
  const u = s.upgrading;
  return upgradeRecord.parse({
    simulated: !c.live,
    run: u?.run,
    generation: s.owner?.generation ?? null,
    status: "progress",
    phase,
    reason: "",
    from: u?.from ?? null,
    to: u?.to ?? null,
    direction: u?.direction ?? "forward",
    resumed: false,
    serve: runs(s),
    workers: Object.entries(s.workers ?? {}).map(([name, w]) => ({
      name,
      build: runs(w),
    })),
    backup: u?.backup ?? null,
    at: new Date().toISOString(),
    ...fields,
    ...fields.reason ? { reason: fields.reason.slice(0, 160) } : {},
  });
}

/** What stopped the run, on its observation: blocked, or pending. */
function stopped(o: Observation, error: unknown) {
  o.status = error instanceof Unavailable || error instanceof Waiting
    ? "pending"
    : "blocked";
  o.reason = why(error);
}
/** A run that stopped, as this step's record. */
const halted = (c: Controller, s: State, phase: UpgradeRecord["phase"]) => {
  const { status, reason } = s.attempt!;
  return record(c, s, phase, {
    status: status === "pending" ? "pending" : "blocked",
    reason,
  });
};

/** Accept the reviewed plan, or go on with the open upgrade, and claim. */
export async function upgradeStart(
  root: string,
  input: { run: string; fingerprint: string; back: boolean },
  context: Context,
): Promise<UpgradeRecord> {
  const run = id.parse(input.run);
  const live = !await simulatedAt(root);
  try {
    return await locked(root, async (s) => {
      requireApply(!s.owner, "controller busy");
      requireApply(!s.destroying, "destroy in progress");
      requireApply(!s.destroyed, "cluster destroyed");
      requireApply(!s.restoring, "restore in progress");
      requireApply(!s.rotating, "rotation in progress");
      requireApply(
        s.initialization === "ready" && s.memberId && s.binding,
        "no enrolled member to upgrade",
      );
      const c = await current(root, s.scope);
      const open = s.upgrading;
      if (open) {
        requireApply(
          open.fingerprint === input.fingerprint,
          "another upgrade is open: go on with its fingerprint",
        );
        open.run = run;
        open.left = [];
        if (input.back && open.direction === "forward") {
          open.direction = "back";
          open.checked = false;
          open.reason = "asked to go back";
        }
      } else {
        requireApply(!input.back, "no open upgrade to go back from");
        const { proposal } = await propose(c, s, context);
        requireApply(proposal.fingerprint === input.fingerprint, "stale plan");
        const { upgrade } = proposal;
        requireApply(upgrade, "the cluster runs that build already");
        // The state of the newer build is not the older one's.
        requireApply(
          order(upgrade.to) > order(upgrade.from),
          "the plan names an older build than the cluster runs",
        );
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
        s.upgrading = {
          run,
          fingerprint: input.fingerprint,
          ...upgrade,
          direction: "forward",
          backup: null,
          switched: false,
          started: false,
          checked: false,
          restored: false,
          replaced: null,
          reason: "",
          left: [],
        };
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
      s.attempt = o;
      s.challenge = null;
      await save(root, s);
      return record(c, s, "start", { resumed: !!open });
    });
  } catch (error) {
    return upgradeRecord.parse({
      simulated: !live,
      run,
      generation: null,
      status: "refused",
      phase: "start",
      reason: why(error),
      from: null,
      to: null,
      direction: input.back ? "back" : "forward",
      resumed: false,
      serve: null,
      workers: [],
      backup: null,
      at: new Date().toISOString(),
    });
  }
}

type Step = { run: string; generation: string };
/** One step under this run's claim of the open upgrade. */
function step(
  root: string,
  input: Step,
  use: (
    c: Controller,
    s: State,
    o: Observation,
    u: NonNullable<State["upgrading"]>,
  ) => Promise<UpgradeRecord>,
) {
  return locked(root, async (s) => {
    const u = s.upgrading;
    requireApply(
      owns(s, input.run, input.generation) && s.attempt && u?.run === input.run,
      "stale claim",
    );
    return await use(await current(root, s.scope), s, s.attempt, u);
  });
}
/** The member as serve's own calls take it, at the build the journal says. */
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

/** The new binary in the old one's place, after a backup. */
export function upgradeServe(root: string, input: Step, context: Context) {
  return step(root, input, async (c, s, o, u) => {
    requireApply(
      o.status === "progress" && o.phase === "ensure" &&
        u.direction === "forward",
      "unexpected phase",
    );
    try {
      if (!u.checked) {
        // A worker that is gone would fail the check after the switch: say so
        // before anything is changed.
        for (const w of o.workers) {
          await measureMachine(
            context,
            sshTarget.parse(s.workers?.[w.name]?.target),
          ).catch(() => {
            throw new Refusal(
              "worker " + w.name + " does not answer: repair it first",
            );
          });
        }
        const next = structuredClone(s);
        setBuild(next, u.to);
        await switchBuild(
          ...await member(c, next, o, context),
          await resolvedRelease(c.live, u.from),
          async () => {
            // Once the new build has run on the state, the backup from before
            // it is the one that counts.
            if (!u.started) {
              const b = await takeClusterBackup(c, s, context, {
                upgrade: true,
              });
              u.backup = b.backup!.id;
              requireApply(
                b.serve === "running",
                "the serve does not run: repair it first",
              );
            }
            u.switched = true;
            setBuild(s, u.to);
            o.resolvedVersion = runs(s);
            await save(root, s);
          },
        );
      }
      await save(root, s);
      return record(c, s, "serve");
    } catch (error) {
      stopped(o, error);
      // Past the point where nothing was changed: `upgradeBack` acts on it.
      if (u.switched) o.phase = "bootstrap";
      await save(root, s);
      return halted(c, s, "serve");
    }
  });
}

/**
 * After `bootstrap`, whatever it said. Forward: the smoke run on the new
 * serve; with pools it is placed on a worker, which still has the old build.
 */
export function upgradeCheck(root: string, input: Step, context: Context) {
  return step(root, input, async (c, s, o, u) => {
    if (o.status !== "progress") return halted(c, s, "check");
    requireApply(o.phase === "bootstrap", "unexpected phase");
    try {
      if (u.direction === "forward" && !u.checked) {
        if (c.plan.workerPools.length) {
          await place(c, s, o, 0, context);
          o.placements = unplaced(c);
        } else await smoke(c, s, o, context);
      }
      u.checked = true;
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
 * The old binary in place again, and the backup's state once the new build
 * was started. The serve is left stopped: `bootstrap` starts it. Does nothing
 * for an upgrade that changed nothing yet, or whose serve is past its check:
 * that one stays open.
 */
export function upgradeBack(root: string, input: Step, context: Context) {
  return step(root, input, async (c, s, o, u) => {
    if (u.direction === "forward") {
      if (
        o.status === "progress" || !u.switched || u.checked ||
        o.phase !== "bootstrap"
      ) return halted(c, s, "back");
      u.direction = "back";
      u.reason = o.reason;
    } else if (o.status !== "progress") return halted(c, s, "back");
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
    setBuild(s, u.from);
    o.resolvedVersion = runs(s);
    await save(root, s);
    try {
      const [at, r] = await member(c, s, o, context);
      const kept = await switchBack(at, r);
      if (u.started && !u.restored) {
        requireApply(u.backup, "no backup to go back to");
        await restoreMember(at, r, {
          path: backupFile(root, u.backup),
          secret: await vaultKey(c, context, false),
          run: input.run,
          unfinished: u.replaced,
          replacing: async () => {
            u.replaced = input.run;
            await save(root, s);
          },
        });
        u.restored = true;
        await save(root, s);
      } else if (!kept) await mendMember(at, r, { reinstall: true });
      if (u.replaced) {
        // The new build's state: nothing goes back to it.
        await acceptRestore(at, r, u.replaced);
        u.replaced = null;
      }
      await save(root, s);
      return record(c, s, "back", { reason: u.reason });
    } catch (error) {
      stopped(o, error);
      await save(root, s);
      return halted(c, s, "back");
    }
  });
}

const outage = (error: unknown) =>
  error instanceof Unavailable || error instanceof Waiting ||
  error instanceof Refusal && error.message.includes("still-draining");

/** One worker to the build the upgrade is on its way to. One workflow slot. */
export async function upgradeWorker(
  c: Controller,
  s: State,
  o: Observation,
  w: WorkerCheck,
  request: { image: string; network?: string },
  context: Context,
) {
  const u = s.upgrading!;
  const bring = async (version: string) => {
    const saved = s.workers?.[w.name];
    requireApply(saved?.target, "worker " + w.name + " not ready");
    if (runs(saved) !== version) {
      // Its running steps end first. The unit stays: `connect` starts it.
      await runWorker(
        c,
        context,
        "drain",
        workerSettings(c, s, w, sshTarget.parse(saved.target)),
      );
      setBuild(saved, version);
      await save(c.root, s);
    }
    return await applyWorker(c, s, w, request, context);
  };
  try {
    if (await bring(u.direction === "forward" ? u.to : u.from)) {
      w.status = "verified";
      w.reason = "verified";
    } else {
      w.status = o.status = "pending";
      o.reason = ("worker " + w.name + ": " + w.reason).slice(0, 160);
    }
    return;
  } catch (error) {
    w.reason = why(error);
    if (outage(error)) {
      w.status = o.status = "pending";
      o.reason = ("worker " + w.name + ": " + w.reason).slice(0, 160);
      return;
    }
  }
  w.status = "failed";
  const said = w.reason;
  if (u.direction === "back") {
    // The others go back all the same. Its journal says the old build, so a
    // repair installs that one.
    if (s.workers?.[w.name]) setBuild(s.workers[w.name], u.from);
    u.left.push(w.name);
    return;
  }
  const back = await bring(u.from).catch(() => false);
  w.reason = said.slice(0, 160);
  const prefix = "worker " + w.name;
  o.status = "blocked";
  o.reason = (prefix +
    (back ? " runs the old build again: " : " is down on either build: ") +
    (said.startsWith(prefix) ? said.slice(prefix.length + 1) : said))
    .slice(0, 160);
}

/** The end of an upgrade's run: closed, or open for the same command. */
export function upgradeFinish(root: string, input: Step, context: Context) {
  return step(root, input, async (c, s, o, u) => {
    const { left } = u;
    const verified = o.status === "progress" && o.phase === "smoke" &&
      o.smoke === "verified" && o.placement === "verified";
    if (o.status === "progress" && !verified) {
      o.status = "blocked";
      o.reason = "upgrade stopped after " + o.phase;
    }
    const close = async (status: UpgradeRecord["status"], reason: string) => {
      if (status !== "unchanged") {
        // What it kept only takes room: the next upgrade writes over it.
        await member(c, s, o, context).then(([at, r]) => discardBuild(at, r))
          .catch(() => {});
      }
      const out = record(c, s, "finish", { status, reason });
      delete s.upgrading;
      // The report a stopped repair accepted was of the cluster before this.
      delete s.repairing;
      await save(root, s);
      return out;
    };
    if (u.direction === "forward") {
      if (verified) return await close("upgraded", "");
      if (!u.switched) return await close("unchanged", o.reason);
    } else {
      if (verified) return await close("rolled-back", u.reason);
      // `smoke` comes after every other worker was brought back.
      if (left.length && o.phase === "smoke") {
        return await close(
          "rolled-back",
          "not back: " + left.join(", ") +
            ", run cluster-inspect and cluster-repair; " + u.reason,
        );
      }
    }
    await save(root, s);
    return halted(c, s, "finish");
  });
}
