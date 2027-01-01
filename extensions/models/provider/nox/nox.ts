/**
 * `@ehazlett/aster/provider/nox`: the machine provider contract on the Nox API.
 * See README.md.
 */
import { z } from "npm:zod@4";
import {
  assertOwnPaths,
  type ClusterIdentity,
  clusterName,
  fingerprint,
  jumpProxyCommand,
  type Machine,
  type MachineIdentity,
  machineName,
  methodArguments,
  networkPathsRecord,
  type OperationHandle,
  publicAddressRecord,
  publicKeyLine,
  resources,
  type SshHost,
  sshHost,
  sshHostRecord,
  type SshJump,
  sshJump,
  type SshTarget,
  sshTarget,
  vaultReference,
  writeSshHost,
} from "../contract/contract.ts";
import {
  begin,
  clientOf,
  type Gone,
  hasJumpHost,
  jumpHost,
  look,
  offer,
  power,
  powered,
  remove,
  removed,
  settle,
  survey,
  vacant,
  type View,
  type Vm,
} from "./reconcile.ts";
import {
  absent,
  deleteSecret,
  type Keys,
  type Stores,
  vaultKeys,
  type Vaults,
} from "./keys.ts";
import { type Client, DEADLINE, STOPPED } from "./client.ts";
import { ensureJumpKey, jumpKeyFile } from "./jump.ts";
import { rotate, type Rotating, rotating } from "./rotate.ts";
import {
  balancerName,
  deleteAddress,
  ensureAddress,
  inspectAddress,
  type Seen,
} from "./address.ts";
import { currentName, hasOwnedRules, setOwnedRules } from "./network.ts";
import {
  exists,
  initializeMachine,
  type Live,
  machineDir,
  policy,
  ProviderError,
  requireSafe,
  type Session,
  target,
  withState,
} from "./state.ts";

const globals = z.strictObject({
  /** A private directory (0700). Each machine gets one directory in it. */
  stateDir: z.string().startsWith("/"),
  /** The `@swamp/ssh` definition that reads this behavior's host records. */
  fleet: z.string().min(1).max(128),
  /** The vault a new key waits in until its host record is written. */
  keyVault: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
  target,
  policy,
  /**
   * A private key file on the runner that Nox's edge jump host admits. Set,
   * targets go through the jump host (`GET /api/v1/ssh`) to the VM's own
   * sshd at `<name>.<network>`. Unset, they go to the VM's overlay address,
   * or as `jump` says.
   */
  jumpIdentityFile: sshJump.shape.identityFile.optional(),
  /**
   * `auto`: new machines are reached through the jump host when this Nox has
   * one, with a key the provider makes and registers itself, and else at the
   * VM's overlay address. A machine keeps the way it was made with.
   */
  jump: z.literal("auto").optional(),
  /** The port the VMs' sshd answers on, without a jump host. Default 22. */
  sshPort: z.int().min(1).max(65535).optional(),
}).refine(
  (g) => !(g.jumpIdentityFile && g.sshPort),
  "the jump host reaches port 22 only",
).refine(
  (g) => !(g.jump && (g.jumpIdentityFile || g.sshPort)),
  "jump auto makes its own key and uses port 22",
);
type Globals = z.infer<typeof globals>;

interface Context {
  globalArgs: unknown;
  definition: { name: string };
  logger: { info(message: string, props?: Record<string, unknown>): void };
  writeResource: (
    spec: string,
    name: string,
    value: Record<string, unknown>,
  ) => Promise<unknown>;
  readModelData: (
    behavior: string,
    spec?: string,
  ) => Promise<{ name: string; attributes: Record<string, unknown> }[]>;
  deleteResource?: (name: string) => Promise<void>;
  vaultService?: Vaults;
  /** swamp aborts it when the run is cancelled. */
  signal?: AbortSignal;
}

/** Everything one call needs to know about its machine. */
interface Call {
  context: Context;
  g: Globals;
  live: Live;
  identity: MachineIdentity;
  name: string;
  dir: string;
  keys: Keys;
  /** Every place its private keys can be, besides its host record's. */
  stores: Stores;
  /** A client of this call's Nox, with its deadline. */
  client: () => Client;
}

/**
 * The Nox API token, read from the vault inside the method. It is only ever
 * a request header: never a record, a log line, an error or an argument.
 */
async function credential(context: Context, g: Globals) {
  const [vault, key] = g.target.credentialRef.slice("vault:".length).split(
    "/",
  );
  requireSafe(
    typeof context.vaultService?.get === "function",
    "vault unavailable",
  );
  let token: string;
  try {
    token = await context.vaultService.get(vault, key);
  } catch (e) {
    throw new ProviderError(
      absent(e) ? "Nox credential missing" : "vault read failed",
    );
  }
  requireSafe(
    typeof token === "string" && /^[\x21-\x7e]{8,1024}$/.test(token),
    "invalid Nox credential",
  );
  return token;
}

async function call(context: Context, identity: MachineIdentity) {
  const g = globals.parse(context.globalArgs);
  const token = await credential(context, g);
  const name = await machineName(identity);
  const staged = ("ssh-" + context.definition.name + "-" + name)
    .replace(/[^A-Za-z0-9_.-]/g, "-");
  const store = (key: string) =>
    vaultKeys(context.vaultService, g.keyVault, key);
  const keys = store(staged);
  return {
    context,
    g,
    live: { target: g.target, policy: g.policy },
    identity,
    name,
    dir: machineDir(g.stateDir, name),
    keys,
    stores: {
      own: keys,
      next: store(staged + "-next"),
      old: store(staged + "-old"),
    },
    client: () => clientOf(g, token, context.signal),
  } satisfies Call;
}

/** Errors leave as fixed texts: no path, address or API body. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError("Nox method failed");
  }
}

async function hostRecord(c: Call) {
  const instance = sshHostRecord(c.name);
  const stored = (await c.context.readModelData(
    c.context.definition.name,
    "sshHost",
  )).find((r) => r.name === instance);
  if (!stored) return null;
  const entry = sshHost.safeParse(stored.attributes);
  const key = vaultReference(
    entry.success ? entry.data.transport.identityContent : null,
  );
  requireSafe(entry.success && key, "invalid SSH host record");
  return { entry: entry.data, key };
}

/**
 * The guest's Ed25519 host key, as Nox read it from the guest through its
 * agent. Null until Nox has two reads that agree.
 */
async function guestHostKey(vm: Vm) {
  if (!vm.sshHostKeys) return null;
  const listed = vm.sshHostKeys.filter((k) => k.type === "ssh-ed25519");
  requireSafe(listed.length === 1, "VM has no Ed25519 host key");
  const line = publicKeyLine.safeParse(listed[0].publicKey);
  requireSafe(
    line.success && line.data.startsWith("ssh-ed25519 ") &&
      await fingerprint(line.data) === listed[0].fingerprint,
    "invalid SSH host key",
  );
  return line.data;
}

/** Make ready to reach a new machine: false when that is not by a jump host. */
async function jumpReady(c: Call) {
  if (c.g.jump !== "auto" || !await hasJumpHost(c.client())) return false;
  await ensureJumpKey(c.client(), c.g.stateDir);
  return true;
}

/**
 * Nox's jump host, when machines are reached through it. `made` is the host
 * record of a machine that has one: it stays with the way it was made with.
 */
async function jumpFor(
  c: Call,
  made?: SshHost,
): Promise<SshJump | undefined> {
  const identityFile = c.g.jumpIdentityFile ??
    (c.g.jump === "auto" &&
        (made ? made.transport.proxyCommand : await jumpReady(c))
      ? jumpKeyFile(c.g.stateDir)
      : undefined);
  if (!identityFile) return undefined;
  const found = await jumpHost(c.client());
  const jump = sshJump.safeParse({
    ...found,
    hostKeyFingerprint: publicKeyLine.safeParse(found.hostKey).success
      ? await fingerprint(found.hostKey)
      : "",
    identityFile,
  });
  requireSafe(jump.success, "Nox jump host unavailable");
  return jump.data;
}

/**
 * Where a running machine answers SSH, with the host key to pin, or null
 * while it cannot be reached yet. Through the jump host a VM is
 * `<name>.<network>` on port 22.
 */
async function reachable(c: Call, vm: Vm, jump: SshJump | undefined) {
  if (vm.state !== "running") return null;
  const hostKey = await guestHostKey(vm);
  const user = vm.keys?.loginUser;
  const ip = vm.overlay?.ip;
  if (!hostKey || !user || !ip) return null;
  return {
    address: jump ? vm.name + "." + vm.overlay!.network : ip,
    port: jump ? 22 : c.g.sshPort ?? 22,
    user,
    hostKey,
  };
}

/**
 * The SSH target of an owned machine. The host record is written once, when
 * the machine first runs and Nox has its host key, from the stored private
 * key, which is then removed from its first vault key: the record's own
 * reference is the one that stays.
 */
async function sshFor(
  c: Call,
  view: View & { status: "owned" },
  s: Session,
): Promise<{ ssh?: SshTarget; handles: unknown[] }> {
  const existing = await hostRecord(c);
  const ready = view.vm.state === "running" && view.vm.sshHostKeys;
  if (!existing && !ready) return { handles: [] };
  const jump = await jumpFor(c, existing?.entry);
  const seen = await reachable(c, view.vm, jump);
  if (existing) {
    const { entry, key } = existing;
    const [hostKey] = entry.transport.hostKeys;
    requireSafe(
      entry.transport.proxyCommand === (jump && jumpProxyCommand(jump)) &&
        (!seen ||
          (seen.address === entry.address && seen.hostKey === hostKey &&
            seen.user === entry.transport.user &&
            seen.port === entry.transport.port)),
      "SSH target changed",
    );
    const ssh = sshTarget.parse({
      address: entry.address,
      port: entry.transport.port,
      user: entry.transport.user,
      hostKey,
      hostKeyFingerprint: await fingerprint(hostKey),
      key,
      fleet: c.g.fleet,
      host: entry.name,
      ...jump ? { jump } : {},
    });
    return { ssh, handles: [] };
  }
  if (!seen) return { handles: [] };
  const pair = await c.keys.load();
  requireSafe(pair, "SSH private key missing");
  requireSafe(
    s.state.status === "bound" &&
      await fingerprint(pair.publicKey) === s.state.key.fingerprint,
    "SSH private key mismatch",
  );
  const { environment, cluster, role, pool } = c.identity;
  const { handle, target: ssh } = await writeSshHost(c.context, c.g.fleet, {
    name: c.name,
    address: seen.address,
    tags: [
      "environment=" + environment,
      "cluster=" + cluster,
      "role=" + role,
      "pool=" + pool,
    ],
    transport: {
      user: seen.user,
      port: seen.port,
      hostKeys: [seen.hostKey],
      identityContent: pair.privateKey,
    },
  }, jump);
  await c.keys.discard();
  return { ssh, handles: [handle] };
}

/** What a key rotation of this machine works with. */
function rotationOf(c: Call, s: Session): Rotating {
  return {
    client: c.client(),
    s,
    stores: c.stores,
    async reach(vm) {
      const { state } = s;
      requireSafe(state.status === "bound", "machine not owned");
      const { runId, machineId } = state;
      const { ssh } = await sshFor(
        c,
        { status: "owned", runId, machineId, vm },
        s,
      );
      requireSafe(ssh, "machine has no SSH target yet");
      const { vault, key } = ssh.key;
      return {
        target: ssh,
        live: vaultKeys(c.context.vaultService, vault, key),
      };
    },
  };
}

/**
 * Remove the host record of a machine that is gone, and then its vault key.
 * In this order: the fleet is made of every machine's host record, so a
 * record whose key is gone fails every use of the fleet, by any cluster.
 */
async function forgetHost(c: Call) {
  const existing = await hostRecord(c);
  if (!existing) return [];
  requireSafe(c.context.deleteResource, "host record cannot be deleted");
  await c.context.deleteResource(sshHostRecord(c.name));
  const { vault, key } = existing.key;
  try {
    return await deleteSecret(c.context.vaultService, vault, key);
  } catch {
    // Nothing names the key any more, so a retry would not find it: say so.
    return [vault + "/" + key];
  }
}

function handle(
  c: Call,
  id: string,
  kind: OperationHandle["kind"],
): OperationHandle {
  return { id, kind, machine: c.identity };
}

const STATES: Record<string, Machine["state"]> = {
  running: "running",
  stopped: "stopped",
  failed: "failed",
};

/** Write the machine record for a view of the machine. */
async function record(c: Call, view: View | Gone, s?: Session) {
  const base = { identity: c.identity, name: c.name, addresses: [] };
  let machine: Machine;
  let handles: unknown[] = [];
  switch (view.status) {
    case "absent":
      machine = { ...base, state: "absent" };
      break;
    case "intent":
      // The create may have reached Nox. The next ensure sends it again with
      // the same request key, and Nox answers with what it made. A key Nox
      // refused for good is for an operator.
      machine = { ...base, state: view.refused ? "failed" : "pending" };
      break;
    case "submitted":
      machine = {
        ...base,
        state: "pending",
        operation: handle(c, view.runId, "ensure"),
      };
      break;
    case "deleting":
      machine = {
        ...base,
        state: "pending",
        providerId: view.machineId,
        ...view.deleteRunId
          ? { operation: handle(c, view.deleteRunId, "delete") }
          : {},
      };
      break;
    case "owned": {
      const { vm, action, rotation } = view;
      const found = await sshFor(c, view, s!);
      handles = found.handles;
      const moving = action && !action.done;
      machine = {
        ...base,
        state: moving ? "pending" : STATES[vm.state] ?? "pending",
        providerId: view.machineId,
        ...moving
          ? { operation: handle(c, action.runId, action.kind) }
          : rotation
          ? { operation: handle(c, rotation.id, "rotate-key") }
          : {},
        addresses: vm.overlay?.ip ? [vm.overlay.ip] : [],
        resources: {
          cpus: vm.vcpus,
          memoryMb: vm.memoryMb,
          diskGb: Math.floor((vm.rootVolume?.sizeBytes ?? 0) / 2 ** 30),
        },
        ...found.ssh ? { ssh: found.ssh } : {},
      };
    }
  }
  const written = await c.context.writeResource("machine", c.name, machine);
  return { dataHandles: [written, ...handles] };
}

/** Say what a delete left in the vault. */
function report(c: Call, left: string[]) {
  c.context.logger.info(
    "Deleted {machine}; left in the vault: {left}",
    { machine: c.name, left: left.join(", ") || "nothing" },
  );
}

/** A machine with no state: absent, unless someone else has the name. */
async function unknown(c: Call) {
  await vacant(c.client(), c.name);
  return { status: "absent" as const };
}

type Target = z.infer<typeof methodArguments.inspectMachine>;

function powerMethod(kind: "start" | "stop", description: string) {
  return {
    description,
    arguments: methodArguments[`${kind}Machine`],
    execute: (args: Target, context: Context) =>
      guarded(async () => {
        const c = await call(context, args.machine);
        if (!await exists(c.dir)) {
          await unknown(c);
          throw new ProviderError("machine not found");
        }
        return await withState(
          c.dir,
          c.live,
          async (s) => record(c, await power(c.client(), s, kind), s),
        );
      }),
  };
}

/** The name a machine's VM has now, or will have once it is made. */
async function vmNow(client: Client, g: Globals, identity: MachineIdentity) {
  const name = await machineName(identity);
  const dir = machineDir(g.stateDir, name);
  return await exists(dir)
    ? await withState(
      dir,
      { target: g.target, policy: g.policy },
      (s) => currentName(client, s),
    )
    : name;
}

/** A method over a cluster's public address. */
function addressMethod<A extends { cluster: ClusterIdentity }>(
  method:
    | "ensurePublicAddress"
    | "inspectPublicAddress"
    | "deletePublicAddress",
  description: string,
  act: (
    client: Client,
    name: string,
    g: Globals,
    args: A,
  ) => Promise<Seen>,
) {
  return {
    description,
    arguments: methodArguments[method],
    execute: (args: A, context: Context) =>
      guarded(async () => {
        const g = globals.parse(context.globalArgs);
        const { cluster } = args;
        const client = clientOf(
          g,
          await credential(context, g),
          context.signal,
        );
        const seen = await act(client, await balancerName(cluster), g, args);
        const written = await context.writeResource(
          "publicAddress",
          await publicAddressRecord(cluster),
          { cluster, ...seen },
        );
        return { dataHandles: [written] };
      }),
  };
}

/** A method over a cluster's owned rule set: written, or only read. */
function pathsMethod(
  method: "setNetworkPaths" | "inspectNetworkPaths",
  description: string,
  act: (
    ...set: Parameters<typeof hasOwnedRules>
  ) => Promise<"set" | "unchanged" | "differs">,
) {
  return {
    description,
    arguments: methodArguments[method],
    execute: (
      args: z.infer<typeof methodArguments.setNetworkPaths>,
      context: Context,
    ) =>
      guarded(async () => {
        try {
          assertOwnPaths(args);
        } catch (e) {
          throw new ProviderError((e as Error).message);
        }
        const { cluster, paths } = args;
        const g = globals.parse(context.globalArgs);
        requireSafe(
          (args.network ?? g.target.network) === g.target.network,
          "network not offered",
        );
        const client = clientOf(
          g,
          await credential(context, g),
          context.signal,
        );
        const names = new Map<string, string>();
        const vmOf = async (identity: MachineIdentity) => {
          const name = await machineName(identity);
          const vm = names.get(name) ?? await vmNow(client, g, identity);
          names.set(name, vm);
          return vm;
        };
        const rules = [];
        for (const p of paths) {
          rules.push({
            from: "vm:" + await vmOf(p.from),
            to: "vm:" + await vmOf(p.to),
            ports: "tcp " + p.port,
          });
        }
        const status = await act(
          client,
          g.target.network,
          await clusterName(cluster),
          rules,
        );
        const written = await context.writeResource(
          "networkPaths",
          await networkPathsRecord(cluster),
          { cluster, status, paths },
        );
        return { dataHandles: [written] };
      }),
  };
}

/** Whether this key rotation is the machine's open one. */
async function rotationOpen(c: Call, id: string) {
  return await exists(c.dir) &&
    await withState(
      c.dir,
      c.live,
      ({ state }) =>
        Promise.resolve(
          state.status === "bound" && state.rotation?.id === id,
        ),
    );
}

// These stop the method: the operation itself has not failed.
const TRANSIENT = new Set([
  DEADLINE,
  STOPPED,
  "Nox credential missing",
  "Nox credential refused",
  "Nox permission refused",
  "invalid Nox credential",
  "Nox jump host unavailable",
  "invalid jump host key",
  "jump host key not stored",
  "provider busy",
  "checkpoint write failed",
  "invalid provider state",
  "state removal failed",
  "vault delete failed",
  "vault read failed",
  "vault write failed",
  "vault unavailable",
]);

export const model = {
  type: "@ehazlett/aster/provider/nox",
  version: "2026.12.31.2",
  // The global arguments have not changed since: a definition made by an
  // earlier version is upgradable, not stranded.
  upgrades: [
    "2026.12.18.4",
    "2026.12.23.1",
    "2026.12.23.2",
    "2026.12.23.3",
    "2026.12.23.4",
    "2026.12.23.5",
    "2026.12.24.1",
    "2026.12.24.2",
    "2026.12.31.2",
  ].map((toVersion) => ({
    toVersion,
    description: "Global arguments unchanged",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  })),
  globalArguments: globals,
  resources: { ...resources },
  methods: {
    capabilities: {
      description: "Report the image, limits, network and features on offer",
      arguments: methodArguments.capabilities,
      execute: (_args: Record<string, never>, context: Context) =>
        guarded(async () => {
          const g = globals.parse(context.globalArgs);
          const written = await context.writeResource(
            "capabilities",
            "capabilities",
            await offer(
              clientOf(g, await credential(context, g), context.signal),
              g.target,
              g.policy,
            ),
          );
          return { dataHandles: [written] };
        }),
    },
    ensureMachine: {
      description:
        "Return the owned machine, or submit its one create and return the run",
      arguments: methodArguments.ensureMachine,
      execute: (
        args: z.infer<typeof methodArguments.ensureMachine>,
        context: Context,
      ) =>
        guarded(async () => {
          const c = await call(context, args.machine);
          const { target, policy } = c.live;
          requireSafe(args.image === target.image, "image not offered");
          requireSafe(
            (args.network ?? target.network) === target.network,
            "network not offered",
          );
          const settings = {
            machine: {
              identity: args.machine,
              name: c.name,
              size: args.size,
              image: target.image,
              network: target.network,
            },
            origin: {
              baseUrl: target.baseUrl,
              project: target.project,
              worker: policy.worker,
            },
          };
          await initializeMachine(c.g.stateDir, settings, c.live);
          // Before there is a machine to reach, so that no edge is behind.
          if (!await hostRecord(c)) await jumpReady(c);
          return await withState(c.dir, c.live, async (s) => {
            requireSafe(
              JSON.stringify(s.config.size) === JSON.stringify(args.size),
              "machine exists with another size",
            );
            return record(c, await begin(c.client(), s, c.keys), s);
          });
        }),
    },
    inspectMachine: {
      description: "Read one machine and return its SSH target",
      arguments: methodArguments.inspectMachine,
      execute: (args: Target, context: Context) =>
        guarded(async () => {
          const c = await call(context, args.machine);
          if (!await exists(c.dir)) return record(c, await unknown(c));
          return await withState(
            c.dir,
            c.live,
            async (s) => record(c, await survey(c.client(), s), s),
          );
        }),
    },
    inspectOperation: {
      description: "Take one step of an operation and report where it stands",
      arguments: methodArguments.inspectOperation,
      execute: (
        args: z.infer<typeof methodArguments.inspectOperation>,
        context: Context,
      ) =>
        guarded(async () => {
          const { id, kind, machine } = args.operation;
          const c = await call(context, machine);
          const handles: unknown[] = [];
          let left: string[] = [];
          const step = async (): Promise<boolean> => {
            if (!await exists(c.dir)) {
              // A delete that already finished: the end state is what counts.
              requireSafe(kind === "delete", "unknown operation");
              await unknown(c);
              left = await forgetHost(c);
              return true;
            }
            const gone = await withState(c.dir, c.live, async (s) => {
              const client = c.client();
              const { state } = s;
              if (kind === "delete") {
                return await removed(client, s, id, c.stores);
              }
              if (kind === "rotate-key") {
                const ended = await rotating(rotationOf(c, s), id);
                if (!ended) return false;
                left = ended.left;
                requireSafe(!ended.reason, ended.reason ?? "");
                return true;
              }
              if (kind !== "ensure") {
                requireSafe(
                  state.status === "bound" && state.action?.kind === kind,
                  "unknown operation",
                );
                return await powered(client, s, id);
              }
              requireSafe(
                (state.status === "submitted" || state.status === "bound") &&
                  state.runId === id,
                "unknown operation",
              );
              const view = state.status === "submitted"
                ? await settle(client, s)
                : await look(client, s);
              if (view?.status !== "owned") return false;
              // The machine is bound: store its key with its host entry.
              handles.push(...(await sshFor(c, view, s)).handles);
              return true;
            });
            if (typeof gone === "boolean") return gone;
            if (!gone) return false;
            left = [...gone.left, ...await forgetHost(c)];
            return true;
          };
          let status: "pending" | "succeeded" | "failed";
          let diagnostic: string | undefined;
          try {
            status = await step() ? "succeeded" : "pending";
            if (status === "succeeded" && kind === "delete") report(c, left);
            if (status === "succeeded") {
              if (left.length) {
                diagnostic = ("left in the vault: " + left.join(", "))
                  .slice(0, 200);
              }
            }
          } catch (e) {
            if (!(e instanceof ProviderError) || TRANSIENT.has(e.message)) {
              throw e;
            }
            // A rotation has failed only once its new key is gone again. Any
            // other stop leaves it open: the same one goes on.
            if (
              kind === "rotate-key" && await rotationOpen(c, id)
            ) throw e;
            status = "failed";
            diagnostic = e.message;
          }
          const written = await context.writeResource(
            "operation",
            "operation-" + id,
            {
              operation: args.operation,
              status,
              ...diagnostic ? { diagnostic } : {},
            },
          );
          return { dataHandles: [written, ...handles] };
        }),
    },
    startMachine: powerMethod("start", "Start a stopped machine it owns"),
    stopMachine: powerMethod("stop", "Stop a running machine it owns"),
    deleteMachine: {
      description:
        "Delete a machine it owns, its key in the Nox library and its host record",
      arguments: methodArguments.deleteMachine,
      execute: (args: Target, context: Context) =>
        guarded(async () => {
          const c = await call(context, args.machine);
          const view: View | Gone = await exists(c.dir)
            ? await withState(
              c.dir,
              c.live,
              (s) => remove(c.client(), s, c.stores),
            )
            : { ...await unknown(c), left: await c.keys.discard() };
          if ("left" in view) {
            report(c, [...(view as Gone).left, ...await forgetHost(c)]);
          }
          return record(c, view);
        }),
    },
    rotateKey: {
      description:
        "Give a running machine a new SSH key: added and proven with a login " +
        "before the old one is taken away and shown to be refused",
      arguments: methodArguments.rotateKey,
      execute: (
        args: z.infer<typeof methodArguments.rotateKey>,
        context: Context,
      ) =>
        guarded(async () => {
          const c = await call(context, args.machine);
          if (!await exists(c.dir)) {
            await unknown(c);
            throw new ProviderError("machine not found");
          }
          return await withState(c.dir, c.live, async (s) => {
            const ended = await rotate(rotationOf(c, s), args.rotation);
            requireSafe(!ended?.reason, ended?.reason ?? "");
            if (ended?.left.length) {
              context.logger.info("Left in the vault: {left}", {
                left: ended.left.join(", "),
              });
            }
            return record(c, await look(c.client(), s), s);
          });
        }),
    },
    setNetworkPaths: pathsMethod(
      "setNetworkPaths",
      "Make a cluster's owned rule set on the Nox network exactly the paths " +
        "it needs. Without paths the set is removed. No other rule is touched",
      async (...set) => await setOwnedRules(...set) ? "set" : "unchanged",
    ),
    inspectNetworkPaths: pathsMethod(
      "inspectNetworkPaths",
      "Say whether a cluster's owned rule set on the Nox network is exactly " +
        "these paths. Reads only",
      async (...set) => await hasOwnedRules(...set) ? "unchanged" : "differs",
    ),
    ensurePublicAddress: addressMethod(
      "ensurePublicAddress",
      "Give a cluster a load balancer with a generated public name, or point " +
        "the one it has at this machine and port",
      async (
        client,
        name,
        g,
        args: z.infer<typeof methodArguments.ensurePublicAddress>,
      ) => {
        requireSafe(
          (args.network ?? g.target.network) === g.target.network,
          "network not offered",
        );
        requireSafe(
          args.to.environment === args.cluster.environment &&
            args.to.cluster === args.cluster.cluster,
          "public address of another cluster",
        );
        return await ensureAddress(client, name, {
          network: g.target.network,
          project: g.target.project,
          vm: await vmNow(client, g, args.to),
          port: args.port,
        });
      },
    ),
    // These two need no domain: an address made before Nox lost it can still
    // be found and removed.
    inspectPublicAddress: addressMethod(
      "inspectPublicAddress",
      "Report a cluster's public address. Reads only",
      (client, name, g) => inspectAddress(client, name, g.target.network),
    ),
    deletePublicAddress: addressMethod(
      "deletePublicAddress",
      "Delete a cluster's load balancer and give up its public name",
      (client, name, g) => deleteAddress(client, name, g.target.network),
    ),
  },
};
