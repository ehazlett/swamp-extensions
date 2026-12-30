import { describe, expect, test } from "bun:test";
import type { DataRecord, WorkflowHistoryRunView } from "@swamp-club/app-sdk";
import { IDLE_RUN } from "@swamp-club/app-sdk";
import { clusterModels } from "../clusters/clusters.ts";
import {
  address,
  apply,
  authoritative,
  plan,
  revision,
  runRecord,
} from "../testing/fixtures.ts";
import { topologyOf } from "../topology/topology.ts";
import { fromHistory, fromRunState } from "./operation.ts";
import { lasted, nodeDuring, progressOf } from "./progress.ts";

const T = (min: number) =>
  new Date(Date.UTC(2026, 11, 18, 1, min)).toISOString();
const ORDER = [
  "stage revise validate claim propose ensure certify bootstrap",
  "worker-0 worker-1 worker-2 workers place-0 place-1 smoke",
  "finalize record verdict",
].join(" ").split(" ");

/** The apply workflow up to `at`, as serve records it. */
function history(
  at: string | null,
  status = "running",
  over: Record<string, string> = {},
): WorkflowHistoryRunView {
  const end = at === null ? ORDER.length : ORDER.indexOf(at);
  return {
    id: "run1",
    workflowId: "w",
    workflowName: "@ehazlett/aster/aster-cluster-apply",
    status,
    startedAt: T(0),
    jobs: [{
      name: "main",
      status,
      steps: ORDER.map((name, i) => ({
        name,
        status: over[name] ??
          // two workers and one pool: the other slots do nothing
          (name === "worker-2" || name === "place-1"
            ? i < end ? "skipped" : "pending"
            : i < end
            ? "succeeded"
            : i === end
            ? "running"
            : "pending"),
        ...(i <= end ? { startedAt: T(i) } : {}),
        ...(i < end ? { completedAt: T(i + 1) } : {}),
      })),
    }],
  } as unknown as WorkflowHistoryRunView;
}

function model(applied: DataRecord[] = [], runs: DataRecord[] = []) {
  return clusterModels([
    plan("ci", [{ pool: "build", ordinal: 0 }, { pool: "build", ordinal: 1 }]),
    ...applied,
  ], [
    revision("ci", 1, "distributed", [{ name: "build", replicas: 2 }]),
    authoritative("ci", 1),
    runRecord("ci", "run1", "running", T(0), 1, { startedAt: T(0) }),
    ...runs,
  ]);
}
const told = (
  h: WorkflowHistoryRunView,
  models = model(),
) => {
  const m = models.get("ci")!;
  const view = fromHistory(h);
  const p = progressOf(view, m);
  const [node] = topologyOf(models, null).clusters;
  const n = nodeDuring(node, view, m, p);
  return {
    p,
    stages: p.stages.map((s) => `${s.key} ${s.status}`),
    machines: [n.serve, ...n.pools[0].machines].map((x) => x.state),
    label: n.health.label,
  };
};

describe("an apply, told as what it makes", () => {
  test("the serve's machine first: its workers wait", () => {
    const t = told(history("ensure"));
    expect(t.stages).toEqual([
      "review done",
      "machine active",
      "serve waiting",
      "workers waiting",
      "check waiting",
      "finish waiting",
    ]);
    expect(t.machines).toEqual(["working", "waiting", "waiting"]);
    expect(t.label).toBe("Make the serve's machine");
    expect(t.p.first).toBe(true);
  });

  test("the second worker: named, and the first is up", () => {
    const t = told(history("worker-1"));
    expect(t.machines).toEqual(["up", "up", "working"]);
    const s = t.p.stages.find((x) => x.key === "workers")!;
    expect(s).toMatchObject({
      status: "active",
      detail: "build-1, 2 of 2",
      startedAt: T(8),
      endedAt: null,
    });
  });

  test("between two steps a stage goes on: it ends with its last step", () => {
    const h = history("worker-1", "running", { "worker-1": "pending" });
    expect(told(h).stages).toContain("workers active");
  });

  test("done: every stage, and how long each took", () => {
    const t = told(history(null, "succeeded"));
    expect(t.p.done).toBe(true);
    expect(t.p.live).toBe(false);
    expect(t.machines).toEqual(["up", "up", "up"]);
    expect(t.p.stages[1]).toMatchObject({ startedAt: T(5), endedAt: T(6) });
  });

  // The step that refuses succeeds; the ones after it are skipped.
  test("a refused plan stops at the review, with the cluster's reason", () => {
    const skipped = Object.fromEntries(
      ORDER.slice(5, -3).map((s) => [s, "skipped"]),
    );
    const t = told(
      history(null, "failed", { ...skipped, verdict: "failed" }),
      model([
        apply("ci", "propose", "blocked", T(9), { reason: "stale plan" }),
      ]),
    );
    expect(t.stages).toEqual([
      "review stopped",
      "machine unreached",
      "serve unreached",
      "workers unreached",
      "check unreached",
      "finish unreached",
    ]);
    expect(t.p.stages[0].detail).toBe("stale plan");
    expect(t.p.done).toBe(false);
    expect(t.machines).toEqual(["waiting", "waiting", "waiting"]);
    expect(t.label).toBe("Stopped part way");
  });

  test("so it does once a later run has replaced the cluster's record", () => {
    const skipped = Object.fromEntries(
      ORDER.slice(5, -3).map((s) => [s, "skipped"]),
    );
    const t = told(
      history(null, "failed", { ...skipped, verdict: "failed" }),
      clusterModels([
        plan("ci", [{ pool: "build", ordinal: 0 }]),
        apply("ci", "finalize", "verified", T(40), { applyRunId: "run2" }),
      ], [
        revision("ci", 1, "distributed", [{ name: "build", replicas: 1 }]),
        runRecord("ci", "run1", "blocked", T(20), 1, {
          phase: "propose",
          reason: "stale plan",
        }),
      ]),
    );
    expect(t.stages.slice(0, 2)).toEqual([
      "review stopped",
      "machine unreached",
    ]);
    expect(t.p.stages[0].detail).toBe("stale plan");
  });

  test("a worker that fails is down, and those before it are up", () => {
    const t = told(
      history("workers", "failed", { workers: "skipped" }),
      model([apply("ci", "worker", "blocked", T(9), { reason: "no address" })]),
    );
    expect(t.machines).toEqual(["up", "up", "down"]);
    expect(t.p.stages[3]).toMatchObject({
      status: "stopped",
      detail: "build-1, 2 of 2: no address",
    });
  });

  test("another run's record says nothing about this one", () => {
    const t = told(
      history("ensure"),
      model([
        apply("ci", "propose", "blocked", T(0), { applyRunId: "run0" }),
      ]),
    );
    expect(t.stages[0]).toBe("review done");
  });

  test("a cancelled run stops where it was", () => {
    const t = told(
      history("bootstrap", "cancelled", { bootstrap: "cancelled" }),
    );
    expect(t.stages.slice(2, 4)).toEqual([
      "serve stopped",
      "workers unreached",
    ]);
    expect(t.machines[0]).toBe("down");
  });

  test("a later apply is not a first one", () => {
    const earlier = runRecord("ci", "run0", "verified", T(0), 1, {
      startedAt: "2026-12-17T00:00:00.000Z",
    });
    expect(told(history("ensure"), model([], [earlier])).p.first).toBe(false);
  });
});

describe("an apply that opens an address", () => {
  const withAddress = (status: string, public_: string) => {
    const h = history(null, status) as unknown as {
      jobs: { steps: Record<string, unknown>[] }[];
    };
    h.jobs[0].steps.push({
      name: "public",
      status: public_,
      startedAt: T(20),
      ...(public_ === "running" ? {} : { completedAt: T(22) }),
    });
    return h as unknown as WorkflowHistoryRunView;
  };
  const done = () =>
    runRecord("ci", "run1", "verified", T(19), 2, { startedAt: T(0) });
  const opening = (status: string, reason = "") =>
    runRecord("ci", "pub1", status, T(21), 1, {
      startedAt: T(20),
      kind: "public",
      reason,
    });

  test("none asked for: no stage of it", () => {
    const t = told(withAddress("succeeded", "skipped"));
    expect(t.stages.join()).not.toContain("address");
  });

  test("it waits for the approval, and the cluster is made", () => {
    const t = told(
      withAddress("running", "running"),
      model([address("ci", "waiting")], [done(), opening("running")]),
    );
    expect(t.stages.at(-1)).toBe("address active");
    expect(t.p.done).toBe(true);
    expect(t.p.stages.at(-1)!.detail).toContain("approval");
  });

  test("one that does not open leaves the cluster made", () => {
    const t = told(
      withAddress("succeeded", "failed"),
      model([address("ci", "closed")], [
        done(),
        opening("failed", "nobody approved"),
      ]),
    );
    expect(t.stages.at(-1)).toBe("address stopped");
    expect(t.p.done).toBe(true);
    expect(t.p.stages.at(-1)!.detail).toContain("nobody approved");
  });
});

test("a page opened halfway keeps the steps from before", () => {
  const h = history("worker-0");
  const run = {
    ...IDLE_RUN,
    status: "running" as const,
    startedAt: Date.parse(T(30)),
    steps: {
      "main/worker-0": {
        key: "main/worker-0",
        jobId: "main",
        stepId: "worker-0",
        status: "succeeded" as const,
        startedAt: Date.parse(T(30)),
        endedAt: Date.parse(T(31)),
        output: [],
      },
    },
  };
  const view = fromRunState("run1", run, h);
  expect(view.startedAt).toBe(T(0));
  expect(view.steps.map((s) => s.step)).toEqual(ORDER.slice(0, 9));
  expect(view.steps[8]).toMatchObject({
    status: "succeeded",
    startedAt: T(8),
    endedAt: T(31),
  });
});

test("the stage under way says what is being done now", () => {
  const said = (steps: Record<string, string[]>, at: string | null) => {
    const h = history(at);
    const run = {
      ...IDLE_RUN,
      status: "running" as const,
      steps: Object.fromEntries(
        Object.entries(steps).map(([stepId, output]) => ["main/" + stepId, {
          key: "main/" + stepId,
          jobId: "main",
          stepId,
          status: "running" as const,
          startedAt: Date.parse(T(9)),
          output,
        }]),
      ),
    };
    return progressOf(fromRunState("run1", run, h), undefined).stages
      .find((s) => s.status === "active");
  };
  expect(said({ ensure: ["Asking for it", "Waiting for it"] }, "ensure"))
    .toMatchObject({ key: "machine", now: "Waiting for it" });
  // The address is a run of its own, and its steps say it.
  expect(
    said({ public: [], address: ["Provisioning an address"] }, null),
  ).toMatchObject({ key: "address", now: "Provisioning an address" });
  // A step that says nothing shows what its stage is about, as before.
  expect(said({ bootstrap: [] }, "bootstrap")).toMatchObject({
    key: "serve",
    detail: "Installs swamp and joins the Hub",
  });
  expect(said({ bootstrap: [] }, "bootstrap")?.now).toBeUndefined();
});

test("how long, in words", () => {
  expect([-5, 41_816, 169_464].map(lasted)).toEqual([
    "0 s",
    "42 s",
    "2 min 49 s",
  ]);
});
