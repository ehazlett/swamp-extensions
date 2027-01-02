// The Aster workflows: quoted package names (an unquoted `@` value makes
// swamp drop the workflow), no placement on any step (runModel and the vault
// exist only on the orchestrator), and the apply's copy of the cluster's
// apply steps held to @ehazlett/swamp/cluster-apply.
import assert from "node:assert/strict";
import { parse } from "jsr:@std/yaml@1.0.10";
import { Environment } from "npm:@marcbachmann/cel-js@7.6.1";
import { generated } from "./gen_workflows.ts";
import { begun } from "./lifecycle.ts";

const dir = new URL("../../workflows/aster/", import.meta.url);
const clusterApply = new URL(
  "../swamp/cluster/workflows/cluster-apply.yaml",
  import.meta.url,
);
const clusters = (name: string) =>
  new URL(`../swamp/cluster/workflows/cluster-${name}.yaml`, import.meta.url);
const NAMES = [
  "aster-setup",
  "aster-cluster-plan",
  "aster-cluster-apply",
  "aster-cluster-refresh",
  "aster-cluster-create",
  "aster-cluster-scale-plan",
  "aster-cluster-scale",
  "aster-cluster-repair",
  "aster-cluster-backup",
  "aster-cluster-restore",
  "aster-cluster-upgrade-plan",
  "aster-cluster-upgrade",
  "aster-cluster-rotate-plan",
  "aster-cluster-rotate",
  "aster-cluster-public",
  "aster-cluster-private",
  "aster-fleet-refresh",
  "aster-cluster-destroy-plan",
  "aster-cluster-destroy",
  "aster-cluster-purge",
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
    "public",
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
  // Refresh: the cluster's inspect, its drift report's steps as they are, its
  // backups, then observe; nothing else.
  const refresh = (await load(new URL("aster-cluster-refresh.yaml", dir)))
    .jobs[0].steps;
  assert.deepEqual(
    refresh.map((s) => (s.task as { methodName: string }).methodName),
    [
      "inspect",
      "driftLook",
      "driftLook",
      "driftReport",
      "listBackups",
      "observe",
    ],
  );
  const theirs = (await load(clusters("inspect"))).jobs[0].steps
    .filter((s) => s.name !== "verdict");
  for (const step of theirs) {
    const copy = refresh.find((s) => s.name === step.name)!;
    if (step.name === "look") {
      const { dependsOn, ...rest } = copy;
      assert.deepEqual(rest, step);
      assert.deepEqual(dependsOn, [{
        step: "inspect",
        condition: { type: "always" },
      }]);
    } else assert.deepEqual(copy, step);
  }
});

Deno.test("aster-cluster-create: propose, the template's create, then the plan's steps", async () => {
  const plan = (await load(new URL("aster-cluster-plan.yaml", dir))).jobs[0]
    .steps;
  const ours = (await load(new URL("aster-cluster-create.yaml", dir))).jobs[0]
    .steps;
  assert.deepEqual(ours.map((s) => s.name), [
    "names",
    "propose",
    "create",
    ...plan.map((s) => s.name),
  ]);
  const task = (n: string) =>
    ours.find((s) => s.name === n)!.task as Record<string, unknown>;
  // Nothing is recorded for a name that another behavior has.
  assert.equal(task("names").behavior, "aster-cluster-template");
  assert.equal(task("names").methodName, "checkNames");
  assert.deepEqual(ours.find((s) => s.name === "propose")!.dependsOn, [{
    step: "names",
    condition: { type: "succeeded" },
  }]);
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

Deno.test("the generated workflows are what gen_workflows.ts writes", async () => {
  for (const [file, wanted] of await generated()) {
    assert.equal(
      await Deno.readTextFile(new URL(file, dir)),
      wanted,
      file +
        ": run deno run --allow-read --allow-write extensions/models/aster/gen_workflows.ts",
    );
  }
});

Deno.test("aster-cluster-<operation>: Aster's first steps, the cluster's as they are, the record", async () => {
  for (const name of ["scale", ...begun, "destroy"]) {
    const theirs = await load(clusters(name));
    const w = await load(new URL(`aster-cluster-${name}.yaml`, dir));
    const ours = w.jobs[0].steps;
    const first = name === "destroy"
      ? ["retire"]
      : name === "scale"
      ? ["stage", "revise"]
      : ["begin"];
    const copied = theirs.jobs[0].steps.filter((s) => s.name !== "verdict");
    assert.deepEqual(ours.map((s) => s.name), [
      ...first,
      ...copied.map((s) => s.name),
      "record",
      "verdict",
      // What is left of a cluster that is all gone goes too.
      ...name === "destroy" ? ["clear", "forget"] : [],
    ], name);
    for (const [i, step] of copied.entries()) {
      const copy = ours.find((s) => s.name === step.name)!;
      if (i > 0) {
        assert.deepEqual(copy, step, name);
        continue;
      }
      // The first one runs only once Aster recorded the run.
      const { dependsOn, guard, ...rest } = copy;
      assert.deepEqual(rest, step, name);
      assert.deepEqual(dependsOn, [{
        step: first.at(-1),
        condition: { type: name === "scale" ? "always" : "succeeded" },
      }]);
      // A cluster never made has no behavior: its destroy ends in `retire`.
      assert.equal(guard !== undefined, ["scale", "destroy"].includes(name));
    }
    const task = (n: string) =>
      ours.find((s) => s.name === n)!.task as {
        methodName: string;
        inputs: Record<string, unknown>;
        expr: string;
      };
    const record = ours.find((s) => s.name === "record")!;
    assert.deepEqual(record.dependsOn, [{
      step: copied.at(-1)!.name,
      condition: { type: "always" },
    }]);
    if (name === "destroy") {
      assert.equal(task("retire").methodName, "retire");
      assert.equal(task("record").methodName, "recordDestroy");
      // A deletion still running at the provider is no failure.
      assert.match(task("verdict").expr, /in \["verified", "pending"\]/);
    } else {
      assert.equal(task(first[0]).inputs.kind, name);
      assert.equal(task("record").inputs.kind, name);
      assert.equal(task("record").methodName, "recordRun");
      assert.match(task("verdict").expr, /== "verified"/);
    }
    // Every input is the cluster's workflow's, and is handed on to the record.
    const { cluster: _, ...mine } = w.inputs.properties;
    const { cluster: __, ...original } = theirs.inputs.properties;
    assert.deepEqual(mine, original, name);
    for (const key of Object.keys(mine)) {
      assert.equal(task(first[0]).inputs[key], `\${{ inputs.${key} }}`, name);
    }
  }
});

Deno.test("a plan step says which run it is of: its failure is kept for that run", async () => {
  const seen: string[] = [];
  for await (const f of Deno.readDir(dir)) {
    if (!f.name.endsWith(".yaml")) continue;
    for (const job of (await load(new URL(f.name, dir))).jobs) {
      for (const s of job.steps) {
        const task = s.task as {
          methodName?: string;
          inputs?: { run?: string };
        };
        if (
          !["plan", "scalePlan", "rotatePlan"].includes(task.methodName ?? "")
        ) {
          continue;
        }
        assert.equal(task.inputs?.run, "${{ run.id }}", f.name);
        seen.push(f.name);
      }
    }
  }
  assert.equal(seen.length, 5, seen.join(", "));
});

Deno.test("the plans: hand over the revision, ask the cluster, record", async () => {
  const methods = async (name: string) =>
    (await load(new URL(name + ".yaml", dir))).jobs[0].steps
      .filter((s) => s.name !== "verdict")
      .map((s) => (s.task as { methodName: string }).methodName);
  assert.deepEqual(await methods("aster-cluster-scale-plan"), [
    "stage",
    "revise",
    "scalePlan",
    "recordReview",
  ]);
  assert.deepEqual(await methods("aster-cluster-upgrade-plan"), [
    "stage",
    "revise",
    "plan",
    "recordReview",
  ]);
  assert.deepEqual(await methods("aster-cluster-rotate-plan"), [
    "rotatePlan",
    "recordReview",
  ]);
  assert.deepEqual(await methods("aster-cluster-destroy-plan"), [
    "findTarget",
    "destroyPlan",
    "recordDestroyPlan",
  ]);
});

Deno.test("no package workflow has a schedule, and the fleet's only refreshes", async () => {
  for (const name of NAMES) {
    assert.doesNotMatch(await text(name), /^trigger:/m, name);
  }
  const fleet = (await load(new URL("aster-fleet-refresh.yaml", dir))).jobs;
  const step = fleet[1].steps[0];
  assert.equal(
    (step.task as { workflowIdOrName: string }).workflowIdOrName,
    "@ehazlett/aster/aster-cluster-refresh",
  );
  assert.equal(step.concurrency, 3);
  assert.equal(step.allowFailure, true);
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
    ["checkNames", "proposeEnvironment", "createEnvironment"],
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

type State = "succeeded" | "failed" | "skipped";
type Condition = { type: string; conditions?: Condition[] };
const holds = (c: Condition, s: State): boolean =>
  c.type === "always" || c.type === s ||
  c.type === "or" && c.conditions!.some((x) => holds(x, s));
/**
 * The steps of a workflow's job that run when one of them fails, or answers
 * with a refusal. As in swamp: a step whose dependencies do not hold, or whose
 * guard is true, is skipped, and a skipped step is no failed one.
 */
function ranWhen(steps: Step[], bad: string, how: "fails" | "refuses") {
  const cel = new Environment({
    unlistedVariablesAreDyn: true,
    enableOptionalTypes: true,
    homogeneousAggregateLiterals: false,
  });
  const state: Record<string, State> = {};
  const outputs: Record<string, unknown> = {};
  let judged = false;
  const good = (name: string) => ({
    status: name === "revise"
      ? "staged"
      : name === "look"
      ? "ok"
      : name === "retire"
      ? "running"
      : "progress",
    revision: 1n,
    parts: 9n,
    workers: ["a"],
    placements: ["a"],
    machines: [{ role: "worker" }],
    scale: { steps: 24n },
    repair: { parts: 9n, serve: { action: "restart" } },
    finalBackup: { result: "planned" },
    direction: "forward",
  });
  for (const step of steps) {
    const needs = (step.dependsOn ?? []) as {
      step: string;
      condition: Condition;
    }[];
    const guard = String(step.guard ?? "")
      .replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "");
    const skip = !needs.every((n) => holds(n.condition, state[n.step])) ||
      guard && cel.evaluate(guard, {
            steps: outputs,
            self: { slot: 0n },
            inputs: { back: false, admins: ["alice"] },
          }) === true;
    if (skip) state[step.name] = "skipped";
    else if (step.name === bad && how === "fails") state[bad] = "failed";
    else if (step.name === "verdict" && bad) {
      // It ran, and says that the run did not do what was asked.
      state.verdict = "failed";
      judged = true;
    } else {
      state[step.name] = "succeeded";
      outputs[step.name] = {
        outputs: step.name === bad
          ? { ...good(bad), status: "refused" }
          : good(step.name),
      };
    }
  }
  return steps.filter((s) =>
    (state[s.name] === "succeeded" || s.name === "verdict" && judged) &&
    s.name !== bad
  )
    .map((s) => s.name);
}

Deno.test("a step that fails or refuses: nothing after it changes the cluster", async () => {
  const jobs = async (name: string) =>
    (await load(new URL(name + ".yaml", dir))).jobs[0].steps;
  // Up to the one that accepts the plan (or takes the claim) nothing has been
  // changed, and nothing may be: then only the record, the verdict and
  // `finalize`, which without a generation only writes a record.
  const early: Record<string, string[]> = {
    apply: ["stage", "revise", "validate", "claim", "propose"],
    scale: ["stage", "revise", "validate", "claim", "scale"],
    repair: ["begin", "validate", "claim", "review", "repair"],
    backup: ["begin", "backup"],
    restore: ["begin", "start"],
    upgrade: ["begin", "start"],
    rotate: ["begin", "start"],
    public: ["begin", "address"],
    private: ["begin", "close"],
    destroy: ["retire", "destroy"],
  };
  for (const [name, steps] of Object.entries(early)) {
    const all = await jobs("aster-cluster-" + name);
    for (const [i, bad] of steps.entries()) {
      for (const how of ["fails", "refuses"] as const) {
        // `begin`, `stage` and `retire` refuse by failing.
        if (how === "refuses" && i === 0) continue;
        const before = all.slice(0, all.findIndex((s) => s.name === bad))
          .map((s) => s.name);
        const after = ranWhen(all, bad, how).filter((n) => !before.includes(n));
        const reads = ["repair"].includes(name)
          ? ["review-${{ self.slot }}"]
          : [];
        // It puts back what an address refused half way had changed.
        const allowed = ["record", "verdict", "finalize", "finish", ...reads];
        assert.deepEqual(
          after.filter((n) => !allowed.includes(n)),
          [],
          `${name}: ${bad} ${how}`,
        );
        // Aster's record says how it ended, whenever a run was recorded.
        assert.equal(after.includes("record"), i > 0, `${name}: ${bad} ${how}`);
      }
    }
    // And with nothing wrong every step runs, but those of the way back.
    assert.deepEqual(
      all.map((s) => s.name).filter((n) =>
        !["back", "restart", "recheck", "clear", "forget"].includes(n) &&
        !ranWhen(all, "", "fails").includes(n)
      ),
      [],
      name,
    );
  }
  // What is left of a cluster is deleted only once all of it is gone, and its
  // records, which list it, only once the rest went.
  const gone = (await jobs("aster-cluster-destroy")).slice(-2);
  const skips = (i: number, steps: unknown) =>
    new Environment({
      unlistedVariablesAreDyn: true,
      homogeneousAggregateLiterals: false,
    }).evaluate(
      String(gone[i].guard).replace(/^\$\{\{\s*|\s*\}\}$/g, ""),
      { steps },
    );
  for (const status of ["verified", "pending", "refused"]) {
    assert.equal(
      skips(0, { record: { outputs: { status, tidy: true } } }),
      status !== "verified",
    );
    // Not one of the template's: it stays listed.
    assert.equal(skips(0, { record: { outputs: { status } } }), true);
  }
  assert.equal(skips(0, {}), true);
  for (const left of [[], ["ci"]]) {
    assert.equal(skips(1, { clear: { outputs: { left } } }), left.length > 0);
  }
  assert.equal(skips(1, {}), true);
  // A cluster that was never made is not asked: `retire` ended its destroy.
  const unmade = (await jobs("aster-cluster-destroy")).find((s) =>
    s.name === "destroy"
  )!;
  assert.equal(
    unmade.guard,
    "${{ !(has(steps.retire) && has(steps.retire.outputs) && " +
      'steps.retire.outputs.status == "running") }}',
  );
  // The plans never go past a refusal but to record it.
  for (const name of ["plan", "scale-plan", "upgrade-plan"]) {
    const all = await jobs("aster-cluster-" + name);
    assert.deepEqual(ranWhen(all, "stage", "fails"), []);
    for (const how of ["fails", "refuses"] as const) {
      assert.deepEqual(ranWhen(all, "revise", how), [
        "stage",
        "record",
        "verdict",
      ]);
    }
  }
});
