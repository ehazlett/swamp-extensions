import { z } from "npm:zod@4";
import * as nox from "../../provider/nox/nox.ts";
import { ProviderError, withState } from "../../provider/nox/state.ts";
import {
  bootstrap,
  boundMember,
  defaultLayout,
  initializeSimulation,
  type Runtime,
  targetGuard,
  Unavailable,
  Waiting,
} from "../serve/serve.ts";
import { guestAgent, placeholderTarget } from "./guest_adapter.ts";
import { binding, bytes, hash, id, release } from "../serve/state.ts";
import { hub, inventory } from "./hub.ts";
import { archive, type Controller, current, pins } from "./setup.ts";
import { executeSmoke } from "./smoke.ts";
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

const name = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
export const proposal = z.strictObject({
  simulated: z.literal(true),
  provider: name,
  vmName: name,
  resolvedVersion: z.literal(release.version),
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
  return { provider, vmName, resolvedVersion };
}
async function propose(c: Controller, s: State) {
  requireApply(
    s.initialization !== "creating",
    "incomplete serve initialization",
  );
  const machine = await nox.plan(c.root + "/nox", c.plan.digest);
  const members = await inventory(c);
  if (machine.action !== "reuse" || s.initialization === "new") {
    requireApply(
      !members.member && !members.reservations.length,
      "Hub name reserved",
    );
  }
  if (s.binding) {
    requireApply(
      machine.status === "owned" &&
        machine.providerBinding === s.binding.providerBinding &&
        machine.machineId === s.binding.machineId,
      "VM binding changed",
    );
  }
  if (s.memberId && members.member) {
    requireApply(members.member === s.memberId, "member binding changed");
  }
  if (s.noxRunId) {
    requireApply(
      "runId" in machine && machine.runId === s.noxRunId,
      "Nox run changed",
    );
  }
  const fingerprint = await checksum([
    c.scope,
    machine,
    members,
    s.binding,
    s.memberId,
    s.initialization,
  ]);
  return proposal.parse({
    ...publicPlan(c),
    simulated: true,
    serve: c.plan.serve,
    action: machine.action,
    fingerprint,
  });
}
export async function plan(root: string) {
  return await locked(
    root,
    async (s) => propose(await current(root, s.scope), s),
  );
}
export function reason(error: unknown) {
  if (error instanceof Refusal || error instanceof ProviderError) {
    return error.message;
  }
  if (error instanceof Unavailable) return "Hub unavailable";
  if (error instanceof Waiting) return "Hub check-in pending";
  return "invalid state or operation refused";
}

async function ensure(c: Controller, s: State, o: Observation) {
  const dir = c.root + "/nox";
  requireApply(
    o.fingerprint === (await propose(c, s)).fingerprint,
    "stale plan",
  );
  await current(c.root, c.scope, c.plan);
  requireApply(
    owns(await load(c.root), o.applyRunId, o.generation),
    "claim lost",
  );
  const machine = await nox.ensure(dir, c.plan.digest).catch(async (error) => {
    // Inventory may be down too. Only the validated provider journal can supply this ID.
    await withState(dir, c.plan.digest, (session) => {
      if ("runId" in session.state) {
        s.noxRunId = o.noxRunId = session.state.runId;
      }
      return Promise.resolve();
    });
    throw error;
  });
  requireApply(
    machine.status === "owned" && machine.vmName === c.plan.vmName,
    "unverified VM",
  );
  s.noxRunId = o.noxRunId = machine.runId;
  s.binding = binding.parse({
    planDigest: c.plan.digest,
    providerBinding: machine.providerBinding,
    machineId: machine.machineId,
  });
  o.providerBinding = s.binding.providerBinding;
  o.machineId = s.binding.machineId;
  await save(c.root, s);
  for (let attempt = 0; attempt < 10; attempt++) {
    const vm = await nox.inspect(dir, c.plan.digest);
    requireApply(
      vm.status === "owned" && vm.providerBinding === o.providerBinding &&
        vm.machineId === o.machineId,
      "VM changed",
    );
    if (vm.running && vm.agentReady) {
      o.guest = "verified";
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  o.guest = "pending";
  o.status = "pending";
  o.reason = "guest readiness pending";
}
async function runtime(
  c: Controller,
  s: State,
  o: Observation,
): Promise<Runtime> {
  const {
    root,
    nox: origin,
    member,
    hub: hubOrigin,
    hubName,
    workflowHash,
    behaviorHash,
    serviceRevision,
  } = c;
  // Until a provider hands over an SSH target (swamp-extens-40), the member
  // is the simulated Nox guest agent behind a placeholder target.
  const target = await placeholderTarget(origin, c.plan.vmName);
  const config = {
    expected: binding.parse(s.binding),
    simulated: true as const,
    target,
    layout: defaultLayout,
    member,
    hub: hubOrigin,
    hubName,
    workflowHash,
    behaviorHash,
    serviceRevision,
    synthetic: await pins(),
  };
  const agent = guestAgent(target, c.plan.vmName, config.expected.machineId);
  const checkOwner = async () => {
    const actual = await load(root);
    return owns(actual, o.applyRunId, o.generation) &&
      actual.attempt?.phase === o.phase &&
      actual.binding?.providerBinding === config.expected.providerBinding;
  };
  // The outer controller lock spans the whole method, including every guarded dispatch.
  const withVerifiedTarget = targetGuard(config, async (run) => {
    const fresh = await current(root, c.scope, c.plan);
    const claimed = await placeholderTarget(fresh.nox, fresh.plan.vmName);
    return await run({
      planDigest: fresh.plan.digest,
      target: claimed,
      // The simulated VM, as the machine a provider would report.
      inspect: async () => {
        const vm = await nox.inspect(root + "/nox", fresh.plan.digest);
        if (vm.status !== "owned" || vm.vmName !== fresh.plan.vmName) {
          return { status: vm.status };
        }
        return {
          status: vm.status,
          state: vm.running && vm.agentReady ? "running" : "stopped",
          planDigest: vm.planDigest,
          providerBinding: vm.providerBinding,
          machineId: vm.machineId,
          ssh: claimed,
        };
      },
      current: checkOwner,
    });
  });
  return {
    dir: root + "/serve",
    config,
    withVerifiedTarget,
    remote: agent.remote,
    deliverSecret: agent.deliverSecret,
    hub,
    sources: {
      archive: () => Promise.resolve(archive()),
      behavior: () => privateBytes(root + "/behavior"),
      workflow: () => privateBytes(root + "/workflow"),
      secret: () => Promise.resolve(bytes(crypto.randomUUID())),
    },
  };
}
async function enroll(c: Controller, s: State, o: Observation) {
  const r = await runtime(c, s, o);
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
    o.reason = result.phase + " " + result.reason;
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
async function smoke(c: Controller, s: State, o: Observation) {
  const r = await runtime(c, s, o);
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
    noxRunId: s.noxRunId,
    memberId: s.memberId,
    machineId: s.binding?.machineId ?? null,
    providerBinding: s.binding?.providerBinding ?? null,
  };
}
export async function transition(
  root: string,
  op: Operation,
  args: Args,
): Promise<Observation> {
  const { run, generation, fingerprint } = args;
  id.parse(run);
  try {
    return await locked(root, async (s) => {
      if (op === "validate" || op === "claim") {
        const o = attempt(s, run, op);
        try {
          requireApply(!s.owner, "controller busy");
          const c = await current(root, s.scope);
          Object.assign(o, publicPlan(c));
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
        const o = attempt(s, run, "validate");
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
            const p = await propose(c, s);
            o.fingerprint = p.fingerprint;
            requireApply(
              !fingerprint || p.fingerprint === fingerprint,
              "stale plan",
            );
            break;
          }
          case "ensure":
            await ensure(c, s, o);
            break;
          case "bootstrap":
            await enroll(c, s, o);
            break;
          case "smoke":
            await smoke(c, s, o);
            break;
        }
      } catch (error) {
        fail(o, error);
      }
      await save(root, s);
      return o;
    });
  } catch (error) {
    return fail({ ...empty(run), phase: op }, error);
  }
}
