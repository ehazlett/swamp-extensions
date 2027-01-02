/** Standalone cluster planning and the input guard for mutating methods. */
import {
  type MachineIdentity,
  machineName,
} from "../../provider/contract/contract.ts";
import { release } from "../serve/state.ts";

type Fields = Record<string, unknown>;

function requireInput(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// Only consult own properties. Never include arbitrary keys or values in errors.
function fields(
  value: unknown,
  path: string,
  allowed?: readonly string[],
): Fields {
  requireInput(
    value !== null && typeof value === "object" && !Array.isArray(value),
    `${path} must be an object`,
  );
  const result: Fields = Object.create(null);
  for (const key of Object.keys(value)) {
    requireInput(
      !allowed || allowed.includes(key),
      `${path} contains an unsupported field`,
    );
    result[key] = (value as Fields)[key];
  }
  return result;
}

function name(value: unknown, path: string): string {
  requireInput(
    typeof value === "string" && /^[a-z][a-z0-9-]{0,40}$/.test(value),
    `${path} must be a lowercase name of 1 to 41 characters`,
  );
  return value;
}

function size(value: unknown, path: string): number {
  requireInput(
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
    `${path} must be a positive integer`,
  );
  return value;
}

const resources = ["cpus", "memoryMb", "diskGb"] as const;

function sizes(input: Fields, path: string) {
  return {
    cpus: size(input.cpus, `${path}.cpus`),
    memoryMb: size(input.memoryMb, `${path}.memoryMb`),
    diskGb: size(input.diskGb, `${path}.diskGb`),
  };
}

/** At most this many replicas in one cluster: the apply workflow's worker slots. */
export const MAX_WORKERS = 8;
/** At most this many pools in one cluster: the apply workflow's placement slots. */
export const MAX_POOLS = 8;
const labelKey = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,62}$/;
const labelValue = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

type SpecPool =
  & { name: string; replicas: number; labels: Record<string, string> }
  & ({ sizeClass: string } | {
    cpus: number;
    memoryMb: number;
    diskGb: number;
  });

/** A pool as the spec gives it: a size class or explicit sizes. */
function parsePool(value: unknown, path: string): SpecPool {
  const pool = fields(value, path, [
    "name",
    "replicas",
    "sizeClass",
    "labels",
    ...resources,
  ]);
  const poolName = name(pool.name, `${path}.name`);
  requireInput(poolName.length <= 30, `${path}.name exceeds 30 characters`);
  const replicas = size(pool.replicas, `${path}.replicas`);
  const labels = fields(pool.labels ?? {}, `${path}.labels`);
  const entries = Object.entries(labels);
  requireInput(entries.length <= 15, `${path}.labels has more than 15 labels`);
  for (const [key, v] of entries) {
    requireInput(
      labelKey.test(key) && typeof v === "string" && labelValue.test(v),
      `${path}.labels must map label keys to label values`,
    );
    // Every worker of the pool carries pool=<name>: the cluster's own label.
    requireInput(key !== "pool", `${path}.labels may not set pool`);
  }
  const given = resources.filter((r) => Object.hasOwn(pool, r));
  if (Object.hasOwn(pool, "sizeClass")) {
    requireInput(
      given.length === 0,
      `${path} takes a size class or sizes, not both`,
    );
    return {
      name: poolName,
      replicas,
      sizeClass: name(pool.sizeClass, `${path}.sizeClass`),
      labels: Object.fromEntries(entries) as Record<string, string>,
    };
  }
  return {
    name: poolName,
    replicas,
    ...sizes(pool, path),
    labels: Object.fromEntries(entries) as Record<string, string>,
  };
}

function parseDesired(value: unknown) {
  const spec = fields(value, "environment", [
    "name",
    "provider",
    "swampProfile",
    "clusters",
  ]);
  requireInput(
    Array.isArray(spec.clusters) && spec.clusters.length === 1,
    "clusters must contain exactly one cluster",
  );
  const cluster = fields(spec.clusters[0], "clusters[0]", [
    "name",
    "serve",
    "workerPools",
  ]);
  const clusterName = name(cluster.name, "clusters[0].name");
  const given = Object.hasOwn(cluster, "workerPools")
    ? cluster.workerPools
    : [];
  requireInput(
    Array.isArray(given) && given.length <= MAX_POOLS,
    `clusters[0].workerPools must be a list of at most ${MAX_POOLS} pools`,
  );
  const pools = given.map((p, i) =>
    parsePool(p, `clusters[0].workerPools[${i}]`)
  );
  requireInput(
    new Set(pools.map((p) => p.name)).size === pools.length,
    "clusters[0].workerPools names must be unique",
  );
  requireInput(
    pools.reduce((n, p) => n + p.replicas, 0) <= MAX_WORKERS,
    `clusters[0].workerPools may have at most ${MAX_WORKERS} replicas in all`,
  );
  const serve = fields(cluster.serve, "serve", [
    "execution",
    "schedules",
    "activity",
    ...resources,
  ]);
  for (const key of ["schedules", "activity"]) {
    requireInput(
      serve[key] === undefined || serve[key] === true,
      `serve.${key} must be true or left out`,
    );
  }
  requireInput(
    serve.execution === "local" || serve.execution === "remote-only",
    "serve.execution must be local or remote-only",
  );
  requireInput(
    serve.execution === "local" || pools.length > 0,
    "serve.execution remote-only needs a worker pool",
  );
  requireInput(spec.swampProfile === "stable", "swampProfile must be stable");

  return {
    environment: name(spec.name, "name"),
    cluster: clusterName,
    provider: name(spec.provider, "provider"),
    serve: {
      execution: serve.execution as "local" | "remote-only",
      ...serve.schedules ? { schedules: true as const } : {},
      ...serve.activity ? { activity: true as const } : {},
      ...sizes(serve, "serve"),
    },
    pools,
  };
}

function resolveVersion(config: Fields): string {
  const pin = fields(config.profiles, "operator profiles for stable").stable;
  const error =
    "profiles.stable must pin an exact Swamp build (YYYYMMDD.HHMMSS.patch-sha.0123abcd)";
  requireInput(typeof pin === "string", error);
  const parts =
    /^([1-9]\d{3})(\d{2})(\d{2})\.([01]\d|2[0-3])([0-5]\d)([0-5]\d)\.(0|[1-9]\d*)-sha\.[0-9a-f]{8}$/
      .exec(pin);
  requireInput(parts, error);
  const [, year, month, day] = parts;
  const date = `${year}-${month}-${day}`;
  const timestamp = Date.parse(date + "T00:00:00Z");
  requireInput(
    Number.isFinite(timestamp) &&
      new Date(timestamp).toISOString().startsWith(date),
    error,
  );
  return pin;
}

const made = [
  "baseUrl",
  "project",
  "network",
  "image",
  "credentialRef",
  "limits",
] as const;
const existing = ["hosts", "sizeClass", "limits"] as const;
// Images this package knows the smallest disk of, in GiB.
const minimumDisk: Record<string, number> = { "debian-13": 3 };

/**
 * The operator's entry for one provider. Two shapes are admitted, told apart
 * by their fields and never by a provider type:
 *
 * - a provider that makes machines: an API origin, a project, one network, one
 *   image, a credential reference and limits;
 * - a provider over hosts that already exist: a host selector, a size class
 *   and limits. It has no image and no network.
 *
 * Either may name the provider behavior. Without `behavior` it is the entry's
 * own name.
 */
function providerConfig(config: Fields, provider: string) {
  const providers = fields(config.providers, "operator providers");
  requireInput(Object.hasOwn(providers, provider), "unknown provider");
  const entry = fields(providers[provider], "provider");
  const owned = Object.hasOwn(entry, "hosts") ||
    Object.hasOwn(entry, "sizeClass");
  const target = fields(providers[provider], "provider", [
    "behavior",
    ...owned ? existing : made,
  ]);
  const behavior = target.behavior ?? provider;
  requireInput(
    typeof behavior === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(behavior),
    "provider.behavior must be a behavior name",
  );
  const limits = sizes(
    fields(target.limits, "provider.limits", resources),
    "provider.limits",
  );
  if (owned) {
    const { hosts } = target;
    requireInput(
      typeof hosts === "string" && /^[\x21-\x7e]{1,512}$/.test(hosts),
      "provider.hosts must be a host selector",
    );
    return {
      behavior,
      hosts,
      sizeClass: name(target.sizeClass, "provider.sizeClass"),
      limits,
    };
  }
  const { baseUrl, credentialRef, image } = target;
  const url = typeof baseUrl === "string" ? URL.parse(baseUrl) : null;
  requireInput(
    typeof baseUrl === "string" && url &&
      (baseUrl === url.origin || baseUrl === url.origin + "/") &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && url.hostname === "127.0.0.1")),
    "provider.baseUrl must be an HTTPS origin or an offline HTTP origin on 127.0.0.1",
  );
  requireInput(
    typeof credentialRef === "string" &&
      /^vault:[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(credentialRef),
    "provider.credentialRef must be a vault reference",
  );
  requireInput(
    typeof image === "string" && Object.hasOwn(minimumDisk, image),
    "provider.image has no supported disk minimum",
  );
  const project = name(target.project, "provider.project");
  requireInput(project.length <= 31, "provider.project exceeds 31 characters");

  return {
    behavior,
    baseUrl: url.origin,
    project,
    network: name(target.network, "provider.network"),
    image,
    credentialRef,
    limits,
  };
}

type Sizes = ReturnType<typeof sizes>;

/** The operator's size classes: `{name: {cpus, memoryMb, diskGb}}`. */
function sizeClasses(config: Fields): Record<string, Sizes> {
  if (!Object.hasOwn(config, "sizeClasses")) return {};
  const classes = fields(config.sizeClasses, "operator sizeClasses");
  const result: Record<string, Sizes> = {};
  for (const [key, value] of Object.entries(classes)) {
    name(key, "operator sizeClasses name");
    result[key] = sizes(
      fields(value, "operator sizeClasses entry", resources),
      "operator sizeClasses entry",
    );
  }
  return result;
}
/** Every field but `behavior` and `limits` belongs to one of the two shapes. */
export type ProviderConfig = {
  behavior: string;
  limits: Sizes;
  baseUrl?: string;
  project?: string;
  network?: string;
  image?: string;
  credentialRef?: string;
  hosts?: string;
  sizeClass?: string;
};

// The sizes a machine can be made in: custom choices and presets (10 and 40
// GiB). Hosts that already exist are whatever size they are.
function checkShape(shape: Sizes, target: ProviderConfig, path = "serve") {
  for (const field of resources) {
    requireInput(
      shape[field] <= target.limits[field],
      `${path}.${field} exceeds provider limit`,
    );
  }
  if (target.image === undefined) return;
  requireInput(
    [512, 1024, 2048, 4096, 8192, 16384].includes(shape.memoryMb),
    `${path}.memoryMb must be a provider catalog size`,
  );
  requireInput(
    [1, 2, 4, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64].includes(shape.diskGb),
    `${path}.diskGb must be a provider catalog size`,
  );
  const least = minimumDisk[target.image];
  requireInput(
    shape.diskGb >= least,
    `${path}.diskGb must be at least ${least} for ${target.image}`,
  );
}

/** The logical machine of the one serve of a cluster. */
export function serveIdentity(
  plan: { environment: string; cluster: string },
): MachineIdentity {
  return {
    environment: plan.environment,
    cluster: plan.cluster,
    role: "serve",
    pool: "serve",
    ordinal: 0,
  };
}

// Hash only fixed-order records constructed here, never untrusted serialized objects.
async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(hash).toHex();
}

/** The logical machine of one worker replica. */
export function workerIdentity(
  plan: { environment: string; cluster: string },
  pool: string,
  ordinal: number,
): MachineIdentity {
  return {
    environment: plan.environment,
    cluster: plan.cluster,
    role: "worker",
    pool,
    ordinal,
  };
}

/** A worker's name: its token's and its principal's on the member. */
export const workerName = (pool: string, ordinal: number) =>
  pool + "-" + ordinal;

async function prepare(desired: unknown, operator: unknown) {
  // Finish projecting all nested input into fresh records before the first await.
  const spec = parseDesired(desired);
  const config = fields(operator, "operator configuration");
  const resolvedVersion = resolveVersion(config);
  const target: ProviderConfig = providerConfig(config, spec.provider);
  const classes = sizeClasses(config);
  const { execution, schedules, activity, ...serveSize } = spec.serve;
  // Like the execution, not the serve's identity: switched in place.
  const switches = {
    ...schedules ? { schedules } : {},
    ...activity ? { activity } : {},
  };
  checkShape(serveSize, target);
  const pools = spec.pools.map((p, i) => {
    const path = `workerPools[${i}]`;
    let shape: Sizes;
    if ("sizeClass" in p) {
      requireInput(
        Object.hasOwn(classes, p.sizeClass),
        `${path}.sizeClass is not an operator size class`,
      );
      shape = { ...classes[p.sizeClass] };
    } else shape = { cpus: p.cpus, memoryMb: p.memoryMb, diskGb: p.diskGb };
    checkShape(shape, target, path);
    // The pool's labels and the cluster's own, pool=<name>.
    const labels: Record<string, string> = { ...p.labels, pool: p.name };
    return {
      name: p.name,
      replicas: p.replicas,
      sizeClass: "sizeClass" in p ? p.sizeClass : undefined,
      ...shape,
      labels,
    };
  });
  const identity = {
    environment: spec.environment,
    cluster: spec.cluster,
    provider: spec.provider,
  };
  // The serve's identity: the record a standalone cluster's digest has always
  // covered, local and without pools, whatever the pools and execution are.
  // `digest` is bound into the serve's binding, so a member that gains pools
  // or switches to remote-only keeps it.
  const serveRecord = {
    schemaVersion: 1 as const,
    ...identity,
    serve: { execution: "local" as const, ...serveSize },
    workerPools: [] as const,
    // The name every provider gives this logical machine.
    vmName: await machineName(serveIdentity(spec)),
    resolvedVersion,
  };
  const workerPools = [];
  for (const pool of pools) {
    const machines = [];
    for (let ordinal = 0; ordinal < pool.replicas; ordinal++) {
      machines.push({
        ordinal,
        worker: workerName(pool.name, ordinal),
        vmName: await machineName(workerIdentity(spec, pool.name, ordinal)),
      });
    }
    workerPools.push({ ...pool, machines });
  }
  const proposal = {
    ...serveRecord,
    serve: { execution, ...switches, ...serveSize },
    workerPools,
  };
  const plan = {
    ...proposal,
    // The build is not part of the identity: an upgrade changes it in place.
    // The record keeps the first build's version, the only one there was when
    // it was in here, so the digest of every cluster stays what it was.
    digest: await digest([
      { ...serveRecord, resolvedVersion: release.version },
      target,
    ]),
    workersDigest: await digest([
      execution,
      workerPools,
      target,
      ...schedules || activity ? [switches] : [],
    ]),
  };
  return { plan, target };
}

export type ClusterPlan = Awaited<ReturnType<typeof prepare>>["plan"];

/** Produce a public proposal without dispatching or resolving credentials. */
export async function planCluster(
  desired: unknown,
  operator: unknown,
): Promise<ClusterPlan> {
  return (await prepare(desired, operator)).plan;
}

// Traverse the bounded expected plan, ignoring object key order but no extra fields.
function matches(expected: unknown, supplied: unknown): boolean {
  if (expected === null || typeof expected !== "object") {
    return expected === supplied;
  }
  if (supplied === null || typeof supplied !== "object") return false;
  if (Array.isArray(expected)) {
    return Array.isArray(supplied) && supplied.length === expected.length &&
      expected.every((item, index) => matches(item, supplied[index]));
  }
  return !Array.isArray(supplied) &&
    Object.keys(expected).length === Object.keys(supplied).length &&
    Object.entries(expected).every(([key, value]) =>
      Object.hasOwn(supplied, key) && matches(value, (supplied as Fields)[key])
    );
}

/** Revalidate under the caller's current claim. Only undefined requests a fresh plan. */
export async function withValidatedCluster<T>(
  desired: unknown,
  operator: unknown,
  suppliedPlan: unknown,
  dispatch: (plan: ClusterPlan, target: ProviderConfig) => T | Promise<T>,
): Promise<T> {
  const { plan, target } = await prepare(desired, operator);
  requireInput(
    suppliedPlan === undefined || matches(plan, suppliedPlan),
    "cluster plan is invalid or stale, generate a fresh plan",
  );
  return await dispatch(plan, target);
}
