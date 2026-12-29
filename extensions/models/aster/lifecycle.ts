/**
 * The lifecycle operations' part of `aster-revisions`: a scale, repair,
 * backup, restore, upgrade or rotation of a cluster, and its public address
 * opened (`public`) or closed (`private`), is recorded as a run of
 * its authoritative revision when it begins and when it ends, and the plans a
 * person reviews before one are recorded by cluster. What the cluster did is
 * read from its own records; nothing here acts on it.
 */
import { z } from "npm:zod@4";
import {
  names,
  type ReviewKind,
  reviewRecord,
  type RevisionRecord,
  type RunKind,
  runRecord,
  type RunRequest,
  SpecError,
} from "./revision.ts";
import {
  applyPhases,
  authoritative,
  type Context,
  newestOf,
  now,
  one,
  planFailure,
  revisionOf,
  self,
} from "./store.ts";

/** The kinds `begin` starts. A scale starts in `stage`, a destroy in `retire`. */
export const begun = [
  "repair",
  "backup",
  "restore",
  "upgrade",
  "rotate",
  "public",
  "private",
] as const;
/** The kinds `recordRun` ends. */
export const ended = ["scale", ...begun] as const;
type Ended = typeof ended[number];

/** The authoritative revision of a cluster that is present, or a refusal. */
export async function presentRevision(
  context: Context,
  cluster: string,
  what: string,
): Promise<RevisionRecord> {
  const current = await authoritative(context, cluster);
  if (!current) {
    throw new SpecError(
      `cluster ${cluster} has no revision: propose one first`,
    );
  }
  const r = await revisionOf(context, cluster, current.revision);
  if (r.state !== "present" || !r.desired) {
    throw new SpecError(
      `revision ${r.revision} of cluster ${cluster} says it is absent: ` +
        `${what} only on a present cluster`,
    );
  }
  return r;
}

/** A run record as a run begins. */
export function running(
  r: Pick<RevisionRecord, "cluster" | "revision" | "digest">,
  input: {
    kind: RunKind;
    run: string;
    at: string;
    environmentRun?: string;
    fingerprint?: string;
    request?: RunRequest | null;
  },
) {
  return runRecord.parse({
    cluster: r.cluster,
    revision: r.revision,
    digest: r.digest,
    runId: input.run,
    environmentRunId: input.environmentRun || null,
    kind: input.kind,
    status: "running",
    outcome: null,
    request: input.request ?? null,
    phase: null,
    reason: "",
    fingerprint: input.fingerprint || null,
    simulated: null,
    startedAt: input.at,
    finishedAt: null,
  });
}

export interface Begin {
  cluster: string;
  run: string;
  kind: typeof begun[number];
  fingerprint: string;
  back: boolean;
  backup: string;
  newMachine: boolean;
  kinds: string[];
  admins: string[];
  collectives: string[];
}

/** What was asked, for the run's record: only what the kind takes. */
function requestOf(input: Begin): RunRequest | null {
  switch (input.kind) {
    case "upgrade":
      return { back: input.back };
    case "restore":
      return { backup: input.backup, newMachine: input.newMachine };
    case "rotate":
      return { kinds: input.kinds };
    case "public":
      return { admins: input.admins, collectives: input.collectives };
    default:
      return null;
  }
}

/** Record a lifecycle run as running, on the authoritative revision. */
export async function begin(input: Begin, context: Context) {
  const r = await presentRevision(
    context,
    input.cluster,
    `a ${input.kind} runs`,
  );
  return [
    await context.writeResource(
      "run",
      names.run(input.cluster, input.run),
      running(r, { ...input, at: now(), request: requestOf(input) }),
    ),
  ];
}

type Outcome = Pick<
  z.infer<typeof runRecord>,
  "status" | "outcome" | "phase" | "reason" | "simulated"
>;

const unrecorded = (kind: string): Outcome => ({
  status: "failed",
  outcome: null,
  phase: null,
  reason: `the cluster recorded no ${kind} of this run`,
  simulated: null,
});

const phaseRecord = z.object({
  status: z.enum(["progress", "pending", "blocked", "verified"]),
  phase: z.string(),
  reason: z.string(),
  fingerprint: z.string().nullable(),
  simulated: z.boolean(),
});

/** How an apply, a scale or a repair ended: the cluster's last phase. */
export async function phasesOutcome(
  context: Context,
  cluster: string,
  run: string,
  kind: "apply" | "scale" | "repair",
): Promise<Outcome & { fingerprint: string | null }> {
  const { last, phases } = await applyPhases(context, cluster, run);
  // Without a claim finalize only says so: the phase that got none says why.
  const why = last?.attributes.reason === "claim unavailable"
    ? phases.findLast((p) => p !== last)
    : undefined;
  const parsed = phaseRecord.safeParse((why ?? last)?.attributes);
  if (!parsed.success) {
    return {
      ...unrecorded("phase"),
      reason: "the cluster recorded no phase of this run",
      fingerprint: null,
    };
  }
  const o = parsed.data;
  return {
    status: o.status === "progress" ? "failed" : o.status,
    outcome: o.status,
    phase: o.phase.slice(0, 32),
    reason: o.status === "progress"
      ? `the ${kind} stopped after ${o.phase}`
      : o.reason.slice(0, 200),
    fingerprint: o.fingerprint,
    simulated: o.simulated,
  };
}

const backupView = z.object({
  status: z.enum(["stored", "refused", "failed"]),
  reason: z.string(),
  serve: z.string(),
  simulated: z.boolean(),
});
const openView = z.object({
  status: z.string(),
  phase: z.string(),
  reason: z.string(),
  simulated: z.boolean(),
});
/** Each open-ended operation: its record, and the word for what was asked. */
const records = {
  restore: { spec: "restore", done: "restored" },
  upgrade: { spec: "upgrade", done: "upgraded" },
  rotate: { spec: "rotation", done: "rotated" },
} as const;

/** The cluster's word for each: what was asked, and what is still open. */
const addresses = { public: "open", private: "closed" } as const;

/** The phases up to the one that accepts the reviewed plan. */
const accepting = {
  scale: ["validate", "claim", "scale"],
  repair: ["validate", "claim", "review", "repair"],
};

async function outcomeOf(
  context: Context,
  cluster: string,
  run: string,
  kind: Ended,
  request: RunRequest | null,
): Promise<Outcome> {
  if (kind === "scale" || kind === "repair") {
    const { fingerprint: _, ...outcome } = await phasesOutcome(
      context,
      cluster,
      run,
      kind,
    );
    // It stopped where its plan is accepted: nothing was changed.
    return outcome.status === "blocked" &&
        accepting[kind].includes(outcome.phase ?? "")
      ? { ...outcome, status: "refused" }
      : outcome;
  }
  if (kind === "backup") {
    const found = await newestOf(context, cluster, "backup", "backup-" + run);
    const parsed = backupView.safeParse(found?.attributes);
    if (!parsed.success) return unrecorded(kind);
    const b = parsed.data;
    // A backup there is, but a serve that did not come back is no success.
    const down = b.serve === "down";
    return {
      status: b.status === "stored" && !down
        ? "verified"
        : b.status === "refused"
        ? "refused"
        : "failed",
      outcome: b.status,
      phase: null,
      reason: (down
        ? "the serve did not come back" + (b.reason ? ": " + b.reason : "")
        : b.reason).slice(0, 200),
      simulated: b.simulated,
    };
  }
  if (kind === "public" || kind === "private") {
    // One record says how the address stands, one what was refused.
    const mine = (await context.readModelData(cluster, "public"))
      .filter((r) => r.attributes.run === run)
      .toSorted((a, b) =>
        String(a.attributes.at).localeCompare(String(b.attributes.at))
      );
    const parsed = openView.safeParse(mine.at(-1)?.attributes);
    if (!parsed.success) return unrecorded(kind);
    const o = parsed.data;
    const status = o.status === addresses[kind] && !o.reason
      ? "verified"
      : o.status === "refused"
      ? "refused"
      // Half done: the same request goes on with it.
      : ["stopped", "progress", "waiting"].includes(o.status)
      ? "blocked"
      : "failed";
    return {
      status,
      outcome: o.status,
      phase: o.phase.slice(0, 32),
      reason: o.reason.slice(0, 200) ||
        (status === "blocked" ? "it stopped part way" : ""),
      simulated: o.simulated,
    };
  }
  const { spec, done } = records[kind];
  const found = await newestOf(context, cluster, spec, spec + "-" + run);
  const parsed = openView.safeParse(found?.attributes);
  if (!parsed.success) return unrecorded(kind);
  const o = parsed.data;
  const asked = kind === "upgrade" && request?.back ? "rolled-back" : done;
  return {
    status: o.status === asked
      ? "verified"
      : o.status === "pending" || o.status === "blocked" ||
          o.status === "refused"
      ? o.status
      : "failed",
    outcome: o.status.slice(0, 32),
    phase: o.phase.slice(0, 32),
    reason: o.status === "progress"
      ? `the ${kind} stopped after ${o.phase}`
      : o.reason.slice(0, 200),
    simulated: o.simulated,
  };
}

/** Record how a lifecycle run ended, from the cluster's record of it. */
export async function recordRun(
  input: {
    cluster: string;
    run: string;
    kind: Ended;
    refusal: string | null;
  },
  context: Context,
) {
  const { cluster, run, kind } = input;
  const started = await one(
    context,
    self(context),
    "run",
    names.run(cluster, run),
    runRecord,
  );
  if (!started || started.kind !== kind) {
    throw new SpecError(`cluster ${cluster} has no ${kind} run ${run}`);
  }
  const outcome: Outcome = input.refusal === null
    ? await outcomeOf(context, cluster, run, kind, started.request)
    : {
      status: "refused",
      outcome: null,
      phase: null,
      reason: input.refusal,
      simulated: null,
    };
  return [
    await context.writeResource(
      "run",
      names.run(cluster, run),
      runRecord.parse({ ...started, ...outcome, finishedAt: now() }),
    ),
  ];
}

/** Where the cluster writes each plan, and whether there is anything to do. */
const reviews: Record<
  ReviewKind,
  {
    spec: "scalePlan" | "plan" | "rotatePlan";
    nothing(plan: Record<string, unknown>): boolean;
  }
> = {
  scale: { spec: "scalePlan", nothing: (p) => p.status === "nothing" },
  upgrade: { spec: "plan", nothing: (p) => !p.upgrade },
  rotate: { spec: "rotatePlan", nothing: (p) => p.rotates !== true },
};

/** Builds start with their date and time, so they sort by age. */
function older(upgrade: unknown) {
  const u = z.object({ from: z.string(), to: z.string() }).safeParse(upgrade);
  return u.success && u.data.to < u.data.from;
}

/** Record the plan of a scale, an upgrade or a rotation, for review. */
export async function recordReview(
  input: {
    cluster: string;
    kind: ReviewKind;
    run: string;
    fingerprint: string;
    refusal: string | null;
  },
  context: Context,
) {
  const { cluster, kind, fingerprint } = input;
  const r = await presentRevision(context, cluster, `a ${kind} is planned`);
  // The method and its record have one name.
  const { spec, nothing } = reviews[kind];
  let status: z.infer<typeof reviewRecord>["status"] = "planned";
  let reason = "";
  let plan: Record<string, unknown> | null = null;
  if (input.refusal !== null) {
    status = "refused";
    reason = input.refusal;
  } else if (!fingerprint) {
    status = "failed";
    reason = await planFailure(context, cluster, spec, input.run);
  } else {
    // By the step's own fingerprint: never an earlier plan.
    plan = (await context.readModelData(cluster, spec))
      .findLast((p) => p.attributes.fingerprint === fingerprint)
      ?.attributes ?? null;
    if (!plan) {
      status = "failed";
      reason = "the cluster has no plan record of that fingerprint";
    } else if (nothing(plan)) status = "nothing";
    else if (kind === "upgrade" && older(plan.upgrade)) {
      status = "nothing";
      reason = "the build planned for it is older than the one it runs";
    }
  }
  return [
    await context.writeResource(
      "review",
      names.review(kind, cluster),
      reviewRecord.parse({
        cluster,
        kind,
        revision: r.revision,
        digest: r.digest,
        runId: input.run || null,
        status,
        reason,
        fingerprint: plan ? fingerprint : null,
        plan,
        plannedAt: now(),
      }),
    ),
  ];
}
