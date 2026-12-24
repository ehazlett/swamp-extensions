/**
 * Test fixture: a provider that follows the contract against the harness
 * sshd. Every machine is the same sshd, reached with its own key. `ensure`
 * returns an operation; the first `inspectOperation` finishes it.
 */
import { z } from "npm:zod@4";
import {
  assertOwnPaths,
  type Machine,
  machineName,
  type MachineResources,
  methodArguments,
  networkPathsRecord,
  type OperationHandle,
  resources,
  sshHostRecord,
  type SshTarget,
  writeSshHost,
} from "./contract.ts";

const globals = z.strictObject({
  stateDir: z.string().startsWith("/"),
  /** The `@swamp/ssh` definition that reads this behavior's host records. */
  fleet: z.string().min(1),
  address: z.string(),
  port: z.int(),
  user: z.string(),
  hostKey: z.string(),
  authorizedKeys: z.string().startsWith("/"),
});

interface Entry {
  machine: Machine;
  size: MachineResources;
  publicKey?: string;
}
type State = Record<string, Entry>;

interface Context {
  globalArgs: z.infer<typeof globals>;
  definition: { name: string };
  writeResource: (
    spec: string,
    name: string,
    value: Record<string, unknown>,
  ) => Promise<unknown>;
  deleteResource?: (name: string) => Promise<void>;
  readModelData: (
    behavior: string,
    spec?: string,
  ) => Promise<{ name: string; attributes: Record<string, unknown> }[]>;
}

async function load(dir: string): Promise<State> {
  try {
    return JSON.parse(await Deno.readTextFile(dir + "/machines.json"));
  } catch {
    return {};
  }
}
function save(dir: string, state: State) {
  return Deno.writeTextFile(dir + "/machines.json", JSON.stringify(state));
}

/** Make a key pair, keep nothing on disk, and return both halves. */
async function newKey(dir: string) {
  const path = dir + "/key-" + crypto.randomUUID();
  const made = await new Deno.Command("ssh-keygen", {
    args: ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", path],
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).output();
  if (!made.success) throw new Error("ssh-keygen failed");
  try {
    return {
      privateKey: await Deno.readTextFile(path),
      publicKey: (await Deno.readTextFile(path + ".pub")).trim(),
    };
  } finally {
    await Deno.remove(path);
    await Deno.remove(path + ".pub");
  }
}

async function authorize(file: string, key: string, present: boolean) {
  const lines = (await Deno.readTextFile(file)).split("\n").filter((l) =>
    l !== "" && l !== key
  );
  if (present) lines.push(key);
  await Deno.writeTextFile(file, lines.map((l) => l + "\n").join(""));
}

async function entry(context: Context, args: { machine: Machine["identity"] }) {
  const g = globals.parse(context.globalArgs);
  const state = await load(g.stateDir);
  const name = await machineName(args.machine);
  const absent: Machine = {
    identity: args.machine,
    name,
    state: "absent",
    addresses: [],
  };
  return { g, state, name, found: state[name], absent };
}

async function written(
  context: Context,
  machine: Machine,
  more: unknown[] = [],
) {
  const handle = await context.writeResource("machine", machine.name, machine);
  return { dataHandles: [handle, ...more] };
}

/** start and stop finish at once and return the verified end state. */
function power(from: "running" | "stopped", to: "running" | "stopped") {
  return async (
    args: z.infer<typeof methodArguments.startMachine>,
    context: Context,
  ) => {
    const { g, state, found } = await entry(context, args);
    const allowed: string[] = [from, to];
    if (!found || !allowed.includes(found.machine.state)) {
      throw new Error("machine is not " + from);
    }
    found.machine.state = to;
    await save(g.stateDir, state);
    return written(context, found.machine);
  };
}

export const model = {
  type: "@test/provider",
  version: "2026.12.17.1",
  globalArguments: globals,
  resources,
  methods: {
    capabilities: {
      description: "What this fixture offers",
      arguments: methodArguments.capabilities,
      async execute(_args: Record<string, never>, context: Context) {
        const handle = await context.writeResource(
          "capabilities",
          "capabilities",
          {
            images: ["loopback"],
            sizeClasses: [{ name: "small", cpus: 1, memoryMb: 512, diskGb: 4 }],
            limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
            networks: ["loopback"],
            features: ["stop"],
          },
        );
        return { dataHandles: [handle] };
      },
    },
    ensureMachine: {
      description: "Return the machine, or start making it",
      arguments: methodArguments.ensureMachine,
      async execute(
        args: z.infer<typeof methodArguments.ensureMachine>,
        context: Context,
      ) {
        const { g, state, name, found, absent } = await entry(context, args);
        if (found) return written(context, found.machine);
        const operation: OperationHandle = {
          id: "op-" + crypto.randomUUID(),
          kind: "ensure",
          machine: args.machine,
        };
        const machine: Machine = { ...absent, state: "pending", operation };
        state[name] = { machine, size: args.size };
        await save(g.stateDir, state);
        return written(context, machine);
      },
    },
    inspectOperation: {
      description: "Finish a pending operation and report it",
      arguments: methodArguments.inspectOperation,
      async execute(
        args: z.infer<typeof methodArguments.inspectOperation>,
        context: Context,
      ) {
        const { g, state, name, found } = await entry(context, args.operation);
        const instance = "operation-" + args.operation.id;
        if (found?.machine.operation?.id !== args.operation.id) {
          const known = found?.machine.providerId === args.operation.id;
          const handle = await context.writeResource("operation", instance, {
            operation: args.operation,
            status: known ? "succeeded" : "failed",
            ...known ? {} : { diagnostic: "unknown operation" },
          });
          return { dataHandles: [handle] };
        }
        const key = await newKey(g.stateDir);
        await authorize(g.authorizedKeys, key.publicKey, true);
        const { handle: host, target } = await writeSshHost(context, g.fleet, {
          name,
          address: g.address,
          tags: [found.machine.identity.cluster],
          transport: {
            user: g.user,
            port: g.port,
            hostKeys: [g.hostKey],
            identityContent: key.privateKey,
          },
        });
        const ssh: SshTarget = target;
        found.publicKey = key.publicKey;
        found.machine = {
          identity: found.machine.identity,
          name,
          state: "running",
          providerId: args.operation.id,
          addresses: [g.address],
          resources: found.size,
          ssh,
        };
        await save(g.stateDir, state);
        const handle = await context.writeResource("operation", instance, {
          operation: args.operation,
          status: "succeeded",
        });
        return { dataHandles: [handle, host] };
      },
    },
    inspectMachine: {
      description: "Report one machine",
      arguments: methodArguments.inspectMachine,
      async execute(
        args: z.infer<typeof methodArguments.inspectMachine>,
        context: Context,
      ) {
        const { found, absent } = await entry(context, args);
        return written(context, found?.machine ?? absent);
      },
    },
    startMachine: {
      description: "Start a stopped machine",
      arguments: methodArguments.startMachine,
      execute: power("stopped", "running"),
    },
    stopMachine: {
      description: "Stop a running machine",
      arguments: methodArguments.stopMachine,
      execute: power("running", "stopped"),
    },
    deleteMachine: {
      description: "Remove the machine, its key and its host entry",
      arguments: methodArguments.deleteMachine,
      async execute(
        args: z.infer<typeof methodArguments.deleteMachine>,
        context: Context,
      ) {
        const { g, state, name, found, absent } = await entry(context, args);
        if (found) {
          if (found.publicKey) {
            await authorize(g.authorizedKeys, found.publicKey, false);
            await context.deleteResource?.(sshHostRecord(name));
          }
          delete state[name];
          await save(g.stateDir, state);
        }
        return written(context, absent);
      },
    },
    rotateKey: {
      description: "Refused: this fixture has no rotate-key feature",
      arguments: methodArguments.rotateKey,
      execute: (
        _args: z.infer<typeof methodArguments.rotateKey>,
        _context: Context,
      ): Promise<never> =>
        Promise.reject(new Error("this provider cannot rotate a key")),
    },
    setNetworkPaths: {
      description: "Record the paths: this fixture manages no network",
      arguments: methodArguments.setNetworkPaths,
      async execute(
        args: z.infer<typeof methodArguments.setNetworkPaths>,
        context: Context,
      ) {
        assertOwnPaths(args);
        const { cluster, paths } = args;
        const handle = await context.writeResource(
          "networkPaths",
          await networkPathsRecord(cluster),
          { cluster, status: "unmanaged", paths },
        );
        return { dataHandles: [handle] };
      },
    },
    inspectNetworkPaths: {
      description: "Say nothing of the paths: this fixture manages no network",
      arguments: methodArguments.inspectNetworkPaths,
      async execute(
        args: z.infer<typeof methodArguments.inspectNetworkPaths>,
        context: Context,
      ) {
        assertOwnPaths(args);
        const { cluster, paths } = args;
        const handle = await context.writeResource(
          "networkPaths",
          await networkPathsRecord(cluster),
          { cluster, status: "unmanaged", paths },
        );
        return { dataHandles: [handle] };
      },
    },
    ...Object.fromEntries(
      ([
        "ensurePublicAddress",
        "inspectPublicAddress",
        "deletePublicAddress",
      ] as const)
        .map((method) => [method, {
          description: "Refused: this fixture has no public-address feature",
          arguments: methodArguments[method],
          execute: (_args: unknown, _context: Context): Promise<never> =>
            Promise.reject(new Error("this provider has no public addresses")),
        }]),
    ),
  },
};
