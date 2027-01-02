import { describe, expect, test } from "bun:test";
import { clusterModels } from "../clusters/clusters.ts";
import { checkStages, destroyProgressOf, removedBy } from "../runs/progress.ts";
import type { OperationView, StepView } from "../runs/operation.ts";
import {
  authoritative,
  destroyPlan,
  revision,
  runRecord,
} from "../testing/fixtures.ts";
import {
  layoutOf,
  NARROW,
  topologyOf,
  WIDE,
  withNode,
} from "../topology/topology.ts";
import { nameProblem } from "./draft.ts";
import { goingNode } from "./going.ts";
import { destroyPreviewOf } from "./wizard.ts";

const RUN = "4d3c2b1a-0000-4000-8000-00000000a003";
const step = (name: string, status = "succeeded"): StepView => ({
  key: `main/${name}`,
  job: "main",
  step: name,
  status,
  output: [],
  startedAt: status === "skipped" ? null : "2026-12-18T01:00:00.000Z",
  endedAt: status === "succeeded" ? "2026-12-18T01:00:05.000Z" : null,
});
const view = (status: string, steps: StepView[]): OperationView => ({
  runId: RUN,
  workflow: "@ehazlett/aster/aster-cluster-destroy",
  status,
  live: status === "running",
  startedAt: "2026-12-18T01:00:00.000Z",
  endedAt: null,
  steps,
  error: null,
  skewMs: 0,
});
function setup(
  status: string,
  over: Record<string, unknown> = {},
  plan: Record<string, unknown> = {},
) {
  const model = clusterModels([], [
    revision("alpha", 1, "distributed", [{ name: "general", replicas: 1 }]),
    authoritative("alpha", 1),
    destroyPlan("alpha", "planned", "d".repeat(64), plan),
    runRecord("alpha", RUN, status, "2026-12-18T01:02:00.000Z", 1, {
      kind: "destroy",
      ...over,
    }),
  ]).get("alpha")!;
  return { model, plan: destroyPreviewOf(model)! };
}
const DONE = ["retire", "destroy", "worker-0", "finish", "record", "verdict"];
const said = (p: ReturnType<typeof destroyProgressOf>) =>
  p.stages.map((s) => `${s.key} ${s.status}`);

describe("a destroy, told as what it removes", () => {
  test("live: the worker it is at, and no backup that was not asked for", () => {
    const { model, plan } = setup("running");
    const v = view("running", [
      step("retire"),
      step("destroy"),
      step("backup", "skipped"),
      step("worker-0", "running"),
    ]);
    const p = destroyProgressOf(v, model, plan);
    expect(said(p)).toEqual([
      "review done",
      "worker active",
      "finish waiting",
      "record waiting",
      "clear waiting",
    ]);
    expect(p.stages[1].detail).toBe("general-0, 1 of 1");
    expect(p.live).toBe(true);
    expect(removedBy(v, plan, p)("general-0")).toBe(false);
  });

  test("live: the stage under way says what is being done now", () => {
    const { model, plan } = setup("running");
    const at = (name: string, output: string[]) =>
      destroyProgressOf(
        view("running", [
          step("retire"),
          step("destroy"),
          ...name === "finish" ? [step("worker-0")] : [],
          { ...step(name, "running"), output },
        ]),
        model,
        plan,
      ).stages.find((s) => s.status === "active");
    expect(at("worker-0", ["Checking", "Deleting its machine"]))
      .toMatchObject({
        detail: "general-0, 1 of 1",
        now: "Deleting its machine",
      });
    expect(at("finish", ["Taking the serve out of the Hub"])).toMatchObject({
      key: "finish",
      detail: "",
      now: "Taking the serve out of the Hub",
    });
    expect(at("finish", [])?.now).toBeUndefined();
  });

  test("finished: every stage done, every machine gone", () => {
    const { model, plan } = setup("verified");
    const v = view("succeeded", [
      ...DONE.map((s) => step(s)),
      step("worker-1", "skipped"),
    ]);
    const p = destroyProgressOf(v, model, plan);
    expect(p.done).toBe(true);
    expect(p.stages.every((s) => s.status === "done")).toBe(true);
    const removed = removedBy(v, plan, p);
    expect([removed("general-0"), removed("serve")]).toEqual([true, true]);
  });

  test("its records go last, unless it keeps a backup", () => {
    const { model, plan } = setup("verified");
    const ended = (clear: string, forget: string) =>
      view(forget === "succeeded" ? "succeeded" : "failed", [
        ...DONE.map((s) => step(s)),
        step("clear", clear),
        step("forget", forget),
      ]);
    const all = destroyProgressOf(ended("succeeded", "succeeded"), model, plan);
    expect([all.done, said(all).at(-1)]).toEqual([true, "clear done"]);
    // Its machines are gone, and it is listed still.
    const cut = destroyProgressOf(ended("succeeded", "failed"), model, plan);
    expect([cut.done, said(cut).at(-1)]).toEqual([false, "clear stopped"]);
    const keeps = setup("verified", {}, {
      finalBackup: { action: "take", id: "b", reason: "" },
    });
    const kept = destroyProgressOf(
      view("succeeded", [
        ...DONE.map((s) => step(s)),
        step("backup"),
        step("clear"),
        step("forget", "skipped"),
      ]),
      keeps.model,
      keeps.plan,
    );
    expect(kept.done).toBe(true);
    expect(said(kept)).not.toContain("clear done");
  });

  test("nothing was left to remove: done, without the steps that remove", () => {
    const { model, plan } = setup("verified", { outcome: "nothing" });
    const v = view("succeeded", [
      step("retire"),
      step("destroy"),
      step("backup", "skipped"),
      step("worker-0", "skipped"),
      step("finish", "skipped"),
      step("record"),
      step("verdict"),
    ]);
    // By the plan while it is the newest, and by the run's record after that.
    const byPlan = clusterModels([], [
      destroyPlan("alpha", "nothing"),
    ]).get("alpha")!;
    for (
      const p of [
        destroyProgressOf(v, byPlan, destroyPreviewOf(byPlan)),
        destroyProgressOf(v, model, plan),
        destroyProgressOf(v, model, null),
      ]
    ) {
      expect(said(p)).toEqual(["review done", "record done"]);
      expect(p.done).toBe(true);
    }
  });

  test("a last backup is a stage, and one that failed stops the rest", () => {
    const { model, plan } = setup("blocked", {
      phase: "backup",
      reason: "the member did not answer",
    }, { finalBackup: { action: "take", id: null, reason: "" } });
    const p = destroyProgressOf(
      view("failed", ["retire", "destroy", "backup"].map((s) => step(s))),
      model,
      plan,
    );
    expect(said(p)).toEqual([
      "review done",
      "backup stopped",
      "worker unreached",
      "finish unreached",
      "record unreached",
    ]);
    expect(p.stages[1].detail).toBe("the member did not answer");
    expect(p.done).toBe(false);
  });

  test("a deletion still under way: its machine is not gone, the others are", () => {
    const { model, plan } = setup("pending", { phase: "finish" });
    const v = view("succeeded", DONE.map((s) => step(s)));
    const p = destroyProgressOf(v, model, plan);
    expect(said(p)).toEqual([
      "review done",
      "worker done",
      "finish stopped",
      "record unreached",
    ]);
    const removed = removedBy(v, plan, p);
    expect([removed("general-0"), removed("serve")]).toEqual([true, false]);
  });

  test("steps that succeeded do not hide a refusal or a deletion under way", () => {
    for (
      const [status, phase] of [["refused", "destroy"], ["pending", "finish"]]
    ) {
      const { model, plan } = setup(status, { phase, reason: "why" });
      const p = destroyProgressOf(
        view("succeeded", DONE.map((s) => step(s))),
        model,
        plan,
      );
      expect(p.done).toBe(false);
      expect(p.reason).toBe("why");
    }
  });
});

test("the map: a cluster that goes, by its plan alone", () => {
  const { model, plan } = setup("running");
  const node = goingNode(model, plan, null, "plan");
  expect(node.serve.state).toBe("going");
  expect(node.pools).toMatchObject([{
    name: "general",
    machines: [{ name: "general-0", state: "going" }],
  }]);
  const live = goingNode(model, plan, null, "live", (m) => m === "general-0");
  expect(live.pools[0].machines[0].state).toBe("gone");
  expect(live.serve.state).toBe("going");
  expect(goingNode(model, plan, null, "done").serve.state).toBe("gone");
  const all = topologyOf(new Map([["alpha", model]]), null);
  expect(withNode(all, node).clusters).toEqual([node]);
});

test("beside a panel the map is narrower, and all of it is inside", () => {
  const { model, plan } = setup("running");
  const t = withNode(
    topologyOf(new Map(), null),
    goingNode(model, plan, null, "plan"),
  );
  const l = layoutOf(t, "alpha", NARROW);
  expect(l.width).toBeLessThan(layoutOf(t, "alpha", WIDE).width);
  for (const b of [l.hub, ...l.bands, ...l.clusters, ...l.pools]) {
    expect(b.x + b.w).toBeLessThanOrEqual(l.width);
  }
});

test("a check says what is done and what is under way", () => {
  const of = (steps: StepView[]) =>
    checkStages("spec", steps).map((s) => s.status);
  expect(of([])).toEqual(["active", "waiting", "waiting"]);
  expect(of([step("propose"), step("create", "running")]))
    .toEqual(["active", "waiting", "waiting"]);
  expect(of([step("propose"), step("revise"), step("plan", "running")]))
    .toEqual(["done", "active", "waiting"]);
  expect(
    checkStages("destroy", [step("plan"), step("record", "running")])
      .map((s) => s.status),
  ).toEqual(["done", "active"]);
});

test("a name is told before a check refuses it", () => {
  expect(nameProblem("ci-2")).toBe("");
  for (const bad of ["", "2ci", "CI", "a b", "a".repeat(42)]) {
    expect(nameProblem(bad)).not.toBe("");
  }
});
