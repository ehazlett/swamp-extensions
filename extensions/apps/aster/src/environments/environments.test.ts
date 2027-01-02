import { describe, expect, test } from "bun:test";
import type {
  DataQueryReply,
  DataRecord,
  MockStreamEvent,
  SwampClient,
  WorkflowHistoryGetReply,
} from "@swamp-club/app-sdk";
import {
  clusterModels,
  clusterQuery,
  revisionsQuery,
} from "../clusters/clusters.ts";
import {
  endOf,
  errorOf,
  followRun,
  fromHistory,
  openRun,
  readEnd,
} from "../runs/operation.ts";
import {
  appliedBy,
  applyInputs,
  canApply,
  environmentModels,
  environmentOperations,
  findRun,
  machineCounts,
  machineOutcome,
  newestPlan,
  planView,
  progress,
  retryInputs,
  runView,
  unsettledRuns,
  whyNotRetry,
} from "./environments.ts";
import {
  apply as applyRecord,
  authoritative,
  client,
  environmentPlan,
  environmentRun,
  failing,
  outcomes,
  planRecord,
  revision,
  runRecord,
} from "../testing/fixtures.ts";
import { runWorkflow, startRun, WORKFLOWS } from "../wizard/wizard.ts";

const uuid = (n: number) =>
  `4d3c2b1a-0000-4000-8000-${String(n).padStart(12, "0")}`;
const RUN = uuid(1);
const PLAN = uuid(2);
const own = { east: uuid(11), north: uuid(12), west: uuid(13) };
const ENV = "development"; // the fixtures' spec.environment
const FINGERPRINT = "e".repeat(64);

const present = (name: string, n = 1) => [
  revision(name, n, "distributed", [{ name: "build", replicas: 1 }]),
  authoritative(name, n),
];
const three = [...present("east"), ...present("north"), ...present("west")];
const underRun = { environmentRunId: RUN };
const waiting = [
  { cluster: "east", status: "waiting" },
  { cluster: "north", status: "waiting" },
  { cluster: "west", status: "waiting" },
];

/** What the app reads: both queries, folded as App does. */
async function read(c: SwampClient) {
  const [a, b] = await Promise.all([
    c.request<DataQueryReply>("data.query", { ...clusterQuery }),
    c.request<DataQueryReply>("data.query", { ...revisionsQuery }),
  ]);
  const models = clusterModels(a.data.results, b.data.results);
  return { models, environments: environmentModels(models, b.data.results) };
}
const load = async (revisions: DataRecord[], clusters: DataRecord[] = []) =>
  await read(await client({ revisions, clusters }));

type Steps = [
  job: string,
  step: string,
  status: string,
  error?: string,
][];
const history = (status: string, steps: Steps = []) => ({
  data: {
    id: RUN,
    workflowId: "w-1",
    workflowName: WORKFLOWS.environmentApply,
    status,
    startedAt: "2026-12-18T01:00:00.000Z",
    ...(status === "running"
      ? {}
      : { completedAt: "2026-12-18T01:10:00.000Z" }),
    jobs: steps.map(([name, step, s, error]) => ({
      name,
      status: s,
      steps: [{ name: step, status: s, ...(error ? { error } : {}) }],
    })),
  },
});
const asker = (c: SwampClient) => (type: "workflow.history.get", p: unknown) =>
  c.request<WorkflowHistoryGetReply>(type, p as Record<string, unknown>);

describe("environments: derived from the authoritative revisions", () => {
  test("every present cluster that names it; an absent one is out", async () => {
    const { environments } = await load([
      ...present("west", 2),
      ...present("east"),
      revision("gone", 2, null, [], "absent"),
      revision("gone", 1, "standalone"),
      authoritative("gone", 2, "absent"),
    ]);
    expect([...environments.keys()]).toEqual([ENV]);
    expect(environments.get(ENV)!.clusters).toEqual([
      { name: "east", revision: 1 },
      { name: "west", revision: 2 },
    ]);
  });

  test("one whose clusters are destroyed keeps its runs in reach, until they are deleted", async () => {
    const run = environmentRun(ENV, RUN, "verified", [{
      cluster: "east",
      status: "verified",
    }]);
    const { environments } = await load([
      run,
      revision("east", 2, null, [], "absent"),
      revision("east", 1, "standalone"),
      authoritative("east", 2, "absent"),
    ]);
    expect(environments.get(ENV)).toMatchObject({ clusters: [], plans: [] });
    expect(findRun(environments, RUN)?.environment).toBe(ENV);
    expect((await load([run])).environments.size).toBe(0);
    expect(findRun(environments, PLAN)).toBeNull();
  });

  test("a record without the shape its writer gives it is left out", async () => {
    const { environments } = await load([
      ...present("east"),
      environmentRun(ENV, RUN, "running", [], 1, { clusters: "x" }),
      environmentPlan(ENV, PLAN, "planned", [], { runId: null }),
    ]);
    expect(environments.get(ENV)).toMatchObject({ runs: [], plans: [] });
  });
});

describe("an environment's apply, cluster by cluster", () => {
  test("partial: which verified, which failed and why, their machines and runs", async () => {
    const reason = "Hub check-in pending";
    const { models, environments } = await load([
      ...three,
      environmentRun(ENV, RUN, "running", waiting),
      environmentRun(ENV, RUN, "partial", [
        {
          cluster: "east",
          status: "verified",
          runId: own.east,
          phase: "finalize",
          machines: outcomes("east", "reused", "created"),
        },
        {
          cluster: "north",
          status: "pending",
          runId: own.north,
          phase: "bootstrap",
          reason,
          machines: outcomes("north", "created", "missing"),
        },
        {
          cluster: "west",
          status: "not_started",
          reason: "its apply never started: read the environment's run",
          machines: outcomes("west", "missing", "missing"),
        },
      ], 2),
    ]);
    const e = environments.get(ENV)!;
    expect(e.runs).toHaveLength(1);
    // settled: the record as it is, whatever the workflow run says
    const v = runView(e.runs[0]!, models, {
      status: "failed",
      endedAt: null,
      settled: false,
    });
    expect(v.status).toBe("partial");
    expect(progress(v.clusters, "verified")).toBe("1 of 3 verified");
    expect(
      v.clusters.map((c) => [c.cluster, c.status, c.phase, c.reason, c.runId]),
    ).toEqual([
      ["east", "verified", "finalize", "", own.east],
      ["north", "pending", "bootstrap", reason, own.north],
      // never started: no run to link to
      [
        "west",
        "not_started",
        null,
        "its apply never started: read the environment's run",
        null,
      ],
    ]);
    expect(v.clusters.map((c) => machineCounts(c.machines))).toEqual([
      { reused: 1, created: 1, pending: 0, missing: 0 },
      { reused: 0, created: 1, pending: 0, missing: 1 },
      { reused: 0, created: 0, pending: 0, missing: 2 },
    ]);
    // the same apply again, without the fingerprint its machines made stale
    expect(whyNotRetry(e, v)).toBeNull();
    expect(retryInputs(v)).toEqual({ environment: ENV });
  });

  test("a machine its cluster refused is not shown as fine", async () => {
    const { models, environments } = await load([
      ...three,
      environmentRun(ENV, RUN, "failed", [{
        cluster: "east",
        status: "blocked",
        runId: own.east,
        phase: "propose",
        reason: "worker build-1: machine is below its pool's size",
        machines: outcomes("east", "reused", "missing"),
      }]),
    ]);
    const c = runView(environments.get(ENV)!.runs[0]!, models).clusters[0]!;
    expect(c.reason).toContain("worker build-1");
    expect(c.machines.map((m) => machineOutcome(c, m))).toEqual([
      "reused, cluster blocked",
      "missing",
    ]);
    expect(machineOutcome({ status: "verified" }, c.machines[0]!))
      .toBe("reused");
  });

  test("a machine still being made is not shown as missing", async () => {
    const { models, environments } = await load([
      ...three,
      environmentRun(ENV, RUN, "failed", [{
        cluster: "east",
        status: "blocked",
        runId: own.east,
        phase: "worker",
        reason: "worker build-0: provider: no answer in time",
        machines: outcomes("east", "reused", "pending"),
      }]),
    ]);
    const c = runView(environments.get(ENV)!.runs[0]!, models).clusters[0]!;
    expect(machineCounts(c.machines))
      .toEqual({ reused: 1, created: 0, pending: 1, missing: 0 });
    expect(machineOutcome(c, c.machines[1]!))
      .toBe("still being made when last seen");
  });

  test("until it settles, each cluster by its own run record of this run", async () => {
    const at = "2026-12-18T01:05:00.000Z";
    const { models, environments } = await load([
      ...three,
      environmentRun(ENV, RUN, "running", waiting),
      runRecord("east", own.east, "verified", at, 2, underRun),
      runRecord("north", own.north, "running", at, 1, underRun),
      // west ran before, on its own: not this run's
      runRecord("west", own.west, "failed", at),
    ], [
      applyRecord("north", "ensure", "progress", at, {
        applyRunId: own.north,
      }),
    ]);
    const v = runView(environments.get(ENV)!.runs[0]!, models);
    expect(v.status).toBe("running");
    expect(v.clusters.map((c) => [c.status, c.phase, c.runId])).toEqual([
      ["verified", "finalize", own.east],
      ["running", "ensure", own.north],
      ["waiting", null, null],
    ]);
    expect(machineCounts(v.clusters[0]!.machines)).toBeNull();
    expect(unsettledRuns(environments)).toEqual([RUN]);
    expect(environmentOperations(environments, models, new Map())).toEqual([
      expect.objectContaining({
        runId: RUN,
        environment: ENV,
        cluster: null,
        status: "running",
        detail: "1 of 3 verified",
      }),
    ]);
  });

  test("cancelled: the record says running, the workflow run how it ended", async () => {
    const at = "2026-12-18T01:05:00.000Z";
    const c = await client({
      revisions: [
        ...three,
        environmentRun(ENV, RUN, "running", waiting),
        runRecord("east", own.east, "verified", at, 2, underRun),
        runRecord("north", own.north, "running", at, 1, underRun),
      ],
      responses: {
        "workflow.history.get": history("cancelled", [
          ["select", "select", "succeeded"],
        ]),
      },
    });
    const { models, environments } = await read(c);
    const end = await readEnd(asker(c), RUN);
    expect(end).toEqual({
      status: "cancelled",
      endedAt: "2026-12-18T01:10:00.000Z",
      settled: false,
    });
    const v = runView(environments.get(ENV)!.runs[0]!, models, end!);
    expect(v).toMatchObject({
      status: "cancelled",
      finishedAt: "2026-12-18T01:10:00.000Z",
    });
    expect(v.clusters.map((x) => [x.status, x.runId])).toEqual([
      ["verified", own.east],
      ["unrecorded", own.north],
      ["not_started", null],
    ]);
  });

  test("ended and settled, its last record still on its way: not called cut off", async () => {
    const { models, environments } = await load([
      ...three,
      environmentRun(ENV, RUN, "running", waiting),
    ]);
    const end = endOf(
      history("failed", [
        ["settle", "settle", "succeeded"],
        ["settle", "verdict", "failed"],
      ]).data as Parameters<typeof endOf>[0],
    )!;
    expect(end.settled).toBe(true);
    const v = runView(environments.get(ENV)!.runs[0]!, models, end);
    expect(v.status).toBe("running");
    expect(v.clusters.every((c) => c.status === "waiting")).toBe(true);
  });

  test("a viewer who may not read the run: shown as recorded", async () => {
    const c = await client({
      streams: { "workflow.history.get": failing("no 'read' on workflow") },
    });
    expect(await readEnd(asker(c), RUN)).toBeNull();
  });

  test("a retry is offered only for what the run tried", async () => {
    const ended = (over: { status: string; reason?: string }) =>
      environmentRun(ENV, RUN, "partial", [
        { cluster: "east", status: "verified" },
        { cluster: "north", ...over },
      ]);
    const why = async (revisions: DataRecord[]) => {
      const e = (await load(revisions)).environments.get(ENV)!;
      return whyNotRetry(e, e.runs[0]!);
    };
    const two = [...present("east"), ...present("north")];
    expect(await why([...two, ended({ status: "failed" })])).toBeNull();
    expect(await why([...two, ended({ status: "refused" })]))
      .toContain("north was refused");
    expect(await why([...three, ended({ status: "failed" })]))
      .toBe("west joined since: plan again");
    expect(
      await why([
        ...present("east"),
        ...present("north", 2),
        ended({ status: "failed" }),
      ]),
    ).toBe("north is at revision 2 now: plan again");
    expect(await why([...present("east"), ended({ status: "failed" })]))
      .toBe("north is no longer present: plan again");
  });
});

describe("plan, apply and reload through the mock host", () => {
  const planned = (cluster: string, runId: string) => ({
    cluster,
    status: "planned",
    runId,
    fingerprint: "f".repeat(64),
    machines: [
      { name: "serve", vmName: `${cluster}-serve-0`, action: "reuse" },
      { name: "build-0", vmName: `${cluster}-build-0`, action: "create" },
    ],
  });

  test("the preview is that run's record; apply names its fingerprint", async () => {
    const started: unknown[] = [];
    const c = await client({
      revisions: [
        ...three,
        environmentPlan(ENV, PLAN, "partial", [
          planned("east", own.east),
          {
            cluster: "north",
            status: "refused",
            runId: own.north,
            reason: "cluster: a resize is not supported",
          },
          planned("west", own.west),
        ]),
        // a newer one still going is not the preview
        environmentPlan(ENV, uuid(3), "planning", waiting, {
          startedAt: "2026-12-18T00:58:00.000Z",
        }),
      ],
      streams: {
        "workflow.run": (payload: unknown) => {
          started.push(payload);
          const { workflowIdOrName } = payload as { workflowIdOrName: string };
          return workflowIdOrName === WORKFLOWS.environmentPlan
            ? [
              {
                kind: "started",
                runId: PLAN,
                workflowName: workflowIdOrName,
              },
              {
                kind: "step_failed",
                jobId: "plan",
                stepId: "plan-north",
                error: "nested run failed",
              },
              { kind: "completed", run: { status: "failed", jobs: [] } },
            ]
            : [
              // a cluster's own run, seen first, is not the run to follow
              {
                kind: "started",
                runId: own.east,
                parentRunId: RUN,
                workflowName: WORKFLOWS.apply,
              },
              { kind: "started", runId: RUN, workflowName: workflowIdOrName },
            ];
        },
      },
    });
    // fails, as not every cluster was planned: its record is the preview
    const run = await runWorkflow(c, WORKFLOWS.environmentPlan, {
      environment: ENV,
    });
    expect(run.state.runId).toBe(PLAN);
    expect(run.error).not.toBeNull();
    const e = (await read(c)).environments.get(ENV)!;
    const plan = newestPlan(e)!;
    expect(plan.runId).toBe(PLAN);
    expect(progress(plan.clusters, "planned")).toBe("2 of 3 planned");
    expect(plan.clusters[1]).toMatchObject({
      status: "refused",
      reason: "cluster: a resize is not supported",
      machines: [],
    });
    expect(plan.clusters[0]!.machines.map((m) => m.action))
      .toEqual(["reuse", "create"]);
    expect(canApply(plan)).toBe(true);
    expect(appliedBy(e, plan)).toBeNull();
    expect(
      await startRun(c, WORKFLOWS.environmentApply, applyInputs(plan)),
    ).toEqual({ runId: RUN });
    expect(started).toEqual([
      {
        workflowIdOrName: WORKFLOWS.environmentPlan,
        inputs: { environment: ENV },
      },
      {
        workflowIdOrName: WORKFLOWS.environmentApply,
        inputs: { environment: ENV, fingerprint: FINGERPRINT },
      },
    ]);
  });

  test("a plan going on or with nothing planned cannot be applied", async () => {
    const { models, environments } = await load([
      ...three,
      environmentPlan(ENV, PLAN, "planning", waiting),
      { ...planRecord("east", 1, own.east) },
      environmentPlan(ENV, uuid(4), "failed", [], {
        startedAt: "2026-12-18T00:10:00.000Z",
      }),
    ]);
    const e = environments.get(ENV)!;
    expect(e.plans.map(canApply)).toEqual([false, false]);
    // east's plan was made on its own, not by this one
    expect(planView(e.plans[0]!, models).clusters[0]!.status).toBe("waiting");
    const cut = planView(e.plans[0]!, models, {
      status: "cancelled",
      endedAt: null,
      settled: false,
    });
    expect(cut.status).toBe("cancelled");
    expect(cut.clusters[0]!.status).toBe("unrecorded");
  });

  test("a stale plan: each changed cluster is refused alone, as written", async () => {
    const reason =
      "the reviewed plan is of revision 1, and 2 is authoritative: plan again";
    const { models, environments } = await load([
      ...present("east"),
      ...present("north", 2),
      environmentPlan(ENV, PLAN, "planned", [
        planned("east", own.east),
        planned("north", own.north),
      ]),
      environmentRun(
        ENV,
        RUN,
        "partial",
        [
          { cluster: "east", status: "verified", runId: own.east },
          { cluster: "north", revision: 2, status: "refused", reason },
        ],
        1,
        { fingerprint: FINGERPRINT },
      ),
    ]);
    const e = environments.get(ENV)!;
    const v = runView(e.runs[0]!, models);
    expect(v.clusters.map((c) => [c.status, c.reason, c.runId])).toEqual([
      ["verified", "", own.east],
      ["refused", reason, null],
    ]);
    expect(appliedBy(e, e.plans[0]!)?.runId).toBe(RUN);
  });

  test("a fingerprint no plan has: the run starts nothing and says why", async () => {
    const refusal =
      `no plan of environment ${ENV} has that fingerprint: run aster-environment-plan and review it`;
    const c = await client({
      revisions: three,
      responses: {
        "workflow.history.get": history("failed", [
          ["select", "select", "failed", refusal],
          ["apply", "apply", "skipped"],
        ]),
      },
    });
    const { environments } = await read(c);
    expect(findRun(environments, RUN)).toBeNull();
    const opening = await openRun(asker(c), RUN);
    expect(opening.kind).toBe("finished");
    if (opening.kind !== "finished") return;
    expect(errorOf(fromHistory(opening.history))).toBe(refusal);
  });

  test("a refused grant: serve's of the viewer, and the app's own", async () => {
    const denied = `no 'run' on workflow ${WORKFLOWS.environmentApply}`;
    const c = await client({ streams: { "workflow.run": failing(denied) } });
    expect(
      await startRun(c, WORKFLOWS.environmentApply, { environment: ENV }),
    ).toEqual({ error: denied });
    const viewOnly = await client({
      grant: { run: [WORKFLOWS.environmentPlan] },
    });
    expect(
      await startRun(viewOnly, WORKFLOWS.environmentApply, {
        environment: ENV,
      }),
    ).toEqual({
      error:
        `This app may not start the workflow ${WORKFLOWS.environmentApply}.`,
    });
  });

  test("a reload during an apply attaches again and shows each cluster", async () => {
    const at = "2026-12-18T01:05:00.000Z";
    // one serve across page loads
    const serve = {
      status: "running",
      attaches: 0,
      next: [] as MockStreamEvent[],
      parked: null as null | (() => void),
      records: [
        ...three,
        environmentRun(ENV, RUN, "running", waiting),
        runRecord("east", own.east, "running", at, 1, underRun),
      ],
    };
    const page = () =>
      client({
        responses: {
          "workflow.history.get": () => history(serve.status),
          "data.query": (payload: unknown) => {
            const { predicate } = payload as { predicate: string };
            const results = predicate.includes("aster/revisions")
              ? serve.records
              : [];
            return {
              data: {
                predicate,
                results,
                total: results.length,
                limited: false,
              },
            };
          },
        },
        streams: {
          "run.attach": (payload: unknown) => {
            expect((payload as { runId: string }).runId).toBe(RUN);
            serve.attaches++;
            const events = serve.next;
            const going = serve.status === "running";
            return (async function* () {
              for (const e of events) yield e;
              if (!going) return;
              serve.parked?.();
              await new Promise(() => {});
            })();
          },
        },
      });
    const start = {
      kind: "started",
      runId: RUN,
      workflowName: WORKFLOWS.environmentApply,
    };
    const step = (kind: string, stepId: string, over = {}) => ({
      kind,
      jobId: "apply",
      stepId,
      ...over,
    });
    /** The run page, from the ID its address holds. */
    const open = async (c: SwampClient) => {
      const { models, environments } = await read(c);
      const opening = await openRun(asker(c), RUN);
      return {
        opening,
        view: runView(findRun(environments, RUN)!, models),
      };
    };

    serve.next = [start, step("step_started", "apply-east")];
    const first = await page();
    const one = await open(first);
    expect(one.opening.kind).toBe("attach");
    expect(one.view.clusters.map((c) => c.status))
      .toEqual(["running", "waiting", "waiting"]);
    const closed = new AbortController();
    serve.parked = () => setTimeout(() => closed.abort(), 0);
    const seen = await followRun(first, RUN, closed.signal);
    expect(seen).toMatchObject({ status: "running", runId: RUN });

    // while no page is open, one cluster ends and the next two start
    serve.records.push(
      runRecord("east", own.east, "verified", at, 2, underRun),
      runRecord("north", own.north, "running", at, 1, underRun),
      runRecord("west", own.west, "running", at, 1, underRun),
    );
    serve.parked = null;
    serve.next = [
      start,
      step("step_completed", "apply-east"),
      step("step_failed", "apply-north", { error: "nested run failed" }),
      step("step_completed", "apply-west"),
      { kind: "completed", run: { status: "failed", jobs: [] } },
    ];
    const second = await page();
    const two = await open(second);
    expect(two.opening.kind).toBe("attach");
    expect(two.view.clusters.map((c) => [c.status, c.runId])).toEqual([
      ["verified", own.east],
      ["running", own.north],
      ["running", own.west],
    ]);
    // the run ends while the reloaded page follows it
    serve.status = "failed";
    const end = await followRun(second, RUN);
    expect(end.status).toBe("failed");
    expect(Object.values(end.steps).map((s) => [s.stepId, s.status])).toEqual([
      ["apply-east", "succeeded"],
      ["apply-north", "failed"],
      ["apply-west", "succeeded"],
    ]);
    expect(serve.attaches).toBe(2);
  });
});
