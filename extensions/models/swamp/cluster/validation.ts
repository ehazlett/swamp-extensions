/** Standalone cluster planning and the input guard for mutating methods. */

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
    `${path} must be a lowercase Nox name of 1 to 41 characters`,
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
  requireInput(
    !Object.hasOwn(cluster, "workerPools") ||
      (Array.isArray(cluster.workerPools) && cluster.workerPools.length === 0),
    "clusters[0].workerPools must be empty for a standalone cluster",
  );
  const serve = fields(cluster.serve, "serve", ["execution", ...resources]);
  requireInput(serve.execution === "local", "serve.execution must be local");
  requireInput(spec.swampProfile === "stable", "swampProfile must be stable");

  return {
    environment: name(spec.name, "name"),
    cluster: clusterName,
    provider: name(spec.provider, "provider"),
    serve: { execution: "local" as const, ...sizes(serve, "serve") },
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

function providerConfig(config: Fields, provider: string) {
  const providers = fields(config.providers, "operator providers");
  requireInput(Object.hasOwn(providers, provider), "unknown provider");
  const target = fields(providers[provider], "provider", [
    "baseUrl",
    "project",
    "network",
    "image",
    "credentialRef",
    "limits",
  ]);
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
    image === "debian-13",
    "provider.image has no supported disk minimum",
  );
  const project = name(target.project, "provider.project");
  requireInput(project.length <= 31, "provider.project exceeds 31 characters");

  return {
    baseUrl: url.origin,
    project,
    network: name(target.network, "provider.network"),
    image,
    credentialRef,
    limits: sizes(
      fields(target.limits, "provider.limits", resources),
      "provider.limits",
    ),
  };
}

export type ProviderConfig = ReturnType<typeof providerConfig>;

// Nox ui/shared/catalog.ts accepts both custom choices and presets (10 and 40 GiB).
function checkShape(
  serve: ProviderConfig["limits"],
  limits: ProviderConfig["limits"],
) {
  for (const field of resources) {
    requireInput(
      serve[field] <= limits[field],
      `serve.${field} exceeds provider limit`,
    );
  }
  requireInput(
    [512, 1024, 2048, 4096, 8192, 16384].includes(serve.memoryMb),
    "serve.memoryMb must be a Nox catalog size",
  );
  requireInput(
    [1, 2, 4, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64].includes(serve.diskGb),
    "serve.diskGb must be a Nox catalog size",
  );
  requireInput(
    serve.diskGb >= 3,
    "serve.diskGb must be at least 3 for debian-13",
  );
}

// Hash only fixed-order records constructed here, never untrusted serialized objects.
async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(hash).toHex();
}

async function prepare(desired: unknown, operator: unknown) {
  // Finish projecting all nested input into fresh records before the first await.
  const spec = parseDesired(desired);
  const config = fields(operator, "operator configuration");
  const resolvedVersion = resolveVersion(config);
  const target = providerConfig(config, spec.provider);
  checkShape(spec.serve, target.limits);
  const identity = [spec.environment, spec.cluster, "serve", 0];
  const suffix = (await digest(identity)).slice(0, 16);
  const prefix = `${spec.environment}-${spec.cluster}-serve`.slice(0, 24);
  const proposal = {
    schemaVersion: 1 as const,
    ...spec,
    workerPools: [] as const,
    vmName: `${prefix}-${suffix}`,
    resolvedVersion,
  };
  const plan = { ...proposal, digest: await digest([proposal, target]) };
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
