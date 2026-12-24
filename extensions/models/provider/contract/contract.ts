/**
 * The machine provider contract: the methods every provider behavior has, their
 * arguments and records, and the SSH target a provider hands over. Defined
 * once here. Providers, and the packages that use their machines, import this
 * file by relative path. See README.md beside it.
 */
import { z } from "npm:zod@4";

const name = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
const count = z.int().positive();

/** A logical machine. The provider maps it to one machine of its own. */
export const machineIdentity = z.strictObject({
  environment: name,
  cluster: name,
  role: z.enum(["serve", "worker"]),
  pool: name,
  ordinal: z.int().min(0).max(9999),
});
export type MachineIdentity = z.infer<typeof machineIdentity>;

/** CPU, memory and disk, requested or observed. */
export const machineResources = z.strictObject({
  cpus: count,
  memoryMb: count,
  diskGb: count,
});
export type MachineResources = z.infer<typeof machineResources>;

/** A name in a vault. Never the secret. */
export const vaultRef = z.strictObject({
  vault: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/),
});
export type VaultRef = z.infer<typeof vaultRef>;

/** One OpenSSH public key line, without a comment. */
export const publicKeyLine = z.string().regex(
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/]+={0,2}$/,
);
const keyFingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);
const address = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/);
const port = z.int().min(1).max(65535);
const user = z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/);
const hostName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);

/** An absolute path: no `.` or `..` component, no space or quote. */
const absolutePath = z.string().regex(
  /^(\/(?!\.\.?(\/|$))[A-Za-z0-9._-]+)+$/,
).max(200);

/**
 * A jump host: an SSH server that only relays a connection to the machine's
 * own sshd (`ssh -W`), such as an edge that admits listed keys. The machine
 * still checks the target's key. The jump host authenticates the runner with
 * `identityFile`, a private key file on the runner (a path, never the key).
 */
export const sshJump = z.strictObject({
  address,
  port,
  user,
  hostKey: publicKeyLine,
  hostKeyFingerprint: keyFingerprint,
  identityFile: absolutePath,
});
export type SshJump = z.infer<typeof sshJump>;

/**
 * How to reach a machine over SSH. It holds no key material: `key` names the
 * private key in a vault, and `fleet` and `host` name the `@swamp/ssh`
 * definition and host that reach it with that key. With `jump`, the
 * connection goes through that jump host (see {@link jumpProxyCommand}).
 */
export const sshTarget = z.strictObject({
  address,
  port,
  user,
  /** The key the machine must present. */
  hostKey: publicKeyLine,
  /** `SHA256:...` of `hostKey`, as `ssh-keygen -lf` prints it. */
  hostKeyFingerprint: keyFingerprint,
  key: vaultRef,
  /** The `@swamp/ssh` definition whose hosts include this machine. */
  fleet: z.string().min(1).max(128),
  /** The machine's name in that fleet. */
  host: hostName,
  jump: sshJump.optional(),
});
export type SshTarget = z.infer<typeof sshTarget>;

/**
 * The `ProxyCommand` that reaches a target through its jump host: an
 * `ssh -W %h:%p` with no ssh_config, the jump host's key pinned inline
 * (`KnownHostsCommand`, so no file is needed), only `identityFile` offered,
 * and no agent, forwarding or connection sharing. ssh runs it with the
 * shell. Use the same text everywhere: in the `@swamp/ssh` host entry's
 * `proxyCommand` and in `ssh -o ProxyCommand=` (serve's secret delivery),
 * so the route `@swamp/ssh` reports can be compared with it.
 */
export function jumpProxyCommand(jump: SshJump, ssh = "ssh") {
  const j = sshJump.parse(jump);
  z.string().regex(/^[A-Za-z0-9/._-]{1,200}$/).parse(ssh);
  const alias = "swamp-jump";
  return [
    ssh,
    "-F /dev/null",
    ...[
      "BatchMode=yes",
      "StrictHostKeyChecking=yes",
      "HostKeyAlias=" + alias,
      "UserKnownHostsFile=/dev/null",
      "GlobalKnownHostsFile=/dev/null",
      "'KnownHostsCommand=/bin/echo " + alias + " " + j.hostKey + "'",
      "HostKeyAlgorithms=" + hostKeyAlgorithms(j.hostKey),
      "UpdateHostKeys=no",
      "CheckHostIP=no",
      "IdentityAgent=none",
      "IdentitiesOnly=yes",
      "IdentityFile=" + j.identityFile,
      "PreferredAuthentications=publickey",
      "ForwardAgent=no",
      "ClearAllForwardings=yes",
      "ControlMaster=no",
      "ControlPath=none",
      "ConnectTimeout=30",
      "LogLevel=ERROR",
    ].map((option) => "-o " + option),
    "-p " + j.port,
    "-l " + j.user,
    "-W %h:%p",
    j.address,
  ].join(" ");
}

/** The host key algorithms that accept exactly a key of this type. */
export function hostKeyAlgorithms(publicKey: string) {
  const type = publicKeyLine.parse(publicKey).split(" ")[0];
  return type === "ssh-rsa" ? "rsa-sha2-512,rsa-sha2-256" : type;
}

/**
 * The `proxyDigest` `@swamp/ssh` reports for a host whose only proxy setting
 * is `proxyCommand`: the hex SHA-256 of `[["proxycommand", <command>]]` as
 * JSON.
 */
export async function proxyCommandDigest(command: string) {
  return (await sha256(
    new TextEncoder().encode(JSON.stringify([["proxycommand", command]])),
  )).toHex();
}

const operationId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);

/** An operation the provider has started and not yet finished. */
export const operationHandle = z.strictObject({
  id: operationId,
  kind: z.enum(["ensure", "start", "stop", "delete", "rotate-key"]),
  machine: machineIdentity,
});
export type OperationHandle = z.infer<typeof operationHandle>;

export const machineState = z.enum([
  "absent",
  "pending",
  "running",
  "stopped",
  "failed",
]);

/**
 * What a provider knows about one machine. Every machine method writes one,
 * named {@link machineName}. `operation` is set while a change is under way,
 * and `ssh` once the machine can be reached.
 */
export const machine = z.strictObject({
  identity: machineIdentity,
  name: hostName,
  state: machineState,
  /** The provider's own id for the machine. */
  providerId: z.string().min(1).max(128).optional(),
  operation: operationHandle.optional(),
  addresses: z.array(address).max(16),
  /** Observed, not requested. */
  resources: machineResources.optional(),
  ssh: sshTarget.optional(),
});
export type Machine = z.infer<typeof machine>;

/** One line a person can read. Never a secret, a token or raw output. */
const diagnostic = z.string().regex(/^[^\r\n]{1,200}$/);

export const operation = z.strictObject({
  operation: operationHandle,
  status: z.enum(["pending", "succeeded", "failed"]),
  diagnostic: diagnostic.optional(),
});
export type Operation = z.infer<typeof operation>;

/** The cluster a set of network paths belongs to. */
export const clusterIdentity = z.strictObject({
  environment: name,
  cluster: name,
});
export type ClusterIdentity = z.infer<typeof clusterIdentity>;

/** One path a cluster needs: a machine opens TCP connections to another. */
export const networkPath = z.strictObject({
  from: machineIdentity,
  to: machineIdentity,
  /** The TCP port on `to`. */
  port,
});
export type NetworkPath = z.infer<typeof networkPath>;

/**
 * Where a cluster's network paths stand. Written by `setNetworkPaths` and
 * `inspectNetworkPaths`, named {@link networkPathsRecord}.
 */
export const networkPaths = z.strictObject({
  cluster: clusterIdentity,
  /**
   * `set`: the provider changed its network to exactly these. `unchanged`: it
   * had them already. `unmanaged`: the provider manages no network, so the
   * operator has to let them through. `differs`: only from
   * `inspectNetworkPaths`, the provider's network has others for the cluster.
   */
  status: z.enum(["set", "unchanged", "unmanaged", "differs"]),
  paths: z.array(networkPath).max(64),
});
export type NetworkPaths = z.infer<typeof networkPaths>;

/**
 * A cluster's address on the internet. Written by the `publicAddress` methods,
 * named {@link publicAddressRecord}. The provider ends the HTTPS connection
 * with a certificate of its own and forwards plain HTTP to `to`.
 */
export const publicAddress = z.strictObject({
  cluster: clusterIdentity,
  /**
   * `pending`: a change is under way, and the same call again goes on with
   * it. `running`: the address is up, whatever the machine behind it answers.
   */
  state: z.enum(["absent", "pending", "running", "failed"]),
  /** The name the provider gave it. It stays until the address is deleted. */
  hostname: z.string().regex(
    /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*$/,
  ).optional(),
  /** Where its connections to the machine come from. Nothing else has to. */
  source: address.optional(),
  diagnostic: diagnostic.optional(),
});
export type PublicAddress = z.infer<typeof publicAddress>;

export const capabilities = z.strictObject({
  images: z.array(z.string().min(1).max(128)).min(1),
  sizeClasses: z.array(
    z.strictObject({ name, ...machineResources.shape }),
  ),
  /** The largest machine the provider makes. */
  limits: machineResources,
  networks: z.array(name),
  /**
   * Optional features: `stop`, `rotate-key` and `public-address`
   * ({@link methodArguments}).
   */
  features: z.array(name),
});
export type Capabilities = z.infer<typeof capabilities>;

/**
 * One `@swamp/ssh` host entry for a machine. A provider that makes machines
 * writes one per machine, named `sshHost-<host>`. swamp stores
 * `identityContent` in a vault and keeps a reference in the record. A
 * machine behind a jump host has the jump's `proxyCommand`.
 */
export const sshHost = z.strictObject({
  name: hostName,
  address,
  tags: z.array(z.string().regex(/^[a-z0-9][a-z0-9_.:=-]{0,62}$/)),
  transport: z.strictObject({
    kind: z.literal("ssh"),
    user,
    port,
    hostKeys: z.array(publicKeyLine).min(1),
    identitiesOnly: z.literal(true),
    identityContent: z.string().min(1).meta({ sensitive: true }),
    /** `jumpProxyCommand(jump)` of a machine behind a jump host. */
    proxyCommand: z.string().min(1).max(4096).optional(),
  }),
});
export type SshHost = z.infer<typeof sshHost>;

// swamp validates a method's arguments together with the definition's global
// arguments, so the top level cannot be strict. Everything below it is.
const target = z.object({ machine: machineIdentity });

/** The arguments of each method. A provider uses these schemas as they are. */
export const methodArguments = {
  capabilities: z.object({}),
  ensureMachine: z.object({
    machine: machineIdentity,
    size: machineResources,
    image: z.string().min(1).max(128),
    network: name.optional(),
  }),
  inspectMachine: target,
  inspectOperation: z.object({ operation: operationHandle }),
  startMachine: target,
  stopMachine: target,
  deleteMachine: target,
  /**
   * Give a running machine a new SSH key and take the old one away, for a
   * provider with the `rotate-key` feature; any other refuses. `rotation` is
   * the caller's name for it and the operation's id: the same one again goes
   * on with it, or says that it is done. The SSH target stays the same: the
   * new private key replaces the old one under the target's `key`. At every
   * moment the key found there opens the machine.
   */
  rotateKey: z.object({ machine: machineIdentity, rotation: operationId }),
  setNetworkPaths: z.object({
    cluster: clusterIdentity,
    /** As `ensureMachine` was given it for the cluster's machines. */
    network: name.optional(),
    /** Every path the cluster needs. None removes what was set for it. */
    paths: networkPaths.shape.paths,
  }),
  /** The paths the cluster should have: whether it has exactly these. */
  inspectNetworkPaths: z.object({
    cluster: clusterIdentity,
    network: name.optional(),
    paths: networkPaths.shape.paths,
  }),
  /**
   * Give a cluster one address on the internet that answers for `port` of the
   * machine `to`, for a provider with the `public-address` feature; any other
   * refuses. The machine may be made later. Another `to` or
   * `port` moves the address and keeps its name.
   */
  ensurePublicAddress: z.object({
    cluster: clusterIdentity,
    network: name.optional(),
    to: machineIdentity,
    port,
  }),
  inspectPublicAddress: z.object({ cluster: clusterIdentity }),
  /** Take it away. Its name is not given out for the cluster again. */
  deletePublicAddress: z.object({ cluster: clusterIdentity }),
};
export type MethodName = keyof typeof methodArguments;
export type EnsureMachine = z.infer<typeof methodArguments.ensureMachine>;
export type SetNetworkPaths = z.infer<typeof methodArguments.setNetworkPaths>;
export type EnsurePublicAddress = z.infer<
  typeof methodArguments.ensurePublicAddress
>;

/** Which record each method writes. */
export const methodRecords: Record<
  MethodName,
  "capabilities" | "machine" | "operation" | "networkPaths" | "publicAddress"
> = {
  capabilities: "capabilities",
  ensureMachine: "machine",
  inspectMachine: "machine",
  inspectOperation: "operation",
  startMachine: "machine",
  stopMachine: "machine",
  deleteMachine: "machine",
  rotateKey: "machine",
  setNetworkPaths: "networkPaths",
  inspectNetworkPaths: "networkPaths",
  ensurePublicAddress: "publicAddress",
  inspectPublicAddress: "publicAddress",
  deletePublicAddress: "publicAddress",
};

const kept = { lifetime: "infinite" as const, garbageCollection: 20 };

/** The resource specs of a provider. Spread them into the model. */
export const resources = {
  capabilities: {
    description: "What the provider offers: images, sizes, limits, networks",
    schema: capabilities,
    ...kept,
  },
  machine: {
    description: "One machine: state, addresses, resources and SSH target",
    schema: machine,
    ...kept,
  },
  operation: {
    description: "The state of one provider operation",
    schema: operation,
    ...kept,
  },
  networkPaths: {
    description:
      "The network paths one cluster needs, and whether they are set",
    schema: networkPaths,
    ...kept,
  },
  publicAddress: {
    description: "A cluster's address on the internet, and whether it is up",
    schema: publicAddress,
    ...kept,
  },
  sshHost: {
    description:
      "The @swamp/ssh host entry of one machine; its key is in a vault",
    schema: sshHost,
    ...kept,
  },
};

async function sha256(value: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", value));
}

/** `SHA256:...` of a public key line, as `ssh-keygen -lf` prints it. */
export async function fingerprint(publicKey: string) {
  const blob = Uint8Array.fromBase64(
    publicKeyLine.parse(publicKey).split(" ")[1],
  );
  return "SHA256:" + (await sha256(blob)).toBase64().replace(/=+$/, "");
}

/**
 * The stable name of a logical machine: a readable prefix and a digest of
 * the whole identity. It names the machine record and its fleet host.
 */
export async function machineName(identity: MachineIdentity) {
  const { environment, cluster, role, pool, ordinal } = machineIdentity.parse(
    identity,
  );
  const digest = await sha256(
    new TextEncoder().encode(
      JSON.stringify([environment, cluster, role, pool, ordinal]),
    ),
  );
  const prefix = [environment, cluster, role].join("-").slice(0, 24);
  return prefix.replace(/-+$/, "") + "-" + digest.toHex().slice(0, 16);
}

/**
 * A stable, unique name for one cluster's own things at a provider, such as
 * its set of network rules: a readable prefix and a digest, as
 * {@link machineName}. The digest keeps `a-b`/`c` and `a`/`b-c` apart.
 */
export async function clusterName(identity: ClusterIdentity) {
  const { environment, cluster } = clusterIdentity.parse(identity);
  const digest = await sha256(
    new TextEncoder().encode(JSON.stringify([environment, cluster])),
  );
  const prefix = ["cluster", environment, cluster].join("-").slice(0, 46);
  return prefix.replace(/-+$/, "") + "-" + digest.toHex().slice(0, 16);
}

/** The record name of a cluster's network paths. */
export async function networkPathsRecord(cluster: ClusterIdentity) {
  return "networkPaths-" + await clusterName(cluster);
}

/** The record name of a cluster's public address. */
export async function publicAddressRecord(cluster: ClusterIdentity) {
  return "publicAddress-" + await clusterName(cluster);
}

/**
 * Fail unless every path is between two machines of the cluster itself: one
 * cluster never opens another's machines.
 */
export function assertOwnPaths({ cluster, paths }: SetNetworkPaths) {
  for (const m of paths.flatMap((p) => [p.from, p.to])) {
    if (
      m.environment !== cluster.environment || m.cluster !== cluster.cluster
    ) throw new Error("network path of another cluster");
  }
}

/** The record name of a machine's `@swamp/ssh` host entry. */
export function sshHostRecord(host: string) {
  return "sshHost-" + host;
}

/**
 * The `hosts` expression of the `@swamp/ssh` definition that serves a
 * provider behavior's machines. Create the definition once per provider
 * behavior:
 *
 *     swamp behavior create @swamp/ssh <fleet> --global-arg name=<fleet> \
 *       --global-arg 'transport:json={"kind":"ssh"}' \
 *       --global-arg identityContentMode=agent \
 *       --global-arg "hosts=$(the text this returns)"
 */
export function fleetHosts(providerBehavior: string) {
  z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@/-]{0,127}$/).parse(
    providerBehavior,
  );
  return '${{ data.findBySpec("' + providerBehavior +
    '", "sshHost").map(r, r.attributes) }}';
}

/** The vault and key in the reference swamp left for a sensitive field. */
export function vaultReference(stored: unknown): VaultRef | null {
  if (typeof stored !== "string") return null;
  const match =
    /^\$\{\{\s*vault\.get\(\s*(['"]?)([^'",()\s]+)\1\s*,\s*(['"]?)([^'",()\s]+)\3\s*\)\s*\}\}$/
      .exec(stored);
  if (!match) return null;
  const parsed = vaultRef.safeParse({ vault: match[2], key: match[4] });
  return parsed.success ? parsed.data : null;
}

/**
 * Matches a private key: its armor line, or the start of an OpenSSH key
 * body. Built from parts so that this file does not match itself.
 */
export const KEY_MATERIAL = new RegExp(
  ["-----BEGIN [A-Z0-9 ]*PRIVATE", " KEY-----|b3BlbnNzaC1rZXkt", "djE"]
    .join(""),
);

/** Fail if a private key is anywhere in a value. */
export function assertNoKeyMaterial(value: unknown, where = "value") {
  if (KEY_MATERIAL.test(JSON.stringify(value) ?? "")) {
    throw new Error("key material in " + where);
  }
}

interface HostContext {
  definition: { name: string };
  writeResource: (
    spec: string,
    name: string,
    value: Record<string, unknown>,
  ) => Promise<unknown>;
  readModelData: (
    behavior: string,
    spec?: string,
  ) => Promise<{ name: string; attributes: Record<string, unknown> }[]>;
}

/**
 * Write a machine's `@swamp/ssh` host entry with its private key, and return
 * its SSH target. The key goes to swamp as a sensitive field, so the record
 * holds a vault reference and the target names that vault key. With `jump`,
 * the entry reaches the machine through `jumpProxyCommand(jump)` and the
 * target carries the jump.
 */
export async function writeSshHost(
  context: HostContext,
  fleet: string,
  host: Omit<SshHost, "transport"> & {
    transport: Omit<
      SshHost["transport"],
      "kind" | "identitiesOnly" | "proxyCommand"
    >;
  },
  jump?: SshJump,
): Promise<{ handle: unknown; target: SshTarget }> {
  const record = sshHost.parse({
    ...host,
    transport: {
      ...host.transport,
      kind: "ssh",
      identitiesOnly: true,
      ...jump ? { proxyCommand: jumpProxyCommand(jump) } : {},
    },
  });
  const instance = sshHostRecord(record.name);
  const handle = await context.writeResource("sshHost", instance, record);
  const stored = (await context.readModelData(
    context.definition.name,
    "sshHost",
  )).find((r) => r.name === instance);
  const transport = stored?.attributes.transport as
    | Record<string, unknown>
    | undefined;
  const key = vaultReference(transport?.identityContent);
  if (!key) throw new Error("the private key was not stored in a vault");
  const hostKey = record.transport.hostKeys[0];
  const target = sshTarget.parse({
    address: record.address,
    port: record.transport.port,
    user: record.transport.user,
    hostKey,
    hostKeyFingerprint: await fingerprint(hostKey),
    key,
    fleet,
    host: record.name,
    ...jump ? { jump } : {},
  });
  return { handle, target };
}

/** A record handle, as `runModel` returns it: swamp gives its version. */
export interface RecordHandle {
  name: string;
  version?: number;
}
interface StoredRecord {
  name: string;
  version?: number;
  attributes: Record<string, unknown>;
}
export interface RecordContext {
  readModelData: (behavior: string, spec?: string) => Promise<StoredRecord[]>;
  /** swamp's data query. A predicate that names `version` reads history. */
  queryData?: (predicate: string) => Promise<unknown[]>;
}

/**
 * The records a `runModel` call wrote, of one spec, in the order of its
 * handles: exactly the versions the handles name.
 *
 * `runModel` holds the called behavior's lock until the method ends, not until
 * its caller has read the result, and `readModelData` returns each name's
 * newest version. When two callers share a behavior that writes one name, the
 * newest may be the other's by then. So a record is taken as it is only when
 * its version is the handle's; else that version is read from the history, and
 * one that is not there is an error, never another's record.
 */
export async function writtenRecords(
  context: RecordContext,
  behavior: string,
  spec: string,
  handles: RecordHandle[],
): Promise<StoredRecord[]> {
  const newest = new Map(
    (await context.readModelData(behavior, spec)).map((r) => [r.name, r]),
  );
  const found: StoredRecord[] = [];
  const seen = new Set<string>();
  for (const { name, version } of handles) {
    const record = newest.get(name);
    // A record of another spec, or one that is gone.
    if (!record || seen.has(name)) continue;
    seen.add(name);
    if (
      version === undefined || record.version === undefined ||
      record.version === version
    ) {
      found.push(record);
      continue;
    }
    const exact = await context.queryData?.(
      "modelName == " + JSON.stringify(behavior) + " && name == " +
        JSON.stringify(name) + " && version == " + version,
    ) as StoredRecord[] | undefined;
    if (
      exact?.length !== 1 || exact[0].name !== name ||
      exact[0].version !== version
    ) {
      throw new Error(
        "record " + name + " of " + behavior +
          " was replaced before it was read",
      );
    }
    found.push(exact[0]);
  }
  return found;
}

const LOCK_TIMEOUT = /^Lock ".+" .*timed out after \d+ ?ms/;
/** How often a call waits for a busy behavior: 60 s each, by default. */
export const LOCK_TRIES = 5;

/**
 * `runModel`, for a behavior that others call too. swamp runs one method of a
 * behavior at a time, and a call that waited 60 seconds
 * (`SWAMP_LOCK_TIMEOUT_MS`) for its turn ends with an error, before the method
 * started. That is no answer about the machine, so the call waits again. Each
 * try counts towards swamp's 100 calls in one execution, so they are few.
 */
export async function callShared<
  O,
  R extends { ok: true } | { ok: false; error: { message: string } },
>(runModel: (options: O) => Promise<R>, options: O): Promise<R> {
  for (let tries = 1;; tries++) {
    const result = await runModel(options);
    if (
      result.ok || tries === LOCK_TRIES ||
      !LOCK_TIMEOUT.test(String(result.error?.message))
    ) return result;
  }
}

interface RunContext {
  runModel?: (options: {
    definition: string;
    method: string;
    arguments?: Record<string, unknown>;
  }) => Promise<
    | {
      ok: true;
      resources: (RecordHandle & { tags?: Record<string, string> })[];
    }
    | { ok: false; error: { message: string } }
  >;
}

/**
 * Run one `@swamp/ssh` method on a target's machine and return the handles
 * it wrote. The caller's package lists `@swamp/ssh` in its manifest
 * `dependencies`.
 */
export async function sshRun(
  context: RunContext,
  target: SshTarget,
  method: string,
  args: Record<string, unknown> = {},
) {
  const { fleet, host } = sshTarget.parse(target);
  if (!context.runModel) throw new Error("runModel is not available here");
  const result = await callShared(context.runModel, {
    definition: fleet,
    method,
    arguments: { ...args, hosts: "name:" + host },
  });
  if (!result.ok) {
    throw new Error("ssh " + method + " failed: " + result.error.message);
  }
  return result.resources;
}
