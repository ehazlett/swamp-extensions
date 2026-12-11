/**
 * A host whose kernel refuses altnames (before Linux 5.5) stays on its old
 * overlay link names (`rz-<id>`) after apply. create-vm, migrate-vm and
 * migrate-vm-offline stop before the VM is written when it would name the new
 * bridge (`ov-<id>`) there. These tests evaluate each assert's expression and
 * message as swamp does (the same CEL library and options, `data.latest`
 * null on a miss), against records on both sides of the line, and pin that
 * the assert runs before the VM is written.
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

const read = async (file: string) =>
  parse(
    await Deno.readTextFile(new URL(`./workflows/${file}`, import.meta.url)),
  ) as Workflow;

function stepOf(wf: Workflow, job: string, name: string): Step {
  const s = wf.jobs.find((j) => j.name === job)?.steps.find((x) =>
    x.name === name
  );
  if (!s) throw new Error(`no step ${job}/${name}`);
  return s;
}

/** swamp's `data` namespace: `latest` returns the record, or null on a miss. */
class DataNs {
  constructor(readonly recs: Record<string, unknown>) {}
}

/** An environment built as swamp's cel_evaluator builds it. */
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

type Ctx = {
  inputs: Record<string, unknown>;
  steps?: Record<string, unknown>;
  recs: Record<string, unknown>;
};

const vars = (c: Ctx) => ({
  inputs: c.inputs,
  steps: c.steps ?? {},
  data: new DataNs(c.recs),
});

function decide(step: Step, c: Ctx): boolean {
  const v = env().evaluate(step.task.expr!, vars(c));
  assertEquals(typeof v, "boolean", `${step.name}: ${v}`);
  return v as boolean;
}

/** The message with each `${{ }}` filled in (a bad reference throws). */
function message(step: Step, c: Ctx): string {
  return step.task.message!.replace(
    /\$\{\{(.*?)\}\}/g,
    (_, e: string) => String(env().evaluate(e.trim(), vars(c))),
  );
}

const member = (bridge: string) => ({
  attributes: { worker: "hv2", ifaces: { bridge, wg: `${bridge}w` } },
});
const vm = (bridge: string) => ({
  attributes: {
    nics: [{ bridge, mac: "52:54:00:00:00:01", ip: "10.9.0.5" }],
  },
});

Deno.test("create-vm: ovbridge passes on a host with the lease's bridge, fails on one that stayed on rz-", async () => {
  const wf = await read("create-vm.yaml");
  const s = stepOf(wf, "provision", "ovbridge");
  assertEquals(s.task.type, "assert");
  assertEquals(s.guard, '${{ inputs.overlay == "" }}');
  const at = (bridge: string | null): Ctx => ({
    inputs: { name: "web1", host: "hv2", overlay: "lab" },
    steps: {
      ovlease: { status: "succeeded", outputs: { bridge: "ov-lab" } },
    },
    recs: bridge ? { "overlay-lab-hv2/member": member(bridge) } : {},
  });
  assert(decide(s, at("ov-lab")), "a moved host");
  assert(!decide(s, at("rz-lab")), "a host that stayed");
  assert(!decide(s, at(null)), "a host not on the network");
  const msg = message(s, at("rz-lab"));
  assert(msg.includes("hv2") && msg.includes("lab"), msg);
  assert(msg.includes("delete-vm") && msg.includes("5.5"), msg);
});

Deno.test("create-vm: the VM is written only after ovbridge", async () => {
  const wf = await read("create-vm.yaml");
  const create = stepOf(wf, "provision", "vm");
  const dep = create.dependsOn?.find((d) => d.step === "ovbridge");
  assert(dep, "the vm/create-vm call needs ovbridge");
  assertEquals(dep.condition, {
    type: "or",
    conditions: [{ type: "succeeded" }, { type: "skipped" }],
  });
  const s = stepOf(wf, "provision", "ovbridge");
  assertEquals(
    s.dependsOn?.map((d) => d.step),
    ["ovlease", "ovmember"],
  );
});

for (const file of ["migrate-vm.yaml", "migrate-vm-offline.yaml"]) {
  Deno.test(`${file}: target-bridge stops only a VM on ov- moving to a target that stayed on rz-`, async () => {
    const wf = await read(file);
    const s = stepOf(wf, "move", "target-bridge");
    assertEquals(s.task.type, "assert");
    const at = (target: string | null, vmBridge: string | null): Ctx => ({
      inputs: { name: "web1", from: "hv1", to: "hv2", network: "lab" },
      recs: {
        ...(target ? { "overlay-lab-hv2/member": member(target) } : {}),
        ...(vmBridge ? { "web1/vm": vm(vmBridge) } : {}),
      },
    });
    assert(decide(s, at("ov-lab", "ov-lab")), "moved target, VM on ov-");
    assert(decide(s, at("ov-lab", "rz-lab")), "moved target, VM on rz-");
    assert(!decide(s, at("rz-lab", "ov-lab")), "stayed target, VM on ov-");
    assert(decide(s, at("rz-lab", "rz-lab")), "stayed target, VM on rz-");
    assert(decide(s, at("rz-lab", null)), "no VM record: incoming decides");
    assert(decide(s, at(null, "ov-lab")), "no member record");
    // Another network's ov- bridge on the VM isn't this one's.
    assert(decide(s, at("rz-lab", "ov-other")));
    const msg = message(s, at("rz-lab", "ov-lab"));
    assert(msg.includes("web1") && msg.includes("hv2"), msg);
    assert(msg.includes("keeps running on hv1"), msg);
  });

  Deno.test(`${file}: nothing is exported or built before target-bridge`, async () => {
    const wf = await read(file);
    const move = wf.jobs.find((j) => j.name === "move")!;
    assertEquals(move.steps[0].name, "target-bridge");
    assertEquals(move.steps[0].dependsOn, undefined);
    const exp = stepOf(wf, "move", "export");
    assertEquals(exp.dependsOn, [{
      step: "target-bridge",
      condition: { type: "succeeded" },
    }]);
    assert(
      stepOf(wf, "move", "incoming").dependsOn?.some((d) =>
        d.step === "export"
      ),
    );
  });
}
