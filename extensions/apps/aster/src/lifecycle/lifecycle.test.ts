import { describe, expect, test } from "bun:test";
import type { MockStreamEvent } from "@swamp-club/app-sdk";
import {
  type ClusterModel,
  clusterModels,
  clusterOfRun,
  clusterRow,
  scales,
} from "../clusters/clusters.ts";
import {
  backupsOf,
  backupsStale,
  driftOf,
  openOperation,
  ready,
  repairable,
  reviewOf,
  rotationView,
  scaleView,
  type Start,
  upgradeView,
} from "./lifecycle.ts";
import {
  apply,
  authoritative,
  BACKUP,
  client,
  destroyPlan,
  failing,
  manifest,
  NEXT,
  plan,
  record,
  refreshed,
  review,
  revision,
  rotateBody,
  runRecord,
  scaleBody,
  upgradeBody,
  VERSION,
} from "../testing/fixtures.ts";
import { followRun, openRun } from "../runs/operation.ts";
import {
  blankForm,
  destroyPlanInputs,
  destroyPreviewOf,
  formOf,
  runWorkflow,
  specOf,
  startRun,
  submit,
  WORKFLOWS,
} from "../wizard/wizard.ts";

const id = (n: number) =>
  `4d3c2b1a-0000-4000-8000-${String(n).padStart(12, "0")}`;
const FP = "c".repeat(64);
/** An applied cluster, with these records besides. */
const applied = (...more: ReturnType<typeof record>[]) =>
  clusterModels([
    plan("alpha"),
    apply("alpha", "finalize", "verified", "2026-12-18T00:19:00.000Z"),
  ], [
    revision("alpha", 1, "distributed", [{ name: "build", replicas: 1 }]),
    authoritative("alpha", 1),
    runRecord("alpha", id(1), "verified", "2026-12-18T00:20:00.000Z"),
    ...more,
  ]);
const of = (models: Map<string, ClusterModel>) => models.get("alpha")!;
/** A run that ended at 03:00, of another kind than an apply. */
const ran = (
  n: number,
  kind: string,
  status: string,
  over: Record<string, unknown> = {},
  at = "2026-12-18T03:00:00.000Z",
) =>
  runRecord("alpha", id(n), status, at, 1, {
    kind,
    fingerprint: FP,
    startedAt: at,
    ...over,
  });

const played = (
  runId: string,
  name: string,
  error: string | null = null,
): MockStreamEvent[] =>
  [
    { kind: "started", runId, workflowName: name },
    {
      kind: error ? "step_failed" : "step_completed",
      jobId: "main",
      stepId: "x",
      ...(error ? { error } : {}),
    },
    {
      kind: "completed",
      run: {
        id: runId,
        workflowId: "w",
        workflowName: name,
        status: error ? "failed" : "succeeded",
        jobs: [],
      },
    },
  ] as unknown as MockStreamEvent[];

describe("the reviewed plans", () => {
  test("a scale: every worker, what it was and becomes, gaps and the rest", () => {
    const r = reviewOf(
      of(applied(review("scale", "alpha", scaleBody))),
      "scale",
    )!;
    expect(ready(r)).toBe(true);
    const v = scaleView(r.plan);
    expect(v.changes.map((c) => [c.name, c.action, c.size])).toEqual([
      ["build-0", "keep", "2 CPU, 2048 MB, 20 GB"],
      [
        "build-1",
        "replace",
        "2 CPU, 2048 MB, 20 GB → 2 CPU, 4096 MB, 20 GB",
      ],
      ["build-2", "add", "2 CPU, 4096 MB, 20 GB"],
      ["deploy-0", "remove", "2 CPU, 2048 MB, 20 GB"],
    ]);
    expect(v.gaps).toEqual([{
      pool: "deploy",
      reason: "its only worker is taken out",
    }]);
    expect(v.waiting).toEqual(["old-8"]);
  });

  test("an upgrade: from and to; a rotation: its kinds, restarts and notes", () => {
    expect(upgradeView(upgradeBody)).toEqual({ from: VERSION, to: NEXT });
    expect(upgradeView(plan("alpha").content as Record<string, unknown>))
      .toBeNull();
    expect(rotationView(rotateBody)).toMatchObject({
      kinds: ["ssh-keys", "certificate"],
      serveRestarts: 1,
      workerRestarts: [{ name: "build-0", restarts: 2 }],
      newCa: true,
      notes: ["1 backup(s) hold the tokens from before it"],
    });
  });

  test("none starts when refused, of another revision, or from before a change", () => {
    const refused = reviewOf(
      of(applied(
        review("upgrade", "alpha", null, { reason: "upgrade in progress" }),
      )),
      "upgrade",
    )!;
    expect([refused.status, refused.reason, ready(refused)]).toEqual([
      "refused",
      "upgrade in progress",
      false,
    ]);
    const older = applied(review("scale", "alpha", scaleBody, { revision: 7 }));
    expect(reviewOf(of(older), "scale")!.current).toBe(false);
    const changed = applied(
      review("scale", "alpha", scaleBody),
      ran(2, "rotate", "verified"),
    );
    expect(ready(reviewOf(of(changed), "scale"))).toBe(false);
    // A backup, and a run that changed nothing, leave a plan as it is.
    const same = applied(
      review("scale", "alpha", scaleBody),
      ran(2, "backup", "verified"),
      ran(3, "scale", "refused"),
    );
    expect(ready(reviewOf(of(same), "scale"))).toBe(true);
    expect(ready(reviewOf(of(applied()), "scale"))).toBe(false);
  });
});

describe("the last refresh", () => {
  test("drift: findings, credentials that end, and when a repair is offered", () => {
    const d = driftOf(of(applied(refreshed("alpha", {}))))!;
    expect(d.findings.map((f) => [f.subject, f.cause, f.action])).toEqual([
      ["worker build-0", "stopped", "restart"],
      ["serve", "files-shadowed", "person"],
    ]);
    expect(d.credentials.map((c) => c.state)).toEqual([
      "soon",
      "expired",
      "ok",
    ]);
    expect(repairable(d)).toBe(true);
    for (const repair of ["nothing", "wait", "blocked"]) {
      expect(repairable(driftOf(of(applied(refreshed("alpha", { repair }))))))
        .toBe(false);
    }
    const refused = driftOf(of(applied(refreshed("alpha", {
      status: "refused",
      reason: "upgrade in progress",
      repair: "blocked",
      findings: [],
      credentials: [],
      fingerprint: null,
    }))))!;
    expect(refused.reason).toBe("upgrade in progress");
    expect(repairable(refused)).toBe(false);
    // Repaired since: the report is old.
    const after = driftOf(of(applied(
      refreshed("alpha", {}),
      ran(2, "repair", "verified"),
    )))!;
    expect([after.stale, repairable(after)]).toEqual([true, false]);
    // A refresh of an earlier version had neither.
    const m = of(applied(refreshed("alpha", null)));
    expect(driftOf(m)).toBeNull();
  });

  test("backups: the list, and that a newer one is not in it", () => {
    const m = of(applied(refreshed("alpha", {})));
    const list = backupsOf(m)!;
    expect(list.backups).toEqual([{
      id: BACKUP,
      createdAt: "2026-12-17T22:00:00.000Z",
      version: VERSION,
      size: 5_400_000,
      workers: ["build-0"],
    }]);
    expect(backupsStale(m, list.at)).toBe(false);
    const more = of(applied(
      refreshed("alpha", {}),
      ran(2, "backup", "verified", { outcome: "stored" }),
    ));
    expect(backupsStale(more, list.at)).toBe(true);
    expect(backupsOf(of(applied()))).toBeNull();
  });
});

describe("an operation that stopped part way", () => {
  const cases: [string, Record<string, unknown>, Start][] = [
    ["scale", {}, {
      workflow: WORKFLOWS.scale,
      inputs: { cluster: "alpha", fingerprint: FP },
    }],
    ["repair", {}, {
      workflow: WORKFLOWS.repair,
      inputs: { cluster: "alpha", fingerprint: FP },
    }],
    ["rotate", { request: { kinds: ["ssh-keys"] } }, {
      workflow: WORKFLOWS.rotate,
      inputs: { cluster: "alpha", fingerprint: FP, kinds: ["ssh-keys"] },
    }],
    [
      "restore",
      { request: { backup: BACKUP, newMachine: true }, fingerprint: null },
      {
        workflow: WORKFLOWS.restore,
        inputs: { cluster: "alpha", backup: BACKUP, newMachine: true },
      },
    ],
  ];
  for (const [kind, over, goOn] of cases) {
    test(`${kind}: the same request goes on with it`, () => {
      const open = openOperation(of(applied(ran(2, kind, "blocked", over))))!;
      expect(open.goOn).toEqual(goOn);
      expect(open.goBack).toBeNull();
      // Refused tries after it, and backups, do not hide it.
      const still = openOperation(of(applied(
        ran(2, kind, "pending", over),
        ran(3, "backup", "failed", {}, "2026-12-18T03:10:00.000Z"),
        ran(4, "scale", "refused", {}, "2026-12-18T03:20:00.000Z"),
      )))!;
      expect(still.run.runId).toBe(id(2));
      // One that changed the cluster after it does.
      expect(openOperation(of(applied(
        ran(2, kind, "blocked", over),
        ran(3, kind, "verified", over, "2026-12-18T03:10:00.000Z"),
      )))).toBeNull();
    });
  }

  test("an upgrade goes on or back; once going back it only goes on", () => {
    const open = openOperation(of(applied(
      ran(2, "upgrade", "blocked", { request: { back: false } }),
    )))!;
    expect(open.goOn.inputs).toEqual({
      cluster: "alpha",
      fingerprint: FP,
      back: false,
    });
    expect(open.goBack!.inputs).toEqual({
      cluster: "alpha",
      fingerprint: FP,
      back: true,
    });
    const back = openOperation(of(applied(
      ran(2, "upgrade", "blocked", { request: { back: true } }),
    )))!;
    expect(back.goOn.inputs.back).toBe(true);
    expect(back.goBack).toBeNull();
  });

  test("a run that was cut off is open once its history says it ended", () => {
    const m = of(applied(ran(2, "scale", "running")));
    expect(openOperation(m)).toBeNull();
    const end = { status: "cancelled", endedAt: null, settled: false };
    const open = openOperation(m, new Map([[id(2), end]]))!;
    expect([open.cutOff, open.goOn.workflow]).toEqual([true, WORKFLOWS.scale]);
  });

  test("the cluster's status: an open upgrade shows, a refused one and a backup do not", () => {
    // The upgrade's own check wrote an apply record before it was over.
    const models = clusterModels([
      apply("alpha", "finalize", "verified", "2026-12-18T02:59:00.000Z"),
    ], [
      authoritative("alpha", 1),
      ran(2, "upgrade", "blocked", { phase: "check", reason: "build-0" }),
    ]);
    expect(clusterRow(of(models))).toMatchObject({
      status: "blocked",
      phase: "upgrade, check",
    });
    for (
      const r of [ran(2, "upgrade", "refused"), ran(2, "backup", "failed")]
    ) expect(clusterRow(of(applied(r))).status).toBe("verified");
  });
});

describe("against the mock host", () => {
  test("every operation starts with what was reviewed, and its run is followed", async () => {
    const started: unknown[] = [];
    const c = await client({
      streams: {
        "workflow.run": (payload: unknown) => {
          started.push(payload);
          const { workflowIdOrName: name } = payload as {
            workflowIdOrName: string;
          };
          return [{
            kind: "started",
            runId: id(started.length),
            workflowName: name,
          }];
        },
      },
    });
    const starts: Start[] = [
      {
        workflow: WORKFLOWS.scale,
        inputs: { cluster: "alpha", fingerprint: FP },
      },
      { workflow: WORKFLOWS.backup, inputs: { cluster: "alpha" } },
    ];
    for (const [i, s] of starts.entries()) {
      expect(await startRun(c, s.workflow, s.inputs)).toEqual({
        runId: id(i + 1),
      });
    }
    expect(started).toEqual(
      starts.map((s) => ({ workflowIdOrName: s.workflow, inputs: s.inputs })),
    );
  });

  test("missing grants: a viewer plans and may not operate, and the other way round", async () => {
    const operate = [
      WORKFLOWS.scale,
      WORKFLOWS.repair,
      WORKFLOWS.backup,
      WORKFLOWS.restore,
      WORKFLOWS.upgrade,
      WORKFLOWS.rotate,
      WORKFLOWS.destroy,
    ];
    const viewer = await client({
      grant: {
        run: (manifest.run ?? []).filter((w) => !operate.includes(w as never)),
      },
      streams: { "workflow.run": () => played(id(9), WORKFLOWS.rotatePlan) },
    });
    for (const w of operate) {
      expect(await startRun(viewer, w, { cluster: "alpha" })).toEqual({
        error: `This app may not start the workflow ${w}.`,
      });
    }
    expect(
      (await runWorkflow(viewer, WORKFLOWS.rotatePlan, { cluster: "alpha" }))
        .error,
    ).toBeNull();
    // Serve's own refusal of the person comes through as it is.
    const denied = `no 'run' on workflow ${WORKFLOWS.upgradePlan}`;
    const c = await client({ streams: { "workflow.run": failing(denied) } });
    expect((await runWorkflow(c, WORKFLOWS.upgradePlan, {})).error).toBe(
      denied,
    );
  });

  test("a run that fails midway, and one that a reload attaches to again", async () => {
    let status = "running";
    const why = "worker build-1 connect: unit-failed";
    const c = await client({
      responses: {
        "workflow.history.get": () => ({
          data: {
            id: id(2),
            workflowId: "w",
            workflowName: WORKFLOWS.upgrade,
            status,
            jobs: [{
              name: "main",
              status,
              steps: [{ name: "x", status: "failed", error: why }],
            }],
          },
        }),
      },
      streams: { "run.attach": () => played(id(2), WORKFLOWS.upgrade, why) },
    });
    const ask = (type: "workflow.history.get", payload: unknown) =>
      c.request(type, payload as Record<string, unknown>) as never;
    // Two page loads while it runs: each attaches to the same run.
    for (let load = 0; load < 2; load++) {
      expect((await openRun(ask, id(2))).kind).toBe("attach");
      const run = await followRun(c, id(2));
      expect(run.status).toBe("failed");
      expect(Object.values(run.steps)[0].error).toBe(why);
    }
    status = "failed";
    expect((await openRun(ask, id(2))).kind).toBe("finished");
    // Its record then offers to go on.
    const m = of(applied(ran(2, "upgrade", "blocked", { reason: why })));
    expect(openOperation(m)!.run.reason).toBe(why);
  });

  test("the wizard starts from the cluster's spec, and gives it back unchanged", () => {
    const m = of(applied());
    const form = formOf(m)!;
    expect(form).toMatchObject({
      cluster: "alpha",
      topology: "distributed",
      provider: "lab-vms",
      pools: [{ name: "build", replicas: "1", labels: "role=build" }],
    });
    expect(specOf(form)).toEqual(m.revision!.spec as Record<string, unknown>);
    expect(formOf(of(clusterModels([plan("alpha")])))).toBeNull();
  });

  test("a new spec of an applied cluster: a scale's plan, an apply's when no worker changes", async () => {
    const models = applied();
    expect(scales(models.get("alpha"))).toBe(true);
    expect(scales(clusterModels([plan("alpha")]).get("alpha"))).toBe(false);
    for (const nothing of [false, true]) {
      const names: string[] = [];
      const c = await client({
        revisions: [review(
          "scale",
          "alpha",
          scaleBody,
          { runId: id(5), status: nothing ? "nothing" : "planned" },
        )],
        streams: {
          "model.method.run": () => [{
            kind: "completed",
            run: { status: "succeeded", dataArtifacts: [] },
          } as never],
          "workflow.run": (payload: unknown) => {
            const { workflowIdOrName: name } = payload as {
              workflowIdOrName: string;
            };
            names.push(name);
            return played(id(4 + names.length), name);
          },
        },
      });
      const form = { ...blankForm(), cluster: "alpha" };
      const result = await submit(c, models, form);
      expect(result).toMatchObject({
        kind: nothing ? "revise" : "scale",
        error: null,
      });
      expect(names).toEqual(
        nothing ? [WORKFLOWS.scalePlan, WORKFLOWS.plan] : [WORKFLOWS.scalePlan],
      );
    }
  });
});

describe("a destroy's choices", () => {
  test("the default is left to the cluster; the plan says what goes and what stays", () => {
    expect(destroyPlanInputs("alpha", { finalBackup: null, backups: "keep" }))
      .toEqual({ cluster: "alpha", backups: "keep" });
    expect(
      destroyPlanInputs("alpha", { finalBackup: false, backups: "delete" }),
    )
      .toEqual({ cluster: "alpha", backups: "delete", finalBackup: false });
    const p = destroyPreviewOf(of(applied(
      destroyPlan("alpha", "planned", undefined, {
        refusals: ["an upgrade is open"],
        finalBackup: { action: "take", id: null, reason: "" },
        backups: [{
          file: "a",
          id: BACKUP,
          createdAt: "2026-12-17T22:00:00.000Z",
          action: "delete",
        }],
        waiting: ["old-8"],
        notRevoked: ["build-0"],
        networkPaths: { action: "remove", from: ["build-0"] },
      }),
    )))!;
    expect(p).toMatchObject({
      refusals: ["an upgrade is open"],
      finalBackup: { action: "take" },
      backups: [{ id: BACKUP, action: "delete" }],
      waiting: ["old-8"],
      notRevoked: ["build-0"],
      networkPaths: ["build-0"],
    });
  });

  test("a plan's run belongs to its cluster", () => {
    const models = applied(
      review("scale", "alpha", scaleBody, { runId: id(8) }),
    );
    expect(clusterOfRun(models, id(8))).toBe("alpha");
  });
});
