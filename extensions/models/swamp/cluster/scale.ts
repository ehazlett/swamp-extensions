/**
 * Scale: change the number, size or labels of a cluster's workers in place.
 * It is an apply with one more kind of step, under the same claim: the
 * workflow `cluster-scale` runs the controller's `scale` in place of `propose`
 * and its `change` steps in place of the `worker` ones.
 *
 * - A plan (`scalePlan`, reads only) lists every worker to keep, add, replace
 *   and remove, with a fingerprint. A scale takes that fingerprint and refuses
 *   one that is not the plan it computes again (`stale plan`).
 * - The changes go one at a time, each step a method execution of its own
 *   (swamp's 100 `runModel` calls in one method): the kept workers are
 *   verified as an apply verifies them, the new ones are made, then each
 *   replaced one is taken out and made again, then the ones that leave are
 *   taken out. So a pool of more than one worker always has one that serves.
 * - Taking a worker out: drain it, revoke its tokens on the member (the worker
 *   package's `remove`), delete its machine, take its network path away. The
 *   journal says how far that is before each next part. A worker that is still
 *   draining, and a machine that is still being deleted, leave the scale
 *   `pending`.
 * - Only a machine the journal binds is deleted. One whose create the journal
 *   holds is bound first.
 * - The same command goes on with a scale that stopped: the journal keeps the
 *   plan it accepted, and what is found then has to be that plan, half done.
 */
import type {
  Machine,
  MachineIdentity,
} from "../../provider/contract/contract.ts";
import { Unavailable, Waiting } from "../serve/serve.ts";
import { deleteOne } from "./destroy.ts";
import { type Context, type Provider, provider } from "./provider.ts";
import type { Controller } from "./setup.ts";
import {
  checksum,
  type Observation,
  readinessWaits,
  Refusal,
  requireApply,
  save,
  type ScaleChange,
  type ScalePlan,
  scalePlanRecord,
  type ScaleStep,
  type State,
  type WorkerMachine,
} from "./state.ts";
import { workerIdentity } from "./validation.ts";
import {
  declarePaths,
  isBound,
  leavers,
  leaverSettings,
  observeWorker,
  replica,
  replicas,
  reshaped,
  runWorker,
  tooSmall,
  workerBinding,
} from "./workers.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
/** The most workers one scale takes out for good: each is one `change` step. */
export const MAX_LEAVING = 8;
/** What a machine that is not deleted is called in a plan and a record. */
const FOREIGN = "the provider's machine is not the one this cluster binds";
const UNCONFIRMED = "this cluster binds no machine here: it is left alone";

/** The worker's machine as the provider has it, held to the journal. */
async function classify(
  c: Controller,
  saved: WorkerMachine | undefined,
  m: Machine,
  vmName: string,
): Promise<ScaleChange["machine"]> {
  requireApply(m.name === vmName, "unverified machine");
  if (saved?.binding) {
    if (m.state === "absent") return "gone";
    if (!m.providerId) return "unreachable";
    if (!await isBound(c, saved, m, vmName)) return "foreign";
    return m.state === "running" ? "running" : "stopped";
  }
  if (m.state === "absent") return "none";
  // Its create is in the journal: what it makes is this cluster's.
  return saved?.operation?.kind === "ensure" &&
      (m.providerId || same(m.operation, saved.operation))
    ? "making"
    : "foreign";
}

const made = (w: WorkerMachine | undefined) =>
  w?.binding ? { size: w.size ?? null, labels: w.labels ?? null } : null;

/** One worker the plan wants: what a scale does with it, and why. */
export async function wantedWorker(
  c: Controller,
  s: State,
  p: Provider,
  w: ReturnType<typeof replicas>[number],
): Promise<ScaleChange> {
  const { pool } = replica(c, w);
  const { cpus, memoryMb, diskGb, labels } = pool;
  const size = { cpus, memoryMb, diskGb };
  const saved = s.workers?.[w.name];
  const m = await p.inspectMachine(w.identity);
  const machine = await classify(c, saved, m, w.vmName);
  const change = (
    action: ScaleChange["action"],
    reason = "",
    at = machine,
  ): ScaleChange => ({
    name: w.name,
    pool: w.pool,
    ordinal: w.ordinal,
    vmName: w.vmName,
    action,
    machine: at,
    providerId: m.providerId ?? null,
    from: made(saved),
    to: { size, labels },
    reason,
  });
  if (!saved?.binding) {
    // As an apply: one the provider has for this worker already is taken on.
    const action = await observeWorker(c, saved, m, w.vmName);
    requireApply(
      action !== "reuse" || !tooSmall(m, size),
      "machine below the requested size: " + w.name,
    );
    return change(
      "add",
      action === "create" ? "" : "its machine is there or on its way",
      action === "create" ? "none" : "making",
    );
  }
  requireApply(machine !== "foreign", "machine binding changed");
  if (saved.retired) return change("replace", "a scale began to take it out");
  const what = reshaped(saved, size, labels) ??
    // A journal that does not say what it was made with.
    (tooSmall(m, size) ? "size" : null);
  if (what) return change("replace", what + " changed");
  if (machine === "gone") return change("replace", "its machine is gone");
  await observeWorker(c, saved, m, w.vmName);
  return change("keep");
}

/** One worker the plan no longer has. */
async function leaving(
  c: Controller,
  p: Provider,
  { name, saved }: ReturnType<typeof leavers>[number],
): Promise<ScaleChange> {
  const m = await p.inspectMachine(
    workerIdentity(c.plan, saved.pool, saved.ordinal),
  );
  const machine = await classify(c, saved, m, m.name);
  return {
    name,
    pool: saved.pool,
    ordinal: saved.ordinal,
    vmName: m.name,
    action: "remove",
    machine,
    providerId: m.providerId ?? null,
    from: made(saved),
    to: null,
    reason: machine === "foreign"
      ? saved.binding ? FOREIGN : UNCONFIRMED
      : machine === "unreachable"
      ? "the provider cannot reach its machine: nothing drains it"
      : machine === "stopped"
      ? "its machine does not run: nothing to drain"
      : "",
  };
}

/** Every pool the plan has or the journal still has workers of. */
export function poolsOf(c: Controller, s: State, changes: ScaleChange[]) {
  const serves = (w: ScaleChange) =>
    w.machine === "running" && !s.workers?.[w.name]?.retired;
  const pools: ScalePlan["pools"] = c.plan.workerPools.map((pool) => {
    const all = changes.filter((w) => w.pool === pool.name);
    const replaced = all.filter((w) => w.action === "replace");
    const now = all.filter(serves);
    const none = replaced.length > 0 && now.length === 0;
    const only = pool.replicas === 1 && replaced.length === 1 &&
      now.length === 1 && now[0] === replaced[0];
    return {
      pool: pool.name,
      replicas: pool.replicas,
      gap: none || only,
      reason: only
        ? "without a worker while its only one is replaced"
        : none
        ? "none of its workers runs now"
        : "",
    };
  });
  const planned = new Set(pools.map((p) => p.pool));
  for (const pool of new Set(changes.map((w) => w.pool))) {
    if (planned.has(pool)) continue;
    pools.push({
      pool,
      replicas: 0,
      gap: true,
      reason: "the pool goes: a step that asks for it finds no worker",
    });
  }
  return pools;
}

/** What a scale would do now. Reads only. `serve`: the serve's own digest. */
export async function computeScale(
  c: Controller,
  s: State,
  context: Context,
  serve: string,
): Promise<ScalePlan> {
  const p = provider(context, c.target.behavior);
  const changes: ScaleChange[] = [];
  const all = leavers(c, s);
  const about = async (name: string, of: () => Promise<ScaleChange>) => {
    try {
      changes.push(await of());
    } catch (error) {
      // Which of the cluster's workers it is.
      if (!(error instanceof Refusal)) throw error;
      throw new Refusal("worker " + name + ": " + error.message);
    }
  };
  for (const w of replicas(c)) {
    await about(w.name, () => wantedWorker(c, s, p, w));
  }
  for (const w of all.slice(0, MAX_LEAVING)) {
    await about(w.name, () => leaving(c, p, w));
  }
  const waiting = all.slice(MAX_LEAVING).map((w) => w.name);
  return scalePlanRecord.parse({
    simulated: !c.live,
    environment: c.plan.environment,
    cluster: c.plan.cluster,
    status: changes.some((w) => w.action !== "keep") ? "planned" : "nothing",
    changes,
    pools: poolsOf(c, s, changes),
    waiting,
    fingerprint: await checksum([
      "scale",
      c.scope,
      serve,
      changes,
      waiting,
      // A worker half taken out is another plan than a whole one.
      changes.map((w) => s.workers?.[w.name]?.retired === true),
    ]),
    plannedAt: new Date().toISOString(),
  });
}

/**
 * Whether what is found now is the accepted plan, half done or done: nothing
 * in it but that plan's changes, on that plan's machines.
 */
export function continues(
  accepted: ScaleChange[],
  now: ScaleChange[],
  retired: (name: string) => boolean,
) {
  const before = new Map(accepted.map((w) => [w.name, w]));
  // Taken out as far as its tokens, its machine may be gone since. Until
  // then it is the one the plan saw, as the plan saw it.
  const still = (a: ScaleChange, w: ScaleChange) =>
    a.machine === "making" ||
    a.providerId === w.providerId && a.machine === w.machine ||
    retired(w.name) &&
      (w.providerId === null || a.providerId === null ||
        a.providerId === w.providerId);
  return now.every((w) => {
    const a = before.get(w.name);
    if (!a) return false;
    switch (w.action) {
      case "keep":
        return a.action === "keep"
          ? a.providerId === w.providerId
          : a.action !== "remove";
      case "add":
        return a.action === "add" || a.action === "replace";
      default:
        return a.action === w.action && still(a, w);
    }
  }) &&
    accepted.every((a) =>
      a.action === "remove" || now.some((w) => w.name === a.name)
    );
}

/**
 * Accept a plan: the one the fingerprint names, or the one accepted before
 * under that fingerprint, as far as it came. Sets the observation's workers,
 * pools and changes.
 */
export async function acceptScale(
  c: Controller,
  s: State,
  o: Observation,
  fingerprint: string | undefined,
  context: Context,
  serve: string,
) {
  requireApply(fingerprint, "a scale needs its plan's fingerprint");
  const plan = await computeScale(c, s, context, serve);
  const last = s.scaling;
  const resumed = last?.fingerprint === fingerprint && last.scope === c.scope;
  requireApply(
    plan.fingerprint === fingerprint ||
      resumed &&
        continues(
          last.changes,
          plan.changes,
          (n) => s.workers?.[n]?.retired === true,
        ),
    "stale plan",
  );
  // The same plan accepted again keeps what it was accepted with.
  if (!resumed) {
    s.scaling = { fingerprint, scope: c.scope, changes: plan.changes };
  }
  const { changes, pools, waiting } = plan;
  beginScale(s, o, { fingerprint, resumed, serve, changes, pools, waiting });
}

/** The changes to make, and the workers to verify, in the observation. */
export function beginScale(
  s: State,
  o: Observation,
  { fingerprint, resumed, serve, changes, pools, waiting }:
    & { fingerprint: string; resumed: boolean; serve: string }
    & Pick<ScalePlan, "changes" | "pools" | "waiting">,
) {
  o.fingerprint = fingerprint;
  const steps = changes.reduce(
    (n, w) => n + (w.action === "replace" ? 2 : 1),
    0,
  );
  o.scale = {
    fingerprint,
    resumed,
    serve,
    steps,
    pools,
    waiting,
    changes: changes.map((w) => {
      const out = w.action === "replace" || w.action === "remove";
      return {
        ...w,
        out: out ? "planned" as const : "none" as const,
        tokens: !out
          ? "none" as const
          : s.workers?.[w.name]?.retired
          ? "revoked" as const
          : s.workers?.[w.name]?.target
          ? "planned" as const
          : "none" as const,
        drained: false,
      };
    }),
  };
  o.workers = changes.filter((w) => w.action !== "remove").map((w) => ({
    name: w.name,
    pool: w.pool,
    ordinal: w.ordinal,
    vmName: w.vmName,
    action: w.action === "keep"
      ? "reuse" as const
      : w.machine === "making"
      ? "resume" as const
      : "create" as const,
    providerId: w.action === "replace" ? null : w.providerId,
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
}

/** Workers of a scale that are still to be taken out for good. */
export const stillLeaving = (o: Observation) =>
  (o.scale?.changes ?? []).filter((w) =>
    w.action === "remove" && w.out !== "done" && w.out !== "left"
  );

/** Whether the worker answers and is ready to take steps. */
async function healthy(c: Controller, s: State, name: string, ctx: Context) {
  const settings = leaverSettings(c, s, name);
  if (!settings) return false;
  try {
    const h = await runWorker(c, ctx, "health", settings);
    return h.summary.healthy === true;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return false;
  }
}

type Next = { bring: number } | { out: ScaleStep } | null;
/**
 * What the next `change` step does: make or verify one worker, or take one
 * out. A worker of a pool of more than one is taken out only while another
 * of the pool serves.
 */
export async function nextChange(
  c: Controller,
  s: State,
  o: Observation,
  context: Context,
): Promise<Next> {
  const { changes } = o.scale!;
  const at = (w: ScaleStep) => o.workers.findIndex((x) => x.name === w.name);
  const verified = (w: ScaleStep) => o.workers[at(w)]?.status === "verified";
  for (const action of ["keep", "add"]) {
    const w = changes.find((w) => w.action === action && !verified(w));
    if (w) return { bring: at(w) };
  }
  const replaced = changes.filter((w) =>
    w.action === "replace" && !verified(w)
  );
  const out = replaced.find((w) => w.out === "done");
  if (out) return { bring: at(out) };
  const serves = (w: ScaleStep) =>
    w.machine === "running" && !s.workers?.[w.name]?.retired;
  // First those that serve nothing any more.
  const first = replaced.find((w) => !serves(w)) ?? replaced[0];
  if (first) {
    const others = changes.filter((w) =>
      w.pool === first.pool && w !== first && w.action !== "remove"
    );
    if (serves(first) && others.length && !others.some(verified)) {
      // Every one of the pool is to be replaced, and none is yet. The first
      // goes while another serves; one that does not goes before it.
      if (!await healthy(c, s, others[0].name, context)) {
        return { out: others[0] };
      }
    }
    return { out: first };
  }
  const leaver = stillLeaving(o)[0];
  return leaver ? { out: leaver } : null;
}

/** Wait a little for a create the journal holds, and bind what it made. */
async function finishCreate(
  c: Controller,
  s: State,
  saved: WorkerMachine,
  identity: MachineIdentity,
  p: Provider,
): Promise<"bound" | "pending" | "failed"> {
  for (const wait of readinessWaits(c.live).slice(0, 4)) {
    await sleep(wait);
    const step = await p.inspectOperation(saved.operation!);
    if (step.status === "failed") return "failed";
    if (step.status === "succeeded") break;
  }
  const m = await p.inspectMachine(identity);
  if (!m.providerId) return "pending";
  saved.binding = await workerBinding(c, m.name, m);
  saved.providerId = m.providerId;
  await save(c.root, s);
  return "bound";
}

/**
 * Take one worker out: drained and its tokens revoked, then its machine
 * deleted, then its network path and its place in the journal gone. Returns
 * false when a part of it is not over (`w.reason` says which): the same
 * command goes on from there.
 */
export async function takeOut(
  c: Controller,
  s: State,
  w: ScaleStep,
  context: Context,
): Promise<boolean> {
  const saved = s.workers?.[w.name];
  if (!saved) {
    w.out = "done";
    return true;
  }
  w.out = "pending";
  w.reason = "";
  await save(c.root, s);
  const p = provider(context, c.target.behavior);
  const identity = workerIdentity(c.plan, saved.pool, saved.ordinal);
  const look = async () =>
    await classify(c, saved, await p.inspectMachine(identity), w.vmName);
  let machine = await look();
  if (machine === "making") {
    const ended = await finishCreate(c, s, saved, identity, p);
    if (ended === "pending") {
      w.reason = "machine creation pending";
      return false;
    }
    machine = ended === "bound" ? await look() : "foreign";
  }
  if (machine === "foreign" && !saved.binding) {
    // Nothing says it is this cluster's. An apply that has it again would.
    w.out = "left";
    w.reason = UNCONFIRMED;
    return true;
  }
  if (!saved.retired) {
    // The person reviewed a drain. Steps on a machine out of reach are not
    // given up without another look at the plan.
    requireApply(
      machine === "running" || w.machine !== "running",
      "its machine is " + machine + " since the plan: plan again",
    );
    const settings = leaverSettings(c, s, w.name);
    requireApply(
      settings || !saved.target,
      c.workers ? "member not ready" : "the cluster has no workers setting",
    );
    if (settings) {
      try {
        await runWorker(
          c,
          context,
          machine === "running" ? "remove" : "revoke",
          settings,
        );
      } catch (error) {
        if (
          error instanceof Refusal && /still-draining/.test(error.message)
        ) {
          w.reason = "still draining: its steps did not end in time";
          return false;
        }
        if (error instanceof Refusal) w.tokens = "failed";
        throw error;
      }
      w.tokens = "revoked";
      w.drained = machine === "running";
    }
    // Before its machine goes: what follows never asks for a drain again.
    saved.retired = true;
    await save(c.root, s);
  }
  if (machine === "foreign") w.reason = FOREIGN;
  else {
    const deleted = await deleteOne(c, context, identity, async (op) => {
      saved.operation = op;
      await save(c.root, s);
    });
    if (deleted === "pending") {
      w.reason = "machine deletion still running";
      return false;
    }
  }
  // One that is made again keeps its path: it is the same machine to the
  // provider's network.
  if (w.action === "remove") {
    await declarePaths(c, s, context, { without: w.name });
  }
  delete s.workers![w.name];
  w.out = machine === "foreign" ? "left" : "done";
  await save(c.root, s);
  return true;
}

/** An outage leaves a change pending; anything else is a failure. */
export const outage = (error: unknown) =>
  error instanceof Unavailable || error instanceof Waiting;
