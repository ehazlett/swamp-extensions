import { z } from "npm:zod@4";
import { Client, isProblem } from "./client.ts";
import {
  digest,
  id,
  ProviderError,
  requireSafe,
  type Session,
  type Settings,
  withState,
} from "./state.ts";

const machine = z.object({
  name: z.string(),
  simMachineId: id,
  project: z.string(),
  worker: z.string(),
  overlay: z.object({ network: z.string() }),
  image: z.string(),
  vcpus: z.int(),
  memoryMb: z.int(),
  rootVolume: z.object({ sizeBytes: z.int() }),
  keys: z.object({
    status: z.literal("in-sync"),
    keys: z.array(z.object({ fingerprint: z.string() })),
  }),
  state: z.string(),
  agent: z.object({ current: z.boolean(), staged: z.boolean() }).nullable(),
  pending: z.null(),
});
const names = z.array(
  z.object({ name: z.string(), simMachineId: id.optional() }),
);
const library = z.object({
  keys: z.array(
    z.object({
      id: z.string(),
      fingerprint: z.string(),
      vms: z.array(z.string()),
    }),
  ),
});
const operation = z.object({
  id,
  workflow: z.literal("create-vm"),
  inputs: z.object({ name: z.string() }),
  status: z.string(),
  simMachineId: id.optional(),
});
const ack = z.object({ runId: id });

async function inventory(
  client: Client,
  name: string,
  phase: Session["state"]["status"],
) {
  const unbound = phase === "empty";
  const list = await client.get("/vms");
  const matches = names.safeParse(list.body);
  requireSafe(matches.success, "invalid inventory");
  const indexed = matches.data.flatMap((v, i) => v.name === name ? [i] : []);
  if (unbound && indexed.length) throw new ProviderError("VM name collision");
  const detail = await client.get("/vms/" + name, true);
  if (unbound && detail.status === 200) {
    throw new ProviderError("VM name collision");
  }
  // These headers are part of the simulation contract only. Real Nox
  // snapshots do not guarantee exclusion, completeness or attribution.
  for (const reply of [list, detail]) {
    requireSafe(
      reply.exclusion && reply.inventory && reply.identity,
      "insufficient Nox guarantees",
    );
  }
  if (!indexed.length && detail.status === 404) return null;
  requireSafe(
    indexed.length === 1 && detail.status === 200,
    "inconsistent inventory",
  );
  // A VM visible mid-run may not have a root volume or keys yet.
  // Only report the outstanding operation until ensure proves ownership.
  if (phase === "submitted" || phase === "intent") {
    const row = z.object({ name: z.literal(name) }).safeParse(detail.body);
    requireSafe(row.success, "inconsistent inventory");
    return null;
  }
  const vm = machine.safeParse(detail.body);
  const row = machine.safeParse((list.body as unknown[])[indexed[0]]);
  requireSafe(
    vm.success && row.success && vm.data.name === name &&
      JSON.stringify(vm.data) === JSON.stringify(row.data) &&
      matches.data.filter((v) => v.simMachineId === vm.data.simMachineId)
          .length === 1,
    "unverified VM identity",
  );
  return vm.data;
}

const hosts = z.array(z.object({
  worker: z.string(),
  ready: z.boolean(),
  online: z.boolean(),
  arch: z.string(),
  cpus: z.int(),
  memoryAvailableBytes: z.int(),
  storage: z.object({ freeBytes: z.int() }),
}));
const network = z.object({
  name: z.string(),
  members: z.array(z.object({ worker: z.string() })),
});
const catalog = z.object({
  images: z.array(
    z.object({
      id: z.string(),
      hosts: z.array(z.string()),
      arches: z.array(z.string()),
      minDiskGb: z.int(),
    }),
  ),
  memoryMb: z.array(z.int()),
  diskGb: z.array(z.int()),
  presets: z.array(z.object({ memoryMb: z.int(), diskGb: z.int() })),
});

async function preflight(client: Client, { plan, target, policy }: Settings) {
  const { worker } = policy;
  const { cpus, memoryMb, diskGb } = plan.serve;
  const fleet = hosts.safeParse((await client.get("/hosts")).body);
  requireSafe(fleet.success, "invalid host inventory");
  const selected = fleet.data.filter((h) => h.worker === worker);
  const host = selected[0];
  requireSafe(
    selected.length === 1 && host.online && host.ready && host.cpus >= cpus &&
      host.memoryAvailableBytes >= memoryMb * 2 ** 20 &&
      host.storage.freeBytes >= diskGb * 2 ** 30,
    "worker unavailable",
  );
  const net = network.safeParse(
    (await client.get("/networks/" + target.network)).body,
  );
  requireSafe(
    net.success && net.data.name === target.network &&
      net.data.members.some((m) => m.worker === worker),
    "network unavailable",
  );
  const result = catalog.safeParse((await client.get("/images")).body);
  requireSafe(result.success, "invalid image catalog");
  const sizes = result.data;
  const images = sizes.images.filter((i) => i.id === target.image);
  requireSafe(
    images.length === 1 && images[0].hosts.includes(worker) &&
      images[0].arches.includes(host.arch) && diskGb >= images[0].minDiskGb &&
      (sizes.memoryMb.includes(memoryMb) ||
        sizes.presets.some((p) => p.memoryMb === memoryMb)) &&
      (sizes.diskGb.includes(diskGb) ||
        sizes.presets.some((p) => p.diskGb === diskGb)),
    "image or size unavailable",
  );

  const keys = library.safeParse((await client.get("/keys")).body);
  requireSafe(keys.success, "invalid key library");
  const candidates = keys.data.keys.filter((k) =>
    k.id === policy.keyId || k.fingerprint === policy.fingerprint
  );
  requireSafe(
    candidates.length === 1 && candidates[0].id === policy.keyId &&
      candidates[0].fingerprint === policy.fingerprint &&
      !candidates[0].vms.length,
    "unverified SSH key",
  );
}

type Bound = { runId: string; machineId: string };
type Vm = z.infer<typeof machine>;
function observation(config: Settings) {
  const { digest: planDigest, vmName, serve } = config.plan;
  return { simulated: true as const, planDigest, vmName, serve };
}

async function owned(config: Settings, vm: Vm | null, binding: Bound) {
  const { plan, target, policy } = config;
  const { runId, machineId } = binding;
  requireSafe(
    vm && vm.simMachineId === machineId && vm.project === target.project &&
      vm.worker === policy.worker && vm.overlay.network === target.network &&
      vm.image === target.image &&
      vm.vcpus === plan.serve.cpus && vm.memoryMb === plan.serve.memoryMb &&
      vm.rootVolume.sizeBytes === plan.serve.diskGb * 2 ** 30 &&
      vm.keys.keys.length === 1 &&
      vm.keys.keys[0].fingerprint === policy.fingerprint,
    "VM binding missing or changed",
  );
  return {
    ...observation(config),
    status: "owned" as const,
    runId,
    machineId,
    providerBinding: await digest([plan.digest, policy, runId, machineId]),
    running: vm.state === "running",
    agentReady: vm.agent?.current === true && !vm.agent.staged,
  };
}

async function inspectState(client: Client, { state, config }: Session) {
  const vm = await inventory(
    client,
    config.plan.vmName,
    state.status,
  );
  if (state.status === "bound") return owned(config, vm, state);
  if (state.status === "empty") {
    return { ...observation(config), status: "absent" as const };
  }
  return { ...observation(config), ...state };
}

export function inspect(stateDir: string, planDigest: string) {
  return withState(
    stateDir,
    planDigest,
    (s) => inspectState(new Client(s.config), s),
  );
}

export function plan(stateDir: string, planDigest: string) {
  return withState(stateDir, planDigest, async (s) => {
    const client = new Client(s.config);
    const current = await inspectState(client, s);
    requireSafe(current.status !== "intent", "ambiguous create");
    if (current.status === "absent") await preflight(client, s.config);
    const action = current.status === "absent"
      ? "create"
      : current.status === "owned"
      ? "reuse"
      : "resume";
    return { ...current, action } as const;
  });
}

async function ambiguous(client: Client, name: string): Promise<never> {
  // Even perfect lookalikes and plausible run history cannot prove authorship.
  await inventory(client, name, "intent").catch(() => {});
  throw new ProviderError("ambiguous create");
}

async function submit(client: Client, s: Session) {
  const { plan, target, policy } = s.config;
  const name = plan.vmName;
  await inventory(client, name, "empty");
  await preflight(client, s.config);
  await inventory(client, name, "empty");
  const body = {
    name,
    project: target.project,
    network: target.network,
    image: target.image,
    host: policy.worker,
    vcpus: plan.serve.cpus,
    memoryMb: plan.serve.memoryMb,
    diskGb: plan.serve.diskGb,
    keys: [policy.keyId],
  };
  await s.save({ status: "intent" });
  const response = await client.create(body).catch(() => null);
  if (response?.status === 409 && isProblem(response.body, "vm_exists")) {
    throw new ProviderError("VM name collision");
  }
  const result = ack.safeParse(response?.body);
  if (response?.status !== 202 || !result.success) {
    return ambiguous(client, name);
  }
  const runId = result.data.runId;
  await s.save({ status: "submitted", runId });
  return runId;
}

async function wait(client: Client, name: string, runId: string) {
  for (let attempt = 0;; attempt++) {
    const parsed = operation.safeParse((await client.operation(runId)).body);
    requireSafe(
      parsed.success && parsed.data.id === runId &&
        parsed.data.inputs.name === name,
      "invalid create operation",
    );
    const { status, simMachineId } = parsed.data;
    switch (status) {
      case "succeeded":
        requireSafe(simMachineId, "missing create identity");
        return simMachineId;
      case "pending":
      case "queued":
      case "running":
      case "suspended":
        await client.pause(attempt);
        break;
      case "failed":
      case "cancelled":
        throw new ProviderError("create operation " + status);
      default:
        throw new ProviderError("unknown create status");
    }
  }
}

export function ensure(stateDir: string, planDigest: string) {
  return withState(stateDir, planDigest, async (s) => {
    const { config, state } = s;
    const client = new Client(config);
    const name = config.plan.vmName;
    if (state.status === "bound") {
      return owned(config, await inventory(client, name, "bound"), state);
    }
    if (state.status === "intent") return ambiguous(client, name);
    const runId = state.status === "submitted"
      ? state.runId
      : await submit(client, s);
    const machineId = await wait(client, name, runId);
    for (let attempt = 0;; attempt++) {
      const vm = await inventory(client, name, "bound");
      if (vm) {
        const result = await owned(config, vm, { runId, machineId });
        await s.save({ status: "bound", runId, machineId });
        return result;
      }
      await client.pause(attempt);
    }
  });
}
