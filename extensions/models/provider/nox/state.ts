/**
 * The provider's private state: one directory per machine with the settings
 * the machine was made under (`operator.json`), a lock and a checkpoint.
 */
import { z } from "npm:zod@4";
import {
  type MachineIdentity,
  machineIdentity,
  machineName,
  machineResources,
} from "../contract/contract.ts";

export class ProviderError extends Error {}
export function requireSafe(
  condition: unknown,
  code: string,
): asserts condition {
  if (!condition) throw new ProviderError(code);
}

export const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const id = z.string().regex(
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/,
);
const name = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
const vmName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const dimensions = {
  cpus: z.int().positive(),
  memoryMb: z.int().positive(),
  diskGb: z.int().positive(),
};
const keyFingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);

/** Where the simulated Nox is and what it may be asked for. */
export const target = z.strictObject({
  baseUrl: z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/),
  project: name.max(31),
  network: name,
  image: z.literal("debian-13"),
  credentialRef: z.string().regex(/^vault:[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/),
  limits: z.strictObject(dimensions),
});
export type Target = z.infer<typeof target>;

/** What the operator vouches for. The machine's SSH key is not part of it. */
export const policy = z.strictObject({
  simulation: z.literal(true),
  globalExclusion: z.literal(true),
  freshInventory: z.literal(true),
  immutableIdentity: z.literal(true),
  worker: name,
  deadlineMs: z.int().min(50).max(120000),
});
export type Policy = z.infer<typeof policy>;

// The cluster package's settings. Keep this projection in the exact field
// order used by planCluster.
const clusterSettings = z.strictObject({
  plan: z.strictObject({
    schemaVersion: z.literal(1),
    environment: name,
    cluster: name,
    provider: name,
    serve: z.strictObject({ execution: z.literal("local"), ...dimensions }),
    workerPools: z.tuple([]),
    vmName: name,
    resolvedVersion: z.string().regex(/^\d{8}\.\d{6}\.\d+-sha\.[a-f0-9]{8}$/),
    digest: hash,
  }),
  target,
  policy,
});

// A machine made through the contract methods. `origin` is the part of the
// provider settings the machine is bound to: it cannot move to another Nox,
// project or worker.
const machineSettings = z.strictObject({
  machine: z.strictObject({
    identity: machineIdentity,
    name: vmName,
    size: machineResources,
    image: target.shape.image,
    network: name,
  }),
  origin: z.strictObject({
    baseUrl: target.shape.baseUrl,
    project: target.shape.project,
    worker: name,
  }),
});
export type MachineSettings = z.infer<typeof machineSettings>;

/** The settings every operation works from, whichever way they were given. */
export interface Settings {
  /** What the caller must present: a plan digest, or the machine's own. */
  digest: string;
  name: string;
  size: z.infer<typeof machineResources>;
  image: string;
  network: string;
  target: Target;
  policy: Policy;
  /** Set for a machine of the cluster package. */
  plan?: z.infer<typeof clusterSettings>["plan"];
  identity?: MachineIdentity;
}

export async function digest(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
}

function checkSize(size: Settings["size"], limits: Target["limits"]) {
  requireSafe(
    size.cpus <= limits.cpus && size.memoryMb <= limits.memoryMb &&
      size.diskGb <= limits.diskGb &&
      [512, 1024, 2048, 4096, 8192, 16384].includes(size.memoryMb) &&
      [4, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64].includes(size.diskGb),
    "invalid machine size",
  );
}

/** The provider settings of a contract call: they are not stored. */
export interface Live {
  target: Target;
  policy: Policy;
}

async function validate(input: unknown, live?: Live) {
  const parsed = live
    ? machineSettings.safeParse(input)
    : clusterSettings.safeParse(input);
  requireSafe(parsed.success, "invalid simulation configuration");
  let config: Settings;
  let bound: unknown;
  if ("plan" in parsed.data) {
    const { plan, target, policy } = parsed.data;
    const { digest: expected, ...proposal } = plan;
    const { environment, cluster, serve } = plan;
    const suffix = (await digest([environment, cluster, "serve", 0])).slice(
      0,
      16,
    );
    requireSafe(
      plan.vmName ===
          (environment + "-" + cluster + "-serve").slice(0, 24) + "-" +
            suffix &&
        expected === await digest([proposal, target]),
      "stale cluster plan",
    );
    const { execution: _, ...size } = serve;
    config = {
      digest: expected,
      name: plan.vmName,
      size,
      image: target.image,
      network: target.network,
      target,
      policy,
      plan,
    };
    bound = policy;
  } else {
    const { machine, origin } = parsed.data;
    const { target, policy } = live!;
    requireSafe(
      machine.name === await machineName(machine.identity),
      "invalid simulation configuration",
    );
    requireSafe(
      origin.baseUrl === target.baseUrl && origin.project === target.project &&
        origin.worker === policy.worker,
      "provider settings changed",
    );
    requireSafe(
      machine.network === target.network && machine.image === target.image,
      "provider settings changed",
    );
    config = {
      digest: await digest(parsed.data),
      name: machine.name,
      size: machine.size,
      image: machine.image,
      network: machine.network,
      target,
      policy,
      identity: machine.identity,
    };
    bound = origin;
  }
  requireSafe(
    new URL(config.target.baseUrl).origin === config.target.baseUrl,
    "invalid simulation origin",
  );
  checkSize(config.size, config.target.limits);
  // Bind every phase, including empty, to the settings the machine was made
  // under.
  const scope = {
    version: 2,
    name: config.name,
    size: config.size,
    configDigest: await digest([config.digest, bound]),
  };
  return { config, scope, stored: parsed.data };
}

/** The machine's key in the Nox key library. Public values only. */
const key = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  fingerprint: keyFingerprint,
});
export type LibraryKey = z.infer<typeof key>;
const action = z.strictObject({
  runId: id,
  kind: z.enum(["start", "stop"]),
  done: z.boolean(),
});

const phase = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("empty") }),
  z.strictObject({ status: z.literal("intent"), key }),
  z.strictObject({ status: z.literal("submitted"), key, runId: id }),
  z.strictObject({
    status: z.literal("bound"),
    key,
    runId: id,
    machineId: id,
    action: action.optional(),
  }),
  z.strictObject({
    status: z.literal("deleting"),
    key,
    runId: id,
    machineId: id,
    deleteRunId: id.nullable(),
  }),
]);
export type Phase = z.infer<typeof phase>;
type Scope = Awaited<ReturnType<typeof validate>>["scope"];

async function persist(dir: string, scope: Scope, state: Phase) {
  const temp = dir + "/" + crypto.randomUUID() + ".tmp";
  const checksum = await digest([scope, state]);
  try {
    await Deno.writeTextFile(temp, JSON.stringify({ scope, state, checksum }), {
      createNew: true,
      mode: 0o600,
    });
    using file = await Deno.open(temp, { write: true });
    await file.sync();
    await Deno.rename(temp, dir + "/checkpoint.json");
    using parent = await Deno.open(dir, { read: true });
    await parent.sync();
  } catch {
    await Deno.remove(temp).catch(() => {});
    throw new ProviderError("checkpoint write failed");
  }
}

async function populate(dir: string, stored: unknown, scope: Scope) {
  const options = { createNew: true, mode: 0o600 };
  await Deno.writeTextFile(dir + "/lock", "", options);
  await Deno.writeTextFile(
    dir + "/operator.json",
    JSON.stringify(stored),
    options,
  );
  await persist(dir, scope, { status: "empty" });
}

/**
 * Operator setup of a cluster-package machine. Never create or repair a
 * missing checkpoint on apply.
 */
export async function initializeSimulation(dir: string, input: unknown) {
  try {
    const { scope, stored } = await validate(input);
    await Deno.mkdir(dir, { mode: 0o700 });
    await populate(dir, stored, scope);
  } catch {
    throw new ProviderError("cannot initialize simulation");
  }
}

async function privateDirectory(dir: string) {
  const info = await Deno.lstat(dir);
  requireSafe(
    info.isDirectory && info.mode !== null && (info.mode & 0o777) === 0o700,
    "invalid simulation directory",
  );
}

/** The directory of one machine under the provider's state directory. */
export function machineDir(root: string, machine: string) {
  return root + "/" + vmName.parse(machine);
}

export async function exists(dir: string) {
  try {
    await Deno.lstat(dir);
    return true;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return false;
    throw new ProviderError("invalid provider state");
  }
}

/**
 * Start the state of a machine the contract methods are about to make. The
 * directory appears whole or not at all, and an existing one is left alone.
 * A lost directory cannot lead to a second machine: with no checkpoint, a VM
 * of that name is a collision.
 */
export async function initializeMachine(
  root: string,
  input: MachineSettings,
  live: Live,
) {
  let temp = "";
  try {
    await privateDirectory(root);
    const { scope, stored } = await validate(input, live);
    const dir = machineDir(root, input.machine.name);
    if (await exists(dir)) return;
    temp = root + "/.new-" + crypto.randomUUID();
    await Deno.mkdir(temp, { mode: 0o700 });
    await populate(temp, stored, scope);
    await Deno.rename(temp, dir).catch(async (e) => {
      if (!await exists(dir)) throw e;
    });
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError("cannot initialize machine state");
  } finally {
    if (temp) await Deno.remove(temp, { recursive: true }).catch(() => {});
  }
}

async function privateFile(path: string) {
  const info = await Deno.lstat(path);
  requireSafe(
    info.isFile && info.mode !== null && (info.mode & 0o777) === 0o600 &&
      info.size <= 65536,
    "invalid private file",
  );
}
async function read(path: string) {
  await privateFile(path);
  return JSON.parse(await Deno.readTextFile(path));
}

export interface Session {
  config: Settings;
  state: Phase;
  save: (next: Phase) => Promise<void>;
  /** Remove the machine's state once the machine and its key are gone. */
  forget: () => Promise<void>;
}

/**
 * Run `action` on one machine's state under its lock. `expected` is the plan
 * digest of a cluster-package machine, or the provider settings of a contract
 * call.
 */
export async function withState<T>(
  dir: string,
  expected: string | Live,
  action: (s: Session) => Promise<T>,
) {
  try {
    await privateDirectory(dir);
    await privateFile(dir + "/lock");
    using lock = await Deno.open(dir + "/lock", { read: true });
    requireSafe(await lock.tryLock(true), "provider busy");
    const live = typeof expected === "string" ? undefined : expected;
    const { config, scope } = await validate(
      await read(dir + "/operator.json"),
      live,
    );
    requireSafe(live || config.digest === expected, "stale cluster plan");
    const record = await read(dir + "/checkpoint.json");
    const state = phase.parse(record.state);
    requireSafe(
      JSON.stringify(record.scope) === JSON.stringify(scope) &&
        record.checksum === await digest([scope, state]),
      "checkpoint mismatch",
    );
    let current = state;
    return await action({
      config,
      get state() {
        return current;
      },
      save: async (next) => {
        await persist(dir, scope, next);
        current = next;
      },
      forget: async () => {
        try {
          for (const file of ["checkpoint.json", "operator.json", "lock"]) {
            await Deno.remove(dir + "/" + file);
          }
          await Deno.remove(dir);
        } catch {
          throw new ProviderError("state removal failed");
        }
      },
    });
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError("invalid provider state");
  }
}
