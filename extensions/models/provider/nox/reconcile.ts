/**
 * What the provider does with one machine: read it, make it, start, stop and
 * delete it. Every function runs under the machine's lock with its
 * checkpoint, and none repeats a create.
 */
import { z } from "npm:zod@4";
import { Client, isProblem } from "./client.ts";
import {
  checkKey,
  ensureKey,
  type Keys,
  memoryKeys,
  removeKey,
} from "./keys.ts";
import {
  digest,
  id,
  type LibraryKey,
  type Policy,
  ProviderError,
  requireSafe,
  type Session,
  type Settings,
  type Target,
  withState,
} from "./state.ts";

const machine = z.object({
  name: z.string(),
  simMachineId: id,
  project: z.string(),
  worker: z.string(),
  overlay: z.object({
    network: z.string(),
    ip: z.string().nullable().optional(),
  }),
  image: z.string(),
  vcpus: z.int(),
  memoryMb: z.int(),
  rootVolume: z.object({ sizeBytes: z.int() }),
  keys: z.object({
    status: z.literal("in-sync"),
    loginUser: z.string().optional(),
    keys: z.array(z.object({ fingerprint: z.string() })),
  }),
  state: z.string(),
  agent: z.object({ current: z.boolean(), staged: z.boolean() }).nullable(),
  pending: z.null(),
  // Simulation only: live Nox reports no SSH host key for a VM.
  simHostKey: z.string().optional(),
  // Simulation only: where the fake's VM answers SSH. A real VM answers on 22.
  simSshPort: z.int().min(1).max(65535).optional(),
});
export type Vm = z.infer<typeof machine>;
const names = z.array(
  z.object({ name: z.string(), simMachineId: id.optional() }),
);
const operation = z.object({
  id,
  workflow: z.string(),
  inputs: z.object({ name: z.string(), action: z.string().optional() }),
  status: z.string(),
  simMachineId: id.optional(),
});
const ack = z.object({ runId: id });

export function clientOf(config: { target: Target; policy: Policy }) {
  return new Client(config.target.baseUrl, config.policy.deadlineMs);
}

/** Both reads of one name, with the guarantees the simulation must give. */
async function listing(client: Client, name: string, unbound: boolean) {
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
  return {
    detail: detail.body,
    row: (list.body as unknown[])[indexed[0]],
    all: matches.data,
  };
}

async function inventory(
  client: Client,
  name: string,
  phase: "empty" | "intent" | "submitted" | "bound",
) {
  const found = await listing(client, name, phase === "empty");
  if (!found) return null;
  // A VM visible mid-run may not have a root volume or keys yet.
  // Only report the outstanding operation until ensure proves ownership.
  if (phase === "submitted" || phase === "intent") {
    const row = z.object({ name: z.literal(name) }).safeParse(found.detail);
    requireSafe(row.success, "inconsistent inventory");
    return null;
  }
  const vm = machine.safeParse(found.detail);
  const row = machine.safeParse(found.row);
  requireSafe(
    vm.success && row.success && vm.data.name === name &&
      JSON.stringify(vm.data) === JSON.stringify(row.data) &&
      found.all.filter((v) => v.simMachineId === vm.data.simMachineId)
          .length === 1,
    "unverified VM identity",
  );
  return vm.data;
}

/** The identity and state of whatever has the name, while it is deleted. */
async function remains(client: Client, name: string) {
  const found = await listing(client, name, false);
  if (!found) return null;
  const row = z.object({
    name: z.literal(name),
    simMachineId: id,
    state: z.string(),
  }).safeParse(found.detail);
  requireSafe(row.success, "inconsistent inventory");
  return row.data;
}

/** A name no machine of this provider has: free, or someone else's. */
export async function vacant(client: Client, name: string) {
  await inventory(client, name, "empty");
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

async function preflight(client: Client, config: Settings) {
  const { worker } = config.policy;
  const { cpus, memoryMb, diskGb } = config.size;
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
    (await client.get("/networks/" + config.network)).body,
  );
  requireSafe(
    net.success && net.data.name === config.network &&
      net.data.members.some((m) => m.worker === worker),
    "network unavailable",
  );
  const result = catalog.safeParse((await client.get("/images")).body);
  requireSafe(result.success, "invalid image catalog");
  const sizes = result.data;
  const images = sizes.images.filter((i) => i.id === config.image);
  requireSafe(
    images.length === 1 && images[0].hosts.includes(worker) &&
      images[0].arches.includes(host.arch) && diskGb >= images[0].minDiskGb &&
      (sizes.memoryMb.includes(memoryMb) ||
        sizes.presets.some((p) => p.memoryMb === memoryMb)) &&
      (sizes.diskGb.includes(diskGb) ||
        sizes.presets.some((p) => p.diskGb === diskGb)),
    "image or size unavailable",
  );
}

/** What the provider can make right now. Reads only. */
export async function offer(client: Client, target: Target, policy: Policy) {
  const images = catalog.safeParse((await client.get("/images")).body);
  requireSafe(images.success, "invalid image catalog");
  const net = network.safeParse(
    (await client.get("/networks/" + target.network)).body,
  );
  const offered = images.data.images.filter((i) =>
    i.id === target.image && i.hosts.includes(policy.worker)
  );
  requireSafe(offered.length === 1, "image or size unavailable");
  return {
    images: [target.image],
    sizeClasses: [],
    limits: target.limits,
    networks: net.success && net.data.name === target.network &&
        net.data.members.some((m) => m.worker === policy.worker)
      ? [target.network]
      : [],
    features: ["stop"],
  };
}

type Action = { runId: string; kind: "start" | "stop"; done: boolean };
type Binding = { runId: string; machineId: string; key: LibraryKey };

/** What the provider knows of one machine after reading Nox. */
export type View =
  | { status: "absent" }
  | { status: "intent" }
  | { status: "submitted"; runId: string }
  | {
    status: "owned";
    runId: string;
    machineId: string;
    vm: Vm;
    action?: Action;
  }
  | {
    status: "deleting";
    runId: string;
    machineId: string;
    deleteRunId: string | null;
  };

/** The VM is the one this provider made, unchanged, with only its key. */
function owned(config: Settings, vm: Vm | null, binding: Binding) {
  const { size, target, policy } = config;
  const { runId, machineId, key } = binding;
  requireSafe(
    vm && vm.simMachineId === machineId && vm.project === target.project &&
      vm.worker === policy.worker && vm.overlay.network === config.network &&
      vm.image === config.image &&
      vm.vcpus === size.cpus && vm.memoryMb === size.memoryMb &&
      vm.rootVolume.sizeBytes === size.diskGb * 2 ** 30 &&
      vm.keys.keys.length === 1 &&
      vm.keys.keys[0].fingerprint === key.fingerprint,
    "VM binding missing or changed",
  );
  return { status: "owned" as const, runId, machineId, vm };
}

/** Read the machine. GETs only, and the checkpoint is not changed. */
export async function look(client: Client, s: Session): Promise<View> {
  const { state, config } = s;
  if (state.status === "deleting") {
    await remains(client, config.name);
    const { runId, machineId, deleteRunId } = state;
    return { status: "deleting", runId, machineId, deleteRunId };
  }
  const vm = await inventory(client, config.name, state.status);
  switch (state.status) {
    case "bound":
      return { ...owned(config, vm, state), action: state.action };
    case "empty":
      return { status: "absent" };
    case "intent":
      return { status: "intent" };
    case "submitted":
      return { status: "submitted", runId: state.runId };
  }
}

async function ambiguous(client: Client, name: string): Promise<never> {
  // Even perfect lookalikes and plausible run history cannot prove authorship.
  await inventory(client, name, "intent").catch(() => {});
  throw new ProviderError("ambiguous create");
}

async function submit(client: Client, s: Session, keys: Keys) {
  const { config } = s;
  const { name } = config;
  await inventory(client, name, "empty");
  await preflight(client, config);
  const key = await ensureKey(client, name, keys);
  await inventory(client, name, "empty");
  const body = {
    name,
    project: config.target.project,
    network: config.network,
    image: config.image,
    host: config.policy.worker,
    vcpus: config.size.cpus,
    memoryMb: config.size.memoryMb,
    diskGb: config.size.diskGb,
    keys: [key.id],
  };
  await s.save({ status: "intent", key });
  const response = await client.send("POST", "/vms", body);
  if (response?.status === 409 && isProblem(response.body, "vm_exists")) {
    throw new ProviderError("VM name collision");
  }
  const result = ack.safeParse(response?.body);
  if (response?.status !== 202 || !result.success) {
    return ambiguous(client, name);
  }
  const runId = result.data.runId;
  await s.save({ status: "submitted", key, runId });
  return runId;
}

/**
 * Return the owned machine, or submit its one create and return the run.
 * Never waits for the run: {@link settle} does.
 */
export async function begin(
  client: Client,
  s: Session,
  keys: Keys,
): Promise<View> {
  switch (s.state.status) {
    case "intent":
      return ambiguous(client, s.config.name);
    case "deleting":
      throw new ProviderError("machine is being deleted");
    case "empty":
      return { status: "submitted", runId: await submit(client, s, keys) };
    default:
      return look(client, s);
  }
}

type Expect = { workflow: string; name: string; action?: string };

/** One read of a run. `label` names it in the fixed error texts. */
async function poll(
  client: Client,
  runId: string,
  expect: Expect,
  label: string,
) {
  const parsed = operation.safeParse((await client.operation(runId)).body);
  requireSafe(
    parsed.success && parsed.data.id === runId &&
      parsed.data.workflow === expect.workflow &&
      parsed.data.inputs.name === expect.name &&
      parsed.data.inputs.action === expect.action,
    "invalid " + label + " operation",
  );
  const { status, simMachineId } = parsed.data;
  switch (status) {
    case "succeeded":
      return { status, simMachineId } as const;
    case "pending":
    case "queued":
    case "running":
    case "suspended":
      return { status: "pending" } as const;
    case "failed":
    case "cancelled":
      return {
        status: "failed",
        reason: label + " operation " + status,
      } as const;
    default:
      throw new ProviderError("unknown " + label + " status");
  }
}

/**
 * One step of a submitted create: read its run and, once it succeeded and the
 * VM is attributed to it, bind. Null while there is nothing to bind yet.
 */
export async function settle(client: Client, s: Session): Promise<View | null> {
  const { config, state } = s;
  requireSafe(state.status === "submitted", "unknown operation");
  const { runId, key } = state;
  const run = await poll(client, runId, {
    workflow: "create-vm",
    name: config.name,
  }, "create");
  if (run.status === "failed") throw new ProviderError(run.reason);
  if (run.status === "pending") return null;
  const machineId = run.simMachineId;
  requireSafe(machineId, "missing create identity");
  const vm = await inventory(client, config.name, "bound");
  if (!vm) return null;
  const result = owned(config, vm, { runId, machineId, key });
  await s.save({ status: "bound", key, runId, machineId });
  return result;
}

const END = { start: "running", stop: "stopped" } as const;
const MOVING = { start: "starting", stop: "stopping" } as const;

function bound(s: Session) {
  const { state } = s;
  requireSafe(state.status !== "empty", "machine not found");
  requireSafe(state.status !== "deleting", "machine is being deleted");
  requireSafe(state.status === "bound", "machine not owned");
  return state;
}

/**
 * Start or stop the machine, after verifying it is this provider's. Returns
 * the verified end state, or the view with the run under `action`. A lost
 * reply is harmless: the next call reads the VM's state first.
 */
export async function power(
  client: Client,
  s: Session,
  kind: "start" | "stop",
): Promise<View> {
  const { name } = s.config;
  // Someone else's machine under the name is a collision, as everywhere.
  if (s.state.status === "empty") await inventory(client, name, "empty");
  const state = bound(s);
  const view = owned(s.config, await inventory(client, name, "bound"), state);
  if (state.action && !state.action.done) {
    requireSafe(state.action.kind === kind, "operation in progress");
    return { ...view, action: state.action };
  }
  if (view.vm.state === END[kind] || view.vm.state === MOVING[kind]) {
    return view;
  }
  const response = await client.send(
    "POST",
    "/vms/" + name + "/actions/" + kind,
    { force: false },
  );
  const result = ack.safeParse(response?.body);
  requireSafe(response?.status === 202 && result.success, "Nox write failed");
  const action = { runId: result.data.runId, kind, done: false };
  await s.save({ ...state, action });
  return { ...view, action };
}

/** One step of a start or stop. True once the verified VM is in its end state. */
export async function powered(
  client: Client,
  s: Session,
  runId: string,
): Promise<boolean> {
  const { state, config } = s;
  requireSafe(
    state.status === "bound" && state.action?.runId === runId,
    "unknown operation",
  );
  const { action, ...rest } = state;
  if (action.done) return true;
  const run = await poll(client, runId, {
    workflow: "vm-action",
    name: config.name,
    action: action.kind,
  }, action.kind);
  if (run.status === "failed") {
    // Forget the run, so the next start or stop sends a new one.
    await s.save(rest);
    throw new ProviderError(run.reason);
  }
  if (run.status === "pending") return false;
  const view = owned(
    config,
    await inventory(client, config.name, "bound"),
    state,
  );
  if (view.vm.state !== END[action.kind]) return false;
  await s.save({ ...rest, action: { ...action, done: true } });
  return true;
}

/** What is left behind in the vault once the machine is gone. */
export type Gone = { status: "absent"; left: string[] };

async function cleanup(
  client: Client,
  s: Session,
  key: LibraryKey | null,
  keys: Keys,
): Promise<Gone> {
  await removeKey(client, s.config.name, key, keys);
  const left = await keys.discard();
  await s.forget();
  return { status: "absent", left };
}

async function vanish(
  client: Client,
  s: Session,
  keys: Keys,
): Promise<View | Gone> {
  const { state, config } = s;
  requireSafe(state.status === "deleting", "unknown operation");
  const { runId, machineId, deleteRunId } = state;
  const view = { status: "deleting" as const, runId, machineId };
  if (deleteRunId) return { ...view, deleteRunId };
  const present = await remains(client, config.name);
  if (!present) return cleanup(client, s, state.key, keys);
  requireSafe(
    present.simMachineId === machineId,
    "VM binding missing or changed",
  );
  if (present.state === "deleting") return { ...view, deleteRunId: null };
  const response = await client.send(
    "DELETE",
    "/vms/" + config.name,
    undefined,
    { "x-nox-confirm": config.name },
  );
  const result = ack.safeParse(response?.body);
  requireSafe(response?.status === 202 && result.success, "Nox write failed");
  await s.save({ ...state, deleteRunId: result.data.runId });
  return { ...view, deleteRunId: result.data.runId };
}

/**
 * Delete the machine, after verifying it is this provider's, then its key in
 * the Nox library and its state. The intent is saved before the DELETE, and a
 * lost reply is resolved by reading the name again. A machine that was never
 * submitted has only a key to remove; one whose create is unresolved is not
 * this provider's to delete.
 */
export async function remove(
  client: Client,
  s: Session,
  keys: Keys,
): Promise<View | Gone> {
  const { state, config } = s;
  switch (state.status) {
    case "empty":
      await inventory(client, config.name, "empty");
      return cleanup(client, s, null, keys);
    case "intent":
    case "submitted":
      throw new ProviderError("machine not owned");
    case "bound": {
      requireSafe(
        !state.action || state.action.done,
        "operation in progress",
      );
      const { status: _, action: __, ...binding } = state;
      // Gone already, by whatever means: only the key and state are left.
      if (!await remains(client, config.name)) {
        return cleanup(client, s, state.key, keys);
      }
      owned(config, await inventory(client, config.name, "bound"), state);
      await s.save({ status: "deleting", ...binding, deleteRunId: null });
    }
  }
  return vanish(client, s, keys);
}

/** One step of a delete. Null while the run or the VM is still there. */
export async function removed(
  client: Client,
  s: Session,
  runId: string,
  keys: Keys,
): Promise<Gone | null> {
  const { state, config } = s;
  requireSafe(
    state.status === "deleting" && state.deleteRunId === runId,
    "unknown operation",
  );
  const run = await poll(client, runId, {
    workflow: "delete-vm",
    name: config.name,
  }, "delete");
  if (run.status === "failed") {
    // Forget the run, so the next delete reads the name and sends a new one.
    await s.save({ ...state, deleteRunId: null });
    throw new ProviderError(run.reason);
  }
  if (run.status === "pending") return null;
  const present = await remains(client, config.name);
  if (present) {
    requireSafe(
      present.simMachineId === state.machineId,
      "VM binding missing or changed",
    );
    return null;
  }
  return cleanup(client, s, state.key, keys);
}

// The cluster package calls the functions below directly, with a plan digest
// and one state directory per serve. They are the same logic as the contract
// methods in nox.ts.

async function observe(config: Settings, view: View) {
  const { digest: planDigest, name: vmName, plan, policy } = config;
  requireSafe(plan && view.status !== "deleting", "invalid provider state");
  const base = {
    simulated: true as const,
    planDigest,
    vmName,
    serve: plan.serve,
  };
  if (view.status !== "owned") return { ...base, ...view };
  const { runId, machineId, vm } = view;
  return {
    ...base,
    status: "owned" as const,
    runId,
    machineId,
    providerBinding: await digest([planDigest, policy, runId, machineId]),
    running: vm.state === "running",
    agentReady: vm.agent?.current === true && !vm.agent.staged,
  };
}

export function inspect(stateDir: string, planDigest: string) {
  return withState(
    stateDir,
    planDigest,
    async (s) => observe(s.config, await look(clientOf(s.config), s)),
  );
}

export function plan(
  stateDir: string,
  planDigest: string,
  keys: Keys = memoryKeys(stateDir),
) {
  return withState(stateDir, planDigest, async (s) => {
    const client = clientOf(s.config);
    const current = await observe(s.config, await look(client, s));
    requireSafe(current.status !== "intent", "ambiguous create");
    if (current.status === "absent") {
      await preflight(client, s.config);
      await checkKey(client, s.config.name, keys);
    }
    const action = current.status === "absent"
      ? "create"
      : current.status === "owned"
      ? "reuse"
      : "resume";
    return { ...current, action } as const;
  });
}

/** Create, resume or reuse, waiting for the run within the deadline. */
export function ensure(
  stateDir: string,
  planDigest: string,
  keys: Keys = memoryKeys(stateDir),
) {
  return withState(stateDir, planDigest, async (s) => {
    const client = clientOf(s.config);
    let view = await begin(client, s, keys);
    for (let attempt = 0; view.status === "submitted"; attempt++) {
      const done = await settle(client, s);
      if (done) view = done;
      else await client.pause(attempt);
    }
    const result = await observe(s.config, view);
    requireSafe(result.status === "owned", "invalid provider state");
    return result;
  });
}
