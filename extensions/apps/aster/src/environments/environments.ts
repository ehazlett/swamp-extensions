// Environments, without React: the plan and run records aster-revisions keeps
// of each (aster README, "Environment records") with what is newer than them
// laid over. An environment is derived: every cluster whose authoritative
// revision names it and is present. The behaviors decide what may be planned
// and applied; nothing here repeats their rules.
import type { DataRecord } from "@swamp-club/app-sdk";
import {
  type ClusterModel,
  REVISIONS_TYPE,
  type RunEntry,
} from "../clusters/clusters.ts";
import {
  count,
  type Fields,
  fields,
  latestByName,
  list,
  object,
  ofType,
  text,
} from "../clusters/records.ts";
import type { RunEnd } from "../runs/operation.ts";

export interface PlannedMachine {
  /** `serve`, or the worker's name. */
  name: string;
  vmName: string;
  action: string;
}

export interface PlanCluster {
  cluster: string;
  revision: number | null;
  status: string;
  reason: string;
  /** The cluster's own plan run. */
  runId: string | null;
  machines: PlannedMachine[];
}

/** An `environment-plan-<environment>-<runId>` record. */
export interface EnvironmentPlan {
  environment: string;
  runId: string;
  status: string;
  /** What an apply of this plan names; null when no cluster was planned. */
  fingerprint: string | null;
  clusters: PlanCluster[];
  startedAt: string;
  finishedAt: string | null;
}

export type MachineResult = "reused" | "created" | "pending" | "missing";

export interface MachineOutcome {
  name: string;
  vmName: string;
  /** Null until the run settles. */
  result: MachineResult | null;
}

export interface RunCluster {
  cluster: string;
  /** The revision this run acts on. */
  revision: number | null;
  status: string;
  phase: string | null;
  reason: string;
  /** The cluster's own run, to follow or read. */
  runId: string | null;
  machines: MachineOutcome[];
}

/** An `environment-run-<environment>-<runId>` record. */
export interface EnvironmentRun {
  environment: string;
  runId: string;
  status: string;
  /** The reviewed plan it acted on, or null. */
  fingerprint: string | null;
  clusters: RunCluster[];
  startedAt: string;
  finishedAt: string | null;
}

export interface EnvironmentModel {
  name: string;
  /** Its clusters now: name and authoritative revision, by name. */
  clusters: { name: string; revision: number }[];
  /** Newest first, as recorded. */
  plans: EnvironmentPlan[];
  runs: EnvironmentRun[];
}

const RESULTS = new Set(["reused", "created", "pending", "missing"]);

const pinned = (c: Fields) => ({
  cluster: text(c.cluster) ?? "",
  revision: count(c.revision),
  status: text(c.status) ?? "",
  reason: text(c.reason) ?? "",
  runId: text(c.runId),
});

/** The fields both records share, or null without the shape their writer gives them. */
function base(f: Fields, r: DataRecord) {
  const environment = text(f.environment);
  const runId = text(f.runId);
  const status = text(f.status);
  if (!environment || !runId || !status || !Array.isArray(f.clusters)) {
    return null;
  }
  return {
    environment,
    runId,
    status,
    fingerprint: text(f.fingerprint),
    startedAt: text(f.startedAt) ?? r.createdAt,
    finishedAt: text(f.finishedAt),
  };
}

/** The environment a cluster is in now: its authoritative revision's, while present. */
export function environmentOf(m: ClusterModel): string | null {
  const revision = count(m.authoritative?.revision);
  if (
    revision === null || m.authoritative?.state !== "present" ||
    m.revision?.revision !== revision
  ) return null;
  return text(object(m.revision.spec)?.environment);
}

/**
 * One model per environment: each that has a cluster now, and each that had
 * one whose revisions are still there (it moved to absent, or elsewhere), so
 * its runs stay in reach. One whose clusters were all deleted is gone.
 */
export function environmentModels(
  models: Map<string, ClusterModel>,
  revisionRecords: readonly DataRecord[],
): Map<string, EnvironmentModel> {
  const out = new Map<string, EnvironmentModel>();
  const model = (name: string) => {
    let e = out.get(name);
    if (!e) out.set(name, e = { name, clusters: [], plans: [], runs: [] });
    return e;
  };
  for (const m of models.values()) {
    const environment = environmentOf(m);
    if (!environment) continue;
    model(environment).clusters.push({
      name: m.name,
      revision: count(m.authoritative?.revision)!,
    });
  }
  const records = [
    ...latestByName(ofType(revisionRecords, REVISIONS_TYPE)).values(),
  ];
  const named = new Set(
    records.filter((r) => r.specName === "revision")
      .map((r) => text(object(fields(r).spec)?.environment)),
  );
  for (const r of records) {
    if (r.specName !== "environmentPlan" && r.specName !== "environmentRun") {
      continue;
    }
    const f = fields(r);
    const b = base(f, r);
    if (!b || !(out.has(b.environment) || named.has(b.environment))) continue;
    const rows = list(f.clusters).filter((c) => text(c.cluster));
    if (r.specName === "environmentPlan") {
      model(b.environment).plans.push({
        ...b,
        clusters: rows.map((c) => ({
          ...pinned(c),
          machines: list(c.machines).map((m) => ({
            name: text(m.name) ?? "",
            vmName: text(m.vmName) ?? "",
            action: text(m.action) ?? "",
          })),
        })),
      });
    } else {
      model(b.environment).runs.push({
        ...b,
        clusters: rows.map((c) => ({
          ...pinned(c),
          phase: text(c.phase),
          machines: list(c.machines).map((m) => ({
            name: text(m.name) ?? "",
            vmName: text(m.vmName) ?? "",
            result: RESULTS.has(m.result as string)
              ? m.result as MachineResult
              : null,
          })),
        })),
      });
    }
  }
  const newestFirst = (a: { startedAt: string }, b: { startedAt: string }) =>
    b.startedAt.localeCompare(a.startedAt);
  for (const e of out.values()) {
    e.clusters.sort((a, b) => a.name.localeCompare(b.name));
    e.plans.sort(newestFirst);
    e.runs.sort(newestFirst);
  }
  return out;
}

/** Whether the record still says what it said when its run started. */
export const unsettled = (r: { finishedAt: string | null }) =>
  r.finishedAt === null;

/**
 * How a workflow run ended when its record never will say: a cancelled or
 * interrupted run writes no outcome. Null while it runs, while its outcome is
 * only on its way here, or when nobody has read its end.
 */
const cutOff = (r: { finishedAt: string | null }, end: RunEnd | undefined) =>
  unsettled(r) && end && !end.settled ? end.status : null;

/**
 * An environment run as it stands. A settled record is shown as it is. Until
 * then each cluster is followed by its own run record, the one that names this
 * environment run; `end` is how the workflow run ended, when it has.
 */
export function runView(
  run: EnvironmentRun,
  models: Map<string, ClusterModel>,
  end?: RunEnd,
): EnvironmentRun {
  if (!unsettled(run)) return run;
  const cut = cutOff(run, end);
  return {
    ...run,
    status: cut ?? run.status,
    finishedAt: cut ? end!.endedAt : null,
    clusters: run.clusters.map((c) => {
      if (c.status !== "waiting") return c;
      const m = models.get(c.cluster);
      // newest first: a resumed run may have started a cluster twice
      const own = m?.runs.find((r) =>
        r.kind === "apply" && r.environmentRunId === run.runId
      );
      if (!own) {
        return cut
          ? {
            ...c,
            status: "not_started",
            reason:
              `the environment's run ended (${cut}) before its apply started`,
          }
          : c;
      }
      if (own.status === "running" && cut) {
        return {
          ...c,
          runId: own.runId,
          status: "unrecorded",
          reason: `the environment's run ended (${cut}) before this cluster ` +
            `recorded an outcome: read its own run`,
        };
      }
      return {
        ...c,
        runId: own.runId,
        status: own.status,
        // the running apply's own record is ahead of its run record
        phase: own.status === "running" && m?.apply?.applyRunId === own.runId
          ? text(m.apply.phase)
          : own.phase,
        reason: own.reason,
      };
    }),
  };
}

/** An environment plan as it stands, as `runView` does for a run. */
export function planView(
  plan: EnvironmentPlan,
  models: Map<string, ClusterModel>,
  end?: RunEnd,
): EnvironmentPlan {
  if (!unsettled(plan)) return plan;
  const cut = cutOff(plan, end);
  return {
    ...plan,
    status: cut ?? plan.status,
    finishedAt: cut ? end!.endedAt : null,
    clusters: plan.clusters.map((c) => {
      if (c.status !== "waiting") return c;
      const own = models.get(c.cluster)?.plans.find((p) =>
        p.environmentRunId === plan.runId
      );
      if (own) {
        return {
          ...c,
          runId: own.runId,
          status: own.status,
          reason: own.reason,
        };
      }
      return cut
        ? {
          ...c,
          status: "unrecorded",
          reason: `the environment's plan ended (${cut}) before this cluster ` +
            `recorded one`,
        }
        : c;
    }),
  };
}

export interface MachineCounts {
  reused: number;
  created: number;
  pending: number;
  missing: number;
}

/** Null while nothing is known of the machines: the run has not settled. */
export function machineCounts(
  machines: readonly MachineOutcome[],
): MachineCounts | null {
  if (!machines.some((m) => m.result)) return null;
  const of = (r: MachineResult) =>
    machines.filter((m) => m.result === r).length;
  return {
    reused: of("reused"),
    created: of("created"),
    pending: of("pending"),
    missing: of("missing"),
  };
}

/**
 * What became of a machine, in words. A result only says whether the machine
 * is there: a cluster that refused one still records it as reused, so unless
 * the cluster verified, its status goes with it.
 */
export function machineOutcome(
  cluster: { status: string },
  machine: MachineOutcome,
): string | null {
  if (!machine.result || machine.result === "missing") return machine.result;
  if (machine.result === "pending") return "still being made when last seen";
  return cluster.status === "verified"
    ? machine.result
    : `${machine.result}, cluster ${cluster.status.replaceAll("_", " ")}`;
}

/** `2 of 3 verified`: how far a run or a plan got. */
export function progress(
  clusters: readonly { status: string }[],
  good: "verified" | "planned",
): string {
  const n = clusters.filter((c) => c.status === good).length;
  return `${n} of ${clusters.length} ${good}`;
}

/** The newest plan with an outcome: what a preview opens on. */
export const newestPlan = (e: EnvironmentModel): EnvironmentPlan | null =>
  e.plans.find((p) => !unsettled(p)) ?? null;

export const canApply = (p: EnvironmentPlan) =>
  !unsettled(p) && p.fingerprint !== null;

/** Apply the plan on screen: its fingerprint holds each cluster to it. */
export const applyInputs = (p: EnvironmentPlan) => ({
  environment: p.environment,
  fingerprint: p.fingerprint ?? "",
});

/** The run that applied this plan, if one did. */
export const appliedBy = (
  e: EnvironmentModel,
  p: EnvironmentPlan,
): EnvironmentRun | null =>
  p.fingerprint === null
    ? null
    : e.runs.find((r) => r.fingerprint === p.fingerprint) ?? null;

/**
 * Retry is the same apply without the fingerprint: a cluster's fingerprint
 * covers its machines, so the plan is stale for each one that got anywhere.
 */
export const retryInputs = (r: EnvironmentRun) => ({
  environment: r.environment,
});

/**
 * Why a run is not one to repeat as it was, or null. Without a fingerprint an
 * apply takes whatever is authoritative, so it is offered only for what this
 * run tried: the same clusters at the same revisions, none of them refused.
 */
export function whyNotRetry(
  e: EnvironmentModel,
  r: EnvironmentRun,
): string | null {
  const refused = r.clusters.find((c) => c.status === "refused");
  if (refused) {
    return `${refused.cluster} was refused: plan again to see what an ` +
      `apply would do`;
  }
  for (const c of e.clusters) {
    const tried = r.clusters.find((x) => x.cluster === c.name);
    if (!tried) return `${c.name} joined since: plan again`;
    if (tried.revision !== c.revision) {
      return `${c.name} is at revision ${c.revision} now: plan again`;
    }
  }
  const gone = r.clusters.find((x) =>
    !e.clusters.some((c) => c.name === x.cluster)
  );
  return gone ? `${gone.cluster} is no longer present: plan again` : null;
}

/** The environment run a run ID is, if it is one. */
export function findRun(
  environments: Map<string, EnvironmentModel>,
  runId: string | null | undefined,
): EnvironmentRun | null {
  if (!runId) return null;
  for (const e of environments.values()) {
    const run = e.runs.find((r) => r.runId === runId);
    if (run) return run;
  }
  return null;
}

/** The newest runs whose record has no outcome: ask the workflow run how they ended. */
export function unsettledRuns(
  environments: Map<string, EnvironmentModel>,
): string[] {
  return [...environments.values()]
    .flatMap((e) => [...e.runs, ...e.plans])
    .filter(unsettled)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, 20)
    .map((r) => r.runId);
}

/** One row of the operations list: a cluster's run or an environment's. */
export interface OperationRow {
  runId: string;
  cluster: string | null;
  environment: string | null;
  kind: RunEntry["kind"];
  revision: number | null;
  status: string;
  detail: string | null;
  reason: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** Environment applies as rows for the operations list, as they stand. */
export function environmentOperations(
  environments: Map<string, EnvironmentModel>,
  models: Map<string, ClusterModel>,
  ends: ReadonlyMap<string, RunEnd>,
): OperationRow[] {
  return [...environments.values()].flatMap((e) =>
    e.runs.map((r) => {
      const v = runView(r, models, ends.get(r.runId));
      return {
        runId: v.runId,
        cluster: null,
        environment: v.environment,
        kind: "apply" as const,
        revision: null,
        status: v.status,
        detail: progress(v.clusters, "verified"),
        reason: "",
        startedAt: v.startedAt,
        finishedAt: v.finishedAt,
      };
    })
  );
}
