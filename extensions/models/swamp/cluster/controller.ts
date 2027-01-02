import { z } from "npm:zod@4";
import {
  type Capabilities,
  type Machine,
  machineResources,
  sshTarget,
} from "../../provider/contract/contract.ts";
import {
  bootstrap,
  boundMember,
  federationHub,
  initializeSimulation,
  type Runtime,
  sshRemote,
  targetGuard,
  Unavailable,
  vaultSecrets,
  Waiting,
} from "../serve/serve.ts";
import {
  binding,
  buildVersion,
  hash,
  id,
  loginUserFits,
  release,
  settings,
} from "../serve/state.ts";
import { inventory } from "./hub.ts";
import { type Context, provider, say } from "./provider.ts";
import {
  archive,
  type Controller,
  current,
  joinKey,
  pins,
  releaseArchive,
  resolvedRelease,
  simulatedAt,
} from "./setup.ts";
import {
  acceptScale,
  computeScale,
  nextChange,
  outage,
  stillLeaving,
  takeOut,
} from "./scale.ts";
import { providerDown } from "./drift.ts";
import {
  acceptRepair,
  mend,
  patientBootstrap,
  repairWorker,
  review,
  TRIES,
  unrepaired,
} from "./repair.ts";
import { executeSmoke } from "./smoke.ts";
import {
  applyWorker,
  declarePaths,
  leavers,
  measureMachine,
  observeWorker,
  placedOn,
  replica,
  replicas,
  reshaped,
  runWorker,
  startWorkers,
  tooSmall,
  workerBinding,
  workerRequest,
  workerSettings,
} from "./workers.ts";
import { upgradeWorker } from "./upgrade.ts";
import { placeable, rotateWorker } from "./rotate.ts";
import { serveIdentity } from "./validation.ts";
import {
  accessOf,
  checksum,
  empty,
  load,
  locked,
  type Observation,
  owns,
  privateBytes,
  readinessWaits,
  Refusal,
  requireApply,
  runs,
  save,
  type ScaleStep,
  setBuild,
  type State,
} from "./state.ts";
export type { Context } from "./provider.ts";

const name = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
export const proposal = z.strictObject({
  /** False under the live setting. */
  simulated: z.boolean(),
  synthetic: z.boolean(),
  provider: name,
  vmName: name,
  /** The build `stable` resolves to: a new cluster's, or an upgrade's. */
  resolvedVersion: buildVersion,
  /**
   * The cluster runs another build than that one. An apply leaves it there:
   * `cluster-upgrade` takes this plan's fingerprint.
   */
  upgrade: z.strictObject({ from: buildVersion, to: buildVersion }).nullable()
    .default(null),
  /** The build `stable` resolves to, with its digests: what gets installed. */
  release: z.strictObject({
    version: buildVersion,
    archiveSize: z.int().positive(),
    archive: hash,
    binarySize: z.int().positive(),
    binary: hash,
  }),
  serve: z.strictObject({
    execution: z.enum(["local", "remote-only"]),
    schedules: z.literal(true).optional(),
    activity: z.literal(true).optional(),
    cpus: z.int(),
    memoryMb: z.int(),
    diskGb: z.int(),
  }),
  action: z.enum(["create", "resume", "reuse"]),
  /** Every replica of every pool, and what applying it would do. */
  workers: z.array(z.strictObject({
    name,
    pool: name,
    ordinal: z.int().min(0),
    vmName: name,
    action: z.enum(["create", "resume", "reuse"]),
    /** The size the pool asks for. Plans of earlier versions have none. */
    size: machineResources.optional(),
  })).default([]),
  fingerprint: hash,
});
/** What every record of a run says of the cluster: the build it runs. */
export function publicPlan(c: Controller, s: State) {
  const { provider, vmName } = c.plan;
  return {
    provider,
    vmName,
    resolvedVersion: buildNow(c, s),
    simulated: !c.live,
    synthetic: !c.live,
  };
}
/** Something of the cluster is there, of the build its journal says. */
const made = (s: State) => !!s.binding || s.initialization !== "new";
/** The build a cluster runs, or is to be made with. */
const buildNow = (c: Controller, s: State) =>
  made(s) ? runs(s) : c.plan.resolvedVersion;
/**
 * The builds in a plan's fingerprint: another build is another plan. Nothing is
 * added for the first one, so the plans of clusters from before upgrades stay
 * what they were. What is not made yet has the plan's build, also before the
 * claim writes it down: the first apply takes the plan that was reviewed.
 */
export const buildFound = (c: Controller, s: State) => {
  const build = c.plan.resolvedVersion;
  const now = buildNow(c, s);
  return build === release.version && now === release.version
    ? []
    : [{ build, runs: now }];
};
/** The upgrade the plan asks for, or null. */
export const upgradeOf = (c: Controller, s: State) =>
  made(s) && runs(s) !== c.plan.resolvedVersion
    ? { from: runs(s), to: c.plan.resolvedVersion }
    : null;
/** The live setting: the Hub's own federation behavior. */
export function hubAccess(c: Controller, context: Context) {
  return c.live && c.federation
    ? federationHub(context, {
      behavior: c.federation.behavior,
      vault: c.federation.vault,
      key: joinKey(c.member),
    })
    : undefined;
}
const dimensions = ["cpus", "memoryMb", "diskGb"] as const;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// How long one provider answer about the machine stands in for the next
// ones inside one method. swamp allows 100 runModel calls in a method, a
// first bootstrap makes over 50 SSH calls, and one provider answer can cost
// several calls, so the machine cannot be read again before every command.
const MACHINE_VIEW_MS = 30000;
// Bounds of the two loops that call the provider.
const OPERATION_POLLS = 8;

/** What the request needs from the provider, checked against what it offers. */
export function offered(c: Controller, caps: Capabilities) {
  const { target, plan } = c;
  const image = target.image ??
    (caps.images.length === 1 ? caps.images[0] : undefined);
  requireApply(
    image !== undefined && caps.images.includes(image),
    "image not offered by the provider",
  );
  requireApply(
    target.network === undefined || caps.networks.includes(target.network),
    "network not offered by the provider",
  );
  const shapes = [plan.serve, ...plan.workerPools];
  for (const d of dimensions) {
    requireApply(
      shapes.every((shape) => shape[d] <= caps.limits[d]),
      "size not offered by the provider",
    );
  }
  // The operator's size class is the serve's. A pool's own class, when the
  // provider lists one of that name, has to hold the pool's size.
  const fits = (
    shape: { cpus: number; memoryMb: number; diskGb: number },
    className: string | undefined,
    required: boolean,
  ) => {
    if (className === undefined) return true;
    const found = caps.sizeClasses.find((k) => k.name === className);
    if (!found) return !required;
    return dimensions.every((d) => shape[d] <= found[d]);
  };
  requireApply(
    fits(plan.serve, target.sizeClass, true) &&
      plan.workerPools.every((pool) => fits(pool, pool.sizeClass, false)),
    "size class not offered by the provider",
  );
  const { cpus, memoryMb, diskGb } = plan.serve;
  return {
    machine: serveIdentity(plan),
    size: { cpus, memoryMb, diskGb },
    image,
    ...target.network === undefined ? {} : { network: target.network },
  };
}

// The provider's id is whatever the provider uses. Serve binds a UUID, so
// the machine ID is derived from the provider's id, and `providerId` keeps it.
function uuid(hex: string) {
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "8" + hex.slice(13, 16),
    "89ab"[parseInt(hex[16], 16) & 3] + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}
/** The binding of the machine a provider reports for this plan. */
export async function bindingOf(c: Controller, m: Machine) {
  requireApply(m.name === c.plan.vmName && m.providerId, "unverified machine");
  const providerBinding = await checksum([
    c.target.behavior,
    m.name,
    m.providerId,
  ]);
  return binding.parse({
    planDigest: c.plan.digest,
    providerBinding,
    machineId: uuid(await checksum(["machine", providerBinding])),
  });
}
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/** The serve's part of a plan: checked, and its digest. */
async function proposeServe(c: Controller, s: State, context: Context) {
  requireApply(
    s.initialization !== "creating",
    "incomplete serve initialization",
  );
  const p = provider(context, c.target.behavior);
  // Reads only. An unknown or uninstalled provider behavior stops here.
  const request = offered(c, await p.capabilities());
  const machine = await p.inspectMachine(request.machine);
  requireApply(machine.name === c.plan.vmName, "unverified machine");
  const making = machine.operation?.kind === "ensure";
  const action = machine.state === "absent"
    ? "create"
    : making
    ? "resume"
    : "reuse";
  const members = await inventory(c, hubAccess(c, context));
  requireApply(
    !s.binding || machine.state !== "absent",
    "machine binding changed: it is gone",
  );
  if (action !== "reuse" || s.initialization === "new") {
    requireApply(
      // A restore's member is there already: the backup's own.
      (!members.member || (s.restoring && members.member === s.memberId)) &&
        !members.reservations.length,
      "Hub name reserved",
    );
  }
  // A machine the provider calls failed and cannot identify is for an
  // operator, bound or not: nothing here may write to it.
  if (!machine.providerId) {
    requireApply(machine.state !== "failed", "machine failed");
  }
  if (s.binding) {
    requireApply(
      machine.providerId && machine.providerId === s.providerId &&
        same(await bindingOf(c, machine), s.binding),
      "machine binding changed",
    );
  }
  if (s.memberId && members.member) {
    requireApply(members.member === s.memberId, "member binding changed");
  }
  if (s.operation && making) {
    requireApply(
      same(machine.operation, s.operation),
      "provider operation changed",
    );
  }
  if (s.target && machine.ssh) {
    requireApply(same(machine.ssh, s.target), "SSH target changed");
  }
  const { state, providerId, operation, ssh } = machine;
  const found = [
    c.scope,
    { state, providerId, operation, ssh },
    members,
    s.binding,
    s.memberId,
    s.initialization,
    ...buildFound(c, s),
  ];
  return { p, request, action, found } as const;
}

export async function propose(c: Controller, s: State, context: Context) {
  const { p, request, action, found } = await proposeServe(c, s, context);
  // Every replica's machine, read only. A pool-less cluster reads none.
  const workers = [];
  const seen = [];
  for (const w of replicas(c)) {
    let m: Machine;
    let act: "create" | "resume" | "reuse";
    try {
      m = await p.inspectMachine(w.identity);
      act = await observeWorker(c, s.workers?.[w.name], m, w.vmName);
    } catch (error) {
      // Which of the cluster's machines it is.
      if (!(error instanceof Refusal)) throw error;
      throw new Refusal("worker " + w.name + ": " + error.message);
    }
    const { size } = workerRequest(c, request, w.identity);
    // An apply resizes no machine: say so here, not halfway through it. A
    // provider may give more than was asked for, so only less is refused.
    requireApply(
      act !== "reuse" || !tooSmall(m, size),
      "machine below the requested size: " + w.name,
    );
    // Nor does it change a worker's labels, or finish what a scale began.
    const saved = s.workers?.[w.name];
    const what = reshaped(saved, size, replica(c, w).pool.labels);
    requireApply(
      !what && !saved?.retired,
      "worker " + w.name +
        (what
          ? ": its " + what + " changed"
          : ": a scale began to replace it") +
        ", run cluster-scale",
    );
    workers.push({
      name: w.name,
      pool: w.pool,
      ordinal: w.ordinal,
      vmName: w.vmName,
      action: act,
      size,
    });
    seen.push({
      state: m.state,
      providerId: m.providerId,
      operation: m.operation,
      ssh: m.ssh,
    });
  }
  const fingerprint = await checksum([
    ...found,
    // The pools as staged: another size or label is another plan.
    ...workers.length ? [c.plan.workersDigest, seen, s.workers ?? {}] : [],
    // And so is a serve that is switched in place, with no worker to say so.
    ...!workers.length && (c.plan.serve.schedules || c.plan.serve.activity)
      ? [c.plan.workersDigest]
      : [],
  ]);
  return {
    request,
    proposal: proposal.parse({
      ...publicPlan(c, s),
      resolvedVersion: c.plan.resolvedVersion,
      upgrade: upgradeOf(c, s),
      release: await resolvedRelease(c.live, c.plan.resolvedVersion),
      serve: c.plan.serve,
      action,
      workers,
      fingerprint,
    }),
  };
}
export async function plan(root: string, context: Context) {
  return await locked(
    root,
    async (s) =>
      (await propose(await current(root, s.scope), s, context)).proposal,
  );
}
/** What a scale would do with every worker. Reads only. */
export async function scalePlan(root: string, context: Context) {
  return await locked(root, async (s) => {
    const c = await current(root, s.scope);
    const { found } = await proposeServe(c, s, context);
    return await computeScale(c, s, context, await checksum(found));
  });
}
const optionalText = z.string().max(64).nullable();
/** What `inspect` reports: the provider's and the workers' own view, now. */
export const inspection = z.strictObject({
  simulated: z.boolean(),
  vmName: name,
  execution: z.enum(["local", "remote-only"]),
  memberId: id.nullable(),
  listen: z.string().max(64).nullable(),
  serve: z.strictObject({
    state: z.string().max(16),
    providerId: z.string().max(128).nullable(),
    bound: z.boolean(),
  }),
  workers: z.array(z.strictObject({
    name,
    pool: name,
    ordinal: z.int().min(0),
    vmName: name,
    state: z.string().max(16),
    providerId: z.string().max(128).nullable(),
    bound: z.boolean(),
    /** The worker package's `health`, when its machine is ready. */
    healthy: z.boolean().nullable(),
    status: optionalText,
    tokenState: optionalText,
    tokenExpiresAt: optionalText,
    reason: z.string().max(160),
  })),
  /** Workers the journal has that the plan no longer has. Left alone. */
  extra: z.array(name),
});
/**
 * Read only: the serve's and every replica's machine as the provider sees
 * it, held to the journal's bindings, and each ready worker's `health`.
 */
export async function inspect(root: string, context: Context) {
  return await locked(root, async (s) => {
    const c = await current(root, s.scope);
    const p = provider(context, c.target.behavior);
    const m = await p.inspectMachine(serveIdentity(c.plan));
    const bound = !!s.binding && m.name === c.plan.vmName &&
      !!m.providerId &&
      same(await bindingOf(c, m).catch(() => null), s.binding);
    const workers = [];
    for (const w of replicas(c)) {
      const wm = await p.inspectMachine(w.identity);
      const saved = s.workers?.[w.name];
      const wBound = !!saved?.binding && !!wm.providerId &&
        same(
          await workerBinding(c, w.vmName, wm).catch(() => null),
          saved.binding,
        );
      const row = {
        name: w.name,
        pool: w.pool,
        ordinal: w.ordinal,
        vmName: w.vmName,
        state: wm.state,
        providerId: wm.providerId ?? null,
        bound: wBound,
        healthy: null as boolean | null,
        status: null as string | null,
        tokenState: null as string | null,
        tokenExpiresAt: null as string | null,
        reason: "",
      };
      if (wBound && saved?.target && s.target && s.listen && c.workers) {
        try {
          const h = await runWorker(
            c,
            context,
            "health",
            workerSettings(c, s, w, sshTarget.parse(saved.target)),
          );
          const t = (v: unknown) =>
            typeof v === "string" ? v.slice(0, 64) : null;
          row.healthy = h.summary.healthy === true;
          row.status = t(h.summary.status);
          row.tokenState = t(h.summary.tokenState);
          row.tokenExpiresAt = t(h.summary.tokenExpiresAt);
        } catch (error) {
          row.healthy = false;
          row.reason = reason(error);
        }
      } else row.reason = wBound ? "worker not ready" : "machine not bound";
      workers.push(row);
    }
    const planned = new Set(replicas(c).map((w) => w.name));
    return inspection.parse({
      simulated: !c.live,
      vmName: c.plan.vmName,
      execution: c.plan.serve.execution,
      memberId: s.memberId,
      listen: s.listen ?? null,
      serve: { state: m.state, providerId: m.providerId ?? null, bound },
      workers,
      extra: Object.keys(s.workers ?? {}).filter((n) => !planned.has(n)),
    });
  });
}
export function reason(error: unknown) {
  if (error instanceof Refusal) return error.message.slice(0, 160);
  if (error instanceof Unavailable) return "Hub unavailable";
  if (error instanceof Waiting) return "Hub check-in pending";
  return "invalid state or operation refused";
}

async function ensure(
  c: Controller,
  s: State,
  o: Observation,
  context: Context,
) {
  const p = provider(context, c.target.behavior);
  say(context, "Checking that nothing changed since the plan");
  // The plan again, under the claim. A scale's changes each look at their own
  // machine before they touch it: here the serve is enough.
  let request;
  if (s.upgrading || s.rotating) {
    // Its plan was held to before the claim. An open one goes on, or back,
    // with what is left of its workers.
    request = (await proposeServe(c, s, context)).request;
  } else if (o.scale) {
    const fresh = await proposeServe(c, s, context);
    requireApply(await checksum(fresh.found) === o.scale.serve, "stale plan");
    request = fresh.request;
  } else {
    const fresh = await propose(c, s, context);
    requireApply(o.fingerprint === fresh.proposal.fingerprint, "stale plan");
    request = fresh.request;
  }
  await current(c.root, c.scope, c.plan);
  requireApply(
    owns(await load(c.root), o.applyRunId, o.generation),
    "claim lost",
  );
  // An apply's workers: a scale, a repair, an upgrade and a rotation have
  // their own ways with them.
  const first = !o.scale && !o.repair && !s.upgrading && !s.rotating;
  let declared = false;
  const name = c.plan.vmName;
  say(context, "Asking the provider for the serve's machine {name}", { name });
  let machine = await p.ensureMachine(request);
  if (machine.operation && machine.operation.kind !== "ensure") {
    // The provider is busy with the machine for someone else's request.
    o.status = "pending";
    o.reason = "machine " + machine.operation.kind + " pending";
    return;
  }
  if (machine.operation) {
    requireApply(
      !s.operation || same(machine.operation, s.operation),
      "provider operation changed",
    );
    // Saved before the first poll: a lost reply must not lose the handle.
    s.operation = machine.operation;
    o.operationId = machine.operation.id;
    await save(c.root, s);
    if (first) declared = await startWorkers(c, s, o.workers, request, context);
    say(context, "Waiting for the provider to make {name}", { name });
    let done = false;
    for (let poll = 0; poll < OPERATION_POLLS && !done; poll++) {
      if (poll) await sleep(250);
      const step = await p.inspectOperation(machine.operation);
      requireApply(
        step.status !== "failed",
        "provider operation failed: " + (step.diagnostic ?? "no diagnostic"),
      );
      done = step.status === "succeeded";
    }
    if (!done) {
      o.status = "pending";
      o.reason = "machine creation pending";
      return;
    }
    machine = await p.inspectMachine(request.machine);
  }
  requireApply(machine.name === c.plan.vmName, "unverified machine");
  // SSH readiness: the provider says the machine runs and hands over its
  // target, the fleet reaches that target with a pinned key, and a command
  // runs there.
  const remote = sshRemote(context);
  say(context, "Waiting for {name} to start and answer over SSH", { name });
  for (const [attempt, wait] of readinessWaits(c.live).entries()) {
    if (attempt) {
      await sleep(wait);
      machine = await p.inspectMachine(request.machine);
    }
    // A provider that cannot reach the machine yet may not know its id.
    if (!machine.providerId) continue;
    const bound = await bindingOf(c, machine);
    requireApply(
      !s.binding || same(bound, s.binding),
      "machine binding changed",
    );
    if (!s.binding) {
      s.binding = bound;
      s.providerId = machine.providerId;
      await save(c.root, s);
    }
    o.providerId = machine.providerId;
    o.providerBinding = bound.providerBinding;
    o.machineId = bound.machineId;
    const { ssh, resources } = machine;
    if (machine.state !== "running" || !ssh) continue;
    requireApply(!s.target || same(ssh, s.target), "SSH target changed");
    // A provider may hand over a machine smaller than it was asked for.
    requireApply(
      resources && dimensions.every((d) => resources[d] >= request.size[d]),
      "machine below the requested size",
    );
    const ready = await remote.verify(ssh).then(
      () => remote.exec(ssh, ["true"], 10000),
    ).then(() => true, () => false);
    if (!ready) continue;
    s.target = ssh;
    if (c.plan.workerPools.length) {
      // Where workers reach the member's serve: the setting, or the first
      // address the provider reports that is not loopback.
      const listen = c.listen ??
        machine.addresses.find((a) =>
          z.ipv4().safeParse(a).success && !a.startsWith("127.") &&
          a !== "0.0.0.0"
        );
      requireApply(listen, "no member address for workers: set listen");
      requireApply(
        !s.listen || s.listen === listen || c.listen !== undefined,
        "member address changed",
      );
      s.listen = listen;
    }
    await save(c.root, s);
    o.guest = "verified";
    if (!declared) await declarePaths(c, s, context);
    return;
  }
  o.guest = "pending";
  o.status = "pending";
  o.reason = "SSH readiness pending";
}
export async function runtime(
  c: Controller,
  s: State,
  o: Observation,
  context: Context,
  /**
   * In place of the apply's claim: that the journal still says what the
   * caller, which holds its lock, goes by.
   */
  own?: (actual: State) => boolean,
  /** For public.ts alone: the serve on its way to or from its address. */
  { opening = false } = {},
): Promise<Runtime> {
  requireApply(
    opening || !s.public || !["sign-in", "closing"].includes(s.public.phase),
    "public address half done: run it again, or take it away",
  );
  const {
    root,
    member,
    hub: hubOrigin,
    hubName,
    workflowHash,
    behaviorHash,
    serviceRevision,
    layout,
  } = c;
  // The target the provider handed over when the machine became ready.
  requireApply(s.target && s.binding, "machine not ready");
  const target = sshTarget.parse(s.target);
  const live = hubAccess(c, context);
  // The member serves the pools of the plan. While a scale to no workers
  // still has some to drain it keeps what they need, the listener and the
  // placed smoke: a switch restarts the serve, under their running steps.
  const last = stillLeaving(o)[0]?.pool;
  const pool = c.plan.workerPools[0]?.name ??
    (c.placedWorkflowHash === undefined ? undefined : last);
  const join = { vault: c.federation?.vault ?? "", key: joinKey(member) };
  const config = {
    expected: binding.parse(s.binding),
    simulated: !c.live,
    target,
    layout,
    member,
    hub: hubOrigin,
    hubName,
    workflowHash,
    behaviorHash,
    serviceRevision,
    // Live: the pinned release, and the Hub's federation behavior with the
    // vault key it mints the join token into. The simulation: test pins.
    ...c.live
      ? { federation: { behavior: c.federation!.behavior, ...join } }
      : { synthetic: await pins() },
    // Not part of the member's identity either: an upgrade changes it.
    ...runs(s) === release.version
      ? {}
      : { build: await resolvedRelease(c.live, runs(s)) },
    // Worker pools: the listener for workers and the placed smoke on the
    // first pool; remote-only when the spec says so. serve switches them in
    // place: they are not part of the member's identity.
    ...pool !== undefined
      ? {
        listen: s.listen ?? undefined,
        smoke: { workflowHash: c.placedWorkflowHash, pool },
        ...c.plan.serve.execution === "remote-only"
          ? { remoteOnly: true as const }
          : {},
      }
      : {
        // Without a pool the member goes back to the local smoke. It knows the
        // placed one it may still have by its digest.
        ...c.placedWorkflowHash === undefined
          ? {}
          : { smoke: { workflowHash: c.placedWorkflowHash } },
        // An apply and a repair leave the workers of a pool that is gone
        // alone.
        ...(!o.scale || o.repair) && leavers(c, s).length
          ? { listen: s.listen ?? undefined }
          : {},
      },
    ...c.plan.serve.schedules ? { schedules: true as const } : {},
    ...c.plan.serve.activity ? { activity: true as const } : {},
    // Behind its public address, and what it may still have of an earlier one.
    ...accessOf(s.public) ? { public: accessOf(s.public) } : {},
    ...s.public?.had.length ? { publicBefore: s.public.had } : {},
  };
  // Checked before anything is written for this member, so a setting serve
  // would refuse stops the apply here and leaves initialization "new".
  requireApply(
    loginUserFits(target.user, layout),
    "serve login user " + JSON.stringify(target.user) +
      " is neither root nor the layout owner " +
      JSON.stringify(layout.owner) + ", and the layout has no sudo",
  );
  requireApply(settings.safeParse(config).success, "invalid serve settings");
  const checkOwner = async () => {
    const actual = await load(root);
    return (own ? own(actual) : owns(actual, o.applyRunId, o.generation) &&
      actual.attempt?.phase === o.phase) &&
      actual.binding?.providerBinding === config.expected.providerBinding;
  };
  // The provider's view of the machine, read at the first command of this
  // method and again once it is older than MACHINE_VIEW_MS. The claim and the
  // configuration are read again before every command.
  let seen: { at: number; view: unknown } | undefined;
  const view = async (fresh: Controller) => {
    if (seen && performance.now() - seen.at < MACHINE_VIEW_MS) return seen.view;
    const m = await provider(context, fresh.target.behavior).inspectMachine(
      serveIdentity(fresh.plan),
    );
    const owned = m.providerId && m.name === fresh.plan.vmName;
    seen = {
      at: performance.now(),
      view: owned
        ? {
          status: "owned",
          state: m.state,
          ...await bindingOf(fresh, m),
          ssh: m.ssh,
        }
        : { status: m.state },
    };
    return seen.view;
  };
  // The outer controller lock spans the whole method, including every guarded dispatch.
  const withVerifiedTarget = targetGuard(config, async (run) => {
    const fresh = await current(root, c.scope, c.plan);
    return await run({
      planDigest: fresh.plan.digest,
      target,
      inspect: () => view(fresh),
      current: checkOwner,
    });
  });
  // Serve reads every secret itself, at use, from the vaults these names
  // point to: the target's key, the five files and, live, the join token
  // the Hub's federation behavior minted into its vault. In the simulation
  // serve asks the Hub for the token itself. No value passes here.
  const secrets = vaultSecrets(context, c.sources);
  return {
    dir: root + "/serve",
    config,
    withVerifiedTarget,
    remote: sshRemote(context),
    sshKey: secrets.sshKey(target),
    // No Hub transport: serve asks the Hub itself. Live, through the Hub's
    // federation behavior, which returns no token.
    hubAccess: live,
    // A first live bootstrap copies the 100 MB release and waits for the
    // first check-in. Clusters that share a fleet take turns on it, and the
    // wait for a turn counts here too.
    deadlineMs: 600000,
    say: (what) => say(context, what),
    sources: {
      archive: c.live
        ? () => releaseArchive(root, runs(s))
        : () => Promise.resolve(archive()),
      behavior: () => privateBytes(root + "/behavior"),
      // The smoke the member must have: the placed one with pools.
      workflow: () =>
        privateBytes(
          root + (pool !== undefined ? "/placed-workflow" : "/workflow"),
        ),
      secret: secrets.secret,
      ...c.live ? { join: secrets.join(join) } : {},
    },
  };
}
export async function enroll(
  c: Controller,
  s: State,
  o: Observation,
  context: Context,
) {
  const r = await runtime(c, s, o, context);
  if (s.initialization === "new") {
    await r.withVerifiedTarget(r.config.expected, async () => {
      s.initialization = "creating";
      await save(c.root, s);
      await initializeSimulation(r.dir, r.config);
      s.initialization = "ready";
      await save(c.root, s);
    });
  }
  requireApply(s.initialization === "ready", "incomplete serve initialization");
  const u = s.upgrading;
  if (u?.direction === "forward" && !u.started) {
    // From here on the new build may have changed the state.
    u.started = true;
    await save(c.root, s);
  }
  const result = await bootstrap(
    { ...s.binding, target: r.config.target },
    r,
  );
  for (const key of ["guest", "serve", "visibility", "enrollment"] as const) {
    o[key] = result[key];
  }
  if (result.memberId) {
    requireApply(
      !s.memberId || s.memberId === result.memberId,
      "member changed",
    );
    o.memberId = result.memberId;
  }
  o.instanceId = result.instanceId;
  if (result.status !== "ready") {
    o.status = result.status;
    // A serve installation of another scope is someone else's member.
    o.reason = result.reason === "foreign-installation"
      ? "collision: the machine carries a serve installation that is not this cluster's"
      : result.phase + " " + result.reason;
    return;
  }
  requireApply(
    result.version === runs(s) && result.memberId &&
      result.instanceId &&
      [o.guest, o.serve, o.enrollment, o.visibility].every((x) =>
        x === "verified"
      ),
    "member unverified",
  );
  s.memberId = result.memberId;
}
/** One replica: its machine, then its worker. One workflow slot. */
async function workerSlot(
  c: Controller,
  s: State,
  o: Observation,
  slot: number,
  context: Context,
) {
  const w = o.workers[slot];
  requireApply(w, "no worker in this slot");
  w.status = "pending";
  w.reason = "";
  await save(c.root, s);
  const request = offered(
    c,
    await provider(context, c.target.behavior).capabilities(),
  );
  let done: boolean;
  if (s.upgrading) return await upgradeWorker(c, s, o, w, request, context);
  if (s.rotating) return await rotateWorker(c, s, o, w, request, context);
  try {
    done = await applyWorker(c, s, w, request, context);
  } catch (error) {
    w.reason = reason(error);
    // An outage leaves the worker, and the apply, pending: not failed.
    if (error instanceof Unavailable || error instanceof Waiting) {
      w.status = "pending";
      throw error;
    }
    w.status = "failed";
    const prefix = "worker " + w.name;
    throw new Refusal(
      (w.reason.startsWith(prefix) ? w.reason : prefix + ": " + w.reason)
        .slice(0, 160),
    );
  }
  if (!done) {
    w.status = "pending";
    o.status = "pending";
    o.reason = ("worker " + w.name + ": " + w.reason).slice(0, 160);
    return;
  }
  w.status = "verified";
  w.reason = "verified";
}
/** One change of a scale: the next that is not done. One workflow slot. */
async function change(
  c: Controller,
  s: State,
  o: Observation,
  context: Context,
) {
  const next = await nextChange(c, s, o, context);
  if (!next) return;
  const step = "bring" in next
    ? () => workerSlot(c, s, o, next.bring, context)
    : () => outSlot(c, s, o, next.out, context);
  if (!o.repair) return await step();
  const { name } = "bring" in next ? o.workers[next.bring] : next.out;
  await repairWorker(c, s, o, context, name, step);
}
/** One worker taken out, as far as it goes in this step. */
async function outSlot(
  c: Controller,
  s: State,
  o: Observation,
  w: ScaleStep,
  context: Context,
) {
  let done: boolean;
  try {
    done = await takeOut(c, s, w, context);
  } catch (error) {
    w.reason = reason(error);
    if (outage(error)) throw error;
    w.out = "failed";
    const prefix = "worker " + w.name;
    throw new Refusal(
      (w.reason.startsWith(prefix) ? w.reason : prefix + ": " + w.reason)
        .slice(0, 160),
    );
  }
  if (!done) {
    o.status = "pending";
    o.reason = ("worker " + w.name + ": " + w.reason).slice(0, 160);
  }
}
/** Every replica verified: the apply goes on to placement. */
async function workersDone(
  c: Controller,
  s: State,
  o: Observation,
  context: Context,
) {
  if (o.repair && unrepaired(o)) return;
  if (s.upgrading?.left.length) {
    // Gone back but for these: there may be no worker to place a step on.
    o.placements = [];
    return;
  }
  if (s.rotating) {
    // Each worker's slot says how it went. A pool with none up runs no step.
    o.placements = placeable(c, s, o);
    return;
  }
  for (const w of o.workers) {
    requireApply(
      w.status === "verified",
      ("worker " + w.name + " " + (w.reason || w.status)).slice(0, 160),
    );
  }
  if (!o.scale) return;
  const [left] = stillLeaving(o);
  requireApply(!left, "worker " + left?.name + " not taken out");
  // The last worker is gone: now the member can do without its listener.
  if (!c.plan.workerPools.length && o.scale.changes.length) {
    await enroll(c, s, o, context);
  }
}
/**
 * One pool's placed smoke, read back by run ID, then where its step ran:
 * the step's measurement must be an independent SSH measurement of one of
 * the pool's workers, and of no worker of another pool.
 */
export async function place(
  c: Controller,
  s: State,
  o: Observation,
  slot: number,
  context: Context,
) {
  const pl = o.placements[slot];
  requireApply(pl, "no pool in this slot");
  const r = await runtime(c, s, o, context);
  const member = boundMember(
    { ...s.binding, target: r.config.target },
    r,
    pl.pool,
  );
  say(context, "Running a test job in pool {pool}", { pool: pl.pool });
  s.challenge = crypto.getRandomValues(new Uint8Array(32)).toHex();
  pl.status = "pending";
  pl.runId = pl.worker = pl.digest = null;
  pl.reason = "";
  await save(c.root, s);
  try {
    const result = await executeSmoke(member, s.challenge, async (runId) => {
      pl.runId = runId;
      await save(c.root, s);
    });
    pl.digest = result.digest;
    say(context, "Checking which machine the test job ran on");
    for (const w of o.workers) {
      const target = s.workers?.[w.name]?.target;
      requireApply(target, "worker " + w.name + " not ready");
      w.digest = await measureMachine(context, sshTarget.parse(target))
        .catch((error) => {
          // A rotation goes on without a worker that is offline.
          if (s.rotating) return null;
          throw error;
        });
    }
    // A worker that left the plan still serves its pool until a scale takes
    // it out, so a step may run there. One that does not answer ran none.
    const extra = [];
    for (const { name, saved } of leavers(c, s)) {
      if (!saved.target || saved.retired) continue;
      const digest = await measureMachine(context, saved.target)
        .catch(() => null);
      extra.push({ name, pool: saved.pool, digest });
    }
    const all = [...o.workers, ...extra];
    // The member itself, measured the same way: a step it ran is not
    // placed, and a worker that measures as the member is not a machine of
    // its own.
    const onMember = z.strictObject({ digest: hash }).parse(
      await member.measure(),
    ).digest;
    requireApply(
      result.digest !== onMember,
      "placement mismatch: the step ran on the member",
    );
    requireApply(
      all.every((w) => w.digest !== onMember),
      "placement ambiguous: a worker measures as the member",
    );
    pl.worker = placedOn(all, pl.pool, result.digest);
    pl.status = "verified";
    pl.reason = "verified";
  } catch (error) {
    pl.reason = reason(error);
    if (error instanceof Unavailable || error instanceof Waiting) {
      pl.status = pl.runId ? "pending" : "unchecked";
    } else {
      pl.status = "failed";
      if (
        error instanceof Refusal && error.message.startsWith("placement")
      ) o.placement = "failed";
    }
    throw error;
  }
}
export async function smoke(
  c: Controller,
  s: State,
  o: Observation,
  context: Context,
) {
  if (s.upgrading?.left.length) {
    o.status = "blocked";
    o.reason = "not back: " + s.upgrading.left.join(", ");
    return;
  }
  if (c.plan.workerPools.length) {
    // With pools the member has the placed smoke: one run per pool, each
    // verified where it ran by `place`.
    const pools = s.rotating
      ? placeable(c, s, o).length
      : c.plan.workerPools.length;
    requireApply(pools, "no worker is up");
    requireApply(
      o.placements.length === pools &&
        o.placements.every((p) => p.status === "verified"),
      "placement unverified",
    );
    o.smokeRunId = o.placements[0].runId;
    o.digest = o.placements[0].digest;
    o.smoke = o.placement = "verified";
    return;
  }
  const r = await runtime(c, s, o, context);
  const member = boundMember({ ...s.binding, target: r.config.target }, r);
  say(context, "Running a test job on the serve");
  s.challenge = crypto.getRandomValues(new Uint8Array(32)).toHex();
  await save(c.root, s);
  try {
    const result = await executeSmoke(member, s.challenge, async (runId) => {
      o.smokeRunId = runId;
      await save(c.root, s);
    });
    o.marker = result.marker;
    o.digest = result.digest;
    o.smoke = o.placement = "verified";
  } catch (error) {
    if (error instanceof Unavailable || error instanceof Waiting) {
      if (o.smokeRunId) o.smoke = "pending";
    } else if (
      error instanceof Refusal && error.message === "placement mismatch"
    ) {
      o.placement = "failed";
      o.smoke = "verified";
    } else o.smoke = "failed";
    throw error;
  }
}
/** The phases each operation may follow. */
const before: Record<string, readonly Observation["phase"][]> = {
  propose: ["claim"],
  scale: ["claim"],
  review: ["claim", "review"],
  repair: ["review"],
  ensure: ["propose", "scale", "repair"],
  mend: ["ensure", "mend"],
  bootstrap: ["ensure", "mend"],
  worker: ["bootstrap", "worker"],
  change: ["bootstrap", "change"],
  workers: ["bootstrap", "worker", "change"],
  place: ["workers", "place"],
  // A cluster without pools may go straight from bootstrap to its smoke;
  // one with pools verifies only after every pool's placement.
  smoke: ["bootstrap", "workers", "place"],
};
export type Operation =
  | "validate"
  | "claim"
  | "propose"
  | "scale"
  | "review"
  | "repair"
  | "ensure"
  | "mend"
  | "bootstrap"
  | "worker"
  | "change"
  | "workers"
  | "place"
  | "smoke"
  | "finalize";
export type Args = {
  run: string;
  generation?: string;
  fingerprint?: string;
  /** The slotted phases: the workflow's slot. */
  slot?: number;
};
/** Every pool, its placed smoke still to run. */
export const unplaced = (c: Controller) =>
  c.plan.workerPools.map((pool) => ({
    pool: pool.name,
    runId: null,
    worker: null,
    digest: null,
    status: "unchecked" as const,
    reason: "",
  }));
function fail(o: Observation, error: unknown) {
  o.reason = reason(error);
  o.status = "blocked";
  if (error instanceof Unavailable || error instanceof Waiting) {
    o.status = "pending";
    if (o.memberId) o.visibility = "pending";
    else o.enrollment = "pending";
  }
  return o;
}
export function attempt(s: State, run: string, phase: Operation): Observation {
  return {
    ...empty(run),
    phase,
    operationId: s.operation?.id ?? null,
    providerId: s.providerId,
    memberId: s.memberId,
    machineId: s.binding?.machineId ?? null,
    providerBinding: s.binding?.providerBinding ?? null,
  };
}
export async function transition(
  root: string,
  op: Operation,
  args: Args,
  context: Context,
): Promise<Observation> {
  const { run, generation, fingerprint, slot } = args;
  id.parse(run);
  // Every record says the directory's mode, a refusal included.
  const simulated = await simulatedAt(root);
  const mode = { simulated, synthetic: simulated };
  try {
    return await locked(root, async (s) => {
      if (op === "validate" || op === "claim") {
        const o = { ...attempt(s, run, op), ...mode };
        try {
          requireApply(!s.owner, "controller busy");
          // The narrow destroy (destroy.ts): nothing makes the machines
          // again once a destroy started.
          requireApply(
            !s.destroyed && !s.destroying,
            s.destroying ? "destroy in progress" : "cluster destroyed",
          );
          // An open restore (backup.ts) is finished by another one.
          requireApply(!s.restoring, "restore in progress");
          // So is an open upgrade (upgrade.ts), or it is gone back from.
          requireApply(!s.upgrading, "upgrade in progress");
          // And an open rotation (rotate.ts).
          requireApply(!s.rotating, "rotation in progress");
          // And a public address on its way (public.ts).
          requireApply(
            !s.public || ["address", "open"].includes(s.public.phase),
            "public address half done: run it again, or take it away",
          );
          const c = await current(root, s.scope);
          // Nothing is made yet: it is made with the build the plan names.
          if (!made(s)) setBuild(s, c.plan.resolvedVersion);
          Object.assign(o, publicPlan(c, s));
          // Before the claim, the first write: the provider behavior exists,
          // answers, and offers what the request needs.
          offered(
            c,
            await provider(context, c.target.behavior).capabilities(),
          );
          if (op === "validate") return o;
          o.generation = crypto.randomUUID();
          s.owner = { run, generation: o.generation };
          // What comes now is not in a stopped destroy's final backup.
          delete s.finalBackup;
          s.attempt = o;
          s.challenge = null;
          await save(root, s);
          return o;
        } catch (error) {
          return fail(o, error);
        }
      }
      // A guarded claim has no generation. Report the preflight failure,
      // but never infer authority to release a claim from the run ID alone.
      if (op === "finalize" && !generation) {
        const o = { ...attempt(s, run, "validate"), ...mode };
        try {
          requireApply(!s.owner, "controller busy");
          Object.assign(o, publicPlan(await current(root, s.scope), s));
          return fail(o, new Refusal("claim unavailable"));
        } catch (error) {
          return fail(o, error);
        }
      }
      requireApply(
        generation && owns(s, run, generation) && s.attempt,
        "stale claim",
      );
      const o = s.attempt;
      if (op === "finalize") {
        if (o.status === "progress") {
          requireApply(
            o.phase === "smoke" && o.placement === "verified" &&
              o.smoke === "verified",
            "incomplete apply",
          );
          o.status = "verified";
          o.phase = "finalize";
          o.reason = "verified";
          // A repair that stopped before, or this one: the cluster is whole.
          if (s.repairing) s.repairing.done = true;
        }
        s.owner = null;
        s.challenge = null;
        await save(root, s);
        return o;
      }
      const slotted = ["review", "mend", "worker", "change", "place"]
        .includes(op);
      if (slotted) {
        requireApply(
          Number.isSafeInteger(slot) && slot! >= 0,
          "slot required",
        );
        // A slot past the plan's, or after an earlier slot stopped the
        // apply: nothing to do, and the apply stays as it is.
        const slots = ({
          // The first says how many there are.
          review: o.repair?.parts ?? 1,
          mend: o.repair ? TRIES : 0,
          worker: o.workers.length,
          change: o.scale?.steps ?? 0,
          place: o.placements.length,
        } as Record<string, number>)[op];
        if (o.status !== "progress" || slot! >= slots) return o;
      }
      requireApply(
        o.status === "progress" && before[op]?.includes(o.phase) &&
          // A scale changes workers its own way, and an apply never does.
          !(op === "worker" && o.scale),
        "unexpected phase",
      );
      o.phase = op;
      await save(root, s);
      try {
        const c = await current(root, s.scope);
        switch (op) {
          case "propose": {
            const { proposal: p } = await propose(c, s, context);
            o.fingerprint = p.fingerprint;
            o.workers = p.workers.map(({ size: _, ...w }) => ({
              ...w,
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
            requireApply(
              !fingerprint || p.fingerprint === fingerprint,
              "stale plan",
            );
            break;
          }
          case "scale": {
            const { found } = await proposeServe(c, s, context);
            await acceptScale(
              c,
              s,
              o,
              fingerprint,
              context,
              await checksum(found),
            );
            o.placements = unplaced(c);
            break;
          }
          case "review":
            await review(c, s, o, slot!, context);
            break;
          case "repair":
            await acceptRepair(
              c,
              s,
              o,
              fingerprint,
              context,
              async () =>
                await checksum((await proposeServe(c, s, context)).found),
            );
            o.placements = unplaced(c);
            break;
          case "ensure":
            await ensure(c, s, o, context);
            break;
          case "mend":
            await mend(s, o, c.live, () => runtime(c, s, o, context));
            break;
          case "bootstrap":
            await (o.repair || s.rotating
              ? patientBootstrap(
                o,
                c.live,
                () => enroll(c, s, o, context),
                s.rotating && "after its credentials changed",
              )
              : enroll(c, s, o, context));
            break;
          case "worker":
            await workerSlot(c, s, o, slot!, context);
            break;
          case "change":
            await change(c, s, o, context);
            break;
          case "workers":
            await workersDone(c, s, o, context);
            break;
          case "place":
            await place(c, s, o, slot!, context);
            break;
          case "smoke":
            await smoke(c, s, o, context);
            break;
        }
      } catch (error) {
        fail(o, error);
        if (
          o.repair && error instanceof Refusal &&
          error.message.startsWith("provider: ") &&
          await providerDown(await current(root, s.scope), context)
        ) o.status = "pending";
      }
      await save(root, s);
      return o;
    });
  } catch (error) {
    return fail({ ...empty(run), ...mode, phase: op }, error);
  }
}
