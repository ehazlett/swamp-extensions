/**
 * The narrow destroy: from a reviewed plan, remove the machines this cluster
 * owns (its serve's and its worker replicas', as the journal binds them),
 * revoke the worker tokens on the member and the member at the Hub, and keep
 * everything else: the state directory, the records, every vault key, and
 * whatever the provider's `deleteMachine` keeps. Nothing the journal does
 * not bind is touched: no shared network, no host a provider only lends, no
 * other cluster, not the Hub.
 *
 * - `destroyPlan` reads only. Its fingerprint covers what it found and the
 *   cluster's scope.
 * - `destroy` takes a fingerprint and refuses one that is not the plan it
 *   recomputes (`stale destroy plan`), or while an apply holds the claim.
 *   It records the accepted plan in the journal.
 * - `destroyWorker` (one slot each, as the apply's worker steps: swamp's
 *   100 `runModel` calls in one method) revokes one worker's tokens and
 *   deletes its machine.
 * - `destroyFinish` revokes the member's unused join token, removes the
 *   member, has the provider take away the network paths it set for the
 *   workers and deletes the serve's machine. When every machine is gone the
 *   journal says `destroyed`, and an apply is refused from then on.
 *
 * A machine whose deletion the provider answers with an operation leaves
 * the destroy `pending`: a new plan and destroy go on from there. A plan of
 * a destroyed cluster has nothing to remove, and its destroy changes
 * nothing.
 */
import { z } from "npm:zod@4";
import {
  type Machine,
  type MachineIdentity,
  type OperationHandle,
  sshTarget,
} from "../../provider/contract/contract.ts";
import { readHub, writeHub } from "../serve/federation.ts";
import { federationHub, Unavailable } from "../serve/serve.ts";
import { id } from "../serve/state.ts";
import { type Context, diagnostic, provider } from "./provider.ts";
import { type Controller, current, joinKey } from "./setup.ts";
import {
  checksum,
  type DestroyPlan,
  destroyPlanRecord,
  type DestroyRecord,
  destroyRecord,
  load,
  locked,
  type PlannedMachine,
  readinessWaits,
  Refusal,
  requireApply,
  save,
  type State,
} from "./state.ts";
import { serveIdentity, workerIdentity } from "./validation.ts";
import {
  declarePaths,
  replica,
  runWorker,
  workerBinding,
  workerSettings,
} from "./workers.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a destroy keeps, always. */
export const KEPT = [
  "the cluster's state directory and journal",
  "the cluster's records",
  "every vault key (the member's TLS files, the shared member token, SSH keys)",
  "whatever the provider's deleteMachine keeps (a lent host, volumes)",
  "shared infrastructure (networks, other clusters, the Hub)",
];

/** The Hub, read and written as the cluster's mode says. */
function hub(c: Controller, context: Context) {
  const live = c.live && c.federation
    ? federationHub(context, {
      behavior: c.federation.behavior,
      vault: c.federation.vault,
      key: joinKey(c.member),
    })
    : undefined;
  const read = (op: "federation.member.get" | "federation.token.list") =>
    readHub(
      c.hub,
      c.hubName,
      op,
      c.member,
      AbortSignal.timeout(3000),
      live,
    );
  const write = (op: "federation.token.revoke" | "federation.member.remove") =>
    writeHub(
      c.hub,
      c.hubName,
      op,
      c.member,
      AbortSignal.timeout(3000),
      live,
    );
  return {
    async member() {
      const { member } = z.object({
        member: z.object({
          memberId: id,
          removedAt: z.string().nullable().optional(),
        }).nullable(),
      }).parse(await read("federation.member.get"));
      return member;
    },
    async reservations() {
      const { tokens } = z.object({
        tokens: z.array(z.object({ memberName: z.string() })),
      }).parse(await read("federation.token.list"));
      return tokens.filter((t) => t.memberName === c.member).length;
    },
    revokeJoin: () => write("federation.token.revoke"),
    removeMember: () => write("federation.member.remove"),
  };
}

/** Each logical machine the journal knows: the serve, then every worker. */
function known(c: Controller, s: State) {
  const out: {
    role: "serve" | "worker";
    worker: string | null;
    pool: string;
    ordinal: number;
    identity: MachineIdentity;
    providerId: string | null;
  }[] = [];
  for (const [worker, w] of Object.entries(s.workers ?? {})) {
    out.push({
      role: "worker",
      worker,
      pool: w.pool,
      ordinal: w.ordinal,
      identity: workerIdentity(c.plan, w.pool, w.ordinal),
      providerId: w.providerId,
    });
  }
  out.push({
    role: "serve",
    worker: null,
    pool: "serve",
    ordinal: 0,
    identity: serveIdentity(c.plan),
    providerId: s.providerId,
  });
  return out;
}

/** Whether the provider's machine is the one the journal binds. */
async function owned(
  c: Controller,
  s: State,
  k: ReturnType<typeof known>[number],
  m: Machine,
) {
  if (!k.providerId || m.providerId !== k.providerId) return false;
  if (k.role === "serve") return true;
  const saved = s.workers?.[k.worker!];
  if (!saved?.binding) return true;
  const b = await workerBinding(c, m.name, m).catch(() => null);
  return JSON.stringify(b) === JSON.stringify(saved.binding);
}

/** The worker settings for its `remove`, when its tokens can be revoked. */
function removeSettings(c: Controller, s: State, worker: string) {
  const saved = s.workers?.[worker];
  if (!saved?.target || !s.target || !s.listen || !c.workers) return null;
  try {
    replica(c, saved);
  } catch {
    return null;
  }
  return workerSettings(
    c,
    s,
    { name: worker, pool: saved.pool, ordinal: saved.ordinal },
    sshTarget.parse(saved.target),
  );
}

async function computePlan(
  c: Controller,
  s: State,
  context: Context,
): Promise<DestroyPlan> {
  const p = provider(context, c.target.behavior);
  const machines: PlannedMachine[] = [];
  let serveRunning = false;
  const seen = new Map<string, Machine>();
  for (const k of known(c, s)) {
    const m = await p.inspectMachine(k.identity);
    seen.set(k.worker ?? "", m);
    const mine = await owned(c, s, k, m);
    const action = m.state === "absent" ? "gone" : mine ? "delete" : "left";
    if (k.role === "serve") {
      serveRunning = action === "delete" && m.state === "running";
    }
    machines.push({
      role: k.role,
      worker: k.worker,
      pool: k.pool,
      ordinal: k.ordinal,
      vmName: m.name,
      providerId: m.providerId ?? null,
      state: m.state,
      action,
      revokeTokens: false,
      reason: action === "left"
        ? (k.providerId
          ? "the provider's machine is not the one this cluster binds"
          : "this cluster binds no machine here")
        : "",
    });
  }
  // A worker's tokens are revoked on the member, over SSH: its machine and
  // the member's both running.
  for (const m of machines) {
    if (m.role !== "worker" || m.action !== "delete") continue;
    m.revokeTokens = serveRunning && m.state === "running" &&
      removeSettings(c, s, m.worker!) !== null;
    if (!m.revokeTokens) {
      m.reason = serveRunning
        ? "worker not ready: its tokens go with the member"
        : "member not running: its tokens go with it";
    }
  }
  const h = hub(c, context);
  const member = await h.member();
  const listed = member !== null && !member.removedAt &&
    (s.memberId === null || member.memberId === s.memberId);
  const joinReservations = await h.reservations();
  const body = {
    simulated: !c.live,
    environment: c.plan.environment,
    cluster: c.plan.cluster,
    destroyed: s.destroyed === true,
    status: machines.some((m) => m.action === "delete") || listed ||
        joinReservations > 0 || s.networkPaths
      ? "planned" as const
      : "nothing" as const,
    machines,
    member: {
      name: c.member,
      memberId: s.memberId ?? (listed ? member!.memberId : null),
      action: listed ? "remove" as const : "none" as const,
      joinReservations,
    },
    kept: KEPT,
  };
  return destroyPlanRecord.parse({
    ...body,
    fingerprint: await checksum([c.scope, body]),
    plannedAt: new Date().toISOString(),
  });
}

/** Read only: what a destroy would remove, and its fingerprint. */
export async function destroyPlan(root: string, context: Context) {
  return await locked(root, async (s) => {
    const c = await current(root, s.scope);
    return await computePlan(c, s, context);
  });
}

function base(c: Controller, run: string, fingerprint: string | null) {
  return {
    simulated: !c.live,
    run,
    fingerprint,
    member: { memberId: null, result: "none" as const },
    machines: [],
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
}

/**
 * Accept a reviewed plan: refused while an apply holds the claim, when
 * another destroy is under way, or when the plan recomputed now has another
 * fingerprint. A refusal is a record, not a failed method.
 */
export async function destroy(
  root: string,
  input: { run: string; fingerprint: string },
  context: Context,
): Promise<DestroyRecord> {
  return await locked(root, async (s) => {
    const c = await current(root, s.scope);
    const refused = (reason: string): DestroyRecord =>
      destroyRecord.parse({
        ...base(c, input.run, input.fingerprint),
        status: "refused",
        phase: "destroy",
        reason,
        finishedAt: new Date().toISOString(),
      });
    if (s.owner) return refused("controller busy");
    if (s.destroying && s.destroying.run !== input.run) {
      return refused("another destroy is under way: " + s.destroying.run);
    }
    let plan: DestroyPlan;
    try {
      plan = await computePlan(c, s, context);
    } catch (error) {
      return refused(reasonOf(error));
    }
    if (plan.fingerprint !== input.fingerprint) {
      return refused("stale destroy plan");
    }
    const record = destroyRecord.parse({
      ...base(c, input.run, input.fingerprint),
      status: plan.status === "nothing" ? "nothing" : "progress",
      phase: "destroy",
      reason: plan.status === "nothing" ? "nothing to remove" : "",
      machines: plan.machines.map((m) => ({
        ...m,
        result: m.action === "delete"
          ? "planned"
          : m.action === "gone"
          ? "gone"
          : "left",
        tokens: m.revokeTokens ? "planned" : "skipped",
      })),
      member: {
        memberId: plan.member.memberId,
        result: plan.member.action === "remove" ? "planned" : "none",
      },
      finishedAt: plan.status === "nothing" ? new Date().toISOString() : null,
    });
    // Nothing to do changes nothing: not even the journal.
    if (plan.status === "nothing") return record;
    const { simulated: _, ...kept } = record;
    s.destroying = { ...kept, joinReservations: plan.member.joinReservations };
    await save(root, s);
    return record;
  });
}

function reasonOf(error: unknown) {
  if (error instanceof Refusal) return error.message.slice(0, 160);
  if (error instanceof Unavailable) return "Hub unavailable";
  return "invalid state or operation refused";
}

/** The journal's destroy, for `run`. */
function under(s: State, run: string) {
  requireApply(s.destroying && s.destroying.run === run, "no such destroy");
  return s.destroying;
}

const recordOf = (c: Controller, d: NonNullable<State["destroying"]>) => {
  const { joinReservations: _, ...rest } = d;
  return destroyRecord.parse({ simulated: !c.live, ...rest });
};

/**
 * Delete one machine and wait a little for it to go: `removed`, or
 * `pending` when the provider's operation is still running.
 */
async function deleteOne(
  c: Controller,
  context: Context,
  identity: MachineIdentity,
  /** Saves the provider's operation in the journal before its first poll. */
  keep: (op: OperationHandle) => Promise<void>,
): Promise<"removed" | "pending"> {
  const p = provider(context, c.target.behavior);
  let m = await p.deleteMachine(identity);
  if (m.state === "absent") return "removed";
  const op = m.operation;
  if (op && op.kind === "delete") {
    await keep(op);
    for (const wait of readinessWaits(c.live).slice(0, 4)) {
      await sleep(wait);
      const o = await p.inspectOperation(op);
      if (o.status === "failed") {
        throw new Refusal(
          "provider delete failed: " + diagnostic(o.diagnostic ?? ""),
        );
      }
      if (o.status === "succeeded") break;
    }
    m = await p.inspectMachine(identity);
    if (m.state === "absent") return "removed";
  }
  return "pending";
}

/** One worker slot: revoke its tokens on the member, delete its machine. */
export async function destroyWorker(
  root: string,
  input: { run: string; slot: number },
  context: Context,
): Promise<DestroyRecord> {
  return await locked(root, async (s) => {
    const c = await current(root, s.scope);
    const d = under(s, input.run);
    d.phase = "worker";
    const workers = d.machines.filter((m) => m.role === "worker");
    const w = workers[input.slot];
    requireApply(w, "no worker in this slot");
    if (w.result !== "planned" && w.result !== "pending") {
      return recordOf(c, d);
    }
    try {
      if (w.tokens === "planned") {
        const settings = removeSettings(c, s, w.worker!);
        requireApply(settings, "worker " + w.worker + " is not ready");
        try {
          await runWorker(c, context, "remove", settings);
          w.tokens = "revoked";
        } catch (error) {
          w.tokens = "failed";
          throw error;
        }
        await save(root, s);
      }
      w.result = await deleteOne(
        c,
        context,
        workerIdentity(c.plan, w.pool, w.ordinal),
        async (op) => {
          const saved = s.workers?.[w.worker!];
          if (saved) {
            saved.operation = op;
            await save(root, s);
          }
        },
      );
      if (w.result === "removed" && s.workers?.[w.worker!]) {
        delete s.workers[w.worker!];
      }
      w.reason = w.result === "pending" ? "deletion still running" : "";
    } catch (error) {
      w.result = "failed";
      w.reason = reasonOf(error);
    }
    if (w.result === "failed") {
      d.status = "blocked";
      d.reason = ("worker " + w.worker + ": " + w.reason).slice(0, 160);
    }
    await save(root, s);
    return recordOf(c, d);
  });
}

/**
 * The member and the serve's machine, after the workers: revoke the
 * member's unused join token, remove the member, delete the machine. The
 * journal says `destroyed` once nothing the cluster owns is left.
 */
export async function destroyFinish(
  root: string,
  input: { run: string },
  context: Context,
): Promise<DestroyRecord> {
  return await locked(root, async (s) => {
    const c = await current(root, s.scope);
    const d = under(s, input.run);
    d.phase = "finish";
    const done = () => {
      d.finishedAt = new Date().toISOString();
      const record = recordOf(c, d);
      // A blocked or pending destroy goes on from a new plan.
      delete s.destroying;
      return record;
    };
    const workers = d.machines.filter((m) => m.role === "worker");
    const failed = workers.find((w) => w.result === "failed");
    if (d.status === "blocked" || failed) {
      d.status = "blocked";
      d.reason ||= "worker " + failed?.worker + ": " + failed?.reason;
      const record = done();
      await save(root, s);
      return record;
    }
    const h = hub(c, context);
    const serve = d.machines.find((m) => m.role === "serve")!;
    try {
      if (d.joinReservations > 0) await h.revokeJoin();
      if (d.member.result === "planned") {
        await h.removeMember();
        d.member.result = "removed";
        await save(root, s);
      }
      // Before the serve's machine: while that stands, a destroy that stops
      // here has something to go on with.
      await declarePaths(c, s, context, true);
      if (serve.result === "planned" || serve.result === "pending") {
        serve.result = await deleteOne(
          c,
          context,
          serveIdentity(c.plan),
          async (op) => {
            s.operation = op;
            await save(root, s);
          },
        );
        serve.reason = serve.result === "pending"
          ? "deletion still running"
          : "";
      }
    } catch (error) {
      const why = reasonOf(error);
      if (d.member.result === "planned") d.member.result = "failed";
      else if (serve.result === "planned") serve.result = "failed";
      d.status = "blocked";
      d.reason = why;
      const record = done();
      await save(root, s);
      return record;
    }
    const pending = d.machines.some((m) => m.result === "pending");
    d.status = pending ? "pending" : "destroyed";
    d.reason = pending ? "a machine's deletion is still running" : "";
    if (!pending) {
      s.destroyed = true;
      if (serve.result === "removed") {
        s.binding = null;
        s.providerId = null;
        s.operation = null;
        s.target = null;
      }
    }
    const record = done();
    await save(root, s);
    return record;
  });
}

/** Whether a journal says its cluster is destroyed: an apply is refused. */
export async function destroyedAt(root: string) {
  try {
    const s = await load(root);
    return s.destroyed === true || s.destroying !== undefined;
  } catch {
    return false;
  }
}
