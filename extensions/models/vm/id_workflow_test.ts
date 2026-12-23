/**
 * The VM's immutable ID in create-vm, delete-vm and rename-vm (nox-76): an optional `id` input,
 * declared first, a UUID v4 or empty. With one, the id-check assert refuses a VM whose record
 * carries another ID before anything is made (create) or changed (delete, rename); a record
 * without one, or no record, passes. create-vm hands it to the create method, which checks
 * again on the host. The asserts are evaluated as swamp does (the same CEL library and options,
 * `data.latest` null on a miss).
 */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { Environment } from "npm:@marcbachmann/cel-js@7.6.1";

type Step = {
  name: string;
  guard?: string;
  dependsOn?: { step: string; condition: unknown }[];
  task: {
    type: string;
    expr?: string;
    message?: string;
    methodName?: string;
    inputs?: Record<string, unknown>;
  };
};
type Workflow = {
  inputs: {
    properties: Record<
      string,
      { type: string; default?: unknown; pattern?: string }
    >;
  };
  jobs: {
    name: string;
    dependsOn?: { job: string; condition: unknown }[];
    steps: Step[];
  }[];
};

class DataNs {
  constructor(readonly recs: Record<string, unknown>) {}
}

function env(): Environment {
  const e = new Environment({
    unlistedVariablesAreDyn: true,
    enableOptionalTypes: true,
    homogeneousAggregateLiterals: false,
  });
  e.registerType("DataNs", DataNs);
  e.registerFunction(
    "DataNs.latest(string, string): dyn",
    (r: DataNs, model: string, name: string) =>
      r.recs[`${model}/${name}`] ?? null,
  );
  return e;
}

const evalIn = (expr: string, inputs: unknown, recs: Record<string, unknown>) =>
  env().evaluate(expr, { inputs, steps: {}, data: new DataNs(recs) });
const unwrap = (s: string) =>
  s.replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "");

const read = async (f: string) =>
  parse(
    await Deno.readTextFile(new URL(`./workflows/${f}`, import.meta.url)),
  ) as Workflow;

const ID_A = "6f1c1a52-3a5e-4c39-9d1e-0a6f7e2b9c11";
const ID_B = "0b7e8f40-91d2-4e6a-a3c4-5d2e1f0a9b88";

/** The id-check step: skipped without id, and refusing only a record with another ID. */
function checkIdCheck(s: Step) {
  assertEquals(s.task.type, "assert");
  const inputs = { name: "web1", id: ID_A };
  assertEquals(evalIn(unwrap(s.guard!), { ...inputs, id: "" }, {}), true);
  assertEquals(evalIn(unwrap(s.guard!), inputs, {}), false);
  const rec = (attributes: Record<string, unknown>) => ({
    "web1/vm": { attributes },
  });
  const ok = (recs: Record<string, unknown>) =>
    evalIn(s.task.expr!, inputs, recs);
  assertEquals(ok({}), true, "no record: a new VM");
  assertEquals(ok(rec({ name: "web1" })), true, "a record from before IDs");
  assertEquals(ok(rec({ name: "web1", id: null })), true, "a null id");
  assertEquals(ok(rec({ name: "web1", id: ID_A })), true, "the same ID");
  assertEquals(ok(rec({ name: "web1", id: ID_B })), false, "another ID");
  const msg = s.task.message!.replace(
    /\$\{\{(.*?)\}\}/g,
    (_, e: string) =>
      String(evalIn(e.trim(), inputs, rec({ name: "web1", id: ID_B }))),
  );
  assertEquals(
    msg.trim(),
    `VM web1 already exists with id ${ID_B}; this run asked for id ${ID_A}. Nothing was changed`,
  );
}

/** Every step of `steps` but id-check runs after it. */
function allAfterIdCheck(steps: Step[]) {
  const deps = (n: string) =>
    steps.find((s) => s.name === n)!.dependsOn?.map((d) => d.step) ?? [];
  const reaches = (n: string, seen = new Set<string>()): boolean =>
    n === "id-check" ||
    (!seen.has(n) && (seen.add(n), deps(n).some((d) => reaches(d, seen))));
  for (const s of steps) {
    assert(reaches(s.name), `${s.name} runs after id-check`);
  }
}

/** `id` is the first input: optional, empty by default, a lowercase UUID v4 or empty. */
function checkIdInput(wf: Workflow) {
  const props = wf.inputs.properties;
  assertEquals(Object.keys(props)[0], "id");
  assertEquals(props.id.type, "string");
  assertEquals(props.id.default, "");
  const re = new RegExp(props.id.pattern!);
  for (const ok of ["", ID_A, ID_B]) assert(re.test(ok), ok);
  for (
    const bad of [
      ID_A.toUpperCase(),
      "6f1c1a52-3a5e-1c39-9d1e-0a6f7e2b9c11", // v1
      "6f1c1a523a5e4c399d1e0a6f7e2b9c11",
      "web1-abcd1234",
    ]
  ) assert(!re.test(bad), bad);
}

Deno.test("create-vm: id first; id-check runs before every job, and the create method gets the id", async () => {
  const wf = await read("create-vm.yaml");
  checkIdInput(wf);
  const [first, ...rest] = wf.jobs;
  assertEquals(first.name, "id");
  // The requireNew checks follow it, and also make nothing (nox/require_new_workflow_test.ts).
  assertEquals(first.steps.map((s) => s.name), [
    "id-check",
    "new-lease-check",
    "new-check",
  ]);
  allAfterIdCheck(first.steps);
  checkIdCheck(first.steps[0]);
  // The image job waits for it (succeeded only), and provision waits for image.
  assertEquals(wf.jobs.find((j) => j.name === "image")!.dependsOn, [
    { job: "id", condition: { type: "succeeded" } },
  ]);
  for (const j of rest) {
    if (j.name !== "image") {
      assert(j.dependsOn?.some((d) => d.job === "image"), j.name);
    }
  }
  const create = wf.jobs.flatMap((j) => j.steps).find((s) =>
    s.task.methodName === "create" && s.name === "vm-create"
  )!;
  const expr = unwrap(String(create.task.inputs!.id));
  assertEquals(evalIn(expr, { id: "" }, {}), null);
  assertEquals(evalIn(expr, { id: ID_A }, {}), ID_A);
});

for (const [f, step] of [["delete-vm", "vm-delete"], ["rename-vm", "vm"]]) {
  Deno.test(`${f}: id first; id-check runs before ${step}`, async () => {
    const wf = await read(`${f}.yaml`);
    checkIdInput(wf);
    const steps = wf.jobs[0].steps;
    assertEquals(steps[0].name, "id-check");
    checkIdCheck(steps[0]);
    assertEquals(
      steps.find((s) => s.name === step)!.dependsOn!.map((d) => d.step),
      ["id-check"],
    );
    allAfterIdCheck(steps);
    // Every other job waits for the first.
    for (const j of wf.jobs.slice(1)) {
      assert(j.dependsOn?.length, `${f}: ${j.name} waits for the first job`);
    }
  });
}
