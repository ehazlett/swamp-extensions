/**
 * `@ehazlett/aster/revisions`: each cluster's desired revisions, one of them
 * authoritative, and what the Aster workflows did with them. One behavior,
 * `aster-revisions`, holds every cluster's; every record names its cluster
 * (the `@ehazlett/swamp/cluster` behavior). Observations are records of
 * their own, so a refresh never touches desired state. The records are the
 * Aster app's contract: docs/aster-revisions.md.
 *
 * - `propose` checks a spec (revision.ts) against the Aster size classes and
 *   the provider's `capabilities` record and records a new revision, which
 *   becomes authoritative.
 * - `stage` hands the authoritative revision to the workflows (the cluster's
 *   `revise` takes `desired` from its outputs), and for an apply records the
 *   run as `running`.
 * - `recordPlan`, `recordApply` and `observe` record what the cluster's
 *   `plan`, apply phases and `inspect` wrote, by revision.
 */
import { z } from "npm:zod@4";
import {
  type AuthoritativeRecord,
  authoritativeRecord,
  behaviorName,
  catalog,
  checkCatalog,
  desiredOf,
  digestOf,
  names,
  observationRecord,
  parseSpec,
  planRecord,
  resolve,
  type Resolved,
  type RevisionRecord,
  revisionRecord,
  runRecord,
  type Sizes,
  SpecError,
  stagedRecord,
} from "./revision.ts";
import { sizeBehavior, sizeClass } from "./settings.ts";

interface DataRecord {
  name: string;
  version?: number;
  createdAt?: string;
  attributes: Record<string, unknown>;
}
export interface Context {
  definition: { name: string };
  writeResource(spec: string, name: string, data: unknown): Promise<unknown>;
  readModelData(behavior: string, spec?: string): Promise<DataRecord[]>;
}

const now = () => new Date().toISOString();
const runId = z.string().regex(/^([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})?$/);

/** The newest version of each record of a spec, by name. */
async function newest(context: Context, behavior: string, spec: string) {
  const found = new Map<string, DataRecord>();
  for (const r of await context.readModelData(behavior, spec)) {
    const had = found.get(r.name);
    if (!had || (r.version ?? 0) > (had.version ?? 0)) found.set(r.name, r);
  }
  return found;
}

async function one<T>(
  context: Context,
  behavior: string,
  spec: string,
  name: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  const r = (await newest(context, behavior, spec)).get(name);
  if (!r) return null;
  const parsed = schema.safeParse(r.attributes);
  return parsed.success ? parsed.data : null;
}

const self = (context: Context) => context.definition.name;

async function revisions(context: Context, cluster: string) {
  const all: RevisionRecord[] = [];
  for (const r of (await newest(context, self(context), "revision")).values()) {
    const parsed = revisionRecord.safeParse(r.attributes);
    if (parsed.success && parsed.data.cluster === cluster) {
      all.push(parsed.data);
    }
  }
  return all.toSorted((a, b) => a.revision - b.revision);
}

const authoritative = (context: Context, cluster: string) =>
  one(
    context,
    self(context),
    "authoritative",
    names.authoritative(cluster),
    authoritativeRecord,
  );

async function revisionOf(context: Context, cluster: string, n: number) {
  const found = await one(
    context,
    self(context),
    "revision",
    names.revision(cluster, n),
    revisionRecord,
  );
  if (!found) throw new SpecError(`cluster ${cluster} has no revision ${n}`);
  return found;
}

/** The Aster size classes a spec names, from their `sizeClass` records. */
async function sizeClasses(context: Context, wanted: string[]) {
  const classes = new Map<string, Sizes>();
  for (const name of new Set(wanted)) {
    const found = await one(
      context,
      sizeBehavior(name),
      "sizeClass",
      "sizeClass",
      sizeClass,
    );
    if (found && found.name === name) {
      classes.set(name, {
        cpus: found.cpus,
        memoryMb: found.memoryMb,
        diskGb: found.diskGb,
      });
    }
  }
  return classes;
}

export async function propose(
  input: { cluster: string; spec: unknown },
  context: Context,
) {
  const s = parseSpec(input.spec);
  const named = [s.serve, ...s.workerPools].flatMap((x) =>
    "sizeClass" in x && x.sizeClass ? [x.sizeClass] : []
  );
  const resolved: Resolved = resolve(s, await sizeClasses(context, named));
  const caps = [...(await newest(context, s.provider, "capabilities")).values()]
    .toSorted((a, b) =>
      (b.createdAt ?? "").localeCompare(a.createdAt ?? "") ||
      (b.version ?? 0) - (a.version ?? 0)
    )[0];
  if (!caps) {
    throw new SpecError(
      `catalog: provider ${s.provider} has no capabilities record (a ` +
        `provider behavior of that name answers \`swamp behavior run ` +
        `${s.provider} capabilities\`; aster-setup runs it)`,
    );
  }
  const offer = catalog.safeParse(caps.attributes);
  if (!offer.success) {
    throw new SpecError(
      `catalog: provider ${s.provider}'s capabilities record is not a catalog`,
    );
  }
  checkCatalog(resolved, s.provider, offer.data);

  const cluster = input.cluster;
  const earlier = await revisions(context, cluster);
  const first = earlier.find((r) => r.state === "present" && r.spec);
  if (first?.spec) {
    for (const field of ["environment", "name", "provider"] as const) {
      if (first.spec[field] !== s[field]) {
        throw new SpecError(
          `spec.${field} cannot change: revision ${first.revision} of ` +
            `cluster ${cluster} has ${String(first.spec[field])}`,
        );
      }
    }
  }
  const digest = await digestOf({ state: "present", spec: s });
  const current = await authoritative(context, cluster);
  const at = now();
  if (current && current.digest === digest) {
    // The same spec: no new revision.
    return [
      await context.writeResource(
        "authoritative",
        names.authoritative(cluster),
        current,
      ),
    ];
  }
  const n = Math.max(0, ...earlier.map((r) => r.revision)) + 1;
  const record: RevisionRecord = revisionRecord.parse({
    cluster,
    revision: n,
    state: "present",
    spec: s,
    resolved,
    desired: desiredOf(s, resolved),
    digest,
    catalog: {
      provider: s.provider,
      limits: offer.data.limits,
      sizeClasses: offer.data.sizeClasses.map((c) => c.name),
    },
    previous: current?.revision ?? null,
    proposedAt: at,
  });
  const next: AuthoritativeRecord = {
    cluster,
    revision: n,
    digest,
    state: "present",
    since: at,
  };
  return [
    await context.writeResource("revision", names.revision(cluster, n), record),
    await context.writeResource(
      "authoritative",
      names.authoritative(cluster),
      next,
    ),
  ];
}

export async function stage(
  input: { cluster: string; revision: number; run: string },
  context: Context,
) {
  const { cluster } = input;
  const current = await authoritative(context, cluster);
  if (!current) {
    throw new SpecError(
      `cluster ${cluster} has no revision: propose one first`,
    );
  }
  if (input.revision !== 0 && input.revision !== current.revision) {
    throw new SpecError(
      `revision ${input.revision} of cluster ${cluster} is not ` +
        `authoritative (${current.revision} is)`,
    );
  }
  const r = await revisionOf(context, cluster, current.revision);
  if (r.state !== "present" || !r.desired) {
    throw new SpecError(
      `revision ${r.revision} of cluster ${cluster} says it is absent: ` +
        `plan and apply act only on a present cluster`,
    );
  }
  const at = now();
  const handles = [
    await context.writeResource(
      "staged",
      names.staged(cluster),
      stagedRecord.parse({
        cluster,
        revision: r.revision,
        digest: r.digest,
        desired: r.desired,
        runId: input.run || null,
        stagedAt: at,
      }),
    ),
  ];
  if (input.run) {
    handles.push(
      await context.writeResource(
        "run",
        names.run(cluster, input.run),
        runRecord.parse({
          cluster,
          revision: r.revision,
          digest: r.digest,
          runId: input.run,
          kind: "apply",
          status: "running",
          phase: null,
          reason: "",
          fingerprint: null,
          simulated: null,
          startedAt: at,
          finishedAt: null,
        }),
      ),
    );
  }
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
    reason = "the cluster's plan failed: read the run's plan step";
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

const phaseRecord = z.object({
  applyRunId: z.string(),
  status: z.enum(["progress", "pending", "blocked", "verified"]),
  phase: z.string(),
  reason: z.string(),
  fingerprint: z.string().nullable(),
  simulated: z.boolean(),
});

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
    kind: "apply" as const,
    startedAt: started?.startedAt ?? now(),
    finishedAt: now(),
  };
  const refused = refusal(input);
  let outcome;
  if (refused) {
    outcome = {
      status: "refused" as const,
      phase: null,
      reason: refused,
      fingerprint: null,
      simulated: null,
    };
  } else {
    // This run's phase records: finalize's when there is one, else the last.
    const phases = [...(await newest(context, cluster, "apply")).values()]
      .filter((p) => p.attributes.applyRunId === run)
      .toSorted((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
    const last = phases.find((p) => p.name === "finalize-" + run) ??
      phases.at(-1);
    const parsed = phaseRecord.safeParse(last?.attributes);
    if (!parsed.success) {
      outcome = {
        status: "failed" as const,
        phase: null,
        reason: "the cluster recorded no phase of this run",
        fingerprint: null,
        simulated: null,
      };
    } else {
      const o = parsed.data;
      outcome = {
        status: o.status === "progress" ? "failed" as const : o.status,
        phase: o.phase.slice(0, 32),
        reason: o.status === "progress"
          ? "the apply stopped after " + o.phase
          : o.reason.slice(0, 200),
        fingerprint: o.fingerprint,
        simulated: o.simulated,
      };
    }
  }
  return [
    await context.writeResource(
      "run",
      names.run(cluster, run),
      runRecord.parse({ ...base, ...outcome }),
    ),
  ];
}

export async function observe(input: { cluster: string }, context: Context) {
  const { cluster } = input;
  const found = [...(await newest(context, cluster, "inspect")).values()]
    .toSorted((a, b) =>
      (b.createdAt ?? "").localeCompare(a.createdAt ?? "") ||
      (b.version ?? 0) - (a.version ?? 0)
    )[0];
  if (!found) {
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
        inspection: found.attributes,
      }),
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
  version: "2026.12.21.1",
  globalArguments: z.object({}),
  resources: {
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
    run: kept("An apply of a cluster's revision", runRecord),
    observation: kept(
      "What the cluster's inspect saw: never desired state",
      observationRecord,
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
        "whichever is authoritative); with a run, record the apply as running",
      arguments: clusterArg.extend({
        revision: z.int().min(0).default(0),
        run: runId.default(""),
      }),
      execute: handled((
        args: { cluster: string; revision: number; run: string },
        context,
      ) => stage(args, context)),
    },
    recordPlan: {
      description: "Record the cluster's plan of a revision",
      arguments: clusterArg.extend({
        revision: z.int().positive(),
        run: runId.default(""),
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
    observe: {
      description:
        "Record the cluster's newest inspect record as its observation. " +
        "Writes no desired state",
      arguments: clusterArg,
      execute: handled((args: { cluster: string }, context) =>
        observe(args, context)
      ),
    },
  },
};
