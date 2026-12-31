/**
 * `@ehazlett/aster/provider/ssh`: the machine provider contract over hosts that
 * already exist, in a `@swamp/ssh` fleet. It adds claims, size checks and the
 * contract's shape; the fleet does every SSH call. See README.md.
 */
import { z } from "npm:zod@4";
import {
  assertOwnPaths,
  callShared,
  type Capabilities,
  fingerprint,
  type Machine,
  type MachineIdentity,
  machineIdentity,
  machineName,
  type MachineResources,
  machineResources,
  methodArguments,
  networkPathsRecord,
  type OperationHandle,
  publicKeyLine,
  resources,
  type SshTarget,
  sshTarget,
  vaultRef,
  writtenRecords,
} from "../contract/contract.ts";

/** The one image on offer: whatever the host already runs. */
export const IMAGE = "existing";

const className = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
const selector = z.string().min(1).max(512);

const sizeClass = z.strictObject({
  name: className,
  ...machineResources.shape,
  /** The fleet selector of this class's hosts. Default: `tag:<name>`. */
  hosts: selector.optional(),
});
type SizeClass = z.infer<typeof sizeClass>;

const globals = z.strictObject({
  /** The `@swamp/ssh` behavior that holds the hosts. */
  fleet: z.string().min(1).max(128),
  /** Where the fleet's private key is. A reference, never the key. */
  key: vaultRef,
  sizeClasses: z.array(sizeClass).min(1).max(32).refine(
    (classes) => new Set(classes.map((c) => c.name)).size === classes.length,
    { message: "size class names must be unique" },
  ),
});
type Globals = z.infer<typeof globals>;

const DIMENSIONS = ["cpus", "memoryMb", "diskGb"] as const;

/** What the last probe of a claimed host found. */
const probe = z.strictObject({
  at: z.iso.datetime(),
  reachable: z.boolean(),
  /** Observed on the host. Absent when it could not be reached. */
  resources: machineResources.optional(),
  /** Whether the observed values cover the size class. */
  met: z.boolean().optional(),
  /** The dimensions that fall short of the class. */
  short: z.array(z.enum(DIMENSIONS)).optional(),
});

/** One host of the fleet held for one logical machine. */
export const claim = z.strictObject({
  machine: z.string(),
  identity: machineIdentity,
  fleet: z.string(),
  host: z.string(),
  sizeClass: className,
  size: machineResources,
  claimedAt: z.iso.datetime(),
  probe: probe.optional(),
});
export type Claim = z.infer<typeof claim>;

export type RefusalCode =
  | "unsupported"
  | "no-size-class"
  | "no-free-host"
  | "unpinned"
  | "size-changed"
  | "fleet";

/**
 * A request this provider will not serve. The message is one fixed line: no
 * command output, path or stack.
 */
export class ProviderRefusal extends Error {
  override name = "ProviderRefusal";
  constructor(readonly code: RefusalCode, reason: string) {
    super("refused (" + code + "): " + reason);
  }
}

interface Handle {
  name: string;
  tags?: Record<string, string>;
}
interface DataRecord {
  name: string;
  version?: number;
  attributes: Record<string, unknown>;
}
interface Context {
  globalArgs: unknown;
  definition: { name: string };
  logger: { info(message: string, props?: Record<string, unknown>): void };
  writeResource: (
    spec: string,
    name: string,
    value: Record<string, unknown>,
  ) => Promise<unknown>;
  readModelData: (behavior: string, spec?: string) => Promise<DataRecord[]>;
  queryData?: (predicate: string) => Promise<unknown[]>;
  deleteResource?: (name: string) => Promise<void>;
  runModel?: (options: {
    definition: string;
    method: string;
    arguments?: Record<string, unknown>;
  }) => Promise<
    | { ok: true; resources: Handle[] }
    | { ok: false; error: { message: string } }
  >;
}

/** What `resolve` says about one fleet host. Addressing and facts only. */
const fleetHost = z.object({
  name: z.string(),
  address: z.string(),
  port: z.number().int().optional(),
  user: z.string().optional(),
  attrs: z.record(z.string(), z.unknown()).default({}),
  transport: z.string(),
  hostKeyPolicy: z.string().optional(),
});
type FleetHost = z.infer<typeof fleetHost>;

/** Run one fleet method and return the records it wrote, or null. */
async function fleetRun(
  context: Context,
  fleet: string,
  method: string,
  spec: string,
  args: Record<string, unknown>,
): Promise<DataRecord[] | null> {
  if (!context.runModel) {
    throw new ProviderRefusal("fleet", "runModel is not available here");
  }
  const result = await callShared(context.runModel, {
    definition: fleet,
    method,
    arguments: args,
  });
  if (!result.ok) return null;
  return await writtenRecords(context, fleet, spec, result.resources);
}

/** The fleet hosts a selector matches. No SSH connection is made. */
async function resolve(context: Context, fleet: string, hosts: string) {
  const [selection] = await fleetRun(context, fleet, "resolve", "selection", {
    hosts,
  }) ?? [];
  const parsed = z.array(fleetHost).safeParse(selection?.attributes.hosts);
  if (!parsed.success) {
    throw new ProviderRefusal(
      "fleet",
      "the fleet did not resolve the selector " + JSON.stringify(hosts),
    );
  }
  return parsed.data.toSorted((a, b) => a.name < b.name ? -1 : 1);
}

/** Why a fleet host cannot be handed out, or null when it can. */
function unusable(host: FleetHost): "unpinned" | "shape" | null {
  if (host.transport !== "ssh") return "shape";
  if (host.hostKeyPolicy !== "pinned") return "unpinned";
  const shape = sshTarget.pick({
    address: true,
    port: true,
    user: true,
    host: true,
  }).safeParse({
    address: host.address,
    port: host.port,
    user: host.user,
    host: host.name,
  });
  return shape.success ? null : "shape";
}

function claimRecord(name: string) {
  return "claim-" + name;
}

async function claims(context: Context) {
  const stored = await context.readModelData(context.definition.name, "claim");
  return stored.map((r) => claim.parse(r.attributes));
}

/** The smallest class that covers a requested size. */
function classFor(g: Globals, size: MachineResources): SizeClass {
  const covering = g.sizeClasses
    .filter((c) => DIMENSIONS.every((d) => c[d] >= size[d]))
    .toSorted((a, b) =>
      a.cpus - b.cpus || a.memoryMb - b.memoryMb || a.diskGb - b.diskGb
    );
  if (!covering.length) {
    throw new ProviderRefusal(
      "no-size-class",
      "no size class covers " + size.cpus + " CPUs, " + size.memoryMb +
        " MB memory and " + size.diskGb + " GB disk",
    );
  }
  return covering[0];
}

// One line per value, so a host that prints anything else is not believed.
const PROBE = [
  "echo cpus=$(nproc)",
  "awk '/^MemTotal:/ {print \"memoryKb=\" $2}' /proc/meminfo",
  "df -Pk / | awk 'NR==2 {print \"diskKb=\" $2}'",
].join("; ");

/** Read the probe's three numbers. Null unless all three are there. */
export function parseProbe(stdout: unknown): MachineResources | null {
  if (typeof stdout !== "string") return null;
  const value = (key: string) => {
    const found = new RegExp("^" + key + "=([0-9]{1,15})$", "m").exec(stdout);
    return found ? Number(found[1]) : NaN;
  };
  const parsed = machineResources.safeParse({
    cpus: value("cpus"),
    memoryMb: Math.floor(value("memoryKb") / 1024),
    diskGb: Math.floor(value("diskKb") / 1024 ** 2),
  });
  return parsed.success ? parsed.data : null;
}

/**
 * Look at a claimed host through the fleet: find it, measure it and read its
 * host key. Returns the machine record and the claim with its new probe.
 */
async function observe(context: Context, g: Globals, held: Claim) {
  const base = { identity: held.identity, name: held.machine };
  const at = new Date().toISOString();
  const down = (addresses: string[]) => ({
    machine: { ...base, state: "failed", addresses } satisfies Machine,
    claim: { ...held, probe: { at, reachable: false } } satisfies Claim,
  });

  const [host] = await resolve(context, held.fleet, "name:" + held.host);
  if (!host || host.name !== held.host) return down([]);
  const why = unusable(host);
  if (why === "unpinned") {
    throw new ProviderRefusal(
      "unpinned",
      "the host key of " + held.host + " is not pinned in the fleet",
    );
  }
  if (why) {
    throw new ProviderRefusal(
      "fleet",
      "the fleet host " + held.host + " has no usable address, port and user",
    );
  }
  const target = { hosts: "name:" + held.host, timeoutSec: 30 };
  const [ran] = await fleetRun(context, held.fleet, "exec", "runResult", {
    ...target,
    command: PROBE,
  }) ?? [];
  const observed = parseProbe(ran?.attributes.stdout);
  if (!observed) return down([host.address]);

  const path = host.attrs.hostKeyPath;
  const [seen] = await fleetRun(
    context,
    held.fleet,
    "collect-host-public-key",
    "hostPublicKey",
    { ...target, ...typeof path === "string" ? { hostKeyPath: path } : {} },
  ) ?? [];
  const hostKey = publicKeyLine.safeParse(
    String(seen?.attributes.publicKey ?? "").split(/\s+/).slice(0, 2).join(" "),
  );
  if (!hostKey.success) {
    throw new ProviderRefusal(
      "fleet",
      "the fleet could not read the host key of " + held.host +
        " (set attrs.hostKeyPath on the fleet host)",
    );
  }
  const key = vaultRef.safeParse(host.attrs.key ?? g.key);
  if (!key.success) {
    throw new ProviderRefusal(
      "fleet",
      "attrs.key of " + held.host + " is not a vault and a key name",
    );
  }
  const ssh: SshTarget = sshTarget.parse({
    address: host.address,
    port: host.port,
    user: host.user,
    hostKey: hostKey.data,
    hostKeyFingerprint: await fingerprint(hostKey.data),
    key: key.data,
    fleet: held.fleet,
    host: held.host,
  });
  const short = DIMENSIONS.filter((d) => observed[d] < held.size[d]);
  const machine: Machine = {
    ...base,
    state: "running",
    providerId: held.fleet + "/" + held.host,
    addresses: [host.address],
    resources: observed,
    ssh,
  };
  const next: Claim = {
    ...held,
    probe: {
      at,
      reachable: true,
      resources: observed,
      met: short.length === 0,
      ...short.length ? { short } : {},
    },
  };
  return { machine, claim: next };
}

/** Observe a claimed host and write its machine and claim records. */
async function inspect(context: Context, g: Globals, held: Claim) {
  const seen = await observe(context, g, held);
  const { probe } = seen.claim;
  context.logger.info(
    "{machine} on {host}: {outcome}",
    {
      machine: held.machine,
      host: held.host,
      outcome: !probe?.reachable
        ? "not reachable through the fleet"
        : probe.met
        ? "meets size class " + held.sizeClass
        : "below size class " + held.sizeClass + " in " +
          probe.short?.join(", "),
    },
  );
  const written = await context.writeResource(
    "machine",
    held.machine,
    seen.machine,
  );
  const kept = await context.writeResource(
    "claim",
    claimRecord(held.machine),
    seen.claim,
  );
  return { dataHandles: [written, kept] };
}

async function absent(context: Context, identity: MachineIdentity) {
  const name = await machineName(identity);
  const machine: Machine = { identity, name, state: "absent", addresses: [] };
  return {
    dataHandles: [await context.writeResource("machine", name, machine)],
  };
}

async function held(context: Context, identity: MachineIdentity) {
  const name = await machineName(identity);
  return (await claims(context)).find((c) => c.machine === name) ?? null;
}

// swamp runs one method of a behavior at a time. This keeps claims whole for
// a caller that does not, such as a test that drives the model directly.
const queues = new Map<string, Promise<unknown>>();
function oneAtATime<T>(key: string, run: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(run, run);
  queues.set(key, next.catch(() => {}));
  return next;
}

type Target = z.infer<typeof methodArguments.inspectMachine>;

function noPower(kind: "start" | "stop") {
  return {
    description: "Refused: this provider cannot " + kind + " a host",
    arguments: methodArguments[`${kind}Machine`],
    execute: (_args: Target, _context: Context): Promise<never> =>
      Promise.reject(
        new ProviderRefusal(
          "unsupported",
          "this provider cannot " + kind +
            " a host; its capabilities list no stop feature",
        ),
      ),
  };
}

export const model = {
  type: "@ehazlett/aster/provider/ssh",
  version: "2026.12.24.1",
  // The global arguments have not changed since: a definition made by an
  // earlier version is upgradable, not stranded.
  upgrades: [
    "2026.12.18.2",
    "2026.12.23.1",
    "2026.12.23.2",
    "2026.12.23.3",
    "2026.12.24.1",
  ]
    .map((
      toVersion,
    ) => ({
      toVersion,
      description: "Global arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    })),
  globalArguments: globals,
  resources: {
    // No sshHost: the hosts are already in the operator's fleet.
    capabilities: resources.capabilities,
    machine: resources.machine,
    operation: resources.operation,
    networkPaths: resources.networkPaths,
    claim: {
      description:
        "One fleet host held for one logical machine, and its last probe",
      schema: claim,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    capabilities: {
      description:
        "Report the size classes and limits; no images, networks or create",
      arguments: methodArguments.capabilities,
      execute: async (_args: Record<string, never>, context: Context) => {
        const g = globals.parse(context.globalArgs);
        const largest = (d: typeof DIMENSIONS[number]) =>
          Math.max(...g.sizeClasses.map((c) => c[d]));
        const offer: Capabilities = {
          images: [IMAGE],
          sizeClasses: g.sizeClasses.map(({ name, cpus, memoryMb, diskGb }) => (
            { name, cpus, memoryMb, diskGb }
          )),
          limits: {
            cpus: largest("cpus"),
            memoryMb: largest("memoryMb"),
            diskGb: largest("diskGb"),
          },
          networks: [],
          features: [],
        };
        const written = await context.writeResource(
          "capabilities",
          "capabilities",
          offer,
        );
        return { dataHandles: [written] };
      },
    },
    ensureMachine: {
      description:
        "Return the machine's host, or claim a free pinned host of its size class",
      arguments: methodArguments.ensureMachine,
      execute: (
        args: z.infer<typeof methodArguments.ensureMachine>,
        context: Context,
      ) =>
        oneAtATime(context.definition.name, async () => {
          const g = globals.parse(context.globalArgs);
          if (args.image !== IMAGE) {
            throw new ProviderRefusal(
              "unsupported",
              "this provider installs no image; ask for " + IMAGE,
            );
          }
          if (args.network !== undefined) {
            throw new ProviderRefusal(
              "unsupported",
              "this provider attaches no network",
            );
          }
          const wanted = classFor(g, args.size);
          const name = await machineName(args.machine);
          const all = await claims(context);
          const mine = all.find((c) => c.machine === name);
          if (mine) {
            if (mine.sizeClass !== wanted.name || mine.fleet !== g.fleet) {
              throw new ProviderRefusal(
                "size-changed",
                "the machine holds " + mine.host + " as size class " +
                  mine.sizeClass + "; delete it to claim another",
              );
            }
            return await inspect(context, g, mine);
          }
          const hosts = wanted.hosts ?? "tag:" + wanted.name;
          const matched = await resolve(context, g.fleet, hosts);
          const taken = new Set(
            all.filter((c) => c.fleet === g.fleet).map((c) => c.host),
          );
          const free = matched.filter((h) => !taken.has(h.name));
          const usable = free.filter((h) => !unusable(h));
          if (!usable.length) {
            const unpinned = free.filter((h) => unusable(h) === "unpinned");
            const counts = matched.length + " matched " +
              JSON.stringify(hosts) + ", " + (matched.length - free.length) +
              " claimed, " + unpinned.length + " without a pinned host key";
            throw new ProviderRefusal(
              unpinned.length ? "unpinned" : "no-free-host",
              "no free host for size class " + wanted.name + ": " + counts,
            );
          }
          const { name: _, hosts: __, ...size } = wanted;
          const taking: Claim = {
            machine: name,
            identity: args.machine,
            fleet: g.fleet,
            host: usable[0].name,
            sizeClass: wanted.name,
            size,
            claimedAt: new Date().toISOString(),
          };
          // The claim is on record before anything touches the host.
          await context.writeResource("claim", claimRecord(name), taking);
          context.logger.info("Claimed {host} for {machine}", {
            host: taking.host,
            machine: name,
          });
          return await inspect(context, g, taking);
        }),
    },
    inspectMachine: {
      description:
        "Probe the machine's host: CPU, memory and disk against its size class, and its SSH target",
      arguments: methodArguments.inspectMachine,
      execute: async (args: Target, context: Context) => {
        const g = globals.parse(context.globalArgs);
        const mine = await held(context, args.machine);
        if (!mine) return await absent(context, args.machine);
        return await inspect(context, g, mine);
      },
    },
    inspectOperation: {
      description:
        "Report an operation: each one finished when its method returned",
      arguments: methodArguments.inspectOperation,
      execute: async (
        args: z.infer<typeof methodArguments.inspectOperation>,
        context: Context,
      ) => {
        const g = globals.parse(context.globalArgs);
        const { id, kind, machine } = args.operation as OperationHandle;
        const mine = await held(context, machine);
        // This provider hands out no handle, so the answer is the end state
        // of the machine, looked at now.
        let diagnostic: string | undefined;
        const handles: unknown[] = [];
        if (kind === "start" || kind === "stop") {
          diagnostic = "this provider cannot " + kind + " a host";
        } else if (kind === "rotate-key") {
          diagnostic = "the fleet's keys are the operator's to rotate";
        } else if (kind === "delete") {
          if (mine) diagnostic = "the machine still holds " + mine.host;
        } else if (!mine) {
          diagnostic = "the machine holds no host";
        } else {
          try {
            const seen = await observe(context, g, mine);
            handles.push(
              await context.writeResource(
                "claim",
                claimRecord(mine.machine),
                seen.claim,
              ),
            );
            if (seen.machine.state !== "running") {
              diagnostic = mine.host + " is not reachable through the fleet";
            }
          } catch (e) {
            if (!(e instanceof ProviderRefusal)) throw e;
            diagnostic = e.message.slice(0, 200);
          }
        }
        const written = await context.writeResource(
          "operation",
          "operation-" + id,
          {
            operation: args.operation,
            status: diagnostic ? "failed" : "succeeded",
            ...diagnostic ? { diagnostic } : {},
          },
        );
        return { dataHandles: [written, ...handles] };
      },
    },
    startMachine: noPower("start"),
    stopMachine: noPower("stop"),
    deleteMachine: {
      description:
        "Release the machine's claim. Nothing runs on the host and it is not changed",
      arguments: methodArguments.deleteMachine,
      execute: (args: Target, context: Context) =>
        oneAtATime(context.definition.name, async () => {
          // No fleet call here: releasing a claim never opens a connection.
          const mine = await held(context, args.machine);
          if (mine) {
            if (!context.deleteResource) {
              throw new ProviderRefusal(
                "fleet",
                "claims cannot be deleted here",
              );
            }
            await context.deleteResource(claimRecord(mine.machine));
            context.logger.info("Released {host} from {machine}", {
              host: mine.host,
              machine: mine.machine,
            });
          }
          return await absent(context, args.machine);
        }),
    },
    rotateKey: {
      description: "Refused: the hosts and their keys are the operator's",
      arguments: methodArguments.rotateKey,
      execute: (
        _args: z.infer<typeof methodArguments.rotateKey>,
        _context: Context,
      ): Promise<never> =>
        Promise.reject(
          new ProviderRefusal(
            "unsupported",
            "the fleet's keys are the operator's to rotate",
          ),
        ),
    },
    setNetworkPaths: {
      description:
        "Record the paths a cluster needs. This provider changes no network: " +
        "the operator lets them through",
      arguments: methodArguments.setNetworkPaths,
      execute: async (
        args: z.infer<typeof methodArguments.setNetworkPaths>,
        context: Context,
      ) => {
        assertOwnPaths(args);
        const { cluster, paths } = args;
        const written = await context.writeResource(
          "networkPaths",
          await networkPathsRecord(cluster),
          { cluster, status: "unmanaged", paths },
        );
        return { dataHandles: [written] };
      },
    },
    inspectNetworkPaths: {
      description: "Say that the operator lets the paths through: this " +
        "provider sees no network",
      arguments: methodArguments.inspectNetworkPaths,
      execute: async (
        args: z.infer<typeof methodArguments.inspectNetworkPaths>,
        context: Context,
      ) => {
        assertOwnPaths(args);
        const { cluster, paths } = args;
        const written = await context.writeResource(
          "networkPaths",
          await networkPathsRecord(cluster),
          { cluster, status: "unmanaged", paths },
        );
        return { dataHandles: [written] };
      },
    },
    ...Object.fromEntries(
      ([
        "ensurePublicAddress",
        "inspectPublicAddress",
        "deletePublicAddress",
      ] as const)
        .map((method) => [method, {
          description: "Refused: this provider puts nothing on the internet",
          arguments: methodArguments[method],
          execute: (_args: unknown, _context: Context): Promise<never> =>
            Promise.reject(
              new ProviderRefusal(
                "unsupported",
                "this provider has no public addresses",
              ),
            ),
        }]),
    ),
  },
};
