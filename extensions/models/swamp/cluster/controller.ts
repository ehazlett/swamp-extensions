import { z } from "npm:zod@4";
import {
  type Capabilities,
  type Machine,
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
  hash,
  id,
  loginUserFits,
  release,
  settings,
} from "../serve/state.ts";
import { inventory } from "./hub.ts";
import { type Context, provider } from "./provider.ts";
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
import { executeSmoke } from "./smoke.ts";
import { serveIdentity } from "./validation.ts";
import {
  checksum,
  empty,
  load,
  locked,
  type Observation,
  owns,
  privateBytes,
  Refusal,
  requireApply,
  save,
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
  resolvedVersion: z.literal(release.version),
  /** The build `stable` resolves to, with its digests: what gets installed. */
  release: z.strictObject({
    version: z.literal(release.version),
    archiveSize: z.int().positive(),
    archive: hash,
    binarySize: z.int().positive(),
    binary: hash,
  }),
  serve: z.strictObject({
    execution: z.literal("local"),
    cpus: z.int(),
    memoryMb: z.int(),
    diskGb: z.int(),
  }),
  action: z.enum(["create", "resume", "reuse"]),
  fingerprint: hash,
});
function publicPlan(c: Controller) {
  const { provider, vmName, resolvedVersion } = c.plan;
  return {
    provider,
    vmName,
    resolvedVersion,
    simulated: !c.live,
    synthetic: !c.live,
  };
}
/** The live setting: the Hub's own federation behavior. */
function hubAccess(c: Controller, context: Context) {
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
const READINESS_ATTEMPTS = 4;

/** What the request needs from the provider, checked against what it offers. */
function offered(c: Controller, caps: Capabilities) {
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
  for (const d of dimensions) {
    requireApply(
      plan.serve[d] <= caps.limits[d],
      "size not offered by the provider",
    );
  }
  if (target.sizeClass !== undefined) {
    const found = caps.sizeClasses.find((k) => k.name === target.sizeClass);
    requireApply(
      found && dimensions.every((d) => plan.serve[d] <= found[d]),
      "size class not offered by the provider",
    );
  }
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
async function bindingOf(c: Controller, m: Machine) {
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

async function propose(c: Controller, s: State, context: Context) {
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
  if (action !== "reuse" || s.initialization === "new") {
    requireApply(
      !members.member && !members.reservations.length,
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
  const fingerprint = await checksum([
    c.scope,
    { state, providerId, operation, ssh },
    members,
    s.binding,
    s.memberId,
    s.initialization,
  ]);
  return {
    request,
    proposal: proposal.parse({
      ...publicPlan(c),
      release: await resolvedRelease(c.live),
      serve: c.plan.serve,
      action,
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
  const { request, proposal: fresh } = await propose(c, s, context);
  requireApply(o.fingerprint === fresh.fingerprint, "stale plan");
  await current(c.root, c.scope, c.plan);
  requireApply(
    owns(await load(c.root), o.applyRunId, o.generation),
    "claim lost",
  );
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
  for (let attempt = 0; attempt < READINESS_ATTEMPTS; attempt++) {
    if (attempt) {
      await sleep(500);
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
    await save(c.root, s);
    o.guest = "verified";
    return;
  }
  o.guest = "pending";
  o.status = "pending";
  o.reason = "SSH readiness pending";
}
async function runtime(
  c: Controller,
  s: State,
  o: Observation,
  context: Context,
): Promise<Runtime> {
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
    return owns(actual, o.applyRunId, o.generation) &&
      actual.attempt?.phase === o.phase &&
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
    // first check-in.
    deadlineMs: c.live ? 600000 : undefined,
    sources: {
      archive: c.live
        ? () => releaseArchive(root)
        : () => Promise.resolve(archive()),
      behavior: () => privateBytes(root + "/behavior"),
      workflow: () => privateBytes(root + "/workflow"),
      secret: secrets.secret,
      ...c.live ? { join: secrets.join(join) } : {},
    },
  };
}
async function enroll(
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
    result.version === c.plan.resolvedVersion && result.memberId &&
      result.instanceId &&
      [o.guest, o.serve, o.enrollment, o.visibility].every((x) =>
        x === "verified"
      ),
    "member unverified",
  );
  s.memberId = result.memberId;
}
async function smoke(
  c: Controller,
  s: State,
  o: Observation,
  context: Context,
) {
  const r = await runtime(c, s, o, context);
  const member = boundMember({ ...s.binding, target: r.config.target }, r);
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
const before = {
  propose: "claim",
  ensure: "propose",
  bootstrap: "ensure",
  smoke: "bootstrap",
} as const;
export type Operation = keyof typeof before | "validate" | "claim" | "finalize";
export type Args = { run: string; generation?: string; fingerprint?: string };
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
function attempt(s: State, run: string, phase: Operation): Observation {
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
  const { run, generation, fingerprint } = args;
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
          const c = await current(root, s.scope);
          Object.assign(o, publicPlan(c));
          // Before the claim, the first write: the provider behavior exists,
          // answers, and offers what the request needs.
          offered(
            c,
            await provider(context, c.target.behavior).capabilities(),
          );
          if (op === "validate") return o;
          o.generation = crypto.randomUUID();
          s.owner = { run, generation: o.generation };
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
          Object.assign(o, publicPlan(await current(root, s.scope)));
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
        }
        s.owner = null;
        s.challenge = null;
        await save(root, s);
        return o;
      }
      requireApply(
        o.status === "progress" && o.phase === before[op],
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
            requireApply(
              !fingerprint || p.fingerprint === fingerprint,
              "stale plan",
            );
            break;
          }
          case "ensure":
            await ensure(c, s, o, context);
            break;
          case "bootstrap":
            await enroll(c, s, o, context);
            break;
          case "smoke":
            await smoke(c, s, o, context);
            break;
        }
      } catch (error) {
        fail(o, error);
      }
      await save(root, s);
      return o;
    });
  } catch (error) {
    return fail({ ...empty(run), ...mode, phase: op }, error);
  }
}
