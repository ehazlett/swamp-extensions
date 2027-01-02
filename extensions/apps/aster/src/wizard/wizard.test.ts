// The wizard and the destroy confirm against the mock host: the grant
// app.yaml asks for, serve's streams as it sends them. The behaviors' own
// rules are theirs: these tests check that a refusal comes back as written.
import { describe, expect, test } from "bun:test";
import {
  IDLE_RUN,
  type MockStreamEvent,
  type RunState,
} from "@swamp-club/app-sdk";
import { clusterModels } from "../clusters/clusters.ts";
import {
  authoritative,
  client,
  destroyPlan,
  failing,
  manifest,
  plan,
  planRecord,
  record,
  revision,
} from "../testing/fixtures.ts";
import {
  applyInputs,
  blankForm,
  classesFor,
  confirmed,
  destroyInputs,
  destroyPreviewOf,
  optionsOf,
  parseLabels,
  previewOf,
  PROPOSE,
  PURGE_MOST,
  purgeInputs,
  purgeLeft,
  purgeProgress,
  runWorkflow,
  specOf,
  startRun,
  submit,
  type WizardForm,
  WORKFLOWS,
} from "./wizard.ts";

const RUN = "4d3c2b1a-0000-4000-8000-00000000a001";
const APPLY_RUN = "4d3c2b1a-0000-4000-8000-00000000a002";

const step = (
  kind: string,
  stepId: string,
  over: Record<string, unknown> = {},
) => ({
  kind,
  jobId: "plan",
  stepId,
  ...over,
});
const completed = (status: string) => ({
  kind: "completed",
  run: { id: RUN, status },
});
/** A run serve plays: started, the steps, its end. */
function played(
  runId: string,
  workflowName: string,
  steps: MockStreamEvent[],
  status = "succeeded",
): MockStreamEvent[] {
  return [
    { kind: "started", runId, workflowName },
    ...steps,
    { ...completed(status), run: { id: runId, status } },
  ];
}

const form = (over: Partial<WizardForm> = {}): WizardForm => ({
  ...blankForm(),
  cluster: "beta",
  provider: "lab-vms",
  serve: { mode: "class", sizeClass: "small" },
  ...over,
});

describe("wizard: the form as the spec propose takes", () => {
  test("standalone with a size class, distributed with explicit sizes and labels", () => {
    expect(specOf(form())).toEqual({
      environment: "development",
      name: "beta",
      topology: "standalone",
      provider: "lab-vms",
      serve: { sizeClass: "small" },
    });
    expect(specOf(form({
      topology: "distributed",
      serve: { mode: "explicit", cpus: "2", memoryMb: "4096", diskGb: "40" },
      pools: [
        {
          name: "general",
          replicas: "2",
          size: { mode: "class", sizeClass: "small" },
          labels: "",
        },
        {
          name: "build",
          replicas: "1",
          size: {
            mode: "explicit",
            cpus: "4",
            memoryMb: "8192",
            diskGb: " 80 ",
          },
          labels: "role=build, arch = amd64\ngpu",
        },
      ],
    }))).toEqual({
      environment: "development",
      name: "beta",
      topology: "distributed",
      provider: "lab-vms",
      serve: { cpus: 2, memoryMb: 4096, diskGb: 40 },
      workerPools: [
        { name: "general", replicas: 2, sizeClass: "small", labels: {} },
        {
          name: "build",
          replicas: 1,
          cpus: 4,
          memoryMb: 8192,
          diskGb: 80,
          labels: { role: "build", arch: "amd64", gpu: "" },
        },
      ],
    });
  });

  test("what is not a number goes as typed, for the behavior to refuse", () => {
    const spec = specOf(form({
      serve: { mode: "explicit", cpus: "two", memoryMb: "", diskGb: "40" },
    }));
    expect(spec.serve).toEqual({ cpus: "two", memoryMb: "", diskGb: 40 });
    expect(parseLabels(" , ,")).toEqual({});
  });

  test("options: Aster's size classes and each provider's newest catalog", () => {
    const options = optionsOf([
      record({
        modelName: "aster-size-large",
        specName: "sizeClass",
        name: "sizeClass",
        content: { name: "large", cpus: 8, memoryMb: 16384, diskGb: 160 },
      }),
      record({
        modelName: "aster-size-small",
        specName: "sizeClass",
        name: "sizeClass",
        content: { name: "small", cpus: 2, memoryMb: 4096, diskGb: 40 },
      }),
      record({
        modelName: "racks",
        specName: "capabilities",
        name: "capabilities",
        content: {
          features: ["ensure", "public-address"],
          sizeClasses: [{ name: "box", cpus: 2, memoryMb: 4096, diskGb: 40 }],
          limits: { cpus: 2, memoryMb: 4096, diskGb: 40 },
        },
      }),
      record({
        modelName: "lab-vms",
        specName: "capabilities",
        name: "capabilities",
        createdAt: "2026-12-17T00:00:00.000Z",
        content: {
          sizeClasses: [],
          limits: { cpus: 1, memoryMb: 1, diskGb: 1 },
        },
      }),
      record({
        modelName: "lab-vms",
        specName: "capabilities",
        name: "capabilities",
        version: 2,
        createdAt: "2026-12-18T00:00:00.000Z",
        content: {
          sizeClasses: [],
          limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
        },
      }),
      // a sizeClass record not of Aster's size classes is not offered
      record({
        modelName: "other",
        specName: "sizeClass",
        name: "sizeClass",
        content: { name: "x", cpus: 1, memoryMb: 1, diskGb: 1 },
      }),
    ]);
    expect(options.sizeClasses.map((c) => c.name)).toEqual(["small", "large"]);
    expect(options.providers).toEqual([
      {
        name: "lab-vms",
        sizeClasses: [],
        limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
        publicAddress: false,
      },
      {
        name: "racks",
        sizeClasses: [{ name: "box", cpus: 2, memoryMb: 4096, diskGb: 40 }],
        limits: { cpus: 2, memoryMb: 4096, diskGb: 40 },
        publicAddress: true,
      },
    ]);
    // hosts that exist offer their own classes; a provider that makes machines, Aster's
    expect(classesFor(options, "racks").map((c) => c.name)).toEqual(["box"]);
    expect(classesFor(options, "lab-vms").map((c) => c.name)).toEqual([
      "small",
      "large",
    ]);
  });
});

test("an apply asks for an address only when the switch is on", () => {
  const p = { cluster: "ci", revision: 1, fingerprint: "f" } as Parameters<
    typeof applyInputs
  >[0];
  const plain = { cluster: "ci", revision: 1, fingerprint: "f" };
  const access = { on: true, admins: "@alice, bob alice", collectives: "" };
  expect(applyInputs(p)).toEqual(plain);
  expect(applyInputs(p, { ...access, on: false })).toEqual(plain);
  expect(applyInputs(p, access)).toEqual({
    ...plain,
    admins: ["alice", "bob"],
    collectives: [],
  });
});

describe("wizard: create, plan preview, apply, through the mock host", () => {
  test("a new cluster: aster-cluster-create, the preview, then apply hands over to its run", async () => {
    const started: { workflowIdOrName: string; inputs: unknown }[] = [];
    const c = await client({
      streams: {
        "workflow.run": (payload: unknown) => {
          const p = payload as { workflowIdOrName: string; inputs: unknown };
          started.push(p);
          return p.workflowIdOrName === WORKFLOWS.create
            ? played(RUN, WORKFLOWS.create, [
              step("step_started", "propose"),
              step("step_completed", "propose"),
              step("step_started", "create"),
              step("step_completed", "create"),
              step("step_started", "record"),
              step("step_completed", "record"),
            ])
            : (async function* () {
              yield {
                kind: "started",
                runId: APPLY_RUN,
                workflowName: WORKFLOWS.apply,
              };
              // the apply goes on; the wizard stops following at started
              await new Promise(() => {});
            })();
        },
      },
    });
    const seen: string[] = [];
    const result = await submit(c, new Map(), form(), (s) => {
      for (const k of Object.keys(s.steps)) if (!seen.includes(k)) seen.push(k);
    });
    expect(result.kind).toBe("create");
    expect(result.run?.error).toBeNull();
    expect(result.run?.state.runId).toBe(RUN);
    expect(seen).toEqual(["plan/propose", "plan/create", "plan/record"]);
    expect(started[0]).toEqual({
      workflowIdOrName: WORKFLOWS.create,
      inputs: { cluster: "beta", spec: specOf(form()) },
    });

    // the preview is the plan record of that run, as aster-revisions wrote it
    const models = clusterModels([], [
      revision("beta", 1, "standalone"),
      authoritative("beta", 1),
      // another run's plan, of another revision, is not this preview
      planRecord("beta", 2, "4d3c2b1a-0000-4000-8000-00000000ffff", "refused"),
      planRecord("beta", 1, RUN),
    ]);
    const preview = previewOf(models.get("beta"), RUN)!;
    expect(preview).toEqual({
      cluster: "beta",
      revision: 1,
      status: "planned",
      reason: "",
      fingerprint: "f".repeat(64),
      serve: { cpus: 2, memoryMb: 4096, diskGb: 40, action: "create" },
      workers: [],
    });

    // a worker's size is shown, and is null in a plan made without one
    const pooled = planRecord("beta", 1, RUN, "planned", [
      { pool: "build", ordinal: 0 },
    ]);
    const workersOf = (r: typeof pooled) =>
      previewOf(
        clusterModels([], [
          revision("beta", 1, "standalone"),
          authoritative("beta", 1),
          r,
        ]).get("beta"),
        RUN,
      )!.workers;
    const worker = { name: "build-0", pool: "build", action: "create" };
    expect(workersOf(pooled)).toEqual([
      { ...worker, size: { cpus: 2, memoryMb: 2048, diskGb: 20 } },
    ]);
    const older = JSON.parse(
      JSON.stringify(pooled).replaceAll(/,\\?"size\\?":\{[^}]*\}/g, ""),
    );
    expect(workersOf(older)).toEqual([{ ...worker, size: null }]);

    // apply names the previewed revision and fingerprint, and returns the run to follow
    const apply = await startRun(c, WORKFLOWS.apply, applyInputs(preview));
    expect(apply).toEqual({ runId: APPLY_RUN });
    expect(started[1]).toEqual({
      workflowIdOrName: WORKFLOWS.apply,
      inputs: { cluster: "beta", revision: 1, fingerprint: "f".repeat(64) },
    });
  });

  test("an existing cluster: propose (the one method), then aster-cluster-plan on its revision", async () => {
    const calls: unknown[] = [];
    const c = await client({
      streams: {
        "model.method.run": (payload: unknown) => {
          calls.push(payload);
          return [{
            kind: "completed",
            run: {
              modelId: "m-revisions",
              modelName: "aster-revisions",
              modelType: PROPOSE.type,
              methodName: "propose",
              status: "succeeded",
              outputId: "o1",
              dataArtifacts: [
                {
                  id: "d1",
                  name: "revision-alpha-2",
                  path: "",
                  attributes: { revision: 2 },
                },
              ],
            },
          }];
        },
        "workflow.run": (payload: unknown) => {
          calls.push(payload);
          return played(RUN, WORKFLOWS.plan, [
            step("step_completed", "record"),
          ]);
        },
      },
    });
    const models = clusterModels([plan("alpha")], [
      revision("alpha", 1, "standalone"),
      authoritative("alpha", 1),
    ]);
    const result = await submit(c, models, form({ cluster: "alpha" }));
    expect(result).toMatchObject({ kind: "revise", error: null });
    expect(calls).toEqual([
      {
        modelIdOrName: "aster-revisions",
        methodName: "propose",
        inputs: { cluster: "alpha", spec: specOf(form({ cluster: "alpha" })) },
        literalInputs: true,
        expectedType: "@ehazlett/aster/revisions",
      },
      {
        workflowIdOrName: WORKFLOWS.plan,
        inputs: { cluster: "alpha", revision: 2 },
      },
    ]);
  });

  test("bad input comes back from the behavior as it wrote it", async () => {
    const refusal =
      "spec.workerPools[0].replicas Invalid input: expected int, received string";
    const c = await client({
      streams: {
        "workflow.run": () =>
          played(RUN, WORKFLOWS.create, [
            step("step_started", "propose"),
            step("step_failed", "propose", { error: refusal }),
          ], "failed"),
        "model.method.run": failing(
          "spec.serve gives both a size class and sizes",
        ),
      },
    });
    const created = await submit(
      c,
      new Map(),
      form({ topology: "distributed" }),
    );
    expect(created.kind === "create" && created.run.error).toBe(refusal);
    const models = clusterModels([plan("alpha")], [
      revision("alpha", 1, "standalone"),
      authoritative("alpha", 1),
    ]);
    const revised = await submit(c, models, form({ cluster: "alpha" }));
    expect(revised).toEqual({
      kind: "revise",
      run: null,
      error: "spec.serve gives both a size class and sizes",
    });
    // known only from its revisions: create again, not propose
    const again = await submit(
      c,
      clusterModels([], [revision("alpha", 1, "standalone")]),
      form({ cluster: "alpha", topology: "distributed" }),
    );
    expect(again.kind).toBe("create");
    // a plan the cluster refused: the preview says so, with its reason, and has no fingerprint
    const preview = previewOf(
      clusterModels([], [
        planRecord("alpha", 2, RUN, "refused", [], "cluster: no such provider"),
      ]).get("alpha"),
      RUN,
    );
    expect(preview).toMatchObject({
      status: "refused",
      reason: "cluster: no such provider",
      fingerprint: null,
    });
  });

  test("a refused grant: serve's refusal of the viewer, and the app's own grant", async () => {
    const denied = "no 'run' on workflow @ehazlett/aster/aster-cluster-apply";
    const c = await client({ streams: { "workflow.run": failing(denied) } });
    expect(await startRun(c, WORKFLOWS.apply, { cluster: "alpha" })).toEqual({
      error: denied,
    });
    const run = await runWorkflow(c, WORKFLOWS.plan, { cluster: "alpha" });
    expect(run.error).toBe(denied);
    // an operator who approved only the view workflows: apply is the app's refusal
    const viewOnly = await client({
      grant: {
        run: [WORKFLOWS.plan, WORKFLOWS.refresh, WORKFLOWS.destroyPlan],
        methods: [],
      },
    });
    const refused = await startRun(viewOnly, WORKFLOWS.apply, {
      cluster: "alpha",
    });
    expect(refused).toEqual({
      error: `This app may not start the workflow ${WORKFLOWS.apply}.`,
    });
    const revised = await submit(
      viewOnly,
      clusterModels([plan("alpha")], [revision("alpha", 1, "standalone")]),
      form({ cluster: "alpha" }),
    );
    expect(revised.kind === "revise" && revised.error).toBe(
      "This app may not run methods of aster-revisions.",
    );
  });

  test("refresh: the one view workflow on cluster details, its refusal as written", async () => {
    const started: unknown[] = [];
    const c = await client({
      streams: {
        "workflow.run": (payload: unknown) => {
          started.push(payload);
          return played(RUN, WORKFLOWS.refresh, [
            step("step_failed", "inspect", { error: "provider: unreachable" }),
          ], "failed");
        },
      },
    });
    const run = await runWorkflow(c, WORKFLOWS.refresh, { cluster: "alpha" });
    expect(run.error).toBe("provider: unreachable");
    expect(started).toEqual([{
      workflowIdOrName: WORKFLOWS.refresh,
      inputs: { cluster: "alpha" },
    }]);
  });

  test("the grant: exactly the workflows and the method the wizard and destroy use", () => {
    expect([...manifest.run ?? []].sort()).toEqual(
      Object.values(WORKFLOWS).sort(),
    );
    expect(manifest.methods).toContainEqual({
      behavior: PROPOSE.behavior,
      type: PROPOSE.type,
      methods: [PROPOSE.method],
    });
  });
});

describe("destroy: plan, confirm by name, destroy that plan", () => {
  test("the confirm opens only for the cluster's name, and destroys the reviewed fingerprint", async () => {
    const models = clusterModels([], [
      revision("alpha", 1, "distributed", [{ name: "general", replicas: 1 }]),
      authoritative("alpha", 1),
      destroyPlan("alpha"),
    ]);
    const preview = destroyPreviewOf(models.get("alpha"))!;
    expect(preview).toEqual({
      cluster: "alpha",
      runId: null,
      status: "planned",
      fingerprint: "d".repeat(64),
      plannedAt: "2026-12-18T00:40:00.000Z",
      machines: [
        {
          name: "alpha-serve-0",
          role: "serve",
          action: "delete",
          worker: null,
          pool: "serve",
        },
        {
          name: "alpha-general-0",
          role: "worker",
          action: "delete",
          worker: "general-0",
          pool: "general",
        },
      ],
      member: "remove 0b6f1c1e-5a1b-4f7e-9d1a-2f0e7f6c9a11",
      kept: ["state directory", "persistent data"],
      refusals: [],
      finalBackup: null,
      backups: [],
      waiting: [],
      notRevoked: [],
      networkPaths: [],
      publicAddress: null,
      joinReservations: 0,
    });
    expect(confirmed({ ...preview, refusals: ["a scale is open"] }, "alpha"))
      .toBe(false);
    expect(confirmed(preview, "")).toBe(false);
    expect(confirmed(preview, "alph")).toBe(false);
    expect(confirmed(preview, "Alpha")).toBe(false);
    expect(confirmed(preview, " alpha ")).toBe(true);
    // nothing left to remove: it is still confirmed, to go off the map
    const nothing = destroyPreviewOf(
      clusterModels([], [destroyPlan("alpha", "nothing")]).get("alpha"),
    )!;
    expect(confirmed(nothing, "")).toBe(false);
    expect(confirmed(nothing, "alpha")).toBe(true);

    const started: unknown[] = [];
    const DESTROY_RUN = "4d3c2b1a-0000-4000-8000-00000000a003";
    const c = await client({
      streams: {
        "workflow.run": (payload: unknown) => {
          started.push(payload);
          const name =
            (payload as { workflowIdOrName: string }).workflowIdOrName;
          return name === WORKFLOWS.destroyPlan
            ? played(RUN, name, [step("step_completed", "record")])
            : [{ kind: "started", runId: DESTROY_RUN, workflowName: name }];
        },
      },
    });
    expect(
      (await runWorkflow(c, WORKFLOWS.destroyPlan, { cluster: "alpha" })).error,
    ).toBeNull();
    expect(await startRun(c, WORKFLOWS.destroy, destroyInputs(preview)))
      .toEqual({
        runId: DESTROY_RUN,
      });
    expect(started).toEqual([
      { workflowIdOrName: WORKFLOWS.destroyPlan, inputs: { cluster: "alpha" } },
      {
        workflowIdOrName: WORKFLOWS.destroy,
        inputs: { cluster: "alpha", fingerprint: "d".repeat(64) },
      },
    ]);
  });

  test("a stale plan: the destroy's refusal comes back as written", async () => {
    const c = await client({
      streams: {
        "workflow.run": () =>
          played(RUN, WORKFLOWS.destroy, [
            step("step_failed", "retire", {
              error:
                "the fingerprint is not cluster alpha's newest destroy plan",
            }),
          ], "failed"),
      },
    });
    const run = await runWorkflow(c, WORKFLOWS.destroy, {
      cluster: "alpha",
      fingerprint: "0".repeat(64),
    });
    expect(run.error).toBe(
      "the fingerprint is not cluster alpha's newest destroy plan",
    );
  });

  test("a destroy run is a destroy in the operations list", () => {
    const models = clusterModels([], [
      record({
        modelName: "aster-revisions",
        modelType: "@ehazlett/aster/revisions",
        specName: "run",
        name: `run-alpha-${RUN}`,
        content: {
          cluster: "alpha",
          revision: 2,
          runId: RUN,
          kind: "destroy",
          status: "verified",
          phase: "finish",
          reason: "",
          startedAt: "2026-12-18T00:50:00.000Z",
          finishedAt: "2026-12-18T00:55:00.000Z",
        },
      }),
    ]);
    expect(models.get("alpha")!.runs[0]).toMatchObject({
      runId: RUN,
      kind: "destroy",
    });
  });
});

test("a purge names each cluster once, no more than one takes, and says why some stay", async () => {
  expect(purgeInputs(["ci", "old", "ci"], false)).toEqual({
    clusters: ["ci", "old"],
    backups: false,
  });
  const many = Array.from({ length: 120 }, (_, i) => `c${i}`);
  expect(purgeInputs(many, true).clusters).toHaveLength(PURGE_MOST);
  const why = "not deleted: old (it has 1 kept backup)";
  const c = await client({ streams: { "workflow.run": failing(why) } });
  const run = await runWorkflow(
    c,
    WORKFLOWS.purge,
    purgeInputs(["old"], false),
  );
  expect(run.error).toBe(why);
});

test("a purge's bar goes through the clusters twice, and says which one is next", () => {
  const state = (steps: [string, string, string[]][]) =>
    ({
      ...IDLE_RUN,
      steps: Object.fromEntries(
        steps.map(([stepId, status, output]) => [stepId, {
          key: stepId,
          jobId: "main",
          stepId,
          status,
          output,
        }]),
      ),
    }) as RunState;
  const line = (what: string, n: number) =>
    `Deleting the ${what} of c${n}, ${n} of 4`;
  expect(purgeProgress(null, 4)).toEqual({ value: 0, says: "Starting" });
  const clearing: [string, string, string[]] = [
    "clear",
    "running",
    [line("keys and files", 1), line("keys and files", 3), "something else"],
  ];
  expect(purgeProgress(state([clearing]), 4)).toEqual({
    value: 0.25,
    says: "Deleting the keys and files of c3, 3 of 4",
  });
  const cleared: typeof clearing = ["clear", "succeeded", clearing[2]];
  expect(purgeProgress(state([cleared]), 4)).toEqual({
    value: 0.5,
    says: "Deleting the records",
  });
  expect(
    purgeProgress(
      state([cleared, ["forget", "running", [line("records", 2)]]]),
      4,
    ),
  ).toEqual({ value: 0.625, says: "Deleting the records of c2, 2 of 4" });
});

test("after a purge that failed only the clusters it left are asked for again", () => {
  const asked = ["ci", "ci-two", "old"];
  expect(purgeLeft(asked, "not deleted: ci-two (why); old (why)")).toEqual([
    "ci-two",
    "old",
  ]);
  expect(purgeLeft(asked, "the Hub does not answer")).toEqual(asked);
});

test("schedules and activity are in the spec only when they are on", () => {
  const off = specOf(blankForm());
  expect("schedules" in off || "activity" in off).toBe(false);
  expect(specOf({ ...blankForm(), schedules: true, activity: true }))
    .toMatchObject({ schedules: true, activity: true });
});
