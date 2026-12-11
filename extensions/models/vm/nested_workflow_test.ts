/**
 * create-vm with `nested` stops before anything is made (image, network, lease, volume, VM) when
 * the host's data doesn't show nested KVM. These tests evaluate the assert's guard, expression and
 * message as swamp does (the same CEL library and options, `data.latest` null on a miss).
 */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { Environment } from "npm:@marcbachmann/cel-js@7.6.1";

type Step = {
  name: string;
  guard?: string;
  dependsOn?: { step: string; condition: unknown }[];
  task: { type: string; expr?: string; message?: string };
};
type Workflow = { jobs: { name: string; steps: Step[] }[] };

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

async function provision(): Promise<Step[]> {
  const wf = parse(
    await Deno.readTextFile(
      new URL("./workflows/create-vm.yaml", import.meta.url),
    ),
  ) as Workflow;
  return wf.jobs.find((j) => j.name === "provision")!.steps;
}

const host = (capabilities: Record<string, unknown> | null) =>
  capabilities === null ? {} : {
    "host-hv1/host": { attributes: { ready: true, capabilities } },
  };

Deno.test("create-vm: nested-check refuses a host whose data doesn't show nested KVM", async () => {
  const s = (await provision()).find((x) => x.name === "nested-check")!;
  assertEquals(s.task.type, "assert");
  const inputs = { name: "web1", host: "hv1", nested: true };
  // Skipped (guard true) unless nested is asked for.
  assertEquals(
    evalIn(unwrap(s.guard!), { ...inputs, nested: false }, {}),
    true,
  );
  assertEquals(evalIn(unwrap(s.guard!), inputs, {}), false);
  const ok = (caps: Record<string, unknown> | null) =>
    evalIn(s.task.expr!, inputs, host(caps));
  assertEquals(ok({ kvm: true, nested: true }), true);
  assertEquals(ok({ kvm: true, nested: false }), false);
  assertEquals(ok({ kvm: true }), false, "host data from before the field");
  assertEquals(ok(null), false, "no host data");
  const msg = s.task.message!.replace(
    /\$\{\{(.*?)\}\}/g,
    (_, e: string) => String(evalIn(e.trim(), inputs, {})),
  );
  assert(msg.includes("hv1") && msg.includes("web1"), msg);
  assert(msg.includes("capabilities.nested") && msg.includes("nested=1"), msg);
});

Deno.test("create-vm: nothing is made before nested-check (image and network wait for it)", async () => {
  const steps = await provision();
  const names = steps.map((s) => s.name);
  assertEquals(names.indexOf("nested-check"), names.indexOf("host") + 1);
  const deps = (n: string) =>
    steps.find((s) => s.name === n)!.dependsOn!.map((d) => d.step);
  assertEquals(deps("nested-check"), ["host"]);
  assertEquals(deps("image"), ["nested-check"]);
  assertEquals(deps("network"), ["nested-check"]);
  // Every other step reaches nested-check through them.
  const reaches = (n: string, seen = new Set<string>()): boolean =>
    n === "nested-check" ||
    (!seen.has(n) && (seen.add(n), deps(n).some((d) => reaches(d, seen))));
  for (const n of names) {
    if (n === "host" || n === "nested-check") continue;
    assert(reaches(n), `${n} runs only after nested-check`);
  }
});
