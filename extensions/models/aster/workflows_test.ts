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
const NAMES = [
  "aster-setup",
  "aster-cluster-plan",
  "aster-cluster-apply",
  "aster-cluster-refresh",
];

type Step = Record<string, unknown> & { name: string };
type Workflow = {
  id: string;
  name: string;
  inputs: { properties: Record<string, unknown> };
  jobs: { name: string; steps: Step[] }[];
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
  // stage, revise, the cluster's steps but their verdict, record, verdict.
  assert.deepEqual(names, [
    "stage",
    "revise",
    ...theirs.map((s) => s.name).filter((n) => n !== "verdict"),
    "record",
    "verdict",
  ]);
  for (const step of theirs.filter((s) => s.name !== "verdict")) {
    const copy = ours.find((s) => s.name === step.name)!;
    if (step.name === "validate") {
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
