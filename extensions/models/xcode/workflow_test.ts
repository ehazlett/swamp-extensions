/** What build-test promises, read from its YAML. */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { RunArgsSchema } from "./_lib/args.ts";

type Step = {
  name: string;
  guard?: string;
  dependsOn?: { step: string; condition: { type: string } }[];
  task: { behaviorName: string; inputs: Record<string, string> };
};
const wf = parse(
  await Deno.readTextFile(
    new URL("./workflows/xcode-build-test.yaml", import.meta.url),
  ),
) as {
  inputs: {
    properties: Record<string, { default?: unknown; enum?: string[] }>;
  };
  jobs: (Record<string, unknown> & { steps: Step[] })[];
};
const [job] = wf.jobs;
const step = (name: string) => job.steps.find((s) => s.name === name)!;

Deno.test("build-test: each of check and run gets every argument there is", () => {
  const want = Object.keys(RunArgsSchema.shape).filter((k) => k !== "lockDir")
    .sort();
  assertEquals(Object.keys(step("check").task.inputs).sort(), want);
  assertEquals(step("run").task.inputs, step("check").task.inputs);
  const { secretEnv, ...rest } = step("run-with-secrets").task.inputs;
  assertEquals(rest, step("check").task.inputs);
  assert(secretEnv.includes("vault.get("));
});

Deno.test("build-test: an input's default is the argument's", () => {
  const defaults = RunArgsSchema.partial({
    project: true,
    runId: true,
    sha: true,
  }).parse({}) as Record<string, unknown>;
  for (const [name, p] of Object.entries(wf.inputs.properties)) {
    if (name in defaults) assertEquals(p.default, defaults[name], name);
  }
});

Deno.test("build-test: one worker, never sent twice, a record per run", () => {
  assertEquals(
    [job.affinity, job.writes, job.queueTimeout],
    [true, true, 10800],
  );
  for (const s of job.steps) {
    assert(s.task.behaviorName.endsWith("-${{ run.id }}"), s.name);
  }
});

Deno.test("build-test: nothing is fetched before check, and clean always runs", () => {
  for (const name of ["checkout", "checkout-with-token"]) {
    assertEquals(step(name).dependsOn, [
      { step: "check", condition: { type: "succeeded" } },
    ]);
  }
  for (const d of step("clean").dependsOn!) {
    assertEquals(d.condition.type, "always");
  }
});
