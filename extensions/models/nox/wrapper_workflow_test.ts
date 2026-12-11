/**
 * create-vm, delete-vm, rename-vm and vm-action keep their nox names and
 * inputs, and wrap the NAT-only workflow of the same name in @ehazlett/vm:
 * nox adds the overlay lease (and members' apply) or the Strata volumes'
 * start/stop around one nested call. Each call passes every input the two
 * share, gives the vm workflow its required ones and nothing it doesn't take,
 * and hands it the NAT network only off an overlay network.
 */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { Environment } from "npm:@marcbachmann/cel-js@7.6.1";

/** The one `${{ … }}` a value is made of. */
const expressions = (v: string) => [v.replace(/^\$\{\{\s*|\s*\}\}$/g, "")];

type Step = {
  name: string;
  guard?: string;
  dependsOn?: { step: string; condition: unknown }[];
  task: {
    type: string;
    workflowIdOrName?: string;
    inputs?: Record<string, unknown>;
    expr?: string;
  };
};
type Workflow = {
  name: string;
  inputs: { required?: string[]; properties: Record<string, unknown> };
  jobs: { name: string; steps: Step[] }[];
};

const read = async (rel: string) =>
  parse(
    await Deno.readTextFile(new URL(rel, import.meta.url)),
  ) as Workflow;

/** The wrapper's inputs that the vm workflow sets from something else. */
const SET: Record<string, Record<string, string>> = {
  "create-vm": {
    network: 'inputs.overlay == "" ? inputs.network : ""',
    nic: 'inputs.overlay == "" ? {} : steps.ovlease.outputs',
  },
  "delete-vm": { network: 'inputs.overlay == "" ? inputs.network : ""' },
  "rename-vm": { network: 'inputs.overlay == "" ? inputs.network : ""' },
  "vm-action": {},
};

const cel = () =>
  new Environment({
    unlistedVariablesAreDyn: true,
    enableOptionalTypes: true,
    homogeneousAggregateLiterals: false,
  });

for (const name of Object.keys(SET)) {
  Deno.test(`${name}: nox's wraps @ehazlett/vm/${name} in one call that passes what they share`, async () => {
    const outer = await read(`./workflows/${name}.yaml`);
    const inner = await read(`../vm/workflows/${name}.yaml`);
    assertEquals(outer.name, `@ehazlett/nox/${name}`);
    assertEquals(inner.name, `@ehazlett/vm/${name}`);
    const calls = outer.jobs.flatMap((j) => j.steps).filter((s) =>
      s.task.type === "workflow"
    );
    assertEquals(calls.length, 1, "one nested call");
    const call = calls[0];
    assertEquals(call.task.workflowIdOrName, `@ehazlett/vm/${name}`);
    assertEquals(call.guard, undefined, "the vm part always runs");
    const passed = call.task.inputs ?? {};
    const theirs = Object.keys(inner.inputs.properties);
    for (const k of Object.keys(passed)) {
      assert(
        theirs.includes(k),
        `${k}: @ehazlett/vm/${name} has no such input`,
      );
    }
    for (const k of inner.inputs.required ?? []) {
      assert(k in passed, `${k} is required and not passed`);
    }
    for (const k of theirs) {
      if (!(k in outer.inputs.properties) || k in SET[name]) continue;
      assertEquals(passed[k], `\${{ inputs.${k} }}`, `${k} passed as is`);
    }
    for (const [k, want] of Object.entries(SET[name])) {
      assertEquals(expressions(String(passed[k]))[0], want, k);
    }
    // Nothing overlay- or Strata-shaped reaches the vm workflow.
    for (const k of ["overlay", "skipMembers", "tags", "strata", "instance"]) {
      assert(!theirs.includes(k), `@ehazlett/vm/${name} takes ${k}`);
    }
  });
}

Deno.test("create-vm, delete-vm, rename-vm: the NAT network only off an overlay network; the overlay lease as the NIC on one", () => {
  const e = cel();
  const net = SET["create-vm"].network;
  assertEquals(
    e.evaluate(net, { inputs: { overlay: "", network: "lan" } }),
    "lan",
  );
  assertEquals(
    e.evaluate(net, { inputs: { overlay: "apps", network: "lan" } }),
    "",
  );
  const nic = SET["create-vm"].nic;
  const lease = { mac: "02:00:00:00:00:01", ip: "10.1.0.5", bridge: "ov-apps" };
  assertEquals(
    e.evaluate(nic, { inputs: { overlay: "" }, steps: {} }),
    {},
    "off an overlay network the ovlease step was skipped",
  );
  assertEquals(
    e.evaluate(nic, {
      inputs: { overlay: "apps" },
      steps: { ovlease: { outputs: lease } },
    }),
    lease,
  );
});

Deno.test("create-vm: on an overlay network nothing is leased before nested-check, which passes a host with no data yet", async () => {
  const wf = await read("./workflows/create-vm.yaml");
  const steps = wf.jobs.flatMap((j) => j.steps);
  const check = steps.find((s) => s.name === "nested-check")!;
  assertEquals(
    steps.find((s) => s.name === "ovlease")!.dependsOn?.map((d) => d.step),
    ["nested-check"],
  );
  const e = cel();
  const guard = expressions(check.guard!)[0];
  assertEquals(
    e.evaluate(guard, { inputs: { nested: false, overlay: "a" } }),
    true,
  );
  assertEquals(
    e.evaluate(guard, { inputs: { nested: true, overlay: "" } }),
    true,
  );
  assertEquals(
    e.evaluate(guard, { inputs: { nested: true, overlay: "a" } }),
    false,
  );

  class DataNs {
    constructor(readonly host: unknown) {}
  }
  e.registerType("DataNs", DataNs);
  e.registerFunction(
    "DataNs.latest(string, string): dyn",
    (d: DataNs) => d.host,
  );
  const ok = (host: unknown) =>
    e.evaluate(check.task.expr!, {
      inputs: { host: "hv1", name: "web1" },
      data: new DataNs(host),
    });
  assertEquals(ok(null), true, "no host data: vm/create-vm checks it later");
  assertEquals(ok({ attributes: { capabilities: { nested: true } } }), true);
  assertEquals(ok({ attributes: { capabilities: { nested: false } } }), false);
  assertEquals(ok({ attributes: { capabilities: {} } }), false);
});

Deno.test("rename-vm: the old name's data goes only after the overlay lease moved (vm/rename-vm runs with cleanup off)", async () => {
  const wf = await read("./workflows/rename-vm.yaml");
  const steps = wf.jobs.flatMap((j) => j.steps);
  const call = steps.find((s) => s.name === "vm")!;
  assertEquals(call.task.inputs?.cleanup, false);
  assertEquals(
    steps.find((s) => s.name === "forget")!.dependsOn?.map((d) => d.step),
    ["vm", "ovlease"],
  );
  const inner = await read("../vm/workflows/rename-vm.yaml");
  const forget = inner.jobs.flatMap((j) => j.steps).find((s) =>
    s.name === "forget"
  )!;
  assertEquals(forget.guard, "${{ !inputs.cleanup }}");
});
