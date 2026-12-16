import { z } from "npm:zod@4";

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
const dimensions = {
  cpus: z.int().positive(),
  memoryMb: z.int().positive(),
  diskGb: z.int().positive(),
};

// Keep this projection in the exact field order used by planCluster.
const settings = z.strictObject({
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
  target: z.strictObject({
    baseUrl: z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/),
    project: name.max(31),
    network: name,
    image: z.literal("debian-13"),
    credentialRef: z.string().regex(/^vault:[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/),
    limits: z.strictObject(dimensions),
  }),
  policy: z.strictObject({
    simulation: z.literal(true),
    globalExclusion: z.literal(true),
    freshInventory: z.literal(true),
    immutableIdentity: z.literal(true),
    worker: name,
    keyId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
    deadlineMs: z.int().min(50).max(120000),
  }),
});
export type Settings = z.infer<typeof settings>;

export async function digest(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
}

async function validate(input: unknown) {
  const parsed = settings.safeParse(input);
  requireSafe(parsed.success, "invalid simulation configuration");
  const { plan, target, policy } = parsed.data;
  const { digest: expected, ...proposal } = plan;
  const { environment, cluster, serve } = plan;
  const suffix = (await digest([environment, cluster, "serve", 0])).slice(
    0,
    16,
  );
  requireSafe(
    plan.vmName ===
        (environment + "-" + cluster + "-serve").slice(0, 24) + "-" + suffix &&
      expected === await digest([proposal, target]),
    "stale cluster plan",
  );
  requireSafe(
    new URL(target.baseUrl).origin === target.baseUrl,
    "invalid simulation origin",
  );
  requireSafe(
    serve.cpus <= target.limits.cpus &&
      serve.memoryMb <= target.limits.memoryMb &&
      serve.diskGb <= target.limits.diskGb &&
      [512, 1024, 2048, 4096, 8192, 16384].includes(serve.memoryMb) &&
      [4, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64].includes(serve.diskGb),
    "invalid machine size",
  );
  // Bind every phase, including empty, to the approved operator configuration.
  const scope = {
    version: 1,
    environment,
    cluster,
    vmName: plan.vmName,
    serve,
    configDigest: await digest([expected, policy]),
  };
  return { config: parsed.data, scope };
}

const phase = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("empty") }),
  z.strictObject({ status: z.literal("intent") }),
  z.strictObject({ status: z.literal("submitted"), runId: id }),
  z.strictObject({ status: z.literal("bound"), runId: id, machineId: id }),
]);
type Phase = z.infer<typeof phase>;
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

// Operator setup only. Never create or repair a missing checkpoint on apply.
export async function initializeSimulation(dir: string, input: unknown) {
  try {
    const { config, scope } = await validate(input);
    await Deno.mkdir(dir, { mode: 0o700 });
    const options = { createNew: true, mode: 0o600 };
    await Deno.writeTextFile(dir + "/lock", "", options);
    await Deno.writeTextFile(
      dir + "/operator.json",
      JSON.stringify(config),
      options,
    );
    await persist(dir, scope, { status: "empty" });
  } catch {
    throw new ProviderError("cannot initialize simulation");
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
}

export async function withState<T>(
  dir: string,
  expected: string,
  action: (s: Session) => Promise<T>,
) {
  try {
    const info = await Deno.lstat(dir);
    requireSafe(
      info.isDirectory && info.mode !== null && (info.mode & 0o777) === 0o700,
      "invalid simulation directory",
    );
    await privateFile(dir + "/lock");
    using lock = await Deno.open(dir + "/lock", { read: true });
    requireSafe(await lock.tryLock(true), "provider busy");
    const { config, scope } = await validate(
      await read(dir + "/operator.json"),
    );
    requireSafe(config.plan.digest === expected, "stale cluster plan");
    const record = await read(dir + "/checkpoint.json");
    const state = phase.parse(record.state);
    requireSafe(
      JSON.stringify(record.scope) === JSON.stringify(scope) &&
        record.checksum === await digest([scope, state]),
      "checkpoint mismatch",
    );
    return await action({
      config,
      state,
      save: (next) => persist(dir, scope, next),
    });
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError("invalid provider state");
  }
}
