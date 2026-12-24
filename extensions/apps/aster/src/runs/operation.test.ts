import { describe, expect, test } from "bun:test";
import type {
  DataQueryReply,
  MockStreamEvent,
  SwampClient,
  WorkflowHistoryGetReply,
} from "@swamp-club/app-sdk";
import {
  activeRunOf,
  clusterModels,
  revisionsQuery,
} from "../clusters/clusters.ts";
import { followRun, fromHistory, fromRunState, openRun } from "./operation.ts";
import {
  authoritative,
  client,
  failing,
  revision,
  runRecord,
} from "../testing/fixtures.ts";

const RUN = "4d3c2b1a-0000-4000-8000-00000000c0de";
const WORKFLOW = "@ehazlett/aster/aster-cluster-apply";

function history(status: string, steps: [string, string][] = []) {
  return {
    data: {
      id: RUN,
      workflowId: "w-1",
      workflowName: WORKFLOW,
      status,
      startedAt: "2026-12-18T00:10:00.000Z",
      ...(status === "running"
        ? {}
        : { completedAt: "2026-12-18T00:20:00.000Z" }),
      jobs: [{
        name: "apply",
        status,
        steps: steps.map(([name, s]) => ({ name, status: s })),
      }],
    },
  };
}

const started = { kind: "started", runId: RUN, workflowName: WORKFLOW };
const step = (kind: string, stepId: string) => ({
  kind,
  jobId: "apply",
  stepId,
});

/**
 * The serve side of one run: what history says and what run.attach plays,
 * shared by every connection, as one serve is across page loads.
 */
function serveRun() {
  const s = {
    status: "running",
    attaches: 0,
    /** Events played on the next attach. */
    next: [] as MockStreamEvent[],
    /** Resolves when an attach has played its events and holds open. */
    parked: null as null | (() => void),
  };
  const options = {
    revisions: [
      revision("alpha", 1, "standalone"),
      authoritative("alpha", 1),
      runRecord("alpha", RUN, "running", "2026-12-18T00:10:00.000Z"),
    ],
    responses: {
      "workflow.history.get": (payload: unknown) => {
        const { workflowIdOrName, exactRun } = payload as {
          workflowIdOrName: string;
          exactRun?: boolean;
        };
        expect({ workflowIdOrName, exactRun }).toEqual({
          workflowIdOrName: RUN,
          exactRun: true,
        });
        return history(s.status, [["stage", "succeeded"], [
          "finalize",
          "succeeded",
        ]]);
      },
    },
    streams: {
      "run.attach": (payload: unknown) => {
        expect((payload as { runId: string }).runId).toBe(RUN);
        s.attaches++;
        const events = s.next;
        const running = s.status === "running";
        return (async function* () {
          for (const e of events) yield e;
          if (!running) return;
          // the run goes on: hold the stream open until the page goes away
          s.parked?.();
          await new Promise(() => {});
        })();
      },
    },
  };
  return { s, options };
}

/** What a page load does: read the run id recorded in data, then open it. */
async function pageLoad(c: SwampClient) {
  const reply = await c.request<DataQueryReply>("data.query", {
    ...revisionsQuery,
  });
  const models = clusterModels([], reply.data.results);
  const runId = activeRunOf(models.get("alpha")!)?.runId;
  if (!runId) throw new Error("no running run recorded");
  return {
    runId,
    opening: await openRun(
      (type, payload) => c.request<WorkflowHistoryGetReply>(type, payload),
      runId,
    ),
  };
}

describe("operations view: follow and reattach through the mock host", () => {
  test("follows a running apply, then attaches again after a reload", async () => {
    const { s, options } = serveRun();

    // first page load: the run is going; follow it until the page closes
    s.next = [
      started,
      step("step_started", "stage"),
      step("step_completed", "stage"),
      step("step_started", "revise"),
    ];
    const first = await client(options);
    const one = await pageLoad(first);
    expect(one).toMatchObject({
      runId: RUN,
      opening: { kind: "attach", note: null },
    });
    const closed = new AbortController();
    s.parked = () => setTimeout(() => closed.abort(), 0);
    const seen = await followRun(first, one.runId, closed.signal);
    expect(seen.status).toBe("running");
    expect(seen.runId).toBe(RUN);
    expect(Object.values(seen.steps).map((x) => [x.stepId, x.status])).toEqual([
      ["stage", "succeeded"],
      ["revise", "running"],
    ]);

    // closing the page stopped following only: the run is still running, and
    // a reload (a fresh connection) finds the same id in data and attaches
    s.next = [
      started,
      step("step_completed", "revise"),
      step("step_started", "finalize"),
      step("step_completed", "finalize"),
      { kind: "completed", run: { status: "succeeded", jobs: [] } },
    ];
    s.parked = null;
    s.status = "running";
    const second = await client(options);
    const two = await pageLoad(second);
    expect(two.runId).toBe(RUN);
    expect(two.opening.kind).toBe("attach");
    // the run ends while the reloaded page follows it
    s.status = "succeeded";
    const end = await followRun(second, two.runId);
    expect(end.status).toBe("succeeded");
    expect(Object.values(end.steps).map((x) => [x.stepId, x.status])).toEqual([
      ["revise", "succeeded"],
      ["finalize", "succeeded"],
    ]);
    const view = fromRunState(RUN, end, null);
    expect(view).toMatchObject({ runId: RUN, status: "succeeded", live: true });
    expect(s.attaches).toBe(2);
  });

  test("reload after the run already finished: shown from history, no attach", async () => {
    const { s, options } = serveRun();
    // the run record still says running (written at the start); history knows better
    s.status = "succeeded";
    const { opening } = await pageLoad(await client(options));
    expect(opening.kind).toBe("finished");
    if (opening.kind !== "finished") return;
    expect(fromHistory(opening.history)).toEqual({
      runId: RUN,
      workflow: WORKFLOW,
      status: "succeeded",
      live: false,
      startedAt: "2026-12-18T00:10:00.000Z",
      endedAt: "2026-12-18T00:20:00.000Z",
      steps: [
        {
          key: "apply/stage",
          job: "apply",
          step: "stage",
          status: "succeeded",
          output: [],
          startedAt: null,
          endedAt: null,
        },
        {
          key: "apply/finalize",
          job: "apply",
          step: "finalize",
          status: "succeeded",
          output: [],
          startedAt: null,
          endedAt: null,
        },
      ],
      error: null,
      skewMs: 0,
    });
    expect(s.attaches).toBe(0);
  });

  test("a run that was cut off is finished too", async () => {
    const { s, options } = serveRun();
    s.status = "interrupted";
    const { opening } = await pageLoad(await client(options));
    expect(opening.kind).toBe("finished");
  });

  test("a failed history read falls back to attaching", async () => {
    const { s, options } = serveRun();
    s.status = "succeeded";
    s.next = [started, {
      kind: "completed",
      run: { status: "failed", jobs: [] },
    }];
    const c = await client({
      ...options,
      streams: {
        ...options.streams,
        "workflow.history.get": failing("history is not available"),
      },
    });
    const { runId, opening } = await pageLoad(c);
    expect(opening).toMatchObject({
      kind: "attach",
      history: null,
      note: "history is not available",
    });
    const end = await followRun(c, runId);
    expect(end.status).toBe("failed");
    expect(s.attaches).toBe(1);
  });

  test("an attach the serve refuses ends as failed, with the reason", async () => {
    const { options } = serveRun();
    const c = await client({
      ...options,
      streams: { "run.attach": failing("run not found") },
    });
    const end = await followRun(c, RUN);
    expect(end.status).toBe("failed");
    expect(end.error).toContain("run not found");
  });
});
