import type { DataQueryPayload, DataRecord } from "@swamp-club/app-sdk";
import {
  count,
  type Fields,
  fields,
  latestByName,
  list,
  newer,
  object,
  ofType,
  text,
} from "./records.ts";

/** The behavior type whose data the list reads. No provider or host here. */
export const CLUSTER_TYPE = "@ehazlett/swamp/cluster";
/** The type of `aster-revisions`, which holds every cluster's desired state. */
export const REVISIONS_TYPE = "@ehazlett/aster/revisions";

/** Most records one read takes; the list says when it was cut short. */
export const QUERY_LIMIT = 500;

const queryOf = (type: string): DataQueryPayload => ({
  predicate: `modelType == "${type}" && lifecycle != "deleted"`,
  limit: QUERY_LIMIT,
  sort: { field: "createdAt", direction: "desc" },
});

/**
 * Every cluster behavior's latest records: its `plan/proposal`, its
 * `inspect/cluster` and one `apply/<phase>-<run>` per apply phase.
 */
export const clusterQuery: DataQueryPayload = queryOf(CLUSTER_TYPE);
/** Every record of `aster-revisions` (two reads, so neither crowds out the other). */
export const revisionsQuery: DataQueryPayload = queryOf(REVISIONS_TYPE);

/** The cluster's own apply verdicts, Aster's run verdicts, and what precedes them. */
export type ClusterStatus =
  | "progress"
  | "pending"
  | "blocked"
  | "verified"
  | "running"
  | "refused"
  | "failed"
  | "planned"
  | "proposed";

export type DesiredState = "present" | "absent";
export type Topology = "standalone" | "distributed";
export type Size = { cpus: number; memoryMb: number; diskGb: number };

export interface PoolCount {
  name: string;
  /** What the desired state asks for; null when it names no such pool. */
  desired: number | null;
  /** Machines up; null when nothing was observed of the pool. */
  observed: number | null;
  /** Replicas observed at all, up or not. */
  seen: number;
}

export interface Desired {
  /** `revision`: the authoritative revision. `plan`: the cluster's plan. */
  source: "revision" | "plan" | null;
  state: DesiredState | null;
  revision: number | null;
  topology: Topology | null;
  serve: number | null;
  pools: { name: string; replicas: number }[];
}

export interface Observed {
  /** `observation`: Aster's refresh. `inspect`: the cluster's own. `apply`: the newest apply record's checks. */
  source: "observation" | "inspect" | "apply" | null;
  at: string | null;
  serve: number | null;
  serveState: string | null;
  pools: Map<string, { up: number; seen: number }>;
}

export const RUN_KINDS = [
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
export type RunKind = typeof RUN_KINDS[number];

/**
 * The runs that change a cluster when they succeed. A backup is none, and nor
 * is its public address: no plan of its machines goes out of date with it.
 */
export const CHANGES: readonly RunKind[] = [
  "apply",
  "scale",
  "repair",
  "restore",
  "upgrade",
  "rotate",
  "destroy",
];

export interface RunEntry {
  runId: string;
  /** The environment run it was part of, or null. */
  environmentRunId: string | null;
  kind: RunKind;
  revision: number | null;
  status: string;
  /** The cluster's own word for how it ended, or null. */
  outcome: string | null;
  /** What was asked, beyond the plan: `back`, `backup`, `kinds`. */
  request: Fields | null;
  fingerprint: string | null;
  phase: string | null;
  reason: string;
  simulated: boolean | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface PlanEntry {
  revision: number | null;
  status: string;
  reason: string;
  runId: string | null;
  /** The environment plan it was part of, or null. */
  environmentRunId: string | null;
  plannedAt: string | null;
  /** The cluster's plan fingerprint: what an apply of this plan names. */
  fingerprint: string | null;
  /** The cluster's `plan` record, as it is: the wizard's preview. */
  proposal: Fields | null;
}

/** Everything the app knows of one cluster. */
export interface ClusterModel {
  name: string;
  plan: Fields | null;
  apply: Fields | null;
  planAt: string | null;
  applyAt: string | null;
  publicAt: string | null;
  /** How its address on the internet stands (address.ts). */
  public: Fields | null;
  inspect: { at: string; body: Fields } | null;
  observation: { at: string; body: Fields } | null;
  authoritative: Fields | null;
  revision: Fields | null;
  /** The newest present revision, for the topology of an absent one. */
  presentRevision: Fields | null;
  runs: RunEntry[];
  plans: PlanEntry[];
  /** The newest reviewed destroy plan (`destroy-plan-<cluster>`), as recorded. */
  destroyPlan: Fields | null;
  /** The newest plan of each operation that has one (`<kind>-plan-<cluster>`). */
  reviews: {
    scale: Fields | null;
    upgrade: Fields | null;
    rotate: Fields | null;
  };
  /** The last refresh's drift report and list of backups. */
  report: { at: string; drift: Fields | null; backups: Fields | null } | null;
  updatedAt: string;
}

const APPLY_STATUSES = new Set(["progress", "pending", "blocked", "verified"]);
const RUN_STATUSES = new Set([
  "running",
  "verified",
  "pending",
  "blocked",
  "refused",
  "failed",
]);

function blank(name: string): ClusterModel {
  return {
    name,
    plan: null,
    apply: null,
    planAt: null,
    applyAt: null,
    publicAt: null,
    public: null,
    inspect: null,
    observation: null,
    authoritative: null,
    revision: null,
    presentRevision: null,
    runs: [],
    plans: [],
    destroyPlan: null,
    reviews: { scale: null, upgrade: null, rotate: null },
    report: null,
    updatedAt: "",
  };
}

const later = (a: string, b: string | null | undefined) => b && b > a ? b : a;

/**
 * Folds both reads into one model per cluster, keyed by the cluster behavior's
 * name. Records of another type, or without the shape their writer gives them
 * (an older or newer build), are skipped rather than trusted.
 */
export function clusterModels(
  clusterRecords: readonly DataRecord[],
  revisionRecords: readonly DataRecord[] = [],
): Map<string, ClusterModel> {
  const models = new Map<string, ClusterModel>();
  const model = (name: string) => {
    let m = models.get(name);
    if (!m) models.set(name, m = blank(name));
    return m;
  };

  const plans = new Map<string, DataRecord>();
  const applies = new Map<string, DataRecord>();
  const inspects = new Map<string, DataRecord>();
  const addresses = new Map<string, DataRecord>();
  for (const r of ofType(clusterRecords, CLUSTER_TYPE)) {
    const name = r.modelName;
    if (r.specName === "plan") {
      if (newer(r, plans.get(name))) plans.set(name, r);
    } else if (r.specName === "apply") {
      const status = fields(r).status;
      if (typeof status !== "string" || !APPLY_STATUSES.has(status)) continue;
      if (newer(r, applies.get(name))) applies.set(name, r);
    } else if (r.specName === "public") {
      // Beside it, `refused` says what changed nothing.
      if (r.name === "public" && newer(r, addresses.get(name))) {
        addresses.set(name, r);
      }
    } else if (r.specName === "inspect") {
      if (object(fields(r).serve) && newer(r, inspects.get(name))) {
        inspects.set(name, r);
      }
    }
  }
  for (const [name, r] of plans) {
    const m = model(name);
    m.plan = fields(r);
    m.planAt = r.createdAt;
    m.updatedAt = later(m.updatedAt, r.createdAt);
  }
  for (const [name, r] of applies) {
    const m = model(name);
    m.apply = fields(r);
    m.applyAt = r.createdAt;
    m.updatedAt = later(m.updatedAt, r.createdAt);
  }
  for (const [name, r] of inspects) {
    const m = model(name);
    m.inspect = { at: r.createdAt, body: fields(r) };
    m.updatedAt = later(m.updatedAt, r.createdAt);
  }

  for (const [name, r] of addresses) {
    const m = model(name);
    m.public = fields(r);
    m.publicAt = r.createdAt;
    m.updatedAt = later(m.updatedAt, r.createdAt);
  }

  const revisions = new Map<string, Fields[]>();
  for (
    const r of latestByName(ofType(revisionRecords, REVISIONS_TYPE)).values()
  ) {
    const f = fields(r);
    const cluster = text(f.cluster);
    if (!cluster) continue;
    const m = model(cluster);
    m.updatedAt = later(m.updatedAt, r.createdAt);
    switch (r.specName) {
      case "authoritative":
        if (count(f.revision) !== null) m.authoritative = f;
        break;
      case "revision":
        if (count(f.revision) !== null) {
          revisions.set(cluster, [...revisions.get(cluster) ?? [], f]);
        }
        break;
      case "observation": {
        m.report = {
          at: text(f.observedAt) ?? r.createdAt,
          drift: object(f.drift),
          backups: object(f.backups),
        };
        const inspection = object(f.inspection);
        if (inspection && object(inspection.serve)) {
          m.observation = {
            at: text(f.observedAt) ?? r.createdAt,
            body: inspection,
          };
        }
        break;
      }
      case "run": {
        const runId = text(f.runId);
        const status = text(f.status);
        const kind = RUN_KINDS.find((k) => k === f.kind);
        if (!runId || !status || !RUN_STATUSES.has(status) || !kind) break;
        m.runs.push({
          runId,
          environmentRunId: text(f.environmentRunId),
          kind,
          revision: count(f.revision),
          status,
          outcome: text(f.outcome),
          request: object(f.request),
          fingerprint: text(f.fingerprint),
          phase: text(f.phase),
          reason: text(f.reason) ?? "",
          simulated: typeof f.simulated === "boolean" ? f.simulated : null,
          startedAt: text(f.startedAt) ?? r.createdAt,
          finishedAt: text(f.finishedAt),
        });
        break;
      }
      case "plan":
        if (text(f.status)) {
          m.plans.push({
            revision: count(f.revision),
            status: f.status as string,
            reason: text(f.reason) ?? "",
            runId: text(f.runId),
            environmentRunId: text(f.environmentRunId),
            plannedAt: text(f.plannedAt) ?? r.createdAt,
            fingerprint: text(f.fingerprint),
            proposal: object(f.proposal),
          });
        }
        break;
      case "destroyPlan":
        if (text(f.fingerprint) && text(f.status)) m.destroyPlan = f;
        break;
      case "review": {
        const kind = text(f.kind);
        if (
          text(f.status) &&
          (kind === "scale" || kind === "upgrade" || kind === "rotate")
        ) m.reviews[kind] = f;
        break;
      }
    }
  }
  for (const m of models.values()) {
    const all = (revisions.get(m.name) ?? [])
      .sort((a, b) => (b.revision as number) - (a.revision as number));
    const wanted = count(m.authoritative?.revision);
    m.revision = all.find((r) => r.revision === wanted) ?? all[0] ?? null;
    m.presentRevision = all.find((r) =>
      r.state === "present" &&
      (wanted === null || (r.revision as number) <= wanted)
    ) ?? null;
    m.runs.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
    forgetBefore(m);
    m.plans.sort((a, b) =>
      (b.plannedAt ?? "").localeCompare(a.plannedAt ?? "")
    );
  }
  return models;
}

const isDestroy = (r: ClusterModel["runs"][number]) =>
  r.kind === "destroy" && r.status === "verified" && r.revision !== null;

/** Destroyed, and its destroy has finished: its name is free. */
export const isDestroyed = (m: ClusterModel): boolean => {
  const { state, revision } = desiredOf(m);
  return state === "absent" &&
    m.runs.some((r) => isDestroy(r) && r.revision === revision);
};

/**
 * Its name was used again: what was read of the destroyed cluster says nothing
 * about this one. The runs stay, as history.
 */
function forgetBefore(m: ClusterModel) {
  const { revision } = desiredOf(m);
  const at = m.runs.find((r) => isDestroy(r) && r.revision! < (revision ?? 0))
    ?.finishedAt;
  if (!at) return;
  const old = (t: unknown) => typeof t === "string" && t <= at;
  if (old(m.planAt)) m.plan = m.planAt = null;
  if (old(m.applyAt)) m.apply = m.applyAt = null;
  if (old(m.publicAt)) m.public = m.publicAt = null;
  if (old(m.inspect?.at)) m.inspect = null;
  if (old(m.observation?.at)) m.observation = null;
  if (old(m.report?.at)) m.report = null;
  if (old(m.destroyPlan?.plannedAt)) m.destroyPlan = null;
  for (const kind of ["scale", "upgrade", "rotate"] as const) {
    if (old(m.reviews[kind]?.plannedAt)) m.reviews[kind] = null;
  }
}

function sizeOf(serve: unknown): Size | null {
  const s = object(serve);
  if (!s) return null;
  const cpus = count(s.cpus);
  const memoryMb = count(s.memoryMb);
  const diskGb = count(s.diskGb);
  return cpus === null || memoryMb === null || diskGb === null
    ? null
    : { cpus, memoryMb, diskGb };
}

/** What the cluster should be: its authoritative revision, else its plan. */
export function desiredOf(m: ClusterModel): Desired {
  const rev = m.revision;
  if (rev) {
    const state = rev.state === "absent" ? "absent" : "present";
    const source = state === "present" ? rev : m.presentRevision;
    const topology = text(object(source?.spec)?.topology);
    const pools = state === "absent"
      ? []
      : list(object(rev.resolved)?.workerPools).flatMap((p) => {
        const name = text(p.name);
        const replicas = count(p.replicas);
        return name && replicas !== null ? [{ name, replicas }] : [];
      });
    return {
      source: "revision",
      state,
      revision: count(rev.revision),
      topology: topology === "standalone" || topology === "distributed"
        ? topology
        : null,
      serve: state === "absent" ? 0 : 1,
      pools,
    };
  }
  if (m.plan) {
    const byPool = new Map<string, number>();
    for (const w of list(m.plan.workers)) {
      const pool = text(w.pool);
      if (pool) byPool.set(pool, (byPool.get(pool) ?? 0) + 1);
    }
    return {
      source: "plan",
      state: null,
      revision: null,
      topology: byPool.size > 0 ? "distributed" : "standalone",
      serve: 1,
      pools: [...byPool].map(([name, replicas]) => ({ name, replicas })),
    };
  }
  return {
    source: null,
    state: null,
    revision: null,
    topology: null,
    serve: null,
    pools: [],
  };
}

function fromInspection(
  source: "observation" | "inspect",
  at: string,
  body: Fields,
): Observed {
  const serveState = text(object(body.serve)?.state);
  const pools = new Map<string, { up: number; seen: number }>();
  for (const w of list(body.workers)) {
    const pool = text(w.pool);
    if (!pool) continue;
    const p = pools.get(pool) ?? { up: 0, seen: 0 };
    p.seen++;
    if (w.state === "running" && w.healthy !== false) p.up++;
    pools.set(pool, p);
  }
  return {
    source,
    at,
    serve: serveState === "running" ? 1 : 0,
    serveState,
    pools,
  };
}

/**
 * What the cluster is: the newest of Aster's observation and the cluster's
 * own inspection; with neither, the newest apply record's checks.
 */
export function observedOf(m: ClusterModel): Observed {
  const obs = m.observation;
  const ins = m.inspect;
  if (obs && (!ins || obs.at >= ins.at)) {
    return fromInspection("observation", obs.at, obs.body);
  }
  if (ins) return fromInspection("inspect", ins.at, ins.body);
  if (m.apply) {
    const pools = new Map<string, { up: number; seen: number }>();
    for (const w of list(m.apply.workers)) {
      const pool = text(w.pool);
      if (!pool) continue;
      const p = pools.get(pool) ?? { up: 0, seen: 0 };
      p.seen++;
      if (w.status === "verified") p.up++;
      pools.set(pool, p);
    }
    const serve = text(m.apply.serve);
    return {
      source: "apply",
      at: m.applyAt,
      serve: serve === "verified" ? 1 : 0,
      serveState: serve,
      pools,
    };
  }
  return {
    source: null,
    at: null,
    serve: null,
    serveState: null,
    pools: new Map(),
  };
}

/** Desired and observed side by side, desired pools first. */
export function poolCounts(desired: Desired, observed: Observed): PoolCount[] {
  const rows: PoolCount[] = desired.pools.map((p) => {
    const o = observed.pools.get(p.name);
    return {
      name: p.name,
      desired: p.replicas,
      observed: o ? o.up : observed.source ? 0 : null,
      seen: o?.seen ?? 0,
    };
  });
  for (
    const [name, o] of [...observed.pools].sort(([a], [b]) =>
      a.localeCompare(b)
    )
  ) {
    if (desired.pools.some((p) => p.name === name)) continue;
    rows.push({ name, desired: null, observed: o.up, seen: o.seen });
  }
  return rows;
}

/** The member id the cluster recorded: the newest apply's, else the inspection's. */
export function memberIdOf(m: ClusterModel): string | null {
  return text(m.apply?.memberId) ?? text(m.observation?.body.memberId) ??
    text(m.inspect?.body.memberId);
}

/** An applied cluster takes a new spec by a scale; any other by an apply. */
export const scales = (m: ClusterModel | undefined) =>
  !!m && m.runs.some((r) =>
    CHANGES.includes(r.kind) && r.status === "verified" &&
    r.kind !== "destroy"
  ) && memberIdOf(m) !== null;

export interface Placement {
  pool: string;
  status: string;
  worker: string | null;
  /** The placed smoke's run, on the member. */
  runId: string | null;
  reason: string;
}

/** Each pool's placed smoke, from the newest apply record. */
export function placementsOf(m: ClusterModel): Placement[] {
  return list(m.apply?.placements).flatMap((p) => {
    const pool = text(p.pool);
    const status = text(p.status);
    return pool && status
      ? [{
        pool,
        status,
        worker: text(p.worker),
        runId: text(p.runId),
        reason: text(p.reason) ?? "",
      }]
      : [];
  });
}

export interface Replica {
  name: string;
  pool: string;
  vmName: string;
  status: string;
  reason: string;
}

/** Each worker replica's check, from the newest apply record. */
export function replicasOf(m: ClusterModel): Replica[] {
  return list(m.apply?.workers).flatMap((w) => {
    const name = text(w.name);
    const pool = text(w.pool);
    const status = text(w.status);
    return name && pool && status
      ? [{
        name,
        pool,
        vmName: text(w.vmName) ?? "–",
        status,
        reason: text(w.reason) ?? "",
      }]
      : [];
  });
}

/** What a run's status leaves out: the cluster's word for it, else its phase. */
export const outcomeOf = (r: RunEntry): string | null =>
  r.outcome && r.outcome !== r.status ? r.outcome : r.phase;

/**
 * The run to follow: the newest run record still `running`. A cancelled run's
 * record stays that way: it is over when a later one verified (a cluster has
 * one operation at a time), or when its history says so (`ends`).
 */
export function activeRunOf(
  m: ClusterModel,
  ends: { has(runId: string): boolean } = new Map(),
): RunEntry | null {
  for (const r of m.runs) {
    if (r.status === "verified") return null;
    if (r.status === "running" && !ends.has(r.runId)) return r;
  }
  return null;
}

/** One row of the list: one cluster. */
export interface ClusterRow {
  name: string;
  status: ClusterStatus;
  /** The apply phase the latest record reached, when there is one. */
  phase: string | null;
  reason: string;
  desiredState: DesiredState | null;
  topology: Topology | null;
  revision: number | null;
  provider: string | null;
  machine: string | null;
  version: string | null;
  size: Size | null;
  action: string | null;
  simulated: boolean;
  applyRunId: string | null;
  /** The apply still running, to follow. */
  activeRunId: string | null;
  serve: { desired: number | null; observed: number | null };
  workers: { desired: number | null; observed: number | null };
  updatedAt: string;
}

function statusOf(m: ClusterModel): {
  status: ClusterStatus;
  phase: string | null;
  reason: string;
} {
  // A backup, and an operation that was refused, changed nothing: what the
  // cluster was before still holds. Its address says how it is by itself.
  const run = m.runs.find((r) =>
    r.kind === "apply" || r.kind === "destroy" ||
    r.kind !== "backup" && r.kind !== "public" && r.kind !== "private" &&
      r.status !== "refused"
  );
  const applyNewer = m.applyAt !== null &&
    (!run || (run.finishedAt ?? run.startedAt ?? "") < m.applyAt);
  // the newer says more: a running run's own phase records come after its
  // start record, and its outcome record after them
  if (run && !applyNewer) {
    return {
      status: run.status as ClusterStatus,
      phase: run.kind === "apply"
        ? run.phase
        : [run.kind, run.phase].filter(Boolean).join(", "),
      reason: run.reason,
    };
  }
  if (m.apply) {
    return {
      status: m.apply.status as ClusterStatus,
      phase: text(m.apply.phase),
      reason: text(m.apply.reason) ?? "",
    };
  }
  const plan = m.plans[0];
  if (plan && (plan.status === "refused" || plan.status === "failed")) {
    return { status: plan.status, phase: null, reason: plan.reason };
  }
  if (m.plan || plan) return { status: "planned", phase: null, reason: "" };
  return { status: "proposed", phase: null, reason: "" };
}

const sum = (xs: (number | null)[]): number | null =>
  xs.every((x) => x === null)
    ? null
    : xs.reduce<number>((a, x) => a + (x ?? 0), 0);

export function clusterRow(m: ClusterModel): ClusterRow {
  const p = m.plan ?? {};
  const a = m.apply ?? {};
  const desired = desiredOf(m);
  const observed = observedOf(m);
  const pools = poolCounts(desired, observed);
  const resolvedServe = object(object(m.revision?.resolved)?.serve);
  return {
    name: m.name,
    ...statusOf(m),
    desiredState: desired.state,
    topology: desired.topology,
    revision: desired.revision,
    provider: text(a.provider) ?? text(p.provider) ??
      text(object(m.revision?.spec)?.provider),
    machine: text(a.vmName) ?? text(p.vmName),
    version: text(a.resolvedVersion) ?? text(p.resolvedVersion),
    size: sizeOf(p.serve) ?? sizeOf(resolvedServe),
    action: text(p.action),
    simulated: a.simulated === true || p.simulated === true,
    applyRunId: text(a.applyRunId),
    activeRunId: activeRunOf(m)?.runId ?? null,
    serve: { desired: desired.serve, observed: observed.serve },
    workers: {
      desired: sum(pools.map((x) => x.desired)),
      observed: observed.source ? sum(pools.map((x) => x.observed)) : null,
    },
    updatedAt: m.updatedAt,
  };
}

/** One row per cluster, sorted by name. */
export function clusterRows(
  clusterRecords: readonly DataRecord[],
  revisionRecords: readonly DataRecord[] = [],
): ClusterRow[] {
  return [...clusterModels(clusterRecords, revisionRecords).values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(clusterRow);
}

export type Tone =
  | "success"
  | "danger"
  | "warning"
  | "running"
  | "info"
  | "cancelled";

/** Status token for a status: verified is good, blocked and failed are bad. */
export function statusTone(status: string): Tone {
  switch (status) {
    case "verified":
    case "succeeded":
    case "online":
    case "clean":
    case "ok":
      return "success";
    case "blocked":
    case "failed":
    case "interrupted":
    case "offline":
    case "missing":
    case "not_started":
    case "expired":
      return "danger";
    case "refused":
    case "stale":
    case "unavailable":
    // a drift report, and a credential that ends soon or cannot be read
    case "drift":
    case "soon":
    case "unknown":
    // an environment's run or plan: some of its clusters, not all
    case "partial":
    // cut off before its outcome was written
    case "unrecorded":
      return "warning";
    case "progress":
    case "pending":
    case "running":
    case "suspended":
    case "planning":
    case "waiting":
      return "running";
    case "cancelled":
    case "removed":
    case "skipped":
      return "cancelled";
    default:
      return "info";
  }
}

export function formatSize(s: Size | null): string {
  if (!s) return "–";
  const mem = s.memoryMb >= 1024 && s.memoryMb % 1024 === 0
    ? `${s.memoryMb / 1024} GiB`
    : `${s.memoryMb} MiB`;
  return `${s.cpus} CPU · ${mem} · ${s.diskGb} GB`;
}

/** `observed/desired`, with a dash for what is not known. */
export function formatCount(
  observed: number | null,
  desired: number | null,
): string {
  return `${observed ?? "–"}/${desired ?? "–"}`;
}

/** Every run Aster recorded, newest first, with its cluster. */
export function operations(
  models: Map<string, ClusterModel>,
): (RunEntry & { cluster: string })[] {
  return [...models.values()]
    .flatMap((m) => m.runs.map((r) => ({ ...r, cluster: m.name })))
    .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
}

/** The cluster a run ID belongs to, from the run records. */
export function clusterOfRun(
  models: Map<string, ClusterModel>,
  runId: string,
): string | null {
  for (const m of models.values()) {
    if (
      m.runs.some((r) => r.runId === runId) ||
      m.plans.some((p) => p.runId === runId) ||
      Object.values(m.reviews).some((r) => r?.runId === runId) ||
      text(m.apply?.applyRunId) === runId
    ) return m.name;
  }
  return null;
}
