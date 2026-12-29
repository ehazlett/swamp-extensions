import { z } from "npm:zod@4";
import { vaultRef } from "../../provider/contract/contract.ts";
import {
  type Build,
  buildOf,
  builds,
  buildUrl,
  bytes,
  defaultLayout,
  digest,
  hash,
  layout,
  liveOrigin,
  memberName,
  release,
} from "../serve/state.ts";
import {
  type ClusterPlan,
  type ProviderConfig,
  withValidatedCluster,
} from "./validation.ts";
import {
  checksum,
  load,
  locked,
  privateBytes,
  read,
  Refusal,
  requireApply,
  save,
  write,
} from "./state.ts";
import { destroyedBefore } from "./destroyed.ts";
import { behaviorText, placedWorkflowText, workflowText } from "./payloads.ts";

const origin = z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/).refine(
  (v) => new URL(v).origin === v,
);
const name = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
const behaviorName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
const path = z.string().regex(/^(\/(?!\.\.?(\/|$))[A-Za-z0-9._-]+)+$/).max(200);
/**
 * Where workers live on their machines, as `@ehazlett/swamp/worker` takes it
 * (`layout`). Fields left out take the worker package's defaults.
 */
const workerLayoutInput = z.strictObject({
  root: path.optional(),
  owner: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/).optional(),
  binary: path.optional(),
  unit: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/).optional(),
  unitDir: path.optional(),
  sudo: z.boolean().optional(),
});
const config = z.strictObject({
  /**
   * The live setting: a real Hub (this swamp, running the workflow), a
   * provider at any HTTPS origin, the pinned release. `false`, the default,
   * is the simulation: a loopback Hub and loopback providers only.
   */
  live: z.boolean().default(false),
  /** The Hub's origin as members reach it. Loopback in the simulation. */
  hub: z.union([origin, liveOrigin]),
  hubName: name,
  member: memberName,
  /** Where the serve lives on the member. The generic names when not set. */
  layout: layout.default({ ...defaultLayout }),
  /**
   * Where the serve's five secret files come from: a vault and a key name
   * each. Serve reads the values at use. This package never holds one.
   */
  sources: z.strictObject({
    club: vaultRef,
    signin: vaultRef,
    key: vaultRef,
    cert: vaultRef,
    ca: vaultRef,
  }),
  /**
   * The live setting only: the Hub's `@ehazlett/swamp/federation` behavior,
   * and the Hub vault its join tokens go into (key `join-<member>`).
   */
  federation: z.strictObject({
    behavior: behaviorName,
    vault: behaviorName,
  }).optional(),
  serviceRevision: hash,
  workflowHash: hash,
  behaviorHash: hash,
  /**
   * Worker pools only: the `@ehazlett/swamp/worker` definition the cluster
   * runs each worker's methods on, with that worker's settings as its global
   * arguments; where workers live on their machines (the worker package's
   * defaults, with serve's `sudo`, when not set); the lifetime of their
   * tokens (the worker package's default when not set).
   */
  workers: z.strictObject({
    behavior: behaviorName,
    layout: workerLayoutInput.optional(),
    // swamp-quality-ignore credentials-sensitive-field: a lifetime such as 30d, not a token
    tokenDuration: z.string().regex(/^[1-9][0-9]{0,3}[mhd]$/).optional(),
  }).optional(),
  /** Worker pools only: serve-smoke-placed.yaml's digest (`placed-workflow`). */
  placedWorkflowHash: hash.optional(),
  /**
   * The member's address on the provider network, where workers reach its
   * serve. Without it, the first IPv4 address (not loopback) the provider
   * reports for the serve's machine. The member's certificate names it.
   */
  listen: z.ipv4().refine((a) => a !== "0.0.0.0" && a !== "127.0.0.1")
    .optional(),
}).refine(
  (c) =>
    c.live
      ? liveOrigin.safeParse(c.hub).success && c.federation !== undefined
      : origin.safeParse(c.hub).success && c.federation === undefined,
  "live needs an HTTPS Hub and its federation behavior; the simulation a loopback Hub",
);
/**
 * The settings that do not make the cluster's identity: `reconfigure` may
 * add, change or take them away on a cluster that exists.
 */
const reconfigurable = ["workers", "placedWorkflowHash", "listen"] as const;
/** The Hub vault key of one member's join token. */
export const joinKey = (member: string) => "join-" + member;
export type Controller = z.infer<typeof config> & {
  plan: ClusterPlan;
  /** The operator's entry for the selected provider. Never published. */
  target: ProviderConfig;
  scope: string;
  root: string;
};
type Setup = z.input<typeof config> & { desired: unknown; operator: unknown };
/** The payloads a cluster keeps: the smokes and the measuring behavior. */
type Payloads = {
  workflow: Uint8Array;
  behavior: Uint8Array;
  /** serve-smoke-placed.yaml, for a cluster with worker pools. */
  placedWorkflow?: Uint8Array;
};
export const archive = () => bytes("compressed test payload");
/** Where the live setting keeps a build's archive. */
export const releaseFile = (root: string, version: string = release.version) =>
  root + "/release" + (version === release.version ? "" : "-" + version) +
  ".tar.gz";
const sizedAndPinned = async (data: Uint8Array, build: Build) =>
  data.length === build.archiveSize && await digest(data) === build.archive;
/**
 * One known build's archive, for the live setting: the copy in the state
 * directory, or, when there is none, swamp's own from its artifact store,
 * downloaded once and kept. Either is checked by size and SHA-256.
 */
export async function releaseArchive(
  root: string,
  version: string = release.version,
) {
  const build = buildOf(version);
  const path = releaseFile(root, version);
  try {
    const data = await privateBytes(path, build.archiveSize);
    requireApply(await sizedAndPinned(data, build), "release archive changed");
    return data;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const response = await fetch(buildUrl(version), {
    redirect: "error",
    signal: AbortSignal.timeout(600000),
  }).catch(() => null);
  requireApply(response?.ok, "release download failed");
  const data = new Uint8Array(await response.arrayBuffer());
  requireApply(
    await sizedAndPinned(data, build),
    "release download is not the pin",
  );
  const tmp = root + "/" + crypto.randomUUID() + ".tmp";
  await write(tmp, data);
  await Deno.rename(tmp, path);
  return data;
}
/**
 * The build the `stable` profile resolves to, with its digests: the known
 * build under the live setting, the synthetic pins in the simulation.
 */
export async function resolvedRelease(live: boolean, version: string) {
  return live ? { ...buildOf(version) } : await pins(version);
}
export async function pins(version: string = release.version) {
  const binary = bytes("simulated executable");
  return {
    version,
    archiveSize: archive().length,
    archive: await digest(archive()),
    binarySize: binary.length,
    binary: await digest(binary),
  };
}
async function validated<T>(
  desired: unknown,
  operator: unknown,
  supplied: ClusterPlan | undefined,
  live: boolean,
  fn: Parameters<typeof withValidatedCluster<T>>[3],
) {
  let valid = false;
  try {
    return await withValidatedCluster(
      desired,
      operator,
      supplied,
      (plan, target) => {
        valid = true;
        requireApply(
          builds.some((b) => b.version === plan.resolvedVersion),
          "unsupported pinned version",
        );
        // The simulation: a provider that names an API origin names a
        // loopback simulator. Live: any origin validation admits (HTTPS, or
        // the offline fake on 127.0.0.1).
        requireApply(
          live || target.baseUrl === undefined ||
            origin.safeParse(target.baseUrl).success,
          "loopback provider required",
        );
        return fn(plan, target);
      },
    );
  } catch (e) {
    if (!valid) {
      throw new Refusal(e instanceof Error ? e.message : "invalid input");
    }
    throw e;
  }
}
/** Set up one cluster's state directory, simulated or live. Once. */
export const initialize = (...args: Parameters<typeof initializeSimulation>) =>
  initializeSimulation(...args);
/** Pools need the workers setting and the placed smoke. */
function poolsReady(plan: ClusterPlan, c: z.infer<typeof config>) {
  requireApply(
    plan.workerPools.length === 0 ||
      (c.workers !== undefined && c.placedWorkflowHash !== undefined),
    "worker pools need the workers setting and the placed smoke",
  );
}
async function checkPayloads(c: z.infer<typeof config>, payloads: Payloads) {
  requireApply(
    await digest(payloads.workflow) === c.workflowHash &&
      await digest(payloads.behavior) === c.behaviorHash &&
      (c.placedWorkflowHash === undefined ||
        (payloads.placedWorkflow !== undefined &&
          await digest(payloads.placedWorkflow) === c.placedWorkflowHash)),
    "invalid simulation setup",
  );
}
export async function initializeSimulation(
  root: string,
  input: Setup,
  payloads: Payloads,
) {
  const { desired, operator, ...options } = structuredClone(input);
  const c = config.parse(options);
  const { workflow, behavior, placedWorkflow } = structuredClone(payloads);
  requireApply(root.startsWith("/"), "invalid simulation setup");
  await checkPayloads(c, { workflow, behavior, placedWorkflow });
  await validated(
    desired,
    operator,
    undefined,
    c.live,
    async (plan, target) => {
      requireApply(c.hub !== target.baseUrl, "conflicting endpoints");
      poolsReady(plan, c);
      await Deno.mkdir(root, { mode: 0o700 });
      await write(root + "/lock", bytes(""));
      for (
        const [key, value] of Object.entries({ desired, operator, config: c })
      ) {
        await write(root + "/" + key + ".json", bytes(JSON.stringify(value)));
      }
      await write(root + "/workflow", workflow);
      await write(root + "/behavior", behavior);
      if (c.placedWorkflowHash !== undefined) {
        await write(root + "/placed-workflow", placedWorkflow!);
      }
      await save(root, {
        version: 2,
        scope: await checksum([plan.digest, c]),
        attempt: null,
        owner: null,
        binding: null,
        providerId: null,
        operation: null,
        target: null,
        memberId: null,
        initialization: "new",
        challenge: null,
      });
    },
  );
}
/** Replace one of the state directory's files, atomically. */
async function replace(root: string, name: string, data: Uint8Array) {
  const tmp = root + "/" + crypto.randomUUID() + ".tmp";
  await write(tmp, data);
  await Deno.rename(tmp, root + "/" + name);
}
/**
 * The operator's change of a cluster that exists: new desired and operator
 * documents and new settings, such as worker pools, remote-only execution,
 * the workers setting, the placed smoke and `listen`. Run with no apply in
 * flight. Refused unless the serve's identity (the plan's `digest`, which the
 * member's binding holds) and every setting but the reconfigurable ones are
 * what they were: the member keeps its identity, and serve switches it in
 * place on the next apply. The journal's scope follows.
 */
export async function reconfigure(
  root: string,
  input: Setup,
  payloads: Payloads,
) {
  const { desired, operator, ...options } = structuredClone(input);
  const next = config.parse(options);
  const copies = structuredClone(payloads);
  await checkPayloads(next, copies);
  await locked(root, async (s) => {
    requireApply(!s.owner, "controller busy");
    // It is from one build to another: neither changes under it.
    requireApply(!s.upgrading, "upgrade in progress");
    requireApply(!s.rotating, "rotation in progress");
    // A reconfigure that stopped part way left its files half written:
    // only the same one, sent again, finishes it (its scope is in the
    // journal). Otherwise the cluster's files are what its scope says.
    const before = s.reconfiguring ? null : await current(root, s.scope);
    if (before) {
      const { root: _r, scope: _s, plan: _p, target: _t, ...was } = before;
      const fixed = (c: z.infer<typeof config>) => {
        const kept: Record<string, unknown> = { ...c };
        for (const key of reconfigurable) delete kept[key];
        return JSON.stringify(kept);
      };
      requireApply(
        fixed(next) === fixed(config.parse(was)),
        "only workers, placedWorkflowHash and listen may change",
      );
    }
    await validated(
      desired,
      operator,
      undefined,
      next.live,
      async (plan, target) => {
        requireApply(next.hub !== target.baseUrl, "conflicting endpoints");
        const scope = await checksum([plan.digest, next]);
        if (before) {
          requireApply(
            plan.digest === before.plan.digest,
            "the serve's identity changed: its environment, name, provider " +
              "and size are fixed; put them back, or make a new cluster",
          );
        } else {
          requireApply(
            s.reconfiguring === scope,
            "an unfinished reconfigure: send the same one again",
          );
        }
        poolsReady(plan, next);
        // A journal from before `cluster-scale` does not say what its workers
        // were made with: the plan they were made from does, until now.
        for (const pool of before?.plan.workerPools ?? []) {
          for (const { worker } of pool.machines) {
            const w = s.workers?.[worker];
            if (!w) continue;
            const { cpus, memoryMb, diskGb } = pool;
            w.size ??= { cpus, memoryMb, diskGb };
            w.labels ??= pool.labels;
          }
        }
        s.reconfiguring = scope;
        await save(root, s);
        if (next.placedWorkflowHash !== undefined) {
          await replace(root, "placed-workflow", copies.placedWorkflow!);
        }
        for (
          const [key, value] of Object.entries({
            desired,
            operator,
            config: next,
          })
        ) {
          await replace(root, key + ".json", bytes(JSON.stringify(value)));
        }
        s.scope = scope;
        delete s.reconfiguring;
        await save(root, s);
      },
    );
  });
}
/**
 * Whether a state directory is in live mode, for a record made before (or
 * without) its settings could be checked: false when its settings say so,
 * true otherwise. A directory with no readable settings cannot run live.
 */
export async function simulatedAt(root: string): Promise<boolean> {
  try {
    const stored = await read(root + "/config.json");
    return !(stored && typeof stored === "object" &&
      (stored as { live?: unknown }).live === true);
  } catch {
    return true;
  }
}

export async function current(
  root: string,
  scope: string,
  supplied?: ClusterPlan,
): Promise<Controller> {
  const stored = await read(root + "/config.json");
  const c = config.parse(stored);
  // The file holds the parsed settings, defaults included.
  requireApply(
    JSON.stringify(c) === JSON.stringify(stored),
    "noncanonical state",
  );
  return await validated(
    await read(root + "/desired.json"),
    await read(root + "/operator.json"),
    supplied,
    c.live,
    async (plan, target) => {
      requireApply(
        scope === await checksum([plan.digest, c]),
        "stale configuration",
      );
      for (const key of ["workflow", "behavior"] as const) {
        requireApply(
          await digest(await privateBytes(root + "/" + key)) ===
            (key === "workflow" ? c.workflowHash : c.behaviorHash),
          "payload changed",
        );
      }
      if (c.placedWorkflowHash !== undefined) {
        requireApply(
          await digest(await privateBytes(root + "/placed-workflow")) ===
            c.placedWorkflowHash,
          "payload changed",
        );
      }
      poolsReady(plan, c);
      return { ...c, root, scope, plan, target };
    },
  );
}

const sizeFields = ["cpus", "memoryMb", "diskGb"] as const;
type Fields = Record<string, unknown>;
const isFields = (v: unknown): v is Fields =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * A desired spec from outside the cluster (Aster's revisions), in the
 * cluster's own spelling, against its operator configuration:
 *
 * - `provider` may name the provider behavior instead of the operator's
 *   entry: the entry of that name, or else the one entry whose `behavior` it
 *   is. None, or more than one, is refused.
 * - A pool may give a `sizeClass` and its sizes both. When the operator has
 *   that class with those sizes the class is kept (the pool record stays what
 *   the operator's own spec made it), otherwise the sizes are.
 *
 * Everything else is left as it is, for validation to judge.
 */
export function spelled(desired: unknown, operator: unknown): unknown {
  if (!isFields(desired) || !isFields(operator)) return desired;
  const out: Fields = structuredClone(desired);
  const providers = isFields(operator.providers) ? operator.providers : {};
  const wanted = out.provider;
  if (typeof wanted === "string" && !Object.hasOwn(providers, wanted)) {
    const entries = Object.entries(providers).filter(([, e]) =>
      isFields(e) && e.behavior === wanted
    );
    requireApply(
      entries.length === 1,
      entries.length === 0
        ? "provider: no operator entry for this provider behavior"
        : "provider: more than one operator entry for this provider behavior",
    );
    out.provider = entries[0][0];
  }
  const classes = isFields(operator.sizeClasses) ? operator.sizeClasses : {};
  const clusters = Array.isArray(out.clusters) ? out.clusters : [];
  for (const cluster of clusters) {
    if (!isFields(cluster) || !Array.isArray(cluster.workerPools)) continue;
    cluster.workerPools = cluster.workerPools.map((pool: unknown) => {
      if (
        !isFields(pool) || typeof pool.sizeClass !== "string" ||
        !sizeFields.some((f) => Object.hasOwn(pool, f))
      ) return pool;
      const own = classes[pool.sizeClass];
      const same = isFields(own) &&
        Object.keys(own).length === sizeFields.length &&
        sizeFields.every((f) => own[f] === pool[f]);
      const { sizeClass, cpus, memoryMb, diskGb, ...rest } = pool;
      return same
        ? { ...rest, sizeClass }
        : { ...rest, cpus, memoryMb, diskGb };
    });
  }
  return out;
}

/**
 * Stage a new desired spec on a cluster that exists: `reconfigure` with the
 * cluster's own operator configuration, settings and payloads, after
 * {@link spelled}. Every refusal of `reconfigure` holds (an apply in flight,
 * the serve's identity, pools without the workers setting, validation).
 * With `build`, the operator's `profiles.stable` becomes that exact build: the
 * next plan names the upgrade to it, and nothing but `cluster-upgrade` moves
 * the cluster there. Returns the plan digests of what is staged.
 */
export async function revise(root: string, desired: unknown, build?: string) {
  const kept = await read(root + "/operator.json");
  const operator = build && isFields(kept)
    ? {
      ...kept,
      profiles: {
        ...isFields(kept.profiles) ? kept.profiles : {},
        stable: build,
      },
    }
    : kept;
  const settings = config.parse(await read(root + "/config.json"));
  const payload = (file: string) => privateBytes(root + "/" + file);
  const placed = settings.placedWorkflowHash === undefined
    ? undefined
    : await payload("placed-workflow");
  const wanted = spelled(desired, operator);
  await reconfigure(root, { ...settings, desired: wanted, operator }, {
    workflow: await payload("workflow"),
    behavior: await payload("behavior"),
    ...placed ? { placedWorkflow: placed } : {},
  });
  const s = await load(root);
  const c = await current(root, s.scope);
  return {
    desiredDigest: await checksum(wanted),
    digest: c.plan.digest,
    workersDigest: c.plan.workersDigest,
  };
}

/**
 * The settings `initializeFrom` takes: those of {@link initialize} but the
 * payload digests, which it computes from the payloads this package carries.
 * `serviceRevision` defaults to a digest of the trust roots and secret
 * references (`hub`, `hubName`, `federation`, `sources`).
 */
export const initialSettings = z.strictObject({
  live: z.boolean().optional(),
  hub: z.string(),
  hubName: z.string(),
  member: z.string(),
  layout: z.unknown().optional(),
  sources: z.unknown(),
  federation: z.unknown().optional(),
  serviceRevision: hash.optional(),
  workers: z.unknown().optional(),
  listen: z.string().optional(),
});
export type InitialSettings = z.infer<typeof initialSettings>;

/** The payloads this package carries (payloads.ts), as bytes. */
export function carriedPayloads(placed: boolean): Payloads {
  return {
    workflow: bytes(workflowText),
    behavior: bytes(behaviorText),
    ...placed ? { placedWorkflow: bytes(placedWorkflowText) } : {},
  };
}

/** What makes a desired spec this cluster's: environment/name on provider. */
function clusterOf(desired: unknown) {
  if (!isFields(desired)) return null;
  const only = Array.isArray(desired.clusters) ? desired.clusters[0] : null;
  return isFields(only)
    ? `${desired.name}/${only.name} on ${desired.provider}`
    : null;
}
/** An operator configuration without its stable build, an upgrade's to move. */
function withoutBuild(operator: unknown) {
  if (!isFields(operator)) return JSON.stringify(operator);
  const profiles = isFields(operator.profiles) ? { ...operator.profiles } : {};
  delete profiles.stable;
  return JSON.stringify({ ...operator, profiles });
}
/** The payloads are the cluster's own: a newer package's change nothing. */
const payloadHashes = ["workflowHash", "behaviorHash", "placedWorkflowHash"];
/**
 * Refuse unless the cluster at `root` is the one these documents describe:
 * its name and provider, its settings and its operator configuration. Another
 * desired spec of it (its pools, its sizes) is fine: `revise` takes that, or
 * says why not. Each refusal says what to do.
 */
async function sameCluster(
  root: string,
  next: { config: Fields; desired: unknown; operator: unknown },
) {
  const kept = await Promise.all(
    ["config", "desired", "operator"].map((f) => read(`${root}/${f}.json`)),
  ).then(async (files) => {
    await load(root);
    return files;
  }).catch(() => null);
  const [was, desired, operator] = kept ?? [];
  const here = clusterOf(desired);
  if (!isFields(was) || !here) {
    throw new Refusal(
      "no complete cluster is at this state directory (a setup that " +
        "stopped?): look at it, move it away and run this again",
    );
  }
  if (here !== clusterOf(next.desired)) {
    throw new Refusal(
      `a different cluster (${here}) is at this state directory: ` +
        "give the new one another name",
    );
  }
  const changed = [
    ...new Set([...Object.keys(was), ...Object.keys(next.config)]),
  ]
    .filter((key) =>
      !payloadHashes.includes(key) &&
      JSON.stringify(was[key]) !== JSON.stringify(next.config[key])
    );
  requireApply(
    changed.length === 0,
    `this cluster was made with other settings (${changed.join(", ")}): ` +
      "put them back, or plan it as it is",
  );
  requireApply(
    withoutBuild(operator) === withoutBuild(next.operator),
    "this cluster was made with another provider entry: " +
      "put it back, or plan the cluster as it is",
  );
}

/** Whether `root` holds a destroyed cluster whose member was not `member`. */
async function endedAs(root: string, member: unknown) {
  const [state, was] = await Promise.all([
    load(root),
    read(root + "/config.json"),
  ]).catch(() => []);
  return state?.destroyed === true && isFields(was) && was.member !== member;
}

/**
 * Create a cluster's state directory from settings, a desired spec and an
 * operator configuration, with the payloads this package carries. A cluster
 * with worker pools, or with the workers setting, gets the placed smoke.
 * The parent directory is made (0700) when missing.
 *
 * On a state directory that holds this cluster it changes nothing (`exists`),
 * with the same desired spec or a changed one: `revise` stages that. Anything
 * else already there is refused ({@link sameCluster}).
 *
 * Except a destroyed cluster, when the settings give another member name (the
 * Hub removed the old one for good): its directory is kept, with its backups,
 * as `<root>.destroyed-<n>`, and the new cluster starts fresh.
 */
export async function initializeFrom(
  root: string,
  input: { settings: unknown; desired: unknown; operator: unknown },
): Promise<"created" | "exists"> {
  requireApply(root.startsWith("/") && !root.endsWith("/"), "invalid root");
  const s = initialSettings.safeParse(input.settings);
  if (!s.success) {
    throw new Refusal(
      "settings: " + (s.error.issues[0]?.path.join(".") || "invalid") +
        " " + (s.error.issues[0]?.message ?? ""),
    );
  }
  const { serviceRevision, ...rest } = s.data;
  const placed = rest.workers !== undefined;
  const payloads = carriedPayloads(placed);
  const setup = {
    ...rest,
    serviceRevision: serviceRevision ??
      await checksum({
        hub: rest.hub,
        hubName: rest.hubName,
        federation: rest.federation ?? null,
        sources: rest.sources,
      }),
    workflowHash: await digest(payloads.workflow),
    behaviorHash: await digest(payloads.behavior),
    ...placed
      ? { placedWorkflowHash: await digest(payloads.placedWorkflow!) }
      : {},
  };
  const parsed = config.safeParse(setup);
  if (!parsed.success) {
    throw new Refusal(
      "settings: " + (parsed.error.issues[0]?.path.join(".") || "invalid") +
        " " + (parsed.error.issues[0]?.message ?? ""),
    );
  }
  // As revise spells it: the provider by its operator entry, a pool's size
  // class beside its sizes dropped.
  const desired = spelled(input.desired, input.operator);
  const existing = await Deno.lstat(root).then(() => true, (e) => {
    if (e instanceof Deno.errors.NotFound) return false;
    throw e;
  });
  const make = (at: string) =>
    initializeSimulation(
      at,
      { ...setup, desired, operator: input.operator } as Setup,
      payloads,
    );
  if (existing && await endedAs(root, parsed.data.member)) {
    // Whole before the old one moves: a refused setup changes nothing.
    const fresh = `${root}.new-${crypto.randomUUID()}`;
    try {
      await make(fresh);
      await locked(root, async (s) => {
        requireApply(s.destroyed && !s.owner, "controller busy");
        await Deno.rename(
          root,
          `${root}.destroyed-${await destroyedBefore(root) + 1}`,
        );
        await Deno.rename(fresh, root);
      });
    } catch (error) {
      await Deno.remove(fresh, { recursive: true }).catch(() => {});
      throw error;
    }
    return "created";
  }
  if (existing) {
    await sameCluster(root, {
      config: parsed.data,
      desired,
      operator: input.operator,
    });
    return "exists";
  }
  const parent = root.slice(0, root.lastIndexOf("/")) || "/";
  await Deno.mkdir(parent, { recursive: true, mode: 0o700 });
  await make(root);
  return "created";
}
