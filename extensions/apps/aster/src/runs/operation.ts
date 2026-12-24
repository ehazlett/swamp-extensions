import {
  IDLE_RUN,
  runReducer,
  type RunState,
  stepKey,
  type SwampClient,
  type WorkflowHistoryGetReply,
  type WorkflowHistoryRunView,
} from "@swamp-club/app-sdk";

/** A run in one of these states will send no more events: nothing to attach to. */
export const FINISHED = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
]);

/** How the operations view opens a run, from its recorded ID. */
export type Opening =
  | { kind: "finished"; history: WorkflowHistoryRunView }
  | {
    kind: "attach";
    /** What history said, when it answered: a run still going. */
    history: WorkflowHistoryRunView | null;
    /** Why history did not answer, when it did not. */
    note: string | null;
  };

export type Request = (
  type: "workflow.history.get",
  payload: { workflowIdOrName: string; exactRun: true },
) => Promise<WorkflowHistoryGetReply>;

/**
 * Reads the run's history first, by its exact ID. A finished run is shown as
 * recorded; anything else (running, waiting, or a history read that failed)
 * is attached to. Runs again on every page load, so a reload reattaches.
 */
export async function openRun(
  request: Request,
  runId: string,
): Promise<Opening> {
  try {
    const reply = await request("workflow.history.get", {
      workflowIdOrName: runId,
      exactRun: true,
    });
    const history = reply?.data ?? null;
    if (history && FINISHED.has(history.status)) {
      return { kind: "finished", history };
    }
    return { kind: "attach", history, note: null };
  } catch (reason) {
    return {
      kind: "attach",
      history: null,
      note: reason instanceof Error ? reason.message : String(reason),
    };
  }
}

/** How a run ended, as its history says. */
export interface RunEnd {
  status: string;
  endedAt: string | null;
  /** An environment run: its outcomes were written before it ended. */
  settled: boolean;
}

export function endOf(h: WorkflowHistoryRunView): RunEnd | null {
  if (!FINISHED.has(h.status)) return null;
  return {
    status: h.status,
    endedAt: h.completedAt ?? null,
    settled: (h.jobs ?? []).some((j) =>
      j.name === "settle" &&
      (j.steps ?? []).some((s) =>
        s.name === "settle" && s.status === "succeeded"
      )
    ),
  };
}

/** A run's end, or null while it goes on or when the viewer may not read it. */
export async function readEnd(
  request: Request,
  runId: string,
): Promise<RunEnd | null> {
  const opening = await openRun(request, runId);
  return opening.kind === "finished" ? endOf(opening.history) : null;
}

/** The first failed step's error, else the run's: the behavior's own words. */
export function errorOf(view: OperationView): string | null {
  return view.steps.find((s) => s.status === "failed" && s.error)?.error ??
    view.error;
}

/**
 * Follows a run as `useWorkflowRun().attach` does: `run.attach` events folded
 * by the SDK's reducer. For tests and anything outside React. Aborting the
 * signal stops following; the run goes on.
 */
export async function followRun(
  client: SwampClient,
  runId: string,
  signal?: AbortSignal,
): Promise<RunState> {
  let state = runReducer(IDLE_RUN, { kind: "begin", at: Date.now() });
  try {
    for await (const event of client.runAttachStream({ runId }, { signal })) {
      state = runReducer(state, { kind: "event", at: Date.now(), event });
    }
  } catch (reason) {
    if (signal?.aborted) return state;
    state = runReducer(state, {
      kind: "failed",
      at: Date.now(),
      error: reason instanceof Error ? reason.message : String(reason),
    });
  }
  return state;
}

/** One step row of the operations view. */
export interface StepView {
  key: string;
  job: string;
  step: string;
  status: string;
  error?: string;
  output: string[];
  startedAt: string | null;
  endedAt: string | null;
}

/** What the operations view shows, live or recorded. */
export interface OperationView {
  runId: string;
  workflow: string | null;
  status: string;
  live: boolean;
  startedAt: string | null;
  endedAt: string | null;
  steps: StepView[];
  error: string | null;
  /** This browser's clock minus the serve's, for a time still counting. */
  skewMs: number;
}

const iso = (ms: number | undefined) =>
  ms === undefined || !Number.isFinite(ms) ? null : new Date(ms).toISOString();

/** A finished (or still-running) run as its history records it. */
export function fromHistory(h: WorkflowHistoryRunView): OperationView {
  return {
    runId: h.id,
    workflow: h.workflowName ?? null,
    status: h.status,
    live: false,
    startedAt: h.startedAt ?? null,
    endedAt: h.completedAt ?? null,
    steps: (h.jobs ?? []).flatMap((j) =>
      (j.steps ?? []).map((s) => ({
        key: stepKey(j.name, s.name),
        job: j.name,
        step: s.name,
        status: s.status,
        ...(s.error ? { error: s.error } : {}),
        output: [],
        startedAt: s.startedAt ?? null,
        endedAt: s.completedAt ?? null,
      }))
    ),
    error: h.interruptReason ?? null,
    skewMs: 0,
  };
}

/**
 * A followed run as its events have built it. What `before` recorded and no
 * event has told since stays: a page opened halfway shows the steps so far.
 */
export function fromRunState(
  runId: string,
  run: RunState,
  before: WorkflowHistoryRunView | null,
): OperationView {
  const old = before ? fromHistory(before) : null;
  const steps = new Map(
    old?.steps.filter((s) => s.status !== "pending").map((s) => [s.key, s]),
  );
  for (const s of Object.values(run.steps)) {
    const was = steps.get(s.key);
    steps.set(s.key, {
      key: s.key,
      job: s.jobId,
      step: s.stepId,
      status: s.status,
      ...(s.error ? { error: s.error } : {}),
      output: s.output,
      startedAt: was?.startedAt ?? iso(s.startedAt),
      endedAt: iso(s.endedAt) ?? was?.endedAt ?? null,
    });
  }
  return {
    runId: run.runId ?? runId,
    workflow: old?.workflow ?? null,
    status: run.status === "idle" ? "pending" : run.status,
    live: true,
    startedAt: old?.startedAt ?? iso(run.startedAt),
    endedAt: iso(run.endedAt),
    steps: [...steps.values()],
    error: run.error ?? null,
    skewMs: run.clockOffsetMs ?? 0,
  };
}
