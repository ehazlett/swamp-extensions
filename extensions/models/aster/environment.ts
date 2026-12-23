/**
 * Environments: the fan-out methods of `aster-revisions` that act on every
 * cluster of one, and the records they write. An environment is derived, not
 * kept: it is every cluster whose authoritative revision names it and is
 * `present`. Each cluster keeps its own runs, claim and records; an
 * environment's record says how each one ended. The records are the Aster
 * app's contract (aster README, "Environments").
 */
import { z } from "npm:zod@4";
import { machineName } from "../provider/contract/contract.ts";
import {
  behaviorName,
  digestOf,
  hash,
  lowerName,
  names,
  planRecord,
  reasonText,
  type RevisionRecord,
  runId,
  type RunRecord,
  runRecord,
  SpecError,
} from "./revision.ts";
import { checkProposal, type Proposal, writeProposal } from "./propose.ts";
import {
  applyPhases,
  authoritative,
  type Context,
  type DataRecord,
  newest,
  now,
  one,
  presentClusters,
  self,
} from "./store.ts";

/** The most clusters one `proposeEnvironment` takes. */
export const MAX_CLUSTERS = 16;
export const environmentName = lowerName;

/** What `proposeEnvironment` takes: one spec per cluster. */
export const proposedClusters = z.array(z.strictObject({
  cluster: behaviorName,
  /** As `propose` takes it; `environment` may be left out. */
  spec: z.record(z.string(), z.unknown()),
})).min(1).max(MAX_CLUSTERS);

/** Clusters a workflow already knows cannot go on, and why. */
export const leftOut = z.array(z.object({
  cluster: behaviorName,
  reason: z.string(),
}));

/** `environment-proposal-<environment>`. */
export const environmentProposalRecord = z.strictObject({
  environment: environmentName,
  clusters: z.array(z.strictObject({
    cluster: behaviorName,
    revision: z.int().positive(),
    /** False when the spec was the authoritative revision's already. */
    changed: z.boolean(),
  })),
  proposedAt: z.string(),
});

const pinned = {
  cluster: behaviorName,
  /** The revision this run acts on. */
  revision: z.int().positive(),
  digest: hash,
  /** The cluster's own run, or null when it never started. */
  runId: runId.nullable(),
  reason: reasonText,
};

/** `environment-plan-<environment>-<runId>`. */
export const environmentPlanRecord = z.strictObject({
  environment: environmentName,
  runId,
  /**
   * `planning` until it ends, then `planned` (every cluster), `partial`
   * (some) or `failed` (none).
   */
  status: z.enum(["planning", "planned", "partial", "failed"]),
  /**
   * What an apply takes to act on this plan: over every cluster's revision
   * and own fingerprint. Null while planning and when no cluster planned.
   */
  fingerprint: hash.nullable(),
  clusters: z.array(z.strictObject({
    ...pinned,
    /** `not_started`: its plan never ran. Else as its plan record says. */
    status: z.enum(["waiting", "planned", "refused", "failed", "not_started"]),
    /** The cluster's own plan fingerprint. */
    fingerprint: hash.nullable(),
    machines: z.array(z.strictObject({
      /** `serve`, or the worker's name (`<pool>-<ordinal>`). */
      name: z.string(),
      vmName: z.string(),
      action: z.enum(["create", "resume", "reuse"]),
    })),
  })),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type EnvironmentPlan = z.infer<typeof environmentPlanRecord>;

const machineOutcome = z.strictObject({
  /** `serve`, or the worker's name (`<pool>-<ordinal>`). */
  name: z.string(),
  vmName: z.string(),
  /** The provider's ID of it, as last recorded before the run and now. */
  providerIdBefore: z.string().nullable(),
  providerId: z.string().nullable(),
  /**
   * `reused`: there before the run and still the cluster's. `created`: this
   * run made it. `pending`: its create was accepted, and not seen to end.
   * `missing`: not there, or not the one the cluster had. Null until the run
   * settles.
   */
  result: z.enum(["reused", "created", "pending", "missing"]).nullable(),
});
type MachineOutcome = z.infer<typeof machineOutcome>;

/** `environment-run-<environment>-<runId>`: at its start and at its end. */
export const environmentRunRecord = z.strictObject({
  environment: environmentName,
  runId,
  /** `running` until it ends, then every cluster, some or none verified. */
  status: z.enum(["running", "verified", "partial", "failed"]),
  /** The reviewed environment plan it acted on, or null. */
  fingerprint: hash.nullable(),
  clusters: z.array(z.strictObject({
    ...pinned,
    /**
     * `waiting` until the run settles (follow `run-<cluster>-<id>`, the one
     * with this `environmentRunId`). `refused`: nothing ran.
     * `not_started`: its apply never recorded a start. Else as its own run
     * record says.
     */
    status: z.enum([
      "waiting",
      "verified",
      "pending",
      "blocked",
      "refused",
      "failed",
      "not_started",
    ]),
    phase: z.string().max(32).nullable(),
    /** The cluster's own plan fingerprint the apply was held to, or null. */
    planFingerprint: hash.nullable(),
    simulated: z.boolean().nullable(),
    machines: z.array(machineOutcome),
  })),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type EnvironmentRun = z.infer<typeof environmentRunRecord>;
type RunRow = EnvironmentRun["clusters"][number];
type PlanRow = EnvironmentPlan["clusters"][number];

export async function proposeEnvironment(
  input: {
    environment: string;
    clusters: { cluster: string; spec: Record<string, unknown> }[];
  },
  context: Context,
) {
  const { environment } = input;
  const checked: Proposal[] = [];
  const refusals: string[] = [];
  for (const { cluster, spec } of input.clusters) {
    try {
      if (checked.some((p) => p.cluster === cluster)) {
        throw new SpecError("is named twice");
      }
      const p = await checkProposal(
        { cluster, spec: { environment, ...spec } },
        context,
      );
      if (p.spec.environment !== environment) {
        throw new SpecError(`spec.environment is not ${environment}`);
      }
      const twin = checked.find((o) => o.spec.name === p.spec.name);
      if (twin) {
        throw new SpecError(
          `spec.name is cluster ${twin.cluster}'s: two clusters of one name ` +
            `would claim the same machines`,
        );
      }
      checked.push(p);
    } catch (error) {
      if (!(error instanceof SpecError)) throw error;
      refusals.push(`cluster ${cluster}: ${error.message}`);
    }
  }
  if (refusals.length) {
    throw new SpecError("nothing was proposed. " + refusals.join("; "));
  }
  const handles: unknown[] = [];
  for (const p of checked) handles.push(...await writeProposal(p, context));
  handles.push(
    await context.writeResource(
      "environmentProposal",
      names.environmentProposal(environment),
      environmentProposalRecord.parse({
        environment,
        clusters: checked.map((p) => ({
          cluster: p.cluster,
          revision: p.authoritative.revision,
          changed: p.record !== null,
        })),
        proposedAt: now(),
      }),
    ),
  );
  return handles;
}

const machineView = z.object({
  state: z.string(),
  providerId: z.string().optional(),
  operation: z.object({ kind: z.string() }).optional(),
});

/** What a provider last recorded of a machine: null when it has none. */
function recorded(machines: Map<string, DataRecord>, vmName: string) {
  const m = machineView.safeParse(machines.get(vmName)?.attributes);
  return m.success && m.data.state !== "absent" ? m.data : null;
}

/** Each provider's machine records, read once per call. */
function machineRecords(context: Context) {
  const read = new Map<string, Promise<Map<string, DataRecord>>>();
  return (provider: string) => {
    let found = read.get(provider);
    if (!found) {
      found = newest(context, provider, "machine");
      read.set(provider, found);
    }
    return found;
  };
}
type MachineRecords = ReturnType<typeof machineRecords>;
const providerOf = (r: RevisionRecord) => String(r.spec!.provider);

/** The machines a revision asks for: the serve, then every worker. */
async function machinesOf(
  r: RevisionRecord,
  records: MachineRecords,
): Promise<MachineOutcome[]> {
  const { environment, name } = r.spec as { environment: string; name: string };
  const known = await records(providerOf(r));
  const wanted = [
    { label: "serve", role: "serve" as const, pool: "serve", ordinal: 0 },
    ...(r.resolved?.workerPools ?? []).flatMap((p) =>
      Array.from({ length: p.replicas }, (_, ordinal) => ({
        label: p.name + "-" + ordinal,
        role: "worker" as const,
        pool: p.name,
        ordinal,
      }))
    ),
  ];
  return await Promise.all(wanted.map(async ({ label, ...m }) => {
    const vmName = await machineName({ environment, cluster: name, ...m });
    const id = recorded(known, vmName)?.providerId ?? null;
    return {
      name: label,
      vmName,
      providerIdBefore: id,
      providerId: id,
      result: null,
    };
  }));
}

/** The newest plan of an environment with that fingerprint. */
async function reviewedPlan(
  context: Context,
  environment: string,
  fingerprint: string,
) {
  const plan = [
    ...(await newest(context, self(context), "environmentPlan")).values(),
  ].map((r) => environmentPlanRecord.safeParse(r.attributes))
    .flatMap((r) => r.success ? [r.data] : [])
    .filter((p) =>
      p.environment === environment && p.fingerprint === fingerprint
    )
    .toSorted((a, b) => a.startedAt.localeCompare(b.startedAt)).at(-1);
  if (!plan) {
    throw new SpecError(
      `no plan of environment ${environment} has that fingerprint: run ` +
        `aster-environment-plan and review it`,
    );
  }
  return plan;
}

/** Why a cluster may not be applied under a reviewed plan, or null. */
function changedSince(r: RevisionRecord, planned: PlanRow | undefined) {
  if (!planned) return "it is not in the reviewed plan: plan again";
  if (planned.revision !== r.revision) {
    return `the reviewed plan is of revision ${planned.revision}, and ` +
      `${r.revision} is authoritative: plan again`;
  }
  if (planned.status !== "planned") {
    return "the reviewed plan did not plan it: plan again";
  }
  return null;
}

export async function selectEnvironment(
  input: {
    environment: string;
    run: string;
    kind: "plan" | "apply";
    fingerprint: string;
    refused: { cluster: string; reason: string }[];
  },
  context: Context,
) {
  const { environment, run, kind } = input;
  const present = (await presentClusters(context)).filter((r) =>
    r.spec?.environment === environment
  );
  const plan = kind === "apply" && input.fingerprint
    ? await reviewedPlan(context, environment, input.fingerprint)
    : null;
  if (!present.length && !plan) {
    throw new SpecError(
      `environment ${environment} has no cluster: propose one first`,
    );
  }
  const why = (r: RevisionRecord) =>
    input.refused.find((x) => x.cluster === r.cluster)?.reason ??
      (plan &&
        changedSince(r, plan.clusters.find((c) => c.cluster === r.cluster)));
  const row = (r: RevisionRecord) => {
    const refused = why(r);
    return {
      cluster: r.cluster,
      revision: r.revision,
      digest: r.digest,
      runId: null,
      status: refused === null ? "waiting" as const : "refused" as const,
      reason: (refused ?? "").slice(0, 200),
    };
  };
  const base = { environment, runId: run, startedAt: now(), finishedAt: null };
  if (kind === "plan") {
    const record = environmentPlanRecord.parse({
      ...base,
      status: "planning",
      fingerprint: null,
      clusters: present.map((r) => ({
        ...row(r),
        fingerprint: null,
        machines: [],
      })),
    });
    return [
      await context.writeResource(
        "environmentPlan",
        names.environmentPlan(environment, run),
        record,
      ),
    ];
  }
  const records = machineRecords(context);
  const clusters: RunRow[] = [];
  for (const r of present) {
    clusters.push({
      ...row(r),
      phase: null,
      planFingerprint: plan?.clusters.find((c) =>
        c.cluster === r.cluster
      )?.fingerprint ??
        null,
      simulated: null,
      machines: await machinesOf(r, records),
    });
  }
  // Reviewed, and since gone from the environment: said, not skipped.
  for (const c of plan?.clusters ?? []) {
    if (present.some((r) => r.cluster === c.cluster)) continue;
    clusters.push({
      cluster: c.cluster,
      revision: c.revision,
      digest: c.digest,
      runId: null,
      status: "refused",
      reason: "it is no longer present in the environment: plan again",
      phase: null,
      planFingerprint: c.fingerprint,
      simulated: null,
      machines: [],
    });
  }
  return [
    await context.writeResource(
      "environmentRun",
      names.environmentRun(environment, run),
      environmentRunRecord.parse({
        ...base,
        status: "running",
        fingerprint: plan?.fingerprint ?? null,
        clusters: clusters.toSorted((a, b) =>
          a.cluster.localeCompare(b.cluster)
        ),
      }),
    ),
  ];
}

/** Every cluster, some or none reached `good`. */
function overall<T extends string>(
  rows: { status: string }[],
  good: T,
): T | "partial" | "failed" {
  const n = rows.filter((r) => r.status === good).length;
  return n === 0 ? "failed" : n === rows.length ? good : "partial";
}

/** Why a cluster that was selected has no run of its own. */
async function neverStarted(
  context: Context,
  row: { cluster: string; revision: number },
  what: string,
) {
  const current = await authoritative(context, row.cluster);
  if (current?.state === "present" && current.revision === row.revision) {
    return {
      status: "not_started" as const,
      reason: `its ${what} never started: read the environment's run`,
    };
  }
  return {
    status: "refused" as const,
    reason: `revision ${row.revision} was no longer authoritative when its ` +
      `${what} started`,
  };
}

/** What a cluster's phases say of its machines, as far as this reads them. */
const phaseView = z.object({
  providerId: z.string().nullable().default(null),
  operationId: z.string().nullable().default(null),
  workers: z.array(z.object({
    name: z.string(),
    action: z.enum(["create", "resume", "reuse"]),
    providerId: z.string().nullable(),
  })).default([]),
});

/** What became of each machine of a cluster, after its run (or without one). */
async function machinesAfter(
  context: Context,
  row: RunRow,
  provider: string | null,
  run: string | null,
  records: MachineRecords,
): Promise<MachineOutcome[]> {
  if (!provider) return row.machines;
  const known = await records(provider);
  const { phases, last } = run
    ? await applyPhases(context, row.cluster, run)
    : { phases: [], last: undefined };
  const first = phaseView.safeParse(phases[0]?.attributes).data;
  const end = phaseView.safeParse(last?.attributes).data;
  const ensured = phases.some((p) => p.name === "ensure-" + run);
  return row.machines.map((m) => {
    const now = recorded(known, m.vmName);
    const worker = end?.workers.find((w) => w.name === m.name);
    // The machine the cluster's own journal holds.
    const bound = (m.name === "serve" ? end?.providerId : worker?.providerId) ??
      null;
    const id = now ? now.providerId ?? bound : null;
    if (!id && now?.operation?.kind === "ensure") {
      return { ...m, providerId: null, result: "pending" as const };
    }
    if (!id || (bound && bound !== id)) {
      return { ...m, providerId: id, result: "missing" as const };
    }
    // A worker's action was read live as its apply began. The serve's is
    // not recorded: an earlier run started it when the journal had its
    // machine or its operation, or the provider had recorded it.
    const made = worker
      ? worker.action === "create"
      : m.name === "serve" && ensured && m.providerIdBefore !== id &&
        !first?.providerId && !first?.operationId;
    return {
      ...m,
      providerId: id,
      result: made ? "created" as const : "reused" as const,
    };
  });
}

export async function settleEnvironment(
  input: { environment: string; run: string; kind: "plan" | "apply" },
  context: Context,
) {
  return input.kind === "plan"
    ? await settlePlan(input, context)
    : await settleApply(input, context);
}

function missing(environment: string, run: string): never {
  throw new SpecError(
    `environment ${environment} has no run ${run}: selectEnvironment starts one`,
  );
}

/**
 * A cluster's apply that ends after its environment's run settled, as a
 * cancelled one can: settle again, with `ended` (not written yet) as its
 * outcome. Nothing to do while the environment's run has not settled.
 */
export async function resettleApply(
  environment: string,
  ended: RunRecord,
  context: Context,
) {
  const run = ended.environmentRunId;
  if (!run) return;
  const settled = await one(
    context,
    self(context),
    "environmentRun",
    names.environmentRun(environment, run),
    environmentRunRecord,
  );
  if (!settled?.finishedAt) return;
  await settleApply({ environment, run }, context, ended);
}

async function settleApply(
  { environment, run }: { environment: string; run: string },
  context: Context,
  ended?: RunRecord,
) {
  const name = names.environmentRun(environment, run);
  const started = await one(
    context,
    self(context),
    "environmentRun",
    name,
    environmentRunRecord,
  ) ?? missing(environment, run);
  const runs = [...(await newest(context, self(context), "run")).values()]
    .map((r) => runRecord.safeParse(r.attributes))
    .flatMap((r) => r.success ? [r.data] : [])
    .filter((r) => r.runId !== ended?.runId)
    .concat(ended ?? [])
    .filter((r) => r.environmentRunId === run && r.kind === "apply")
    .toSorted((a, b) => a.startedAt.localeCompare(b.startedAt));
  const present = await newest(context, self(context), "revision");
  const records = machineRecords(context);
  const clusters: RunRow[] = [];
  for (const row of started.clusters) {
    // A resumed environment run may have started a cluster twice.
    const own = runs.findLast((r) => r.cluster === row.cluster);
    const outcome = own
      ? {
        runId: own.runId,
        status: own.status === "running" ? "failed" as const : own.status,
        phase: own.phase,
        reason: own.status === "running"
          ? "its apply has recorded no outcome: it was cut short, or is " +
            "still stopping. Read its run"
          : own.reason,
        simulated: own.simulated,
      }
      : row.status === "waiting"
      ? await neverStarted(context, row, "apply")
      : {};
    const spec = present.get(names.revision(row.cluster, row.revision))
      ?.attributes.spec as { provider?: string } | undefined;
    clusters.push({
      ...row,
      ...outcome,
      machines: await machinesAfter(
        context,
        row,
        spec?.provider ?? null,
        own?.runId ?? null,
        records,
      ),
    });
  }
  return [
    await context.writeResource(
      "environmentRun",
      name,
      environmentRunRecord.parse({
        ...started,
        status: overall(clusters, "verified"),
        clusters,
        finishedAt: now(),
      }),
    ),
  ];
}

const planView = z.object({
  vmName: z.string(),
  action: z.enum(["create", "resume", "reuse"]),
});
const proposalView = planView.extend({
  workers: z.array(planView.extend({ name: z.string() })).default([]),
});

async function settlePlan(
  { environment, run }: { environment: string; run: string },
  context: Context,
) {
  const name = names.environmentPlan(environment, run);
  const started = await one(
    context,
    self(context),
    "environmentPlan",
    name,
    environmentPlanRecord,
  ) ?? missing(environment, run);
  const clusters: PlanRow[] = [];
  for (const row of started.clusters) {
    const own = await one(
      context,
      self(context),
      "plan",
      names.plan(row.cluster, row.revision),
      planRecord,
    );
    if (own?.environmentRunId !== run) {
      clusters.push({
        ...row,
        ...row.status === "waiting"
          ? await neverStarted(context, row, "plan")
          : {},
      });
      continue;
    }
    const view = proposalView.safeParse(own.proposal).data;
    clusters.push({
      ...row,
      runId: own.runId,
      status: own.status,
      reason: own.reason,
      fingerprint: own.fingerprint,
      machines: view
        ? [
          { name: "serve", vmName: view.vmName, action: view.action },
          ...view.workers.map(({ name, vmName, action }) => ({
            name,
            vmName,
            action,
          })),
        ]
        : [],
    });
  }
  const status = overall(clusters, "planned");
  return [
    await context.writeResource(
      "environmentPlan",
      name,
      environmentPlanRecord.parse({
        ...started,
        status,
        fingerprint: status === "failed" ? null : await digestOf({
          environment,
          clusters: clusters.map((c) => ({
            cluster: c.cluster,
            revision: c.revision,
            digest: c.digest,
            status: c.status,
            fingerprint: c.fingerprint,
          })),
        }),
        clusters,
        finishedAt: now(),
      }),
    ),
  ];
}
