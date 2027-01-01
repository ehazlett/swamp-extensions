/**
 * What the provider does with one machine: read it, make it, start, stop and
 * delete it. Every function runs under the machine's lock with its
 * checkpoint. A create is one keyed request: a lost reply is recovered by
 * sending the same request again, which Nox answers with the first reply.
 */
import { z } from "npm:zod@4";
import {
  Client,
  DEADLINE,
  problem,
  refusedCredential,
  type Reply,
  retryable,
  STOPPED,
} from "./client.ts";
import { namingDomain } from "./address.ts";
import { ensureKey, type Keys, removeKey, type Stores } from "./keys.ts";
import {
  id,
  type LibraryKey,
  type Policy,
  ProviderError,
  requireSafe,
  type Rotation,
  type Session,
  type Settings,
  type Target,
} from "./state.ts";

// A VM as Nox reports it. Only the fields the provider reads; Nox may add
// others. Many are null while a VM is being made or before Nox read them.
const machine = z.object({
  name: z.string(),
  id: id.nullable(),
  createRequestId: z.string().nullable().optional(),
  project: z.string().nullable().optional(),
  worker: z.string(),
  overlay: z.object({
    network: z.string(),
    ip: z.string().nullable().optional(),
  }).nullable(),
  image: z.string().nullable().optional(),
  vcpus: z.number(),
  memoryMb: z.number(),
  rootVolume: z.object({ sizeBytes: z.number() }).nullable(),
  keys: z.object({
    loginUser: z.string().nullable().optional(),
    /** `in-sync` once the guest has exactly these. */
    status: z.string().optional(),
    keys: z.array(z.object({
      fingerprint: z.string(),
      label: z.string().optional(),
    })),
  }).nullable(),
  state: z.string(),
  // Read from the guest through nox-agent, once two reads agree.
  sshHostKeys: z.array(z.object({
    type: z.string(),
    publicKey: z.string(),
    fingerprint: z.string(),
  })).nullable().optional(),
});
export type Vm = z.infer<typeof machine>;
const operation = z.object({
  id,
  workflow: z.string(),
  inputs: z.object({
    name: z.string(),
    id: z.string().optional(),
    label: z.string().optional(),
    action: z.string().optional(),
  }),
  status: z.string(),
});
const ack = z.object({ runId: id });
const created = z.object({ runId: id, id });

export function clientOf(
  config: { target: Target; policy: Policy },
  token: string,
  signal?: AbortSignal,
) {
  return new Client(
    config.target.baseUrl,
    token,
    config.policy.deadlineMs,
    signal,
  );
}

/** Fail with a credential refusal; otherwise say whether the reply is one. */
export function credentialChecked(reply: Reply | null) {
  const refused = refusedCredential(reply);
  if (refused) throw new ProviderError(refused);
  return reply;
}

/**
 * A name no machine of this provider has: free, or someone else's. Nox
 * refuses a second create of a name it knows, so a stale read is caught
 * there too.
 */
export async function vacant(client: Client, name: string) {
  const reply = await client.get(
    "/vms/" + encodeURIComponent(name),
    "unknown_vm",
  );
  if (reply.status === 200) throw new ProviderError("VM name collision");
}

/** The VMs Nox lists under one id: normally one, two just after a rename. */
async function withId(client: Client, machineId: string) {
  const reply = await client.get("/vms?id=" + machineId);
  const rows = z.array(z.unknown()).safeParse(reply.body);
  requireSafe(rows.success, "invalid inventory");
  return rows.data.map((row) => {
    const vm = machine.safeParse(row);
    requireSafe(vm.success && vm.data.id === machineId, "invalid inventory");
    return vm.data;
  });
}

/** Everything binding and handing over a VM reads is reported. */
function settled(vm: Vm) {
  return vm.overlay !== null && vm.rootVolume !== null && vm.keys !== null;
}

/**
 * The VM with this id, or null once two reads agree it is gone. A read that
 * shows two VMs (a rename Nox has not caught up with) or a VM still being
 * filled in is read again within the deadline.
 */
export async function located(client: Client, machineId: string) {
  let missing = 0;
  for (let attempt = 0;; attempt++) {
    const found = await withId(client, machineId);
    if (found.length === 1 && settled(found[0])) return found[0];
    if (!found.length && ++missing === 2) return null;
    if (found.length) missing = 0;
    await client.pause(attempt);
  }
}

const hosts = z.array(z.object({
  worker: z.string(),
  ready: z.boolean(),
  online: z.boolean(),
  arch: z.string(),
  cpus: z.number(),
  memoryAvailableBytes: z.number(),
  storage: z.object({ freeBytes: z.number() }),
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
      minDiskGb: z.number(),
    }),
  ),
  memoryMb: z.array(z.number()),
  diskGb: z.array(z.number()),
  presets: z.array(z.object({ memoryMb: z.number(), diskGb: z.number() })),
});

/** Whether the host is among these. Any will do when none was named. */
const onHost = (among: string[], worker: string | undefined) =>
  worker === undefined ? among.length > 0 : among.includes(worker);

async function preflight(client: Client, config: Settings) {
  const { worker } = config.policy;
  const { cpus, memoryMb, diskGb } = config.size;
  const fleet = hosts.safeParse((await client.get("/hosts")).body);
  requireSafe(fleet.success, "invalid host inventory");
  // The one that was named, or those Nox can choose from.
  const able = fleet.data.filter((h) =>
    (worker === undefined || h.worker === worker) &&
    h.online && h.ready && h.cpus >= cpus &&
    h.memoryAvailableBytes >= memoryMb * 2 ** 20 &&
    h.storage.freeBytes >= diskGb * 2 ** 30
  );
  requireSafe(
    worker === undefined ? able.length > 0 : able.length === 1,
    "worker unavailable",
  );
  const net = network.safeParse(
    (await client.get("/networks/" + config.network)).body,
  );
  requireSafe(
    net.success && net.data.name === config.network,
    "network unavailable",
  );
  const on = able.filter((h) =>
    net.data.members.some((m) => m.worker === h.worker)
  );
  requireSafe(on.length, "network unavailable");
  const result = catalog.safeParse((await client.get("/images")).body);
  requireSafe(result.success, "invalid image catalog");
  const sizes = result.data;
  const images = sizes.images.filter((i) => i.id === config.image);
  requireSafe(
    images.length === 1 && onHost(images[0].hosts, worker) &&
      on.some((h) => images[0].arches.includes(h.arch)) &&
      diskGb >= images[0].minDiskGb &&
      (sizes.memoryMb.includes(memoryMb) ||
        sizes.presets.some((p) => p.memoryMb === memoryMb)) &&
      (sizes.diskGb.includes(diskGb) ||
        sizes.presets.some((p) => p.diskGb === diskGb)),
    "image or size unavailable",
  );
}

/** What the provider can make right now. Reads only. */
export async function offer(
  client: Client,
  target: Target,
  policy: Policy,
) {
  const images = catalog.safeParse((await client.get("/images")).body);
  requireSafe(images.success, "invalid image catalog");
  const net = network.safeParse(
    (await client.get("/networks/" + target.network)).body,
  );
  const offered = images.data.images.filter((i) =>
    i.id === target.image && onHost(i.hosts, policy.worker)
  );
  requireSafe(offered.length === 1, "image or size unavailable");
  return {
    images: [target.image],
    sizeClasses: [],
    limits: target.limits,
    networks: net.success && net.data.name === target.network &&
        onHost(net.data.members.map((m) => m.worker), policy.worker)
      ? [target.network]
      : [],
    features: [
      "stop",
      "rotate-key",
      ...await namingDomain(client) ? ["public-address"] : [],
    ],
  };
}

const sshInfo = z.object({
  enabled: z.boolean(),
  host: z.string().nullable(),
  port: z.union([z.number(), z.string()]).nullable(),
  hostKey: z.string().nullable(),
  user: z.string(),
});

/** Whether this Nox has a jump host at all. */
export async function hasJumpHost(client: Client) {
  const info = sshInfo.safeParse((await client.get("/ssh")).body);
  requireSafe(info.success, "Nox jump host unavailable");
  return info.data.enabled;
}

/**
 * Nox's edge jump host, from `GET /ssh`: its address, port, user and host
 * key, as Nox reports them for the token's user.
 */
export async function jumpHost(client: Client) {
  const info = sshInfo.safeParse((await client.get("/ssh")).body);
  requireSafe(info.success && info.data.enabled, "Nox jump host unavailable");
  const { host, port, hostKey, user } = info.data;
  const number = Number(port);
  requireSafe(
    host && hostKey && Number.isInteger(number) && number > 0 &&
      number < 65536,
    "Nox jump host unavailable",
  );
  // The key as a known_hosts entry has it: type and key, no comment.
  return {
    address: host,
    port: number,
    user,
    hostKey: hostKey.trim().split(/\s+/).slice(0, 2).join(" "),
  };
}

type Action = {
  runId: string;
  kind: "start" | "stop";
  name: string;
  done: boolean;
};
type Binding = {
  requestId: string;
  runId: string;
  machineId: string;
  key: LibraryKey;
  rotation?: Rotation;
};

/** What the provider knows of one machine after reading Nox. */
export type View =
  | { status: "absent" }
  | { status: "intent"; refused?: string }
  | { status: "submitted"; runId: string; machineId: string }
  | {
    status: "owned";
    runId: string;
    machineId: string;
    vm: Vm;
    action?: Action;
    rotation?: Rotation;
  }
  | {
    status: "deleting";
    runId: string;
    machineId: string;
    deleteRunId: string | null;
  };

/**
 * The VM is the one this provider made, with only its key: the id and
 * request key of its create, the project, network, image and size it was
 * made with. Its name and worker may change (rename, migration). While a key
 * rotation is open, it may have that rotation's other key too.
 */
export function owned(config: Settings, vm: Vm | null, binding: Binding) {
  const { size, target } = config;
  const { requestId, runId, machineId, key, rotation } = binding;
  const prints = vm?.keys?.keys.map((k) => k.fingerprint) ?? [];
  const mine = [key, rotation?.next, rotation?.old].map((k) => k?.fingerprint);
  requireSafe(
    vm && vm.id === machineId && vm.createRequestId === requestId &&
      (vm.project ?? null) === target.project &&
      vm.overlay?.network === config.network &&
      (vm.image ?? config.image) === config.image &&
      vm.vcpus === size.cpus && vm.memoryMb === size.memoryMb &&
      vm.rootVolume?.sizeBytes === size.diskGb * 2 ** 30 &&
      prints.includes(key.fingerprint) &&
      new Set(prints).size === prints.length &&
      prints.every((print) => mine.includes(print)),
    "VM binding missing or changed",
  );
  return {
    status: "owned" as const,
    runId,
    machineId,
    vm,
    ...rotation ? { rotation } : {},
  };
}

/**
 * Read the machine for a report. As `look`, but a bound machine whose VM is
 * gone from Nox, by whatever means, is absent: that is no error of the read.
 * Its state stays until a delete, and an ensure makes no second one.
 */
export async function survey(client: Client, s: Session): Promise<View> {
  const { state, config } = s;
  if (state.status !== "bound") return await look(client, s);
  const vm = await located(client, state.machineId);
  return vm
    ? { ...owned(config, vm, state), action: state.action }
    : { status: "absent" };
}

/** Read the machine. GETs only, and the checkpoint is not changed. */
export async function look(client: Client, s: Session): Promise<View> {
  const { state, config } = s;
  switch (state.status) {
    case "empty":
      await vacant(client, config.name);
      return { status: "absent" };
    case "intent":
      return { status: "intent", refused: state.refused };
    case "submitted":
      return {
        status: "submitted",
        runId: state.runId,
        machineId: state.machineId,
      };
    case "bound":
      return {
        ...owned(config, await located(client, state.machineId), state),
        action: state.action,
      };
    case "deleting": {
      await located(client, state.machineId);
      const { runId, machineId, deleteRunId } = state;
      return { status: "deleting", runId, machineId, deleteRunId };
    }
  }
}

/** Nox's create refusals that leave nothing made, as fixed lines. */
const REFUSED: Record<string, string> = {
  bad_field: "create refused: invalid field",
  bad_name: "create refused: invalid name",
  bad_tags: "create refused: invalid field",
  unknown_image: "image or size unavailable",
  image_not_ready: "image or size unavailable",
  image_arch: "image or size unavailable",
  disk_too_small: "image or size unavailable",
  unknown_network: "network unavailable",
  not_member: "network unavailable",
  no_host: "worker unavailable",
  unknown_host: "worker unavailable",
  nested_unsupported: "worker unavailable",
  unknown_key: "unverified SSH key",
  unknown_project: "project unavailable",
};

/**
 * Send the create, keyed by the saved request ID, until Nox answers it. The
 * same key and body make Nox reply with the first create's run and VM id,
 * so sending it again after a lost reply never makes a second VM.
 */
async function post(client: Client, s: Session): Promise<View> {
  const { config, state } = s;
  requireSafe(state.status === "intent", "invalid provider state");
  const { key, requestId } = state;
  const body = {
    name: config.name,
    project: config.target.project,
    network: config.network,
    image: config.image,
    // Left out, Nox takes the host of the network with the most room.
    ...config.policy.worker === undefined ? {} : { host: config.policy.worker },
    vcpus: config.size.cpus,
    memoryMb: config.size.memoryMb,
    diskGb: config.size.diskGb,
    keys: [key.id],
    requestId,
  };
  for (let attempt = 0;; attempt++) {
    const reply = credentialChecked(
      await client.send("POST", "/vms", body).catch((e) => {
        // The deadline ran out with the create in flight: it may have
        // reached Nox, and the next ensure sends it again.
        if (
          e instanceof ProviderError &&
          (e.message === DEADLINE || e.message === STOPPED)
        ) {
          throw new ProviderError("create reply lost");
        }
        throw e;
      }),
    );
    const code = problem(reply);
    if (reply?.status === 202) {
      const answer = created.safeParse(reply.body);
      requireSafe(answer.success, "invalid create reply");
      const { runId, id: machineId } = answer.data;
      await s.save({ status: "submitted", key, requestId, runId, machineId });
      return { status: "submitted", runId, machineId };
    }
    if (reply?.status === 409 && code === "vm_exists") {
      // A replay of this key would have been answered: the name is taken by
      // a create that is not this one, and nothing of it was made.
      await s.save({ status: "empty" });
      throw new ProviderError("VM name collision");
    }
    if (
      reply?.status === 409 &&
      (code === "idempotency_conflict" || code === "idempotency_expired")
    ) {
      const refused = code === "idempotency_conflict"
        ? "create request conflict"
        : "create request expired";
      await s.save({ ...state, refused });
      throw new ProviderError(refused);
    }
    if (
      reply && reply.status >= 400 && reply.status < 500 && !retryable(reply)
    ) {
      // Refused before anything was kept: the next ensure starts afresh.
      await s.save({ status: "empty" });
      throw new ProviderError(REFUSED[code] ?? "create refused");
    }
    // A lost reply, a 429, a 502 `swamp_error`, a 503 during a rollout: send
    // the same request again. The intent stays saved if the deadline ends.
    try {
      await client.pause(attempt);
    } catch {
      throw new ProviderError("create reply lost");
    }
  }
}

/** Save the intent with a fresh request key, then send the one create. */
async function submit(client: Client, s: Session, keys: Keys) {
  const { config } = s;
  const { name } = config;
  await vacant(client, name);
  await preflight(client, config);
  const key = await ensureKey(client, name, keys);
  await vacant(client, name);
  // Fresh per create: Nox keeps keys per user and for days after.
  const requestId = "c" + crypto.randomUUID().replaceAll("-", "");
  await s.save({ status: "intent", key, requestId });
  return post(client, s);
}

/**
 * Return the owned machine, or send its one create and return the run.
 * Never waits for the run: {@link settle} does.
 */
export function begin(
  client: Client,
  s: Session,
  keys: Keys,
): Promise<View> {
  const { state } = s;
  switch (state.status) {
    case "intent":
      if (state.refused) throw new ProviderError(state.refused);
      return post(client, s);
    case "deleting":
      throw new ProviderError("machine is being deleted");
    case "empty":
      return submit(client, s, keys);
    default:
      return look(client, s);
  }
}

type Expect = {
  workflow: string;
  name?: string;
  id?: string;
  action?: string;
};

/** One read of a run. `label` names it in the fixed error texts. */
export async function poll(
  client: Client,
  runId: string,
  expect: Expect,
  label: string,
) {
  const parsed = operation.safeParse((await client.operation(runId)).body);
  requireSafe(
    parsed.success && parsed.data.id === runId &&
      parsed.data.workflow === expect.workflow &&
      (expect.name === undefined || parsed.data.inputs.name === expect.name) &&
      (expect.id === undefined || parsed.data.inputs.id === expect.id) &&
      parsed.data.inputs.action === expect.action,
    "invalid " + label + " operation",
  );
  switch (parsed.data.status) {
    case "succeeded":
      return { status: "succeeded" } as const;
    case "pending":
    case "queued":
    case "running":
    case "suspended":
      return { status: "pending" } as const;
    case "failed":
    case "cancelled":
    // Nox lost track of the run and does not go on with it.
    case "interrupted":
      return {
        status: "failed",
        reason: label + " operation " + parsed.data.status,
      } as const;
    default:
      throw new ProviderError("unknown " + label + " status");
  }
}

/**
 * One step of a submitted create: read its run and, once it succeeded and
 * Nox shows the VM it made, bind. Null while there is nothing to bind yet.
 */
export async function settle(client: Client, s: Session): Promise<View | null> {
  const { config, state } = s;
  requireSafe(state.status === "submitted", "unknown operation");
  const { runId, machineId, key, requestId } = state;
  const run = await poll(client, runId, {
    workflow: "create-vm",
    name: config.name,
    id: machineId,
  }, "create");
  if (run.status === "failed") throw new ProviderError(run.reason);
  if (run.status === "pending") return null;
  // Nox may not show a VM it just made for a few seconds.
  const found = await withId(client, machineId);
  if (found.length !== 1 || !settled(found[0])) return null;
  const result = owned(config, found[0], { requestId, runId, machineId, key });
  await s.save({ status: "bound", key, requestId, runId, machineId });
  return result;
}

const END = { start: "running", stop: "stopped" } as const;
const MOVING = { start: "starting", stop: "stopping" } as const;

export function bound(s: Session) {
  const { state } = s;
  requireSafe(state.status !== "empty", "machine not found");
  requireSafe(state.status !== "deleting", "machine is being deleted");
  requireSafe(state.status === "bound", "machine not owned");
  return state;
}

/** The path of a VM by its current name. */
export const vmPath = (vm: Vm) => "/vms/" + encodeURIComponent(vm.name);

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
  // Someone else's machine under the name is a collision, as everywhere.
  if (s.state.status === "empty") await vacant(client, s.config.name);
  const state = bound(s);
  requireSafe(!state.rotation, "operation in progress");
  const view = owned(
    s.config,
    await located(client, state.machineId),
    state,
  );
  if (state.action && !state.action.done) {
    requireSafe(state.action.kind === kind, "operation in progress");
    return { ...view, action: state.action };
  }
  if (view.vm.state === END[kind] || view.vm.state === MOVING[kind]) {
    return view;
  }
  let reply: Reply | null;
  for (let attempt = 0;; attempt++) {
    reply = credentialChecked(
      await client.send(
        "POST",
        vmPath(view.vm) + "/actions/" + kind,
        { force: false },
      ),
    );
    // Nox asked for a retry: nothing was started.
    if (!retryable(reply)) break;
    await client.pause(attempt);
  }
  const result = ack.safeParse(reply?.body);
  requireSafe(reply?.status === 202 && result.success, "Nox write failed");
  const action = {
    runId: result.data.runId,
    kind,
    name: view.vm.name,
    done: false,
  };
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
    name: action.name,
    action: action.kind,
  }, action.kind);
  if (run.status === "failed") {
    // Forget the run, so the next start or stop sends a new one.
    await s.save(rest);
    throw new ProviderError(run.reason);
  }
  if (run.status === "pending") return false;
  const view = owned(config, await located(client, state.machineId), state);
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
  stores: Stores,
): Promise<Gone> {
  const { state } = s;
  await removeKey(client, s.config.name, key, stores.own);
  // An open rotation has a second key.
  if ("rotation" in state && state.rotation) {
    for (const other of [state.rotation.next, state.rotation.old]) {
      if (other && other.fingerprint !== key?.fingerprint) {
        await removeKey(client, s.config.name, other, stores.own);
      }
    }
  }
  const left = [];
  for (const store of [stores.own, stores.next, stores.old]) {
    left.push(...await store.discard());
  }
  await s.forget();
  return { status: "absent", left };
}

async function vanish(
  client: Client,
  s: Session,
  keys: Stores,
): Promise<View | Gone> {
  const { state } = s;
  requireSafe(state.status === "deleting", "unknown operation");
  const { runId, machineId, deleteRunId } = state;
  const view = { status: "deleting" as const, runId, machineId };
  if (deleteRunId) return { ...view, deleteRunId };
  const present = await located(client, machineId);
  if (!present) return cleanup(client, s, state.key, keys);
  if (present.state === "deleting") return { ...view, deleteRunId: null };
  let reply: Reply | null;
  for (let attempt = 0;; attempt++) {
    // Nox deletes only the VM its confirmation names.
    reply = credentialChecked(
      await client.send("DELETE", vmPath(present), undefined, {
        "x-nox-confirm": present.name,
      }),
    );
    if (!retryable(reply)) break;
    await client.pause(attempt);
  }
  const result = ack.safeParse(reply?.body);
  requireSafe(reply?.status === 202 && result.success, "Nox write failed");
  await s.save({ ...state, deleteRunId: result.data.runId });
  return { ...view, deleteRunId: result.data.runId };
}

/**
 * Delete the machine, after verifying it is this provider's, then its key in
 * the Nox library and its state. The intent is saved before the DELETE, and a
 * lost reply is resolved by reading the VM again. A machine that was never
 * submitted has only a key to remove; one whose create is unresolved is not
 * this provider's to delete.
 */
export async function remove(
  client: Client,
  s: Session,
  keys: Stores,
): Promise<View | Gone> {
  const { state, config } = s;
  switch (state.status) {
    case "empty":
      await vacant(client, config.name);
      return cleanup(client, s, null, keys);
    case "intent":
    case "submitted":
      throw new ProviderError("machine not owned");
    case "bound": {
      requireSafe(
        !state.action || state.action.done,
        "operation in progress",
      );
      const { status: _, action: __, rotated: ___, ...binding } = state;
      const vm = await located(client, state.machineId);
      // Gone already, by whatever means: only the key and state are left.
      if (!vm) return cleanup(client, s, state.key, keys);
      owned(config, vm, state);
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
  keys: Stores,
): Promise<Gone | null> {
  const { state } = s;
  requireSafe(
    state.status === "deleting" && state.deleteRunId === runId,
    "unknown operation",
  );
  const run = await poll(client, runId, {
    workflow: "delete-vm",
    id: state.machineId,
  }, "delete");
  if (run.status === "failed") {
    // Forget the run, so the next delete reads the VM and sends a new one.
    await s.save({ ...state, deleteRunId: null });
    throw new ProviderError(run.reason);
  }
  if (run.status === "pending") return null;
  if (await located(client, state.machineId)) return null;
  return cleanup(client, s, state.key, keys);
}
