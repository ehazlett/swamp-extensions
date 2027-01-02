/**
 * `@ehazlett/aster/revisions`: each cluster's desired revisions, one of them
 * authoritative, and what the Aster workflows did with them. One behavior,
 * `aster-revisions`, holds every cluster's; every record names its cluster
 * (the `@ehazlett/swamp/cluster` behavior). Observations are records of
 * their own, so a refresh never touches desired state. The records are the
 * Aster app's contract (aster README, "Desired revisions").
 *
 * - `propose` checks a spec (revision.ts) against the Aster size classes and
 *   the provider's `capabilities` record and records a new revision, which
 *   becomes authoritative.
 * - `stage` hands the authoritative revision to the workflows (the cluster's
 *   `revise` takes `desired` from its outputs), and for an apply records the
 *   run as `running`.
 * - `proposeEnvironment`, `selectEnvironment` and `settleEnvironment` do the
 *   same for every cluster of an environment (environment.ts).
 * - `recordPlan`, `recordApply` and `observe` record what the cluster's
 *   `plan`, apply phases, `inspect`, drift report and backup list wrote.
 * - `begin`, `recordRun` and `recordReview` do it for the lifecycle
 *   operations (lifecycle.ts); `retire` and `recordDestroy` for a destroy.
 */
import { z } from "npm:zod@4";
import {
  authoritativeRecord,
  behaviorName,
  type DestroyPlanRecord,
  destroyPlanRecord,
  digestOf,
  names,
  observationRecord,
  planRecord,
  reviewKinds,
  reviewRecord,
  type RevisionRecord,
  revisionRecord,
  runRecord,
  SpecError,
  stagedRecord,
} from "./revision.ts";
import {
  authoritative,
  type Context,
  newest,
  newestOf,
  now,
  one,
  planFailure,
  revisionOf,
  revisions,
  self,
} from "./store.ts";
import {
  environmentName,
  environmentPlanRecord,
  environmentProposalRecord,
  environmentRunRecord,
  leftOut,
  proposedClusters,
  proposeEnvironment,
  resettleApply,
  selectEnvironment,
  settleEnvironment,
} from "./environment.ts";
import { propose } from "./propose.ts";
export { propose };
import {
  begin,
  begun,
  ended,
  phasesOutcome,
  presentRevision,
  recordReview,
  recordRun,
  running,
} from "./lifecycle.ts";
import {
  certify,
  certifyRecord,
  CLUSTER_TYPE,
  io,
  madeRecord,
  stableBuild,
  TEMPLATE,
} from "./template.ts";
import { behaviorType } from "./cli.ts";
import {
  forgetArgs,
  forgetClusters,
  purgedRecord,
  refusalOf,
} from "./purge.ts";
export type { Context } from "./store.ts";

const runId = z.string().regex(/^([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})?$/);

export async function stage(
  input: {
    cluster: string;
    revision: number;
    run: string;
    environmentRun?: string;
    kind?: "apply" | "scale" | "upgrade";
    fingerprint?: string;
    build?: string;
  },
  context: Context,
) {
  const { cluster, kind = "apply" } = input;
  const r = await presentRevision(context, cluster, "plan and apply act");
  if (input.revision !== 0 && input.revision !== r.revision) {
    throw new SpecError(
      `revision ${input.revision} of cluster ${cluster} is not ` +
        `authoritative (${r.revision} is)`,
    );
  }
  const at = now();
  const handles: unknown[] = [];
  if (input.run) {
    if (kind === "upgrade") {
      throw new SpecError("an upgrade's run begins with begin, not stage");
    }
    handles.push(
      await context.writeResource(
        "run",
        names.run(cluster, input.run),
        running(r, { ...input, kind, at }),
      ),
    );
  }
  // Last: a step's outputs are its last record's.
  handles.push(
    await context.writeResource(
      "staged",
      names.staged(cluster),
      stagedRecord.parse({
        cluster,
        revision: r.revision,
        digest: r.digest,
        desired: r.desired,
        build: kind !== "upgrade" ? "" : input.build ||
          (await stableBuild(cluster, {
            readModelData: context.readModelData,
            repoDir: context.repoDir ?? ".",
          }) ?? ""),
        runId: input.run || null,
        stagedAt: at,
      }),
    ),
  );
  return handles;
}

const revised = z.object({
  reviseStatus: z.string().max(16),
  reviseReason: z.string().max(400),
});
const refusal = (input: z.infer<typeof revised>) =>
  input.reviseStatus === "staged"
    ? null
    : (input.reviseReason || "the cluster's revise did not run").slice(0, 200);

/** The workers a revision makes, by worker name. */
const workerNames = (r: RevisionRecord) =>
  (r.resolved?.workerPools ?? []).flatMap((p) =>
    Array.from({ length: p.replicas }, (_, i) => p.name + "-" + i)
  ).toSorted();

const proposalView = z.object({
  fingerprint: z.string(),
  serve: z.object({
    execution: z.string(),
    schedules: z.boolean().optional(),
    activity: z.boolean().optional(),
    cpus: z.number(),
    memoryMb: z.number(),
    diskGb: z.number(),
  }),
  workers: z.array(z.object({ name: z.string() })).default([]),
});

export async function recordPlan(
  input: z.infer<typeof revised> & {
    cluster: string;
    revision: number;
    run: string;
    environmentRun?: string;
    fingerprint: string;
  },
  context: Context,
) {
  const { cluster } = input;
  const r = await revisionOf(context, cluster, input.revision);
  let status: "planned" | "refused" | "failed" = "planned";
  let reason = refusal(input) ?? "";
  let proposal: Record<string, unknown> | null = null;
  if (reason) status = "refused";
  else if (!input.fingerprint) {
    status = "failed";
    reason = await planFailure(context, cluster, "plan", input.run);
  } else {
    const found = [...(await newest(context, cluster, "plan")).values()]
      .map((p) => p.attributes)
      .find((a) => a.fingerprint === input.fingerprint);
    const view = proposalView.safeParse(found);
    const serve = r.resolved?.serve;
    if (!found || !view.success) {
      status = "failed";
      reason = "the cluster has no plan record of that fingerprint";
    } else if (
      !serve || view.data.serve.execution !== serve.execution ||
      view.data.serve.schedules !== serve.schedules ||
      view.data.serve.activity !== serve.activity ||
      view.data.serve.cpus !== serve.cpus ||
      view.data.serve.memoryMb !== serve.memoryMb ||
      view.data.serve.diskGb !== serve.diskGb ||
      JSON.stringify(view.data.workers.map((w) => w.name).toSorted()) !==
        JSON.stringify(workerNames(r))
    ) {
      status = "failed";
      reason = "the cluster's plan is not this revision's";
    } else proposal = found;
  }
  const record = planRecord.parse({
    cluster,
    revision: r.revision,
    digest: r.digest,
    runId: input.run || null,
    environmentRunId: input.environmentRun || null,
    status,
    reason,
    fingerprint: status === "planned" ? input.fingerprint : null,
    proposal,
    plannedAt: now(),
  });
  return [
    await context.writeResource(
      "plan",
      names.plan(cluster, r.revision),
      record,
    ),
  ];
}

export async function recordApply(
  input: z.infer<typeof revised> & {
    cluster: string;
    revision: number;
    run: string;
  },
  context: Context,
) {
  const { cluster, run } = input;
  const r = await revisionOf(context, cluster, input.revision);
  const started = await one(
    context,
    self(context),
    "run",
    names.run(cluster, run),
    runRecord,
  );
  const base = {
    cluster,
    revision: r.revision,
    digest: r.digest,
    runId: run,
    environmentRunId: started?.environmentRunId ?? null,
    kind: "apply" as const,
    startedAt: started?.startedAt ?? now(),
    finishedAt: now(),
  };
  const refused = refusal(input);
  const outcome = refused
    ? {
      status: "refused" as const,
      phase: null,
      reason: refused,
      fingerprint: null,
      simulated: null,
    }
    : await phasesOutcome(context, cluster, run, "apply");
  const ended = runRecord.parse({ ...base, ...outcome });
  const environment = r.spec?.environment;
  // Before the run's own record: a step's outputs are its last record's.
  if (typeof environment === "string") {
    await resettleApply(environment, ended, context);
  }
  return [
    await context.writeResource("run", names.run(cluster, run), ended),
  ];
}

/**
 * Record what a refresh saw: the cluster's `inspect`, its drift report and its
 * backups, each only when this refresh has it. Older ones are left out, not
 * passed off as new.
 */
export async function observe(
  input: {
    cluster: string;
    run?: string;
    inspected?: boolean;
    listed?: boolean;
  },
  context: Context,
) {
  const { cluster, run = "", inspected = true, listed = false } = input;
  const latest = async (spec: string) =>
    [...(await newest(context, cluster, spec)).values()]
      .toSorted((a, b) =>
        (b.createdAt ?? "").localeCompare(a.createdAt ?? "") ||
        (b.version ?? 0) - (a.version ?? 0)
      )[0]?.attributes ?? null;
  const inspection = inspected ? await latest("inspect") : null;
  const report = run ? await latest("drift") : null;
  const drift = report?.run === run ? report : null;
  const backups = listed ? await latest("backups") : null;
  if (!inspection && !drift && !backups) {
    throw new SpecError(`cluster ${cluster} has no inspect record`);
  }
  const current = await authoritative(context, cluster);
  return [
    await context.writeResource(
      "observation",
      names.observation(cluster),
      observationRecord.parse({
        cluster,
        revision: current?.revision ?? null,
        observedAt: now(),
        runId: run || null,
        inspection,
        drift,
        backups,
      }),
    ),
  ];
}

/** What the cluster's `destroyPlan` wrote, as far as Aster reads it. */
const clusterDestroyPlan = z.object({
  status: z.enum(["planned", "nothing"]),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});
/** Why a destroy of that plan would be refused. A plan from before has none. */
const planRefusals = z.object({ refusals: z.array(z.string()) });

/** `target-<cluster>`: whether there is a cluster behavior to destroy. */
export const targetRecord = z.strictObject({
  cluster: behaviorName,
  made: z.boolean(),
  checkedAt: z.string(),
});

/** Whether this swamp has the cluster's behavior. Throws when it can't say. */
const isMade = async (context: Context, cluster: string) =>
  await behaviorType(io.runner, context.repoDir ?? ".", cluster) ===
    CLUSTER_TYPE;

export async function findTarget(
  input: { cluster: string },
  context: Context,
) {
  const { cluster } = input;
  const made = await isMade(context, cluster);
  if (!made && !await authoritative(context, cluster)) {
    throw new SpecError(`there is no cluster ${cluster}`);
  }
  return [
    await context.writeResource(
      "target",
      "target-" + cluster,
      targetRecord.parse({ cluster, made, checkedAt: now() }),
    ),
  ];
}

/**
 * The destroy plan of a cluster that has desired state and no behavior: its
 * create was refused. Nothing is there to remove, unless it was made since it
 * was last destroyed: then its machines may be, and only its behavior can
 * remove them.
 */
async function unmadePlan(context: Context, cluster: string) {
  const all = await revisions(context, cluster);
  const gone = all.findLast((r) => r.state === "absent");
  const template = madeRecord.safeParse(
    (await newest(context, TEMPLATE, "cluster")).get("cluster-" + cluster)
      ?.attributes,
  );
  const made = template.success &&
    template.data.revision > (gone?.revision ?? 0);
  const ran = [...(await newest(context, self(context), "run")).values()]
    .map((r) => runRecord.safeParse(r.attributes))
    .some((r) =>
      r.success && r.data.cluster === cluster && r.data.kind !== "destroy" &&
      r.data.phase !== null && r.data.revision > (gone?.revision ?? 0)
    );
  const refusals = made || ran
    ? [
      `cluster ${cluster} was made, and its behavior is gone: run ` +
      `aster-cluster-create with its spec to have it back, then destroy it`,
    ]
    : [];
  const plan = {
    status: "nothing" as const,
    cluster,
    made: false,
    revision: all.at(-1)?.revision ?? 0,
    machines: [],
    kept: [],
    refusals,
  };
  return { ...plan, fingerprint: await digestOf(plan) };
}

/** Record the cluster's newest destroy plan: the one a destroy may act on. */
export async function recordDestroyPlan(
  input: { cluster: string; run: string },
  context: Context,
) {
  const { cluster } = input;
  const found = await isMade(context, cluster)
    ? await newestOf(context, cluster, "destroyPlan", "destroy-plan")
    : { attributes: await unmadePlan(context, cluster) };
  const parsed = clusterDestroyPlan.safeParse(found?.attributes);
  if (!found || !parsed.success) {
    throw new SpecError(`cluster ${cluster} has no destroy plan record`);
  }
  const record: DestroyPlanRecord = destroyPlanRecord.parse({
    cluster,
    runId: input.run || null,
    status: parsed.data.status,
    fingerprint: parsed.data.fingerprint,
    plan: found.attributes,
    plannedAt: now(),
  });
  return [
    await context.writeResource(
      "destroyPlan",
      names.destroyPlan(cluster),
      record,
    ),
  ];
}

/**
 * The decision to destroy: the fingerprint must be the newest reviewed
 * destroy plan's. Desired state goes to `absent` (a new authoritative
 * revision, unless it already is), and the destroy run is recorded as
 * running.
 */
export async function retire(
  input: { cluster: string; fingerprint: string; run: string },
  context: Context,
) {
  const { cluster } = input;
  const reviewed = await one(
    context,
    self(context),
    "destroyPlan",
    names.destroyPlan(cluster),
    destroyPlanRecord,
  );
  if (!reviewed) {
    throw new SpecError(
      `cluster ${cluster} has no reviewed destroy plan: run ` +
        `aster-cluster-destroy-plan first`,
    );
  }
  if (reviewed.fingerprint !== input.fingerprint) {
    throw new SpecError(
      `the fingerprint is not cluster ${cluster}'s newest destroy plan: ` +
        `review the plan again`,
    );
  }
  // Before desired state changes: the cluster would refuse it as well.
  const { data } = planRefusals.safeParse(reviewed.plan);
  if (data?.refusals.length) {
    throw new SpecError(
      `the reviewed destroy plan of cluster ${cluster} cannot be carried ` +
        `out: ${data.refusals[0]}`,
    );
  }
  // Only desired state was there to remove, and it still is.
  const unmade = reviewed.plan.made === false;
  if (unmade && await isMade(context, cluster)) {
    throw new SpecError(
      `cluster ${cluster} was made since its destroy plan: review the plan again`,
    );
  }
  const digest = await digestOf({ state: "absent" });
  const current = await authoritative(context, cluster);
  const at = now();
  const handles: unknown[] = [];
  let revision = current?.revision ?? 0;
  if (!current || current.digest !== digest) {
    const earlier = await revisions(context, cluster);
    revision = Math.max(0, ...earlier.map((r) => r.revision)) + 1;
    handles.push(
      await context.writeResource(
        "revision",
        names.revision(cluster, revision),
        revisionRecord.parse({
          cluster,
          revision,
          state: "absent",
          spec: null,
          resolved: null,
          desired: null,
          digest,
          catalog: null,
          previous: current?.revision ?? null,
          proposedAt: at,
        }),
      ),
      await context.writeResource(
        "authoritative",
        names.authoritative(cluster),
        authoritativeRecord.parse({
          cluster,
          revision,
          digest,
          state: "absent",
          since: at,
        }),
      ),
    );
  }
  const run = running({ cluster, revision, digest }, {
    kind: "destroy",
    run: input.run,
    at,
    fingerprint: input.fingerprint,
  });
  handles.push(
    await context.writeResource(
      "run",
      names.run(cluster, input.run),
      unmade
        ? runRecord.parse({
          ...run,
          status: "verified",
          outcome: "nothing",
          reason: "the cluster was never made",
          finishedAt: at,
        })
        : run,
    ),
  );
  return handles;
}

/** What the cluster's destroy record says, as far as Aster reads it. */
const clusterDestroy = z.object({
  status: z.enum([
    "refused",
    "progress",
    "pending",
    "blocked",
    "destroyed",
    "nothing",
  ]),
  phase: z.string(),
  reason: z.string(),
  simulated: z.boolean(),
});

/**
 * Whether the destroy goes on to delete what is left of the cluster. One that
 * the Hub's template did not make has its files and keys elsewhere: it stays
 * listed until someone purges it.
 */
async function tidy(context: Context, cluster: string) {
  const records = await context.readModelData(TEMPLATE).catch(() => []);
  const ours = records.some((r) => r.name === "cluster-" + cluster) ||
    records.length > 0 && !await isMade(context, cluster);
  return ours ? { tidy: true as const } : {};
}

/** Record the outcome of a destroy run, from the cluster's destroy record. */
export async function recordDestroy(
  input: { cluster: string; run: string },
  context: Context,
) {
  const { cluster, run } = input;
  const started = await one(
    context,
    self(context),
    "run",
    names.run(cluster, run),
    runRecord,
  );
  if (!started || started.kind !== "destroy") {
    throw new SpecError(`cluster ${cluster} has no destroy run ${run}`);
  }
  // Over already: `retire` had nothing to hand to the cluster.
  if (started.status === "verified") {
    return [
      await context.writeResource("run", names.run(cluster, run), {
        ...started,
        ...await tidy(context, cluster),
      }),
    ];
  }
  const found = await newestOf(context, cluster, "destroy", "destroy-" + run);
  const parsed = clusterDestroy.safeParse(found?.attributes);
  const outcome = !parsed.success
    ? {
      status: "failed" as const,
      outcome: null,
      phase: null,
      reason: "the cluster recorded no destroy of this run",
      simulated: null,
    }
    : {
      status: ({
        destroyed: "verified",
        nothing: "verified",
        pending: "pending",
        blocked: "blocked",
        refused: "refused",
        progress: "failed",
      } as const)[parsed.data.status],
      outcome: parsed.data.status,
      phase: parsed.data.phase.slice(0, 32),
      reason: parsed.data.status === "progress"
        ? "the destroy stopped after " + parsed.data.phase
        : parsed.data.reason.slice(0, 200),
      simulated: parsed.data.simulated,
    };
  const handles: unknown[] = [];
  if (outcome.status === "refused") {
    handles.push(...await unretire(started, context));
  }
  // Last: a step's outputs are its last record's.
  handles.push(
    await context.writeResource(
      "run",
      names.run(cluster, run),
      runRecord.parse({
        ...started,
        ...outcome,
        finishedAt: now(),
        ...outcome.status === "verified" ? await tidy(context, cluster) : {},
      }),
    ),
  );
  return handles;
}

/**
 * The cluster refused the destroy (its plan went stale, something else changes
 * it): nothing was removed. When this run's `retire` made desired state
 * absent, the revision before it is authoritative again. The absent one stays
 * in the history.
 */
async function unretire(
  run: z.infer<typeof runRecord>,
  context: Context,
): Promise<unknown[]> {
  const { cluster } = run;
  const current = await authoritative(context, cluster);
  if (
    !current || current.state !== "absent" ||
    current.revision !== run.revision
  ) return [];
  // An earlier destroy run of this revision made the decision, not this one.
  for (const r of (await newest(context, self(context), "run")).values()) {
    const other = runRecord.safeParse(r.attributes);
    if (
      other.success && other.data.cluster === cluster &&
      other.data.kind === "destroy" && other.data.revision === run.revision &&
      other.data.runId !== run.runId
    ) return [];
  }
  const { previous } = await revisionOf(context, cluster, run.revision);
  if (previous === null) return [];
  const r = await revisionOf(context, cluster, previous);
  return [
    await context.writeResource(
      "authoritative",
      names.authoritative(cluster),
      authoritativeRecord.parse({
        cluster,
        revision: r.revision,
        digest: r.digest,
        state: r.state,
        since: now(),
      }),
    ),
  ];
}

/** `summary`: every cluster with revisions, and its authoritative state. */
export const summaryRecord = z.strictObject({
  clusters: z.array(z.strictObject({
    cluster: behaviorName,
    revision: z.int().positive(),
    state: z.enum(["present", "absent"]),
  })),
  summarizedAt: z.string(),
});

export async function summary(context: Context) {
  const clusters = [
    ...(await newest(context, self(context), "authoritative")).values(),
  ].map((r) => authoritativeRecord.safeParse(r.attributes))
    .filter((r) => r.success)
    .map(({ data }) => ({
      cluster: data!.cluster,
      revision: data!.revision,
      state: data!.state,
    }))
    .toSorted((a, b) => a.cluster.localeCompare(b.cluster));
  return [
    await context.writeResource(
      "summary",
      "summary",
      summaryRecord.parse({ clusters, summarizedAt: now() }),
    ),
  ];
}

const kept = (description: string, schema: z.ZodType) => ({
  description,
  schema,
  lifetime: "infinite" as const,
  garbageCollection: 50,
});

/** Run a method and return its handles; a refusal is the method's error. */
const handled =
  <A>(fn: (args: A, context: Context) => Promise<unknown[]>) =>
  async (args: A, context: Context) => ({
    dataHandles: await fn(args, context),
  });

const clusterArg = z.object({ cluster: behaviorName });

export const model = {
  type: "@ehazlett/aster/revisions",
  version: "2027.01.01.1",
  // No global arguments to carry: an aster-revisions made by an earlier
  // version stays usable.
  upgrades: [{
    toVersion: "2026.12.21.2",
    description: "No global arguments",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2026.12.22.1",
    description: "No global arguments (environments)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2026.12.23.1",
    description: "No global arguments (pending machines)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2026.12.23.2",
    description: "No global arguments (lifecycle operations)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2026.12.24.1",
    description: "No global arguments (public addresses)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2026.12.29.1",
    description: "No global arguments (clusters that were never made)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2026.12.29.2",
    description:
      "Global arguments unchanged (a destroyed cluster's name again)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2027.01.01.1",
    description: "No global arguments (purge)",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }],
  globalArguments: z.object({}),
  resources: {
    purged: kept(
      "Which destroyed clusters the last purge cleared",
      purgedRecord,
    ),
    revision: kept("One desired revision of a cluster", revisionRecord),
    authoritative: kept(
      "The revision of a cluster the workflows act on",
      authoritativeRecord,
    ),
    staged: kept(
      "The revision the last workflow handed the cluster",
      stagedRecord,
    ),
    plan: kept("A plan of a cluster's revision", planRecord),
    run: kept(
      "One run of a cluster (apply, scale, repair, backup, restore, " +
        "upgrade, rotate, public, private or destroy), and how it ended",
      runRecord,
    ),
    review: kept(
      "The newest reviewed plan of a cluster's scale, upgrade or rotation",
      reviewRecord,
    ),
    observation: kept(
      "What a refresh saw of a cluster, its drift report and its backups: " +
        "never desired state",
      observationRecord,
    ),
    target: kept(
      "Whether a cluster to destroy has a behavior, or only desired state",
      targetRecord,
    ),
    destroyPlan: kept(
      "The newest reviewed destroy plan of a cluster",
      destroyPlanRecord,
    ),
    certify: kept(
      "What certify did with a member certificate made by the template",
      certifyRecord,
    ),
    environmentProposal: kept(
      "The clusters the last proposeEnvironment took, and their revisions",
      environmentProposalRecord,
    ),
    environmentPlan: kept(
      "A plan of every cluster of an environment",
      environmentPlanRecord,
    ),
    environmentRun: kept(
      "An apply of every cluster of an environment, with each one's outcome",
      environmentRunRecord,
    ),
    summary: kept(
      "Every cluster with revisions, and its authoritative state",
      summaryRecord,
    ),
  },
  methods: {
    propose: {
      description:
        "Check a cluster spec against the Aster size classes and the " +
        "provider's catalog and record it as the cluster's authoritative " +
        "revision (none when it equals the authoritative one)",
      arguments: clusterArg.extend({
        spec: z.record(z.string(), z.unknown()),
      }),
      execute: handled((args: { cluster: string; spec: unknown }, context) =>
        propose(args, context)
      ),
    },
    stage: {
      description:
        "Hand the authoritative revision to a workflow (revision 0: " +
        "whichever is authoritative); with a run, record the apply or scale " +
        "as running. For an upgrade's plan, with the build it goes to: the " +
        "one given, or the cluster template's stable one",
      arguments: clusterArg.extend({
        revision: z.int().min(0).default(0),
        run: runId.default(""),
        environmentRun: runId.default(""),
        kind: z.enum(["apply", "scale", "upgrade"]).default("apply"),
        fingerprint: z.string().regex(/^([0-9a-f]{64})?$/).default(""),
        build: z.string().max(64).default(""),
      }),
      execute: handled((
        args: Parameters<typeof stage>[0],
        context,
      ) => stage(args, context)),
    },
    recordPlan: {
      description: "Record the cluster's plan of a revision",
      arguments: clusterArg.extend({
        revision: z.int().positive(),
        run: runId.default(""),
        environmentRun: runId.default(""),
        fingerprint: z.string().regex(/^([0-9a-f]{64})?$/).default(""),
        ...revised.shape,
      }),
      execute: handled((
        args: Parameters<typeof recordPlan>[0],
        context,
      ) => recordPlan(args, context)),
    },
    recordApply: {
      description: "Record the outcome of an apply of a revision",
      arguments: clusterArg.extend({
        revision: z.int().positive(),
        run: runId.min(1),
        ...revised.shape,
      }),
      execute: handled((
        args: Parameters<typeof recordApply>[0],
        context,
      ) => recordApply(args, context)),
    },
    begin: {
      description:
        "Record a repair, backup, restore, upgrade or rotation of a present " +
        "cluster, or its public address opened or closed, as running, with " +
        "what was asked",
      arguments: clusterArg.extend({
        run: runId.min(1),
        kind: z.enum(begun),
        fingerprint: z.string().regex(/^([0-9a-f]{64})?$/).default(""),
        back: z.boolean().default(false),
        backup: z.string().max(64).default(""),
        newMachine: z.boolean().default(false),
        kinds: z.array(z.string().max(32)).max(8).default([]),
        admins: z.array(z.string().max(64)).max(16).default([]),
        collectives: z.array(z.string().max(64)).max(16).default([]),
      }),
      execute: handled((args: Parameters<typeof begin>[0], context) =>
        begin(args, context)
      ),
    },
    recordRun: {
      description:
        "Record how a scale, repair, backup, restore, upgrade, rotation or " +
        "change of the public address ended, from the cluster's own record of it",
      arguments: clusterArg.extend({
        run: runId.min(1),
        kind: z.enum(ended),
        reviseStatus: revised.shape.reviseStatus.default("staged"),
        reviseReason: revised.shape.reviseReason.default(""),
      }),
      execute: handled((
        args: z.infer<typeof revised> & {
          cluster: string;
          run: string;
          kind: typeof ended[number];
        },
        context,
      ) => recordRun({ ...args, refusal: refusal(args) }, context)),
    },
    recordReview: {
      description:
        "Record the cluster's plan of a scale, an upgrade or a rotation, by " +
        "its fingerprint: the one its run takes",
      arguments: clusterArg.extend({
        kind: z.enum(reviewKinds),
        run: runId.default(""),
        fingerprint: z.string().regex(/^([0-9a-f]{64})?$/).default(""),
        reviseStatus: revised.shape.reviseStatus.default("staged"),
        reviseReason: revised.shape.reviseReason.default(""),
      }),
      execute: handled((
        args: z.infer<typeof revised> & {
          cluster: string;
          kind: typeof reviewKinds[number];
          run: string;
          fingerprint: string;
        },
        context,
      ) => recordReview({ ...args, refusal: refusal(args) }, context)),
    },
    findTarget: {
      description:
        "Before a destroy plan: whether the cluster has a behavior to ask, or " +
        "only desired state (its create was refused)",
      arguments: clusterArg,
      execute: handled((args: { cluster: string }, context) =>
        findTarget(args, context)
      ),
    },
    recordDestroyPlan: {
      description:
        "Record the cluster's newest destroy plan: the one a destroy may act on",
      arguments: clusterArg.extend({ run: runId.default("") }),
      execute: handled((args: { cluster: string; run: string }, context) =>
        recordDestroyPlan(args, context)
      ),
    },
    retire: {
      description:
        "Decide a destroy from the reviewed destroy plan's fingerprint: " +
        "desired state goes to absent, and the run is recorded as running",
      arguments: clusterArg.extend({
        fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
        run: runId.min(1),
      }),
      execute: handled((
        args: { cluster: string; fingerprint: string; run: string },
        context,
      ) => retire(args, context)),
    },
    recordDestroy: {
      description: "Record the outcome of a destroy run",
      arguments: clusterArg.extend({ run: runId.min(1) }),
      execute: handled((args: { cluster: string; run: string }, context) =>
        recordDestroy(args, context)
      ),
    },
    purge: {
      description:
        "Delete what is recorded here of destroyed clusters whose own records " +
        "are gone: they are listed no more, and their names start again. The " +
        "template's purge comes first; those it refused are this method's " +
        "error, once the others are deleted",
      arguments: forgetArgs,
      execute: handled(async (
        args: z.infer<typeof forgetArgs>,
        context,
      ) => {
        const record = await forgetClusters(args, context);
        const handle = await context.writeResource("purged", "purged", record);
        const refused = refusalOf(record);
        if (refused) throw new SpecError(refused);
        return [handle];
      }),
    },
    summary: {
      description:
        "Record every cluster with revisions and its authoritative state. " +
        "Reads only (aster-setup runs it once it made the behavior)",
      arguments: z.object({}),
      execute: handled((_: unknown, context) => summary(context)),
    },
    certify: {
      description:
        "Issue a template-made cluster's member certificate again when it " +
        "does not name the address the provider reports for the serve's " +
        "machine. Any other cluster is skipped. Never fails: its record says",
      arguments: clusterArg,
      async execute(args: { cluster: string }, context: Context) {
        const record = await certify(clusterArg.parse(args), context);
        return {
          dataHandles: [
            await context.writeResource(
              "certify",
              "certify-" + record.cluster,
              record,
            ),
          ],
        };
      },
    },
    proposeEnvironment: {
      description:
        "Propose the specs of an environment's clusters in one call: every " +
        "spec is checked before any revision is written",
      arguments: z.object({
        environment: environmentName,
        clusters: proposedClusters,
      }),
      execute: handled((
        args: Parameters<typeof proposeEnvironment>[0],
        context,
      ) => proposeEnvironment(args, context)),
    },
    selectEnvironment: {
      description: "Pick an environment's clusters (every present one whose " +
        "authoritative revision names it) and pin each revision for a plan " +
        "or an apply; with a reviewed plan's fingerprint, a cluster that " +
        "changed since is refused alone",
      arguments: z.object({
        environment: environmentName,
        run: runId.min(1),
        kind: z.enum(["plan", "apply"]),
        fingerprint: z.string().regex(/^([0-9a-f]{64})?$/).default(""),
        refused: leftOut.default([]),
      }),
      execute: handled((
        args: Parameters<typeof selectEnvironment>[0],
        context,
      ) => selectEnvironment(args, context)),
    },
    settleEnvironment: {
      description:
        "Record how each cluster of an environment's plan or apply ended, " +
        "from the record of its own run, one that never started included",
      arguments: z.object({
        environment: environmentName,
        run: runId.min(1),
        kind: z.enum(["plan", "apply"]),
      }),
      execute: handled((
        args: Parameters<typeof settleEnvironment>[0],
        context,
      ) => settleEnvironment(args, context)),
    },
    observe: {
      description:
        "Record what a refresh saw as the cluster's observation: its inspect " +
        "record, its drift report of that run and its backups. Writes no " +
        "desired state",
      arguments: clusterArg.extend({
        run: runId.default(""),
        inspected: z.boolean().default(true),
        listed: z.boolean().default(false),
      }),
      execute: handled((args: Parameters<typeof observe>[0], context) =>
        observe(args, context)
      ),
    },
  },
};
