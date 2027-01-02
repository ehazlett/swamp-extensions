/**
 * Desired cluster revisions: the spec `propose` takes, its checks against the
 * Aster size classes and the provider's `capabilities` catalog, what a
 * revision becomes in the cluster's spelling, and the schemas of every record
 * `@ehazlett/aster/revisions` writes. No I/O here. The records are the Aster
 * app's contract: see "Records (the app's contract)" in the aster README.
 */
import { z } from "npm:zod@4";
import { sizeBehavior, sizeClassSettings } from "./settings.ts";

/** The behavior that holds every cluster's revisions. */
export const REVISIONS_BEHAVIOR = "aster-revisions";
/** The cluster package's limits: its apply workflow's slots. */
export const MAX_POOLS = 8;
export const MAX_WORKERS = 8;

export const lowerName = z.string().regex(
  /^[a-z][a-z0-9-]{0,40}$/,
  "must be a lowercase name of 1 to 41 characters",
);
export const behaviorName = z.string().regex(
  /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/,
  "must be a behavior name",
);
export const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const runId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const labelKey = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,62}$/;
const labelValue = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

const sizes = sizeClassSettings;
export type Sizes = z.infer<typeof sizes>;
const DIMENSIONS = ["cpus", "memoryMb", "diskGb"] as const;

/** A size: an Aster size class by name, or explicit CPU, memory and disk. */
const sizeFields = {
  sizeClass: lowerName.optional(),
  cpus: sizes.shape.cpus.optional(),
  memoryMb: sizes.shape.memoryMb.optional(),
  diskGb: sizes.shape.diskGb.optional(),
};

/** A size class, or all three sizes: one of the two. */
function oneSize(given: Record<string, unknown>, path: string) {
  const dims = DIMENSIONS.filter((d) => given[d] !== undefined);
  if (given.sizeClass !== undefined) {
    if (dims.length > 0) {
      refuse(`${path} takes a size class or sizes, not both`);
    }
    return;
  }
  if (dims.length !== DIMENSIONS.length) {
    refuse(`${path} needs a sizeClass, or cpus, memoryMb and diskGb`);
  }
}

const labels = z.record(z.string(), z.string()).default({}).check((ctx) => {
  const entries = Object.entries(ctx.value);
  if (entries.length > 15) {
    ctx.issues.push({
      code: "custom",
      input: ctx.value,
      message: "has more than 15 labels",
    });
  }
  for (const [k, v] of entries) {
    if (!labelKey.test(k) || !labelValue.test(v)) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        message: "must map label keys to label values",
      });
      return;
    }
    if (k === "pool") {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        message: "may not set pool: every worker carries its pool's name",
      });
    }
  }
});

const pool = z.strictObject({
  name: lowerName.refine((n) => n.length <= 30, "exceeds 30 characters"),
  replicas: z.int().min(1).max(MAX_WORKERS),
  labels,
  ...sizeFields,
});

/** The spec `propose` takes. */
export const spec = z.strictObject({
  environment: lowerName,
  /** The cluster's name in its identity (its machines' names). */
  name: lowerName,
  topology: z.enum(["standalone", "distributed"]),
  /** Distributed only: where steps run. `remote-only` when left out. */
  execution: z.enum(["local", "remote-only"]).optional(),
  /** A provider behavior: what `aster-setup` created and the app lists. */
  provider: behaviorName,
  serve: z.strictObject(sizeFields),
  /** The serve runs the schedules of its workflows. Left out: it does not. */
  schedules: z.boolean().optional(),
  /** The serve keeps an audit log for its Activity page. Left out: none. */
  activity: z.boolean().optional(),
  workerPools: z.array(pool).max(MAX_POOLS).default([]),
});
export type SpecInput = z.input<typeof spec>;

/** A pool as the spec gave it, checked. */
export interface SpecPool {
  name: string;
  replicas: number;
  labels: Record<string, string>;
  sizeClass?: string;
  cpus?: number;
  memoryMb?: number;
  diskGb?: number;
}
export interface Spec {
  environment: string;
  name: string;
  topology: "standalone" | "distributed";
  execution?: "local" | "remote-only";
  provider: string;
  serve: { sizeClass: string } | Sizes;
  schedules?: true;
  activity?: true;
  workerPools: SpecPool[];
}

/** A refusal of a spec: one line a person can read, never a value echoed. */
export class SpecError extends Error {}
const refuse = (message: string): never => {
  throw new SpecError(message);
};

function firstIssue(error: z.ZodError, prefix: string) {
  const issue = error.issues[0];
  const path = issue.path.map((p) => typeof p === "number" ? `[${p}]` : p)
    .join(".").replaceAll(".[", "[");
  return prefix + (path ? path + " " : "") + issue.message;
}

/** Check the spec's shape and its own rules. Size classes are checked later. */
export function parseSpec(input: unknown): Spec {
  const parsed = spec.safeParse(input);
  if (!parsed.success) refuse(firstIssue(parsed.error, "spec."));
  const s = parsed.data!;
  oneSize(s.serve, "spec.serve");
  const pools: SpecPool[] = s.workerPools.map((p, i) => {
    oneSize(p, `spec.workerPools[${i}]`);
    return p as SpecPool;
  });
  if (new Set(pools.map((p) => p.name)).size !== pools.length) {
    refuse("spec.workerPools names must be unique");
  }
  if (pools.reduce((n, p) => n + p.replicas, 0) > MAX_WORKERS) {
    refuse(`spec.workerPools may have at most ${MAX_WORKERS} replicas in all`);
  }
  if (s.topology === "standalone") {
    if (pools.length > 0) refuse("a standalone cluster has no worker pools");
    if (s.execution !== undefined) {
      refuse("a standalone cluster's serve runs its own steps: no execution");
    }
  } else if (pools.length === 0) {
    refuse("a distributed cluster needs a worker pool");
  }
  const { schedules, activity, ...rest } = s;
  // Off is left out: the same spec, and so the same digest, as from before.
  return {
    ...rest,
    ...schedules ? { schedules } : {},
    ...activity ? { activity } : {},
    workerPools: pools,
  } as Spec;
}

/** One size, resolved: where it came from and what it is. */
export const resolvedSize = sizes.extend({ sizeClass: lowerName.optional() });
export type ResolvedSize = z.infer<typeof resolvedSize>;

export const resolved = z.strictObject({
  serve: resolvedSize.extend({
    execution: z.enum(["local", "remote-only"]),
    schedules: z.literal(true).optional(),
    activity: z.literal(true).optional(),
  }),
  workerPools: z.array(resolvedSize.extend({
    name: lowerName,
    replicas: z.int().positive(),
    labels: z.record(z.string(), z.string()),
  })),
});
export type Resolved = z.infer<typeof resolved>;

/** Resolve every size class to sizes. `classes` holds the Aster classes. */
export function resolve(s: Spec, classes: Map<string, Sizes>): Resolved {
  const one = (given: Spec["serve"] | SpecPool, path: string): ResolvedSize => {
    if ("sizeClass" in given && given.sizeClass !== undefined) {
      const found = classes.get(given.sizeClass);
      if (!found) {
        refuse(
          `${path}.sizeClass is not an Aster size class (aster-setup makes ` +
            `${sizeBehavior("<name>")})`,
        );
      }
      return { ...found!, sizeClass: given.sizeClass };
    }
    const g = given as Sizes;
    return { cpus: g.cpus, memoryMb: g.memoryMb, diskGb: g.diskGb };
  };
  return {
    serve: {
      ...one(s.serve, "spec.serve"),
      execution: s.topology === "standalone"
        ? "local"
        : s.execution ?? "remote-only",
      ...s.schedules ? { schedules: true as const } : {},
      ...s.activity ? { activity: true as const } : {},
    },
    workerPools: s.workerPools.map((p, i) => ({
      name: p.name,
      replicas: p.replicas,
      labels: { ...p.labels },
      ...one(p, `spec.workerPools[${i}]`),
    })),
  };
}

/** The provider contract's `capabilities` record, as far as Aster reads it. */
export const catalog = z.object({
  sizeClasses: z.array(sizes.extend({ name: z.string() })),
  limits: sizes,
});
export type Catalog = z.infer<typeof catalog>;

const describe = (s: Sizes) =>
  `${s.cpus} CPUs, ${s.memoryMb} MB memory and ${s.diskGb} GB disk`;

/**
 * Hold every resolved size to the provider's catalog: within its limits,
 * and, when it lists size classes, covered by one of them (the provider
 * takes the smallest that covers a request).
 */
export function checkCatalog(r: Resolved, provider: string, offer: Catalog) {
  const all: [string, Sizes][] = [
    ["spec.serve", r.serve],
    ...r.workerPools.map((p, i) =>
      [`spec.workerPools[${i}]`, p] as [string, Sizes]
    ),
  ];
  for (const [path, s] of all) {
    for (const d of DIMENSIONS) {
      if (s[d] > offer.limits[d]) {
        refuse(
          `catalog: ${path} needs ${describe(s)}; provider ${provider} ` +
            `makes at most ${describe(offer.limits)}`,
        );
      }
    }
    if (
      offer.sizeClasses.length > 0 &&
      !offer.sizeClasses.some((c) => DIMENSIONS.every((d) => c[d] >= s[d]))
    ) {
      refuse(
        `catalog: ${path} needs ${describe(s)}; no size class of provider ` +
          `${provider} covers it`,
      );
    }
  }
}

/**
 * The revision in the cluster's spelling, for the cluster's `revise`: the
 * provider is the behavior (revise finds the operator's entry), a pool from
 * a size class gives the class and its sizes (revise keeps one).
 */
export function desiredOf(s: Spec, r: Resolved) {
  return {
    name: s.environment,
    provider: s.provider,
    swampProfile: "stable",
    clusters: [{
      name: s.name,
      serve: {
        execution: r.serve.execution,
        ...r.serve.schedules ? { schedules: true } : {},
        ...r.serve.activity ? { activity: true } : {},
        cpus: r.serve.cpus,
        memoryMb: r.serve.memoryMb,
        diskGb: r.serve.diskGb,
      },
      workerPools: r.workerPools.map((p) => ({
        name: p.name,
        replicas: p.replicas,
        labels: p.labels,
        ...p.sizeClass ? { sizeClass: p.sizeClass } : {},
        cpus: p.cpus,
        memoryMb: p.memoryMb,
        diskGb: p.diskGb,
      })),
    }],
  };
}

/** JSON with sorted keys: the same spec always has the same digest. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((k) =>
      JSON.stringify(k) + ":" +
      canonical((value as Record<string, unknown>)[k])
    ).join(",") + "}";
  }
  return JSON.stringify(value);
}
export async function digestOf(value: unknown) {
  const data = new TextEncoder().encode(canonical(value));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data)).toHex();
}

// ---- The records (the app's contract) ----

/**
 * What a revision says the cluster should be. `present`: as its spec says.
 * `absent`: gone (the destroy of swamp-extens-61 writes these; nothing here
 * acts on one).
 */
export const desiredState = z.enum(["present", "absent"]);

/** `revision-<cluster>-<n>`. Never changes once written. */
export const revisionRecord = z.strictObject({
  cluster: behaviorName,
  revision: z.int().positive(),
  state: desiredState,
  /** The spec as checked (null for an `absent` revision). */
  spec: z.record(z.string(), z.unknown()).nullable(),
  resolved: resolved.nullable(),
  /** What the cluster's `revise` gets. */
  desired: z.record(z.string(), z.unknown()).nullable(),
  /** SHA-256 of the canonical spec (and state). */
  digest: hash,
  /** What the spec was checked against. */
  catalog: z.strictObject({
    provider: behaviorName,
    limits: sizes,
    sizeClasses: z.array(z.string()),
  }).nullable(),
  previous: z.int().positive().nullable(),
  proposedAt: z.string(),
});
export type RevisionRecord = z.infer<typeof revisionRecord>;

/** `authoritative-<cluster>`: the one revision the workflows act on. */
export const authoritativeRecord = z.strictObject({
  cluster: behaviorName,
  revision: z.int().positive(),
  digest: hash,
  state: desiredState,
  since: z.string(),
});
export type AuthoritativeRecord = z.infer<typeof authoritativeRecord>;

/** `staged-<cluster>`: what the last workflow handed the cluster. */
export const stagedRecord = z.strictObject({
  cluster: behaviorName,
  revision: z.int().positive(),
  digest: hash,
  desired: z.record(z.string(), z.unknown()),
  /** An upgrade's plan: the swamp build the cluster is to go to. Else empty. */
  build: z.string().max(64).default(""),
  /** The apply's run, or null for a plan. */
  runId: runId.nullable(),
  stagedAt: z.string(),
});
export type StagedRecord = z.infer<typeof stagedRecord>;

export const reasonText = z.string().max(200);

/** `plan-<cluster>-<n>`: a new version per plan of revision n. */
export const planRecord = z.strictObject({
  cluster: behaviorName,
  revision: z.int().positive(),
  digest: hash,
  runId: runId.nullable(),
  /** The environment plan it was part of. */
  environmentRunId: runId.nullable().default(null),
  /**
   * `planned`: the cluster planned this revision. `refused`: the cluster's
   * `revise` refused it (reason). `failed`: its plan failed (reason).
   */
  status: z.enum(["planned", "refused", "failed"]),
  reason: reasonText,
  fingerprint: hash.nullable(),
  /** The cluster's `plan` record, as it is. */
  proposal: z.record(z.string(), z.unknown()).nullable(),
  plannedAt: z.string(),
});
export type PlanRecord = z.infer<typeof planRecord>;

/** What a run may be: each is one `aster-cluster-*` workflow. */
export const runKinds = [
  "apply",
  "scale",
  "repair",
  "backup",
  "restore",
  "upgrade",
  "rotate",
  "public",
  "private",
  "destroy",
] as const;
export type RunKind = typeof runKinds[number];

/** What a person chose for a run, to go on with it as it was started. */
export const runRequest = z.strictObject({
  /** `upgrade`: this one goes back. */
  back: z.boolean().optional(),
  /** `restore`: the backup, and whether the serve's machine is a new one. */
  backup: z.string().max(64).optional(),
  newMachine: z.boolean().optional(),
  /** `rotate`: the kinds of credential. Empty: all. */
  kinds: z.array(z.string().max(32)).max(8).optional(),
  /** `public`: who gets in at the address. */
  admins: z.array(z.string().max(64)).max(16).optional(),
  collectives: z.array(z.string().max(64)).max(16).optional(),
});
export type RunRequest = z.infer<typeof runRequest>;

/** `run-<cluster>-<runId>`: one run of a cluster, at its start and at its end. */
export const runRecord = z.strictObject({
  cluster: behaviorName,
  revision: z.int().positive(),
  digest: hash,
  runId,
  /** The environment apply it was part of. */
  environmentRunId: runId.nullable().default(null),
  kind: z.enum(runKinds),
  /**
   * `running` until it ends; then the cluster's own verdict: `verified` (it
   * did what was asked), `pending` or `blocked` (still open: the same request
   * goes on with it), `refused` (nothing ran) or `failed` (it is over and did
   * not do what was asked, or no verdict was recorded: read `outcome`).
   */
  status: z.enum([
    "running",
    "verified",
    "pending",
    "blocked",
    "refused",
    "failed",
  ]),
  /**
   * The cluster's own word for how it ended (`stored`, `rolled-back`,
   * `partly`, ...). Null while it runs, and when it recorded none.
   */
  outcome: z.string().max(32).nullable().default(null),
  request: runRequest.nullable().default(null),
  /** The last phase the cluster recorded. */
  phase: z.string().max(32).nullable(),
  reason: reasonText,
  fingerprint: hash.nullable(),
  simulated: z.boolean().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  /** A verified destroy of a cluster whose remains the template can delete. */
  tidy: z.literal(true).optional(),
});
export type RunRecord = z.infer<typeof runRecord>;

/**
 * `destroy-plan-<cluster>`: the newest reviewed destroy plan of a cluster.
 * A destroy acts only on this record's fingerprint.
 */
export const destroyPlanRecord = z.strictObject({
  cluster: behaviorName,
  runId: runId.nullable(),
  /** `planned`: something to remove. `nothing`: no machine, member or token. */
  status: z.enum(["planned", "nothing"]),
  fingerprint: hash,
  /** The cluster's `destroyPlan` record, as it is. */
  plan: z.record(z.string(), z.unknown()),
  plannedAt: z.string(),
});
export type DestroyPlanRecord = z.infer<typeof destroyPlanRecord>;

/** The operations with a plan of their own to review. */
export const reviewKinds = ["scale", "upgrade", "rotate"] as const;
export type ReviewKind = typeof reviewKinds[number];

/**
 * `<kind>-plan-<cluster>`: the newest plan of a scale, an upgrade or a
 * rotation. Its run takes this record's fingerprint.
 */
export const reviewRecord = z.strictObject({
  cluster: behaviorName,
  kind: z.enum(reviewKinds),
  /** The authoritative revision it was planned at. */
  revision: z.int().positive(),
  digest: hash,
  runId: runId.nullable(),
  /**
   * `planned`: something to do. `nothing`: nothing to do. `refused`: the
   * cluster's `revise` refused (reason). `failed`: it made no plan (read the
   * run).
   */
  status: z.enum(["planned", "nothing", "refused", "failed"]),
  reason: reasonText,
  fingerprint: hash.nullable(),
  /** The cluster's `scalePlan`, `plan` or `rotatePlan` record, as it is. */
  plan: z.record(z.string(), z.unknown()).nullable(),
  plannedAt: z.string(),
});
export type ReviewRecord = z.infer<typeof reviewRecord>;

/** `observation-<cluster>`: written only by refresh. */
export const observationRecord = z.strictObject({
  cluster: behaviorName,
  /** The authoritative revision when observed, or null before the first. */
  revision: z.int().positive().nullable(),
  observedAt: z.string(),
  runId: runId.nullable().default(null),
  /** The cluster's `inspect` record, as it is. Null: this refresh has none. */
  inspection: z.record(z.string(), z.unknown()).nullable(),
  /** Its `drift` record (a refused report too), or null. */
  drift: z.record(z.string(), z.unknown()).nullable().default(null),
  /** Its `backups` record, or null. */
  backups: z.record(z.string(), z.unknown()).nullable().default(null),
});
export type ObservationRecord = z.infer<typeof observationRecord>;

export const names = {
  revision: (cluster: string, n: number) => `revision-${cluster}-${n}`,
  authoritative: (cluster: string) => `authoritative-${cluster}`,
  staged: (cluster: string) => `staged-${cluster}`,
  plan: (cluster: string, n: number) => `plan-${cluster}-${n}`,
  run: (cluster: string, id: string) => `run-${cluster}-${id}`,
  observation: (cluster: string) => `observation-${cluster}`,
  review: (kind: ReviewKind, cluster: string) => `${kind}-plan-${cluster}`,
  destroyPlan: (cluster: string) => `destroy-plan-${cluster}`,
  environmentProposal: (environment: string) =>
    `environment-proposal-${environment}`,
  environmentPlan: (environment: string, id: string) =>
    `environment-plan-${environment}-${id}`,
  environmentRun: (environment: string, id: string) =>
    `environment-run-${environment}-${id}`,
};
