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

export const id = z.string().regex(
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/,
);
const name = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
// Nox takes 1 to 41 characters.
const vmName = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
const dimensions = {
  cpus: z.int().positive(),
  memoryMb: z.int().positive(),
  diskGb: z.int().positive(),
};
const keyFingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);

/**
 * A Nox origin: HTTPS, or plain HTTP on 127.0.0.1 for an offline fake. No
 * path, query, user or fragment.
 */
const origin = z.string().max(256).refine((value) => {
  const url = URL.parse(value);
  return url !== null && url.origin === value && !url.username &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && url.hostname === "127.0.0.1" &&
        url.port !== ""));
}, "an HTTPS origin, or an HTTP origin on 127.0.0.1");

/** `vault:<vault>/<key>`: where the Nox API token is. Never the token. */
export const credentialRef = z.string().regex(
  /^vault:[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/,
);

/** Where Nox is and what it may be asked for. */
export const target = z.strictObject({
  baseUrl: origin,
  project: name.max(31),
  network: name,
  image: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  credentialRef,
  limits: z.strictObject(dimensions),
});
export type Target = z.infer<typeof target>;

/** Where new VMs run, and how long one call may take. */
export const policy = z.strictObject({
  /** The Nox host they run on. Not set: Nox chooses one for each. */
  worker: name.optional(),
  deadlineMs: z.int().min(50).max(120000),
});
export type Policy = z.infer<typeof policy>;

// A machine made through the contract methods. `origin` is the part of the
// provider settings the machine is bound to: it cannot move to another Nox,
// project or worker setting.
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
    worker: name.optional(),
  }),
});
export type MachineSettings = z.infer<typeof machineSettings>;

/** The settings every operation works from. */
export interface Settings {
  name: string;
  size: z.infer<typeof machineResources>;
  image: string;
  network: string;
  target: Target;
  policy: Policy;
  identity: MachineIdentity;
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

/** The provider settings of a call: they are not stored. */
export interface Live {
  target: Target;
  policy: Policy;
}

async function validate(input: unknown, live: Live) {
  const parsed = machineSettings.safeParse(input);
  requireSafe(parsed.success, "invalid provider configuration");
  const { machine, origin } = parsed.data;
  const { target, policy } = live;
  requireSafe(
    machine.name === await machineName(machine.identity),
    "invalid provider configuration",
  );
  requireSafe(
    origin.baseUrl === target.baseUrl && origin.project === target.project &&
      origin.worker === policy.worker &&
      machine.network === target.network && machine.image === target.image,
    "provider settings changed",
  );
  const config: Settings = {
    name: machine.name,
    size: machine.size,
    image: machine.image,
    network: machine.network,
    target,
    policy,
    identity: machine.identity,
  };
  checkSize(config.size, config.target.limits);
  // Bind every phase, including empty, to the settings the machine was made
  // under.
  const scope = {
    version: 3,
    name: config.name,
    size: config.size,
    configDigest: await digest(parsed.data),
  };
  return { config, scope, stored: parsed.data };
}

/** The machine's key in the Nox key library. Public values only. */
const key = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  fingerprint: keyFingerprint,
  /** Its name in the library, when it is not the machine's first name. */
  name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional(),
});
export type LibraryKey = z.infer<typeof key>;
/**
 * An open key rotation. The bound machine's `key` is the one its host record
 * holds: the old one up to `swap`, the new one from `remove` on.
 */
const rotation = z.strictObject({
  id: z.string().min(1).max(128),
  step: z.enum(["add", "prove", "swap", "remove", "refuse", "tidy", "undo"]),
  /** The new key; its library id once the library has it. */
  next: z.strictObject({
    id: key.shape.id.nullable(),
    fingerprint: keyFingerprint,
    name: key.shape.name.unwrap(),
  }).nullable(),
  /** The old key, once the new one took its place. */
  old: key.nullable(),
  /** The run that changes the VM's keys, and the VM's name when it was sent. */
  run: z.strictObject({
    id,
    action: z.enum(["add", "remove"]),
    name: vmName,
  }).nullable(),
  /** Why the new key is taken back. */
  reason: z.string().max(200).nullable(),
});
export type Rotation = z.infer<typeof rotation>;
/** How the last rotation ended. `reason`: it failed, and the old key stays. */
const rotated = z.strictObject({
  id: rotation.shape.id,
  reason: z.string().max(200).nullable(),
});
const action = z.strictObject({
  runId: id,
  kind: z.enum(["start", "stop"]),
  /** The VM's name when the action was sent: its run carries that name. */
  name: vmName,
  done: z.boolean(),
});
/** The create's idempotency key: the same key replays the same create. */
export const requestId = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);

// `machineId` is the VM's immutable Nox `id`, from the create's reply.
const phase = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("empty") }),
  z.strictObject({
    status: z.literal("intent"),
    key,
    requestId,
    /** Nox refused the key for good: an operator has to decide. */
    refused: z.enum(["create request conflict", "create request expired"])
      .optional(),
  }),
  z.strictObject({
    status: z.literal("submitted"),
    key,
    requestId,
    runId: id,
    machineId: id,
  }),
  z.strictObject({
    status: z.literal("bound"),
    key,
    requestId,
    runId: id,
    machineId: id,
    action: action.optional(),
    rotation: rotation.optional(),
    rotated: rotated.optional(),
  }),
  z.strictObject({
    status: z.literal("deleting"),
    key,
    requestId,
    runId: id,
    machineId: id,
    deleteRunId: id.nullable(),
    /** A rotation the delete came upon: its keys go too. */
    rotation: rotation.optional(),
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

async function privateDirectory(dir: string) {
  const info = await Deno.lstat(dir);
  requireSafe(
    info.isDirectory && info.mode !== null && (info.mode & 0o777) === 0o700,
    "invalid state directory",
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
 * Run `action` on one machine's state under its lock, with the provider
 * settings of the call.
 */
export async function withState<T>(
  dir: string,
  live: Live,
  action: (s: Session) => Promise<T>,
) {
  try {
    await privateDirectory(dir);
    await privateFile(dir + "/lock");
    using lock = await Deno.open(dir + "/lock", { read: true });
    requireSafe(await lock.tryLock(true), "provider busy");
    const { config, scope } = await validate(
      await read(dir + "/operator.json"),
      live,
    );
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
        // In the schema's own order, as it is read back: the checksum is of it.
        const parsed = phase.parse(next);
        await persist(dir, scope, parsed);
        current = parsed;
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
