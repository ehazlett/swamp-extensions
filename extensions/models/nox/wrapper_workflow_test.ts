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
  jobs: { name: string; dependsOn?: { job: string }[]; steps: Step[] }[];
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
    ["id-check", "new-lease-check", "new-check", "nested-check"],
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
  const job = (n: string) => wf.jobs.find((j) => j.name === n)!;
  const names = (n: string) => job(n).steps.map((s) => s.name);
  const after = (n: string) => job(n).dependsOn?.map((d) => d.job);
  const call = job("rename").steps.find((s) => s.name === "vm")!;
  assertEquals(call.task.inputs?.cleanup, false);
  assertEquals(names("rename"), ["vm", "ovlease"]);
  // renameCleanup once the VM and its overlay lease moved; the key after it.
  assertEquals(names("cleanup"), ["forget"]);
  assertEquals(after("cleanup"), ["rename"]);
  assertEquals(names("forget-key"), ["forget-key"]);
  assertEquals(after("forget-key"), ["cleanup"]);
  assertEquals(after("volumes"), ["cleanup"]);
  assertEquals(after("overlay"), ["cleanup"]);
  const inner = await read("../vm/workflows/rename-vm.yaml");
  for (const n of ["forget", "forget-key"]) {
    const s = inner.jobs.flatMap((j) => j.steps).find((s) => s.name === n)!;
    assertEquals(s.guard, "${{ !inputs.cleanup }}", n);
  }
});

Deno.test("gateway-add: nox's wraps @ehazlett/gateway/gateway-add with the same inputs, then records the enrollment", async () => {
  const outer = await read("./workflows/gateway-add.yaml");
  const inner = await read("../gateway/workflows/gateway-add.yaml");
  assertEquals(outer.name, "@ehazlett/nox/gateway-add");
  assertEquals(inner.name, "@ehazlett/gateway/gateway-add");
  assertEquals(outer.inputs, inner.inputs, "the same inputs");
  const steps = outer.jobs.flatMap((j) => j.steps);
  const calls = steps.filter((s) => s.task.type === "workflow");
  assertEquals(calls.length, 1, "one nested call");
  assertEquals(calls[0].task.workflowIdOrName, "@ehazlett/gateway/gateway-add");
  assertEquals(calls[0].guard, undefined);
  for (const k of Object.keys(inner.inputs.properties)) {
    assertEquals(calls[0].task.inputs?.[k], `\${{ inputs.${k} }}`, k);
  }
  assertEquals(outer.jobs.map((j) => j.name), ["edge", "joined"]);
  // The gateway package knows nothing of nox's enrollment.
  const text = await Deno.readTextFile(
    new URL("../gateway/workflows/gateway-add.yaml", import.meta.url),
  );
  assert(!text.includes("enrollment"), "gateway-add records no enrollment");
});

// ---- lb's own overlay VM steps, kept in step with nox's create-vm/delete-vm

type AnyStep = Step & {
  target?: string;
  queueTimeout?: number;
  allowFailure?: boolean;
  forEach?: { item: string; in: string };
  task: Step["task"] & {
    behaviorType?: string;
    methodName?: string;
    globalArgs?: Record<string, unknown>;
  };
};

/** Every step of a workflow as `job/step` (`apply-${{ … }}` as `apply`). */
async function stepsOf(rel: string): Promise<Map<string, AnyStep>> {
  const wf = await read(rel);
  return new Map(
    wf.jobs.flatMap((j) =>
      (j.steps as AnyStep[]).map((s) =>
        [`${j.name}/${s.name.replace(/-\$\{\{.*$/, "")}`, s] as const
      )
    ),
  );
}

/** nox's spelling: the overlay is inputs.overlay, the VM inputs.name. */
const fromNox = (v: unknown) =>
  JSON.stringify(v ?? null).replaceAll("inputs.overlay", "inputs.network");
/** lb's spelling: the overlay is inputs.network, the VM lb-<inputs.name>. */
const fromLb = (v: unknown) =>
  JSON.stringify(v ?? null).replaceAll(
    '\\"lb-\\" + inputs.name',
    "inputs.name",
  );
/** nox's step off an overlay network, which lb's never are. */
const OFF = /'?\$\{\{ inputs\.overlay == "" (\|\||\? \[\] :) /;
const onOverlay = (v: string) => v.replace(OFF, "${{ ").replace(/'$/, "");

Deno.test("lb-create: the LB VM's overlay steps are nox create-vm's on an overlay network", async () => {
  const nox = await stepsOf("./workflows/create-vm.yaml");
  const lb = await stepsOf("../lb/workflows/lb-create.yaml");
  const pairs = [
    ["provision/ovlease", "vm/ovlease"],
    ["provision/ovmember", "vm/ovmember"],
    ["provision/ovbridge", "vm/ovbridge"],
    ["overlay/apply", "members/apply"],
  ];
  for (const [ours, theirs] of pairs) {
    const name = theirs;
    const [a, b] = [nox.get(ours)!, lb.get(theirs)!];
    assert(a && b, `${name} in both`);
    for (const k of ["behaviorType", "methodName", "globalArgs"] as const) {
      assertEquals(fromLb(b.task[k]), fromNox(a.task[k]), `${name} ${k}`);
    }
    assertEquals(fromLb(b.task.expr), fromNox(a.task.expr), `${name} expr`);
    for (const k of ["target", "queueTimeout", "allowFailure"] as const) {
      if (name === "members/apply") {
        assertEquals(fromLb(b[k]), fromNox(a[k]), `${name} ${k}`);
      }
    }
  }
  assertEquals(
    fromLb(lb.get("vm/ovmember")!.guard),
    fromNox(onOverlay(nox.get("provision/ovmember")!.guard!)),
  );
  assertEquals(
    fromLb(lb.get("members/apply")!.forEach!.in),
    fromNox(onOverlay(nox.get("overlay/apply")!.forEach!.in)),
  );
  const create = lb.get("vm/create")!;
  assertEquals(create.task.workflowIdOrName, "@ehazlett/vm/create-vm");
  assertEquals(create.task.inputs?.network, "");
  assertEquals(create.task.inputs?.nic, "${{ steps.ovlease.outputs }}");
  assertEquals(lb.get("vm/ovlease")!.task.inputs?.tags, ["lb"]);
});

Deno.test("lb-delete: the LB VM's overlay steps are nox delete-vm's on an overlay network", async () => {
  const nox = await stepsOf("./workflows/delete-vm.yaml");
  const lb = await stepsOf("../lb/workflows/lb-delete.yaml");
  const pairs = [
    ["teardown/ovlease-release", "vm/ovlease-release"],
    ["overlay/apply", "members/apply"],
  ];
  for (const [ours, theirs] of pairs) {
    const name = theirs;
    const [a, b] = [nox.get(ours)!, lb.get(theirs)!];
    assert(a && b, `${name} in both`);
    for (const k of ["behaviorType", "methodName", "globalArgs"] as const) {
      assertEquals(fromLb(b.task[k]), fromNox(a.task[k]), `${name} ${k}`);
    }
    for (const k of ["target", "queueTimeout", "allowFailure"] as const) {
      if (name === "members/apply") {
        assertEquals(fromLb(b[k]), fromNox(a[k]), `${name} ${k}`);
      }
    }
  }
  assertEquals(
    fromLb(lb.get("members/apply")!.forEach!.in),
    fromNox(onOverlay(nox.get("overlay/apply")!.forEach!.in)),
  );
  const del = lb.get("vm/delete")!;
  assertEquals(del.task.workflowIdOrName, "@ehazlett/vm/delete-vm");
  assertEquals(del.task.inputs?.network, "", "no NAT lease to release");
});

Deno.test("lb's workflows call nothing of nox", async () => {
  for await (
    const e of Deno.readDir(new URL("../lb/workflows/", import.meta.url))
  ) {
    if (!e.isFile) continue;
    const text = await Deno.readTextFile(
      new URL(`../lb/workflows/${e.name}`, import.meta.url),
    );
    assert(!text.includes("@ehazlett/nox/"), e.name);
    assert(!text.includes("nox/enrollment"), e.name);
  }
});

Deno.test("create-vm: with an id, the VM's record must carry it before anything is leased (nox-76)", async () => {
  const wf = await read("./workflows/create-vm.yaml");
  const props = Object.keys(wf.inputs.properties);
  assertEquals(
    props[0],
    "id",
    "id is the first input (noxd matches runs by it)",
  );
  const steps = wf.jobs[0].steps;
  assertEquals(steps[0].name, "id-check");
  assertEquals(
    ["new-lease-check", "new-check", "nested-check"].map((n) =>
      steps.find((s) => s.name === n)!.dependsOn?.map((d) => d.step)
    ),
    [["id-check"], ["new-lease-check"], ["new-check"]],
  );
  const check = steps[0];
  const e = cel();
  class DataNs {
    constructor(readonly vm: unknown) {}
  }
  e.registerType("DataNs", DataNs);
  e.registerFunction(
    "DataNs.latest(string, string): dyn",
    (d: DataNs) => d.vm,
  );
  const A = "6f1c1a52-3a5e-4c39-9d1e-0a6f7e2b9c11";
  const B = "0b7e8f40-91d2-4e6a-a3c4-5d2e1f0a9b88";
  const guard = expressions(check.guard!)[0];
  assertEquals(e.evaluate(guard, { inputs: { id: "" } }), true);
  assertEquals(e.evaluate(guard, { inputs: { id: A } }), false);
  const ok = (vm: unknown) =>
    e.evaluate(check.task.expr!, {
      inputs: { name: "web1", id: A },
      data: new DataNs(vm),
    });
  assertEquals(ok(null), true, "a new VM");
  assertEquals(ok({ attributes: { name: "web1" } }), true, "before IDs");
  assertEquals(ok({ attributes: { id: A } }), true);
  assertEquals(ok({ attributes: { id: B } }), false);
});
