import type { DataQueryPayload, DataRecord } from "@swamp-club/app-sdk";

/** The behavior type whose data the list reads. No provider or host here. */
export const CLUSTER_TYPE = "@ehazlett/swamp/cluster";

/** Most records one read takes; the list says when it was cut short. */
export const QUERY_LIMIT = 500;

/**
 * Every cluster behavior's latest records: its `plan/proposal` and one
 * `apply/<phase>-<run>` per apply phase. Deleted items are left out.
 */
export const clusterQuery: DataQueryPayload = {
  predicate: `modelType == "${CLUSTER_TYPE}" && lifecycle != "deleted"`,
  limit: QUERY_LIMIT,
  sort: { field: "createdAt", direction: "desc" },
};

export type ClusterStatus =
  | "progress"
  | "pending"
  | "blocked"
  | "verified"
  | "planned";

/** One row of the list: one cluster behavior. */
export interface ClusterRow {
  name: string;
  status: ClusterStatus;
  /** The apply phase the latest apply record reached, when there is one. */
  phase: string | null;
  reason: string;
  provider: string | null;
  machine: string | null;
  version: string | null;
  size: { cpus: number; memoryMb: number; diskGb: number } | null;
  action: string | null;
  simulated: boolean;
  applyRunId: string | null;
  updatedAt: string;
}

type Fields = Record<string, unknown>;

function fields(record: DataRecord): Fields {
  const content = record.content;
  if (content && typeof content === "object" && !Array.isArray(content)) {
    return content as Fields;
  }
  if (typeof content === "string") {
    try {
      const parsed: unknown = JSON.parse(content);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Fields;
      }
    } catch {
      // not JSON: fall back to the attributes swamp parsed
    }
  }
  return record.attributes ?? {};
}

const text = (v: unknown): string | null =>
  typeof v === "string" && v.length > 0 ? v : null;
const count = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

const STATUSES = new Set(["progress", "pending", "blocked", "verified"]);

function size(serve: unknown): ClusterRow["size"] {
  if (!serve || typeof serve !== "object") return null;
  const s = serve as Fields;
  const cpus = count(s.cpus);
  const memoryMb = count(s.memoryMb);
  const diskGb = count(s.diskGb);
  return cpus === null || memoryMb === null || diskGb === null
    ? null
    : { cpus, memoryMb, diskGb };
}

const newer = (a: DataRecord, b: DataRecord | undefined) =>
  !b || a.createdAt > b.createdAt;

/**
 * Folds the query's records into one row per cluster behavior, sorted by
 * name. Records of another type, or that do not have the shape the cluster
 * writes (an older or newer build), are skipped rather than trusted.
 */
export function clusterRows(records: readonly DataRecord[]): ClusterRow[] {
  const plans = new Map<string, DataRecord>();
  const applies = new Map<string, DataRecord>();
  for (const r of records) {
    if (r.modelType !== CLUSTER_TYPE || r.lifecycle === "deleted") continue;
    if (!r.modelName) continue;
    if (r.specName === "plan") {
      if (newer(r, plans.get(r.modelName))) plans.set(r.modelName, r);
    } else if (r.specName === "apply") {
      const status = fields(r).status;
      if (typeof status !== "string" || !STATUSES.has(status)) continue;
      if (newer(r, applies.get(r.modelName))) applies.set(r.modelName, r);
    }
  }
  const names = new Set([...plans.keys(), ...applies.keys()]);
  return [...names].sort().map((name) => {
    const plan = plans.get(name);
    const apply = applies.get(name);
    const p = plan ? fields(plan) : {};
    const a = apply ? fields(apply) : {};
    const latest = [plan, apply].filter((r): r is DataRecord => !!r)
      .map((r) => r.createdAt).sort().at(-1) ?? "";
    return {
      name,
      status: apply ? (a.status as ClusterStatus) : "planned",
      phase: text(a.phase),
      reason: text(a.reason) ?? "",
      provider: text(a.provider) ?? text(p.provider),
      machine: text(a.vmName) ?? text(p.vmName),
      version: text(a.resolvedVersion) ?? text(p.resolvedVersion),
      size: size(p.serve),
      action: text(p.action),
      simulated: a.simulated === true || p.simulated === true,
      applyRunId: text(a.applyRunId),
      updatedAt: latest,
    };
  });
}

/** Badge tone for a status: verified is good, blocked is bad. */
export function statusTone(
  status: ClusterStatus,
): "success" | "danger" | "running" | "info" {
  switch (status) {
    case "verified":
      return "success";
    case "blocked":
      return "danger";
    case "progress":
    case "pending":
      return "running";
    default:
      return "info";
  }
}

export function formatSize(s: ClusterRow["size"]): string {
  if (!s) return "–";
  const mem = s.memoryMb >= 1024 && s.memoryMb % 1024 === 0
    ? `${s.memoryMb / 1024} GiB`
    : `${s.memoryMb} MiB`;
  return `${s.cpus} CPU · ${mem} · ${s.diskGb} GB`;
}
