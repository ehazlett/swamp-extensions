// The Aster workflows: quoted package names (an unquoted `@` value makes
// swamp drop the workflow), no placement on any step (runModel and the vault
// exist only on the orchestrator), and the apply's copy of the cluster's
// apply steps held to @ehazlett/swamp/cluster-apply.
import assert from "node:assert/strict";
import { parse } from "jsr:@std/yaml@1.0.10";

const dir = new URL("../../workflows/aster/", import.meta.url);
const clusterApply = new URL(
  "../swamp/cluster/workflows/cluster-apply.yaml",
  import.meta.url,
);
const clusterDestroy = new URL(
  "../swamp/cluster/workflows/cluster-destroy.yaml",
  import.meta.url,
);
const NAMES = [
  "aster-setup",
  "aster-cluster-plan",
  "aster-cluster-apply",
  "aster-cluster-refresh",
  "aster-cluster-create",
  "aster-cluster-destroy-plan",
  "aster-cluster-destroy",
  "aster-environment-create",
  "aster-environment-plan",
  "aster-environment-apply",
];

type Step = Record<string, unknown> & { name: string };
type Workflow = {
  id: string;
  name: string;
  inputs: { properties: Record<string, unknown> };
  jobs: { name: string; dependsOn?: unknown; steps: Step[] }[];
};
const load = async (url: URL) =>
  parse(await Deno.readTextFile(url)) as Workflow;
const text = (name: string) => Deno.readTextFile(new URL(name + ".yaml", dir));

Deno.test("aster workflows: quoted names, unique ids, every file listed", async () => {
  const files = [...Deno.readDirSync(dir)].map((e) => e.name).toSorted();
  assert.deepEqual(files, NAMES.map((n) => n + ".yaml").toSorted());
  const manifest = await Deno.readTextFile(
    new URL("./manifest.yaml", import.meta.url),
  );
  const ids = new Set<string>();
  for (const name of NAMES) {
    assert.match(
      await text(name),
      new RegExp(`^name: "@ehazlett/aster/${name}"$`, "m"),
    );
    const w = await load(new URL(name + ".yaml", dir));
    assert.equal(w.name, "@ehazlett/aster/" + name);
    ids.add(w.id);
    assert(manifest.includes("  - aster/" + name + ".yaml"), name);
  }
  assert.equal(ids.size, NAMES.length);
});

Deno.test("aster workflows: no step takes a placement", async () => {
  for (const name of NAMES) {
    const w = await load(new URL(name + ".yaml", dir));
    for (const job of w.jobs) {
      for (const step of job.steps) {
        for (const key of ["target", "placement", "labels", "worker"]) {
          assert(!(key in step), name + ": " + step.name + " has " + key);
        }
      }
    }
  }
});

Deno.test("aster-cluster-apply: the cluster's apply steps, as they are", async () => {
  const theirs = (await load(clusterApply)).jobs[0].steps;
  const ours = (await load(new URL("aster-cluster-apply.yaml", dir))).jobs[0]
    .steps;
  const names = ours.map((s) => s.name);
  // stage, revise, the cluster's steps but their verdict (with certify
  // before bootstrap), record, verdict.
  assert.deepEqual(names, [
    "stage",
    "revise",
    ...theirs.map((s) => s.name).filter((n) => n !== "verdict")
      .flatMap((n) => n === "bootstrap" ? ["certify", n] : [n]),
    "record",
    "verdict",
  ]);
  const certify = ours.find((s) => s.name === "certify")!;
  const ensure = theirs.find((s) => s.name === "ensure")!;
  assert.deepEqual(certify.dependsOn, [{
    step: "ensure",
    condition: { type: "always" },
  }]);
  // It runs when bootstrap would, on aster-revisions, which every Aster
  // workflow makes: a Hub without the cluster template still applies.
  const bootstrap = theirs.find((s) => s.name === "bootstrap")!;
  assert.equal(certify.guard, bootstrap.guard);
  assert.deepEqual(certify.task, {
    type: "behavior",
    behaviorType: "@ehazlett/aster/revisions",
    behaviorName: "aster-revisions",
    methodName: "certify",
    inputs: { cluster: "${{ inputs.cluster }}" },
  });
  assert(ensure);
  for (const step of theirs.filter((s) => s.name !== "verdict")) {
    const copy = ours.find((s) => s.name === step.name)!;
    if (step.name === "bootstrap") {
      // After certify, which runs after ensure.
      const { dependsOn, ...rest } = copy;
      const { dependsOn: _, ...original } = step;
      assert.deepEqual(rest, original);
      assert.deepEqual(dependsOn, [{
        step: "certify",
        condition: { type: "always" },
      }]);
    } else if (step.name === "validate") {
      // Ours runs only once the revision is staged on the cluster.
      const { dependsOn, guard, ...rest } = copy;
      assert.deepEqual(rest, step);
      assert.deepEqual(dependsOn, [{
        step: "revise",
        condition: { type: "always" },
      }]);
      assert.match(String(guard), /steps\.revise\.outputs\.status == "staged"/);
    } else assert.deepEqual(copy, step);
  }
  // The inputs the cluster's steps read are ours too.
  const inputs = (await load(new URL("aster-cluster-apply.yaml", dir))).inputs
    .properties;
  const theirInputs = (await load(clusterApply)).inputs.properties;
  for (const key of ["type", "default", "pattern"] as const) {
    assert.deepEqual(
      (inputs.fingerprint as Record<string, unknown>)[key],
      (theirInputs.fingerprint as Record<string, unknown>)[key],
    );
  }
  assert("cluster" in inputs && "revision" in inputs);
});

Deno.test("aster workflows: what each step records, and on which behavior", async () => {
  for (const name of ["aster-cluster-plan", "aster-cluster-apply"]) {
    const steps = (await load(new URL(name + ".yaml", dir))).jobs[0].steps;
    const task = (n: string) =>
      steps.find((s) => s.name === n)!.task as Record<string, unknown>;
    assert.equal(task("stage").behaviorName, "aster-revisions");
    assert.equal(task("stage").behaviorType, "@ehazlett/aster/revisions");
    assert.equal(task("revise").methodName, "revise");
    assert.equal(task("revise").behavior, "${{ inputs.cluster }}");
    assert.equal(
      task("record").methodName,
      name.endsWith("plan") ? "recordPlan" : "recordApply",
    );
    // A run record is made only by the apply's stage.
    assert.equal(
      (task("stage").inputs as { run: string }).run,
      name.endsWith("plan") ? "" : "${{ run.id }}",
    );
  }
  // Refresh: the cluster's inspect, then observe; nothing else.
  const refresh = (await load(new URL("aster-cluster-refresh.yaml", dir)))
    .jobs[0].steps;
  assert.deepEqual(
    refresh.map((s) => (s.task as { methodName: string }).methodName),
    ["inspect", "observe"],
  );
});

Deno.test("aster-cluster-create: propose, the template's create, then the plan's steps", async () => {
  const plan = (await load(new URL("aster-cluster-plan.yaml", dir))).jobs[0]
    .steps;
  const ours = (await load(new URL("aster-cluster-create.yaml", dir))).jobs[0]
    .steps;
  assert.deepEqual(ours.map((s) => s.name), [
    "propose",
    "create",
    ...plan.map((s) => s.name),
  ]);
  const task = (n: string) =>
    ours.find((s) => s.name === n)!.task as Record<string, unknown>;
  assert.equal(task("propose").behaviorName, "aster-revisions");
  assert.equal(task("propose").methodName, "propose");
  assert.equal(task("create").behavior, "aster-cluster-template");
  assert.equal(task("create").methodName, "create");
  for (const step of plan) {
    const copy = ours.find((s) => s.name === step.name)!;
    if (step.name === "stage") {
      // After the cluster exists, on whichever revision is authoritative.
      const { dependsOn, task: t, ...rest } = copy;
      const { task: theirTask, ...original } = step;
      assert.deepEqual(rest, original);
      assert.deepEqual(dependsOn, [{
        step: "create",
        condition: { type: "succeeded" },
      }]);
      const { inputs, ...taskRest } = t as Record<string, unknown>;
      const { inputs: theirInputs, ...theirRest } = theirTask as Record<
        string,
        unknown
      >;
      assert.deepEqual(taskRest, theirRest);
      assert.deepEqual(inputs, {
        ...(theirInputs as Record<string, unknown>),
        revision: 0,
      });
    } else if (step.name === "record") {
      // An environment plans through aster-cluster-plan, never through this.
      const theirTask = step.task as { inputs: Record<string, unknown> };
      const { environmentRun, ...inputs } = theirTask.inputs;
      assert.equal(environmentRun, "${{ inputs.environmentRun }}");
      assert.deepEqual(copy, { ...step, task: { ...theirTask, inputs } });
    } else assert.deepEqual(copy, step);
  }
});

Deno.test("aster-cluster-destroy: retire, the cluster's destroy steps, record", async () => {
  // Aster has no `backup` step yet: the cluster's next step takes the final
  // backup when that one did not run. Nor has it the slots past the eighth:
  // a destroy with more workers ends as pending.
  const theirs = (await load(clusterDestroy)).jobs[0].steps
    .filter((s) => s.name !== "backup");
  const ours = (await load(new URL("aster-cluster-destroy.yaml", dir)))
    .jobs[0].steps;
  assert.deepEqual(ours.map((s) => s.name), [
    "retire",
    ...theirs.map((s) => s.name).filter((n) => n !== "verdict"),
    "record",
    "verdict",
  ]);
  for (const step of theirs.filter((s) => s.name !== "verdict")) {
    const copy = ours.find((s) => s.name === step.name)!;
    if (step.name === "destroy") {
      // Only once retire recorded the decision from the reviewed plan.
      const { dependsOn, ...rest } = copy;
      assert.deepEqual(rest, step);
      assert.deepEqual(dependsOn, [{
        step: "retire",
        condition: { type: "succeeded" },
      }]);
    } else if (step.name.startsWith("worker-")) {
      const { dependsOn, forEach, ...rest } = copy;
      const { dependsOn: _, forEach: slots, ...theirRest } = step;
      assert.deepEqual(rest, theirRest);
      assert.deepEqual(dependsOn, [{
        step: "destroy",
        condition: { type: "succeeded" },
      }]);
      assert.deepEqual(forEach, {
        ...slots as Record<string, unknown>,
        in: "${{ [0, 1, 2, 3, 4, 5, 6, 7] }}",
      });
    } else assert.deepEqual(copy, step);
  }
  const task = (n: string) =>
    ours.find((s) => s.name === n)!.task as Record<string, unknown>;
  assert.equal(task("retire").methodName, "retire");
  assert.equal(task("record").methodName, "recordDestroy");
  // The plan is its own workflow, and it only reads and records.
  const plan = (await load(new URL("aster-cluster-destroy-plan.yaml", dir)))
    .jobs[0].steps;
  assert.deepEqual(
    plan.map((s) => (s.task as { methodName: string }).methodName),
    ["destroyPlan", "recordDestroyPlan"],
  );
});

Deno.test("aster-environment-*: select, one nested run per cluster, settle, verdict", async () => {
  for (const kind of ["plan", "apply"] as const) {
    const w = await load(new URL(`aster-environment-${kind}.yaml`, dir));
    // The fan-out is a job of its own: forEach.in resolves when a job starts.
    assert.deepEqual(w.jobs.map((j) => j.name), ["select", kind, "settle"]);
    const [select, fan, settle] = w.jobs;
    assert.deepEqual(fan.dependsOn, [{
      job: "select",
      condition: { type: "succeeded" },
    }]);
    // Settle runs however the clusters ended, but not without a selection.
    assert.deepEqual(settle.dependsOn, [
      { job: "select", condition: { type: "succeeded" } },
      { job: kind, condition: { type: "always" } },
    ]);
    const method = (s: Step) =>
      s.task as { methodName: string; inputs: Record<string, unknown> };
    assert.equal(method(select.steps[0]).methodName, "selectEnvironment");
    assert.equal(method(select.steps[0]).inputs.kind, kind);
    assert.equal(method(settle.steps[0]).methodName, "settleEnvironment");
    assert.equal(method(settle.steps[0]).inputs.kind, kind);
    for (const s of [select.steps[0], settle.steps[0]]) {
      assert.equal(method(s).inputs.run, "${{ run.id }}");
    }
    assert.equal(fan.steps.length, 1);
    const step = fan.steps[0];
    // A literal: swamp takes no expression here. The person's decision: 3.
    assert.equal(step.concurrency, 3);
    assert.equal(step.allowFailure, true);
    const task = step.task as {
      type: string;
      workflowIdOrName: string;
      inputs: Record<string, unknown>;
    };
    assert.equal(task.type, "workflow");
    assert.equal(
      task.workflowIdOrName,
      "@ehazlett/aster/aster-cluster-" + kind,
    );
    // A nested run has its own run.id: the link is this input, evaluated here.
    assert.equal(task.inputs.environmentRun, "${{ run.id }}");
    assert.equal(task.inputs.revision, "${{ self.item.revision }}");
    // Everything handed over is an input of the cluster's workflow.
    const child = (await load(new URL(`aster-cluster-${kind}.yaml`, dir)))
      .inputs.properties;
    for (const key of Object.keys(task.inputs)) assert(key in child, key);
    const verdict = settle.steps[1].task as { type: string; expr: string };
    assert.equal(verdict.type, "assert");
    assert.equal(
      verdict.expr,
      `steps.settle.outputs.status == "${
        kind === "plan" ? "planned" : "verified"
      }"`,
    );
  }
});

Deno.test("aster-environment-create: propose, the template's create, then the plan's jobs", async () => {
  const plan = (await load(new URL("aster-environment-plan.yaml", dir))).jobs;
  const [create, select, ...rest] =
    (await load(new URL("aster-environment-create.yaml", dir))).jobs;
  assert.deepEqual(
    create.steps.map((s) => (s.task as { methodName: string }).methodName),
    ["proposeEnvironment", "createEnvironment"],
  );
  assert.deepEqual(rest, plan.slice(1));
  // Its select also takes the clusters the template refused.
  assert.deepEqual(select.dependsOn, [{
    job: "create",
    condition: { type: "succeeded" },
  }]);
  const task = select.steps[0].task as { inputs: Record<string, unknown> };
  const { refused, ...inputs } = task.inputs;
  assert.equal(refused, "${{ steps.create.outputs.refused }}");
  assert.deepEqual(
    { ...select.steps[0], task: { ...task, inputs } },
    plan[0].steps[0],
  );
});
