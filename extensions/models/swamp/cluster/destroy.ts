/**
 * The destroy: from a reviewed plan, remove the machines this cluster owns
 * (its serve's and its workers', those that left the plan included, as the
 * journal binds them), revoke the worker tokens on the member and the member
 * at the Hub, and keep the rest: the state directory, the records, every
 * vault key, whatever the provider's `deleteMachine` keeps, and, unless the
 * person chose otherwise, the backups, with a last one taken first. Nothing
 * the journal does not bind is touched: no shared network, no host a provider
 * only lends, no other cluster.
 *
 * The Hub's own infrastructure is refused whatever the journal and the
 * provider say: the machine this runs on (machines.ts) and the Hub's own
 * member record. In the plan, and again right before each delete.
 *
 * - `destroyPlan` reads only. Its fingerprint covers what it found, what the
 *   person chose to keep and the cluster's scope.
 * - `destroy` takes a fingerprint and refuses one that is not a plan it
 *   recomputes (`stale destroy plan`), or while an apply holds the claim.
 *   The fingerprint alone says which choices were reviewed. It records the
 *   accepted plan in the journal, in place of one a killed run left there:
 *   that run's own steps are refused from then on.
 * - `destroyBackup` takes the final backup. Whichever step comes first does
 *   it when that one did not run: nothing is removed before it is stored.
 * - `destroyWorker` (one slot each, as the apply's worker steps: swamp's
 *   100 `runModel` calls in one method) revokes one worker's tokens and
 *   deletes its machine.
 * - `destroyFinish` revokes the member's unused join token, removes the
 *   member, has the provider take away the network paths it set for the
 *   workers, deletes the serve's machine and then the backups that are to go.
 *   When every machine is gone the journal says `destroyed`, and an apply is
 *   refused from then on.
 *
 * What is not over (a deletion at the provider, a worker that drains) leaves
 * the destroy `pending`: a new plan and destroy go on from there, as they do
 * after a failure. A plan of a destroyed cluster has nothing to remove, and
 * its destroy changes nothing.
 */
import { z } from "npm:zod@4";
import {
  type Machine,
  type MachineIdentity,
  type SshTarget,
  sshTarget,
} from "../../provider/contract/contract.ts";
import { readHub, writeHub } from "../serve/federation.ts";
import { federationHub, memberUp, Unavailable } from "../serve/serve.ts";
import { id } from "../serve/state.ts";
import {
  backupFiles,
  backupKey,
  deleteBackup,
  reasonOf as backupReason,
  takeClusterBackup,
} from "./backup.ts";
import { attempt, bindingOf, runtime } from "./controller.ts";
import {
  deleteOne,
  type Doomed,
  HUB_MACHINE,
  hubMachine,
  lookAt,
  mayDelete,
} from "./machines.ts";
import { type Context, provider, say } from "./provider.ts";
import { dropAddress } from "./public.ts";
import { type Controller, current, joinKey } from "./setup.ts";
import {
  checksum,
  type DestroyPlan,
  destroyPlanRecord,
  type DestroyRecord,
  destroyRecord,
  locked,
  type PlannedMachine,
  Refusal,
  requireApply,
  type Retention,
  save,
  type State,
} from "./state.ts";
import { serveIdentity, workerIdentity, workerName } from "./validation.ts";
import {
  bindWorker,
  declarePaths,
  dropTrust,
  finishCreate,
  leaverSettings,
  pathsOf,
  replicas,
  runWorker,
  workerBinding,
} from "./workers.ts";

/** The most workers one destroy takes out: what one plan can look at. */
export const MAX_DESTROYED = 11;
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
const HUB_MEMBER = "refused: this is the Hub's own member";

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
          role: z.string().optional(),
          removedAt: z.string().nullable().optional(),
        }).nullable(),
      }).parse(await read("federation.member.get"));
      return member;
    },
    /** The Hub itself is a member of its own list: it is never removed. */
    own: (member: { role?: string } | null) =>
      c.member === c.hubName || !!member?.role && member.role !== "member",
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

/** One logical machine the journal knows. */
interface Known {
  role: "serve" | "worker";
  worker: string | null;
  pool: string;
  ordinal: number;
  inPlan: boolean;
  identity: MachineIdentity;
  providerId: string | null;
  target: SshTarget | null;
  /** Its create is in the journal, and what it makes is not bound yet. */
  making: State["operation"];
}
function workerOf(c: Controller, s: State, worker: string): Known {
  const w = s.workers![worker];
  return {
    role: "worker",
    worker,
    pool: w.pool,
    ordinal: w.ordinal,
    inPlan: replicas(c).some((r) => r.name === worker),
    identity: workerIdentity(c.plan, w.pool, w.ordinal),
    providerId: w.providerId,
    target: w.target ? sshTarget.parse(w.target) : null,
    making: !w.binding && w.operation?.kind === "ensure" ? w.operation : null,
  };
}
const serveOf = (c: Controller, s: State): Known => ({
  role: "serve",
  worker: null,
  pool: "serve",
  ordinal: 0,
  inPlan: true,
  identity: serveIdentity(c.plan),
  providerId: s.providerId,
  target: s.target ? sshTarget.parse(s.target) : null,
  making: !s.binding && s.operation?.kind === "ensure" ? s.operation : null,
});

/** Whether the provider's machine is the one the journal binds. */
async function owned(c: Controller, s: State, k: Known, m: Machine) {
  if (!k.providerId) return false;
  // Its provider has it for this cluster and cannot reach it now.
  if (!m.providerId) return m.state !== "absent";
  if (m.providerId !== k.providerId) return false;
  if (k.role === "serve") return true;
  const saved = s.workers?.[k.worker!];
  if (!saved?.binding) return true;
  return same(
    await workerBinding(c, m.name, m).catch(() => null),
    saved.binding,
  );
}

/** What a plan finds, whatever the person chooses to keep. */
async function look(c: Controller, s: State, context: Context) {
  const p = provider(context, c.target.behavior);
  const here = await hubMachine(c);
  const names = Object.keys(s.workers ?? {});
  const all = [
    ...names.slice(0, MAX_DESTROYED).map((n) => workerOf(c, s, n)),
    serveOf(c, s),
  ];
  const refusals: string[] = [];
  const machines: PlannedMachine[] = [];
  let answers = false;
  for (const k of all) {
    const m = await p.inspectMachine(k.identity);
    const making = !!k.making && m.state !== "absent" &&
      (!!m.providerId || same(m.operation, k.making));
    const action = m.state === "absent"
      ? "gone"
      : making || await owned(c, s, k, m)
      ? "delete"
      : "left";
    let reason = "";
    if (action === "left") {
      reason = k.providerId
        ? "the provider's machine is not the one this cluster binds"
        : "this cluster binds no machine here";
    } else if (action === "delete") {
      const seen = await lookAt(here, context, m, k.target);
      if (seen.hub) {
        reason = HUB_MACHINE;
        refusals.push("refused: " + m.name + ": " + HUB_MACHINE);
      } else if (making) {
        reason = "its create is still running: bound first, then deleted";
      } else if (m.operation?.kind === "delete") {
        reason = "its deletion is already running";
      } else if (!m.providerId) reason = "its provider cannot reach it";
      else if (m.state === "running" && !seen.answers) {
        reason = "it does not answer over SSH";
      }
      if (k.role === "serve") answers = seen.answers && !seen.hub;
    }
    machines.push({
      role: k.role,
      worker: k.worker,
      pool: k.pool,
      ordinal: k.ordinal,
      inPlan: k.inPlan,
      vmName: m.name,
      providerId: m.providerId ?? null,
      state: m.state,
      action,
      revokeTokens: false,
      reason,
    });
  }
  // A worker's tokens are revoked on the member, by its running serve.
  const up = answers && s.initialization === "ready" && s.binding && s.target
    ? await runtime(
      c,
      s,
      attempt(s, crypto.randomUUID(), "validate"),
      context,
      (actual) => (actual.owner?.run ?? null) === (s.owner?.run ?? null),
    ).then((r) => memberUp({ ...s.binding, target: r.config.target }, r))
      .catch(() => false)
    : false;
  const notRevoked: string[] = [];
  const add = (m: PlannedMachine, why: string) =>
    m.reason = (m.reason ? m.reason + "; " : "") + why;
  for (const m of machines) {
    if (m.role !== "worker") continue;
    const saved = s.workers![m.worker!];
    if (saved.retired) add(m, "its tokens are revoked already");
    else if (saved.target) {
      m.revokeTokens = up && leaverSettings(c, s, m.worker!) !== null;
      if (!m.revokeTokens) {
        add(m, "its tokens cannot be revoked");
        notRevoked.push("worker " + m.worker + ": its two tokens");
      }
    }
  }
  if (s.initialization === "ready" && !up && !s.destroyed) {
    notRevoked.push(
      "the member's access and admin tokens: its serve does not answer. " +
        "Whatever is listed here stays valid wherever the member's state " +
        "still is: a lent host, a backup",
    );
  }
  const h = hub(c, context);
  const member = await h.member();
  if (h.own(member)) refusals.push(HUB_MEMBER);
  const listed = member !== null && !member.removedAt &&
    (s.memberId === null || member.memberId === s.memberId);
  return {
    refusals,
    machines,
    waiting: names.slice(MAX_DESTROYED),
    answers,
    notRevoked,
    member: {
      name: c.member,
      memberId: s.memberId ?? (listed ? member!.memberId : null),
      action: listed ? "remove" as const : "none" as const,
      joinReservations: await h.reservations(),
    },
    files: await backupFiles(c.root),
  };
}
type Found = Awaited<ReturnType<typeof look>>;

/** The final backup the person chose: what a destroy does about it. */
export function lastBackup(
  s: Pick<
    State,
    | "initialization"
    | "memberId"
    | "finalBackup"
    | "restoring"
    | "upgrading"
    | "rotating"
  >,
  f: Pick<Found, "machines" | "files" | "answers" | "member">,
  wanted: boolean,
): { final: DestroyPlan["finalBackup"]; refusal?: string } {
  const none = (reason: string) => ({
    final: { action: "none" as const, id: null, reason },
  });
  if (!wanted) return none("not chosen: what is not in a backup is lost");
  const serve = f.machines.find((m) => m.role === "serve")!;
  if (s.initialization !== "ready" || !s.memberId) {
    return none("the member never ran: there is nothing to back up");
  }
  const taken = f.files.find((b) => b.id !== null && b.id === s.finalBackup);
  // While the member runs it goes on writing: only a last one is a final one.
  if (taken && !(f.answers && f.member.action === "remove")) {
    return {
      final: {
        action: "taken" as const,
        id: taken.id,
        reason: "by a destroy that stopped later",
      },
    };
  }
  if (serve.action !== "delete") {
    return none(
      serve.action === "gone"
        ? "the serve's machine is gone"
        : "the serve's machine is not this cluster's",
    );
  }
  const without = ": or plan without a final backup (finalBackup false)";
  return {
    final: { action: "take" as const, id: null, reason: "" },
    ...s.restoring
      ? { refusal: "a restore is open, finish it first" + without }
      : s.upgrading
      ? { refusal: "an upgrade is open, finish it or go back" + without }
      : s.rotating
      ? { refusal: "a rotation is open, finish it first" + without }
      : !f.answers
      ? { refusal: "no final backup: the member does not answer" + without }
      : {},
  };
}

/** The plan for one set of choices. */
async function planOf(
  c: Controller,
  s: State,
  f: Found,
  retention: Retention,
): Promise<DestroyPlan> {
  const { final, refusal } = lastBackup(s, f, retention.finalBackup);
  const backups = f.files.map((b) => ({
    ...b,
    action: retention.backups === "delete" &&
        !(final.action === "taken" && b.id === final.id)
      ? "delete" as const
      : "keep" as const,
  }));
  const goes = backups.some((b) => b.action === "delete");
  const stays = final.action !== "none" ||
    backups.some((b) => b.action === "keep");
  const known = s.providerId || s.operation || s.memberId ||
    Object.keys(s.workers ?? {}).length > 0;
  const body = {
    simulated: !c.live,
    environment: c.plan.environment,
    cluster: c.plan.cluster,
    destroyed: s.destroyed === true,
    status: f.machines.some((m) => m.action === "delete" || m.revokeTokens) ||
        f.member.action === "remove" || f.member.joinReservations > 0 ||
        s.networkPaths || s.public || goes || !s.destroyed && known
      ? "planned" as const
      : "nothing" as const,
    refusals: [...f.refusals, ...refusal ? [refusal] : []]
      .map((r) => r.slice(0, 160)),
    retention,
    machines: f.machines,
    waiting: f.waiting,
    member: f.member,
    finalBackup: final,
    backups,
    networkPaths: {
      action: s.networkPaths ? "remove" as const : "none" as const,
      from: s.networkPaths
        ? pathsOf(c, s).map(({ from }) => workerName(from.pool, from.ordinal))
        : [],
    },
    ...s.public ? { publicAddress: s.public.hostname ?? null } : {},
    notRevoked: f.notRevoked,
    kept: [
      "the cluster's state directory and journal: they say what it was",
      "the cluster's records: they say what was done",
      ...stays ? ["its backups: chosen, and the only copy of its data"] : [],
      "every vault key (the member's TLS files, the shared member token, SSH " +
      "keys): other clusters may use them" +
      (stays ? ", and " + backupKey(c).key + " opens the backups" : ""),
      "whatever the provider's deleteMachine keeps: volumes, and a lent host " +
      "with what runs on it, the member's serve and its own tokens too",
      "shared infrastructure (networks, other clusters, the Hub): not this " +
      "cluster's",
    ],
  };
  return destroyPlanRecord.parse({
    ...body,
    fingerprint: await checksum([c.scope, body]),
    plannedAt: new Date().toISOString(),
  });
}

/**
 * Read only: what a destroy would remove and keep, and its fingerprint.
 * Without a choice persistent data is kept: a final backup is taken and the
 * backups stay. A simulated member has no data to back up.
 */
export async function destroyPlan(
  root: string,
  context: Context,
  choice: Partial<Retention> = {},
) {
  return await locked(root, async (s) => {
    const c = await current(root, s.scope);
    return await planOf(c, s, await look(c, s, context), {
      finalBackup: choice.finalBackup ?? c.live,
      backups: choice.backups ?? "keep",
    });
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
 * Accept a reviewed plan: refused while an apply holds the claim, when the
 * plan says it would be, or when no choice of what to keep gives a plan with
 * this fingerprint now. A refusal is a record, not a failed method.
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
    say(context, "Checking that nothing changed since the plan");
    let plan: DestroyPlan | undefined;
    try {
      const found = await look(c, s, context);
      for (const finalBackup of [true, false]) {
        for (const backups of ["keep", "delete"] as const) {
          const p = await planOf(c, s, found, { finalBackup, backups });
          if (p.fingerprint === input.fingerprint) plan = p;
        }
      }
    } catch (error) {
      return refused(reasonOf(error));
    }
    if (!plan) return refused("stale destroy plan");
    if (plan.refusals.length) return refused(plan.refusals[0]);
    const nothing = plan.status === "nothing";
    const { finalBackup } = plan;
    const record = destroyRecord.parse({
      ...base(c, input.run, input.fingerprint),
      status: nothing ? "nothing" : "progress",
      phase: "destroy",
      reason: nothing ? "nothing to remove" : "",
      machines: plan.machines.map((m) => ({
        ...m,
        result: m.action === "delete" ? "planned" : m.action,
        tokens: m.revokeTokens ? "planned" : "skipped",
      })),
      member: {
        memberId: plan.member.memberId,
        result: plan.member.action === "remove" ? "planned" : "none",
      },
      finalBackup: {
        result: finalBackup.action === "take" ? "planned" : finalBackup.action,
        id: finalBackup.id,
        reason: finalBackup.reason,
      },
      backups: plan.backups.map(({ action, ...b }) => ({
        ...b,
        result: action === "delete" ? "planned" : "kept",
      })),
      networkPaths: plan.networkPaths.action === "remove" ? "planned" : "none",
      waiting: plan.waiting,
      notRevoked: plan.notRevoked,
      finishedAt: nothing ? new Date().toISOString() : null,
    });
    // Nothing to do changes nothing: not even the journal.
    if (nothing) return record;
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

type Destroying = NonNullable<State["destroying"]>;
/** The journal's destroy, for `run`. */
function under(s: State, run: string) {
  requireApply(s.destroying && s.destroying.run === run, "no such destroy");
  return s.destroying;
}

const recordOf = (c: Controller, d: Destroying) => {
  const { joinReservations: _, ...rest } = d;
  return destroyRecord.parse({ simulated: !c.live, ...rest });
};

/**
 * The final backup, when the plan has one and it is not taken yet. False when
 * there is none to be had: the destroy is blocked, and nothing is removed.
 */
async function backedUp(
  c: Controller,
  s: State,
  d: Destroying,
  context: Context,
) {
  const last = d.finalBackup;
  if (last.result === "planned") {
    say(context, "Taking a last backup: the serve stops for the copy");
    try {
      const { backup } = await takeClusterBackup(c, s, context, {
        keepAll: true,
      });
      d.finalBackup = { result: "taken", id: backup!.id, reason: "" };
      s.finalBackup = backup!.id;
    } catch (error) {
      last.result = "failed";
      last.reason = backupReason(error).slice(0, 160);
      d.status = "blocked";
      d.reason = ("final backup: " + last.reason).slice(0, 160);
    }
    await save(c.root, s);
  }
  return d.finalBackup.result !== "failed";
}

/** The first step of an accepted destroy. */
export async function destroyBackup(
  root: string,
  input: { run: string },
  context: Context,
): Promise<DestroyRecord> {
  return await locked(root, async (s) => {
    const c = await current(root, s.scope);
    const d = under(s, input.run);
    d.phase = "backup";
    await backedUp(c, s, d, context);
    return recordOf(c, d);
  });
}

/** One of the journal's machines, as `deleteOne` takes it. */
const doomed = (
  c: Controller,
  s: State,
  k: Known,
  hold: { operation: State["operation"] },
): Doomed => ({
  identity: k.identity,
  target: k.target,
  mine: (m) => owned(c, s, k, m),
  keep: async (op) => {
    hold.operation = op;
    await save(c.root, s);
  },
});

type Row = Destroying["machines"][number];
/**
 * A machine whose create the journal holds: wait a little for it and bind it.
 * False when it is not to be deleted now; `row` says why.
 */
async function settled(
  c: Controller,
  context: Context,
  k: Known,
  row: Row,
  hold: { operation: State["operation"] },
  bind: (m: Machine) => Promise<void>,
) {
  if (!k.making) return true;
  const p = provider(context, c.target.behavior);
  say(context, "Waiting for a machine that is still being made");
  const ended = await finishCreate(c, p, k.identity, k.making, bind);
  if (ended === "bound") return true;
  if (ended === "pending") {
    // It stays to be done, and nothing that comes after it is.
    row.reason = "its create is still running";
    return false;
  }
  row.result = "left";
  row.reason = "its create failed and the provider names no machine it made: " +
    "look there for one of this name";
  // Over: the next plan does not promise to delete what it cannot.
  hold.operation = null;
  return false;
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
    if (!await backedUp(c, s, d, context)) return recordOf(c, d);
    d.phase = "worker";
    const w = d.machines.filter((m) => m.role === "worker")[input.slot];
    requireApply(w, "no worker in this slot");
    const saved = s.workers?.[w.worker!];
    if (
      !saved || w.result === "failed" || w.result === "removed" ||
      w.result === "left" && w.tokens !== "planned"
    ) return recordOf(c, d);
    const p = provider(context, c.target.behavior);
    const name = w.worker!;
    try {
      say(context, "Checking that {name} may be deleted", { name });
      let k = workerOf(c, s, w.worker!);
      let there = false;
      if (w.result !== "left" && w.result !== "gone") {
        const bound = await settled(
          c,
          context,
          k,
          w,
          saved,
          (m) => bindWorker(c, s, saved, m),
        );
        if (!bound) {
          await save(root, s);
          return recordOf(c, d);
        }
        k = workerOf(c, s, w.worker!);
        // Before its tokens: nothing is asked of a machine that is not to go.
        there = (await mayDelete(c, context, p, doomed(c, s, k, saved)))
          .answers;
      }
      if (w.tokens === "planned") {
        const settings = leaverSettings(c, s, w.worker!);
        requireApply(settings, "worker " + w.worker + " is not ready");
        say(
          context,
          there
            ? "Letting {name} finish its steps, then revoking its tokens"
            : "Revoking the tokens of {name}, which does not answer",
          { name },
        );
        try {
          // A worker out of reach is not drained: its tokens end all the same.
          await runWorker(c, context, there ? "remove" : "revoke", settings);
        } catch (error) {
          if (
            error instanceof Refusal && /still-draining/.test(error.message)
          ) {
            w.reason = "still draining: its steps did not end in time";
            await save(root, s);
            return recordOf(c, d);
          }
          w.tokens = "failed";
          throw error;
        }
        w.tokens = "revoked";
        // The next plan does not ask for it again.
        saved.retired = true;
        await save(root, s);
      }
      w.reason = "";
      if (w.result === "left") w.reason = "not this cluster's machine";
      else {
        const gone = w.result === "gone";
        say(context, "Deleting the machine of {name}", { name });
        // One that is gone too, once bound: its provider forgets it.
        const result = gone && !k.providerId
          ? "removed"
          : await deleteOne(c, context, p, doomed(c, s, k, saved));
        if (result === "removed") delete s.workers![w.worker!];
        else w.reason = "deletion still running";
        if (!gone || result === "pending") w.result = result;
      }
    } catch (error) {
      w.result = "failed";
      w.reason = reasonOf(error);
      d.status = "blocked";
      d.reason = ("worker " + w.worker + ": " + w.reason).slice(0, 160);
    }
    await save(root, s);
    return recordOf(c, d);
  });
}

/**
 * The member and the serve's machine, after the workers: revoke the
 * member's unused join token, remove the member, delete the machine, then the
 * backups that are to go. The journal says `destroyed` once nothing the
 * cluster owns is left.
 */
export async function destroyFinish(
  root: string,
  input: { run: string },
  context: Context,
): Promise<DestroyRecord> {
  return await locked(root, async (s) => {
    const c = await current(root, s.scope);
    const d = under(s, input.run);
    const done = async (status: Destroying["status"], reason: string) => {
      d.status = status;
      d.reason = reason.slice(0, 160);
      d.finishedAt = new Date().toISOString();
      const record = recordOf(c, d);
      // A blocked or pending destroy goes on from a new plan.
      delete s.destroying;
      await save(root, s);
      return record;
    };
    const backed = await backedUp(c, s, d, context);
    d.phase = "finish";
    if (!backed || d.status === "blocked") {
      return await done("blocked", d.reason);
    }
    // A step that did not run, or did not get to the end of its worker.
    const open = d.machines.filter((m) =>
      m.role === "worker" &&
      (m.result === "planned" || m.tokens === "planned")
    );
    if (open.length || d.waiting.length) {
      const [first] = open;
      return await done(
        "pending",
        first?.reason
          ? "worker " + first.worker + ": " + first.reason
          : open.length + d.waiting.length + " workers are still to be removed",
      );
    }
    const h = hub(c, context);
    const serve = d.machines.find((m) => m.role === "serve")!;
    const p = provider(context, c.target.behavior);
    let failing: { result: string } = serve;
    try {
      const goes = serve.result === "planned";
      if (goes) {
        const bound = await settled(
          c,
          context,
          serveOf(c, s),
          serve,
          s,
          async (m) => {
            s.binding = await bindingOf(c, m);
            s.providerId = m.providerId!;
            await save(root, s);
          },
        );
        if (!bound && serve.result === "planned") {
          return await done("pending", "serve: " + serve.reason);
        }
      }
      const k = serveOf(c, s);
      // Before the member: nothing of a cluster is taken apart whose machine
      // may not go.
      if (serve.result === "planned") {
        await mayDelete(c, context, p, doomed(c, s, k, s));
      }
      failing = d.member;
      say(context, "Taking the serve out of the Hub");
      const member = await h.member();
      requireApply(!h.own(member), HUB_MEMBER);
      if (d.joinReservations > 0) await h.revokeJoin();
      if (d.member.result === "planned") {
        // Removed since the plan, or another one under its name: not ours.
        if (
          member && !member.removedAt &&
          member.memberId === d.member.memberId
        ) await h.removeMember();
        d.member.result = "removed";
        await save(root, s);
      }
      failing = serve;
      // Before the serve's machine: while that stands, a destroy that stops
      // here has something to go on with.
      if (s.public) say(context, "Giving its public address back");
      await dropAddress(c, s, context);
      if (s.networkPaths) say(context, "Closing the workers' network paths");
      await declarePaths(c, s, context, { none: true });
      if (d.networkPaths === "planned") d.networkPaths = "removed";
      if (
        serve.result === "planned" || serve.result === "gone" && k.providerId
      ) {
        say(context, "Deleting the serve's machine");
        const result = await deleteOne(c, context, p, doomed(c, s, k, s));
        if (serve.result === "planned" || result === "pending") {
          serve.result = result;
        }
        serve.reason = result === "pending" ? "deletion still running" : "";
      }
    } catch (error) {
      if (failing.result === "planned") failing.result = "failed";
      return await done("blocked", reasonOf(error));
    }
    if (d.machines.some((m) => m.result === "pending")) {
      return await done("pending", "a machine's deletion is still running");
    }
    s.destroyed = true;
    delete s.restoring;
    delete s.upgrading;
    delete s.rotating;
    if (s.trust) await dropTrust(c, context);
    delete s.trust;
    delete s.repairing;
    delete s.scaling;
    if (serve.result !== "left") {
      s.binding = null;
      s.providerId = null;
      s.operation = null;
      s.target = null;
    }
    await save(root, s);
    // Last: until everything else is gone they are what is left of its data.
    if (d.backups.some((b) => b.result === "planned")) {
      say(context, "Deleting its backups");
    }
    for (const b of d.backups) {
      if (b.result !== "planned") continue;
      try {
        await deleteBackup(root, b.file);
        b.result = "deleted";
      } catch {
        b.result = "failed";
      }
    }
    const kept = d.backups.filter((b) => b.result === "failed").length;
    return kept
      ? await done("blocked", kept + " backups could not be deleted")
      : await done("destroyed", "");
  });
}
