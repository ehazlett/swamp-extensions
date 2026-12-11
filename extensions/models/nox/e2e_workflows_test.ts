/**
 * The e2e suites (workflows/e2e): every expression parses with swamp's CEL
 * library; every suite's teardown runs whatever happened before it (`always`);
 * host inputs default to "" (local mode) and no suite step a caller places
 * goes to a worker without the e2e=vm label; and the teardown and sweep
 * filters pick exactly the run's (or the stale) e2e resources.
 */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { Environment } from "npm:@marcbachmann/cel-js@7.6.1";

type Cond = { type: string; conditions?: Cond[] };
type Step = {
  name: string;
  guard?: string;
  target?: string;
  labels?: Record<string, string>;
  forEach?: { item: string; in: string };
  dependsOn?: { step: string; condition: Cond }[];
  task: {
    type: string;
    expr?: string;
    message?: string;
    workflowIdOrName?: string;
    behaviorType?: string;
  };
};
type Job = {
  name: string;
  dependsOn?: { job: string; condition: Cond }[];
  steps: Step[];
};
type Workflow = {
  name: string;
  inputs?: {
    properties?: Record<string, { default?: unknown; pattern?: string }>;
  };
  jobs: Job[];
};

/** The suites of nox (across packages) and of vm (its own), by file name. */
const DIRS = [
  new URL("./workflows/e2e/", import.meta.url),
  new URL("../vm/workflows/e2e/", import.meta.url),
];

async function all(): Promise<Map<string, Workflow>> {
  const out = new Map<string, Workflow>();
  for (const dir of DIRS) {
    for await (const e of Deno.readDir(dir)) {
      if (!e.isFile || !e.name.endsWith(".yaml")) continue;
      if (out.has(e.name)) throw new Error(`two suites named ${e.name}`);
      out.set(
        e.name,
        parse(await Deno.readTextFile(new URL(e.name, dir))) as Workflow,
      );
    }
  }
  return out;
}

/** The CEL inside each `${{ … }}` of a string, braces in literals included. */
export function expressions(s: string): string[] {
  const out: string[] = [];
  let i = s.indexOf("${{");
  while (i !== -1) {
    let j = i + 3, depth = 0, quote = "";
    for (; j < s.length; j++) {
      const c = s[j];
      if (quote) {
        if (c === "\\") j++;
        else if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
      else if (c === "{") depth++;
      else if (c === "}") {
        if (depth === 0 && s[j + 1] === "}") break;
        depth--;
      }
    }
    out.push(s.slice(i + 3, j).trim());
    i = s.indexOf("${{", j + 2);
  }
  return out;
}

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") {
    Object.values(v).forEach((x) => strings(x, out));
  }
  return out;
}

class DataNs {
  constructor(
    readonly records: Record<string, unknown>[],
    readonly latestOf: Record<string, unknown> = {},
  ) {}
}
class WorkersNs {
  constructor(readonly list: unknown[]) {}
}

/** swamp's environment, with data.query matching on modelType and name only. */
function env(): Environment {
  const e = new Environment({
    unlistedVariablesAreDyn: true,
    enableOptionalTypes: true,
    homogeneousAggregateLiterals: false,
  });
  e.registerType("DataNs", DataNs);
  e.registerType("WorkersNs", WorkersNs);
  e.registerFunction(
    "DataNs.query(string): dyn",
    (d: DataNs, q: string) => {
      const types = [...q.matchAll(/modelType == "([^"]+)"/g)].map((m) => m[1]);
      return d.records.filter((r) => types.includes(r.modelType as string));
    },
  );
  e.registerFunction(
    "DataNs.latest(string, string): dyn",
    (d: DataNs, m: string, n: string) => d.latestOf[`${m}/${n}`] ?? null,
  );
  e.registerFunction(
    "WorkersNs.connected(): dyn",
    (w: WorkersNs) => w.list,
  );
  return e;
}

Deno.test("e2e: every expression and assert parses", async () => {
  const e = env();
  let n = 0;
  for (const [file, wf] of await all()) {
    for (const s of strings(wf)) {
      for (const x of expressions(s)) {
        try {
          e.parse(x);
          n++;
        } catch (err) {
          throw new Error(`${file}: ${(err as Error).message}\n${x}`);
        }
      }
    }
    for (const j of wf.jobs) {
      for (const st of j.steps) {
        if (st.task.type !== "assert") continue;
        try {
          e.parse(st.task.expr!);
          n++;
        } catch (err) {
          throw new Error(`${file} ${st.name}: ${(err as Error).message}`);
        }
      }
    }
  }
  assert(n > 100, `only ${n} expressions read`);
});

Deno.test("e2e: a step name with a dash isn't read as steps.<name> (CEL reads it as a minus)", async () => {
  for (const [file, wf] of await all()) {
    for (const s of strings(wf)) {
      for (const x of expressions(s)) {
        const bad = x.match(/steps\.[a-z0-9]+-[a-z0-9-]+/);
        assert(!bad, `${file}: ${bad?.[0]}`);
      }
    }
  }
});

const SUITES = [
  "vm-lifecycle.yaml",
  "volume-strata.yaml",
  "gateway.yaml",
  "two-host.yaml",
  "lb.yaml",
];

Deno.test("e2e: each suite's teardown runs after its last job whatever happened (always), and nothing runs after it", async () => {
  const wfs = await all();
  for (const f of SUITES) {
    const wf = wfs.get(f)!;
    const last = wf.jobs[wf.jobs.length - 1];
    assertEquals(last.name, "teardown", f);
    const before = wf.jobs[wf.jobs.length - 2];
    assertEquals(
      last.dependsOn,
      [{ job: before.name, condition: { type: "always" } }],
      f,
    );
    // Every other job hangs off the one before it, so a failure anywhere skips
    // the rest and still reaches the teardown.
    for (let i = 1; i < wf.jobs.length - 1; i++) {
      assertEquals(
        wf.jobs[i].dependsOn?.map((d) => d.job),
        [wf.jobs[i - 1].name],
        `${f} ${wf.jobs[i].name}`,
      );
    }
    const td = last.steps.find((s) => s.name === "teardown")!;
    assert(
      /^@ehazlett\/(vm\/e2e-teardown|e2e\/teardown)$/.test(
        td.task.workflowIdOrName!,
      ),
      f,
    );
  }
});

Deno.test('e2e: host inputs default to local mode (""), prefixes are e2e-<8>', async () => {
  for (const [f, wf] of await all()) {
    const props = wf.inputs?.properties ?? {};
    for (const h of ["host", "hostA", "hostB"]) {
      if (h in props) assertEquals(props[h].default, "", `${f} ${h}`);
    }
    if ("prefix" in props) {
      const re = new RegExp(props.prefix.pattern!);
      assert(re.test("e2e-1a2b3c4d") || re.test("e2e-"), f);
      for (const bad of ["prod", "e2e-1a2b3c4d-x", "e2e-ABCDEFGH", "lb-e2e"]) {
        assert(!re.test(bad), `${f} accepts prefix ${bad}`);
      }
    }
  }
});

Deno.test("e2e: a behavior step the suites place themselves goes to an e2e=vm worker only", async () => {
  for (const [f, wf] of await all()) {
    for (const j of wf.jobs) {
      for (const s of j.steps) {
        if (s.task.type !== "behavior" || s.target === undefined) continue;
        assert(s.labels?.e2e, `${f} ${j.name}/${s.name} has no e2e label`);
        assert(
          s.labels.e2e.includes('"vm"'),
          `${f} ${j.name}/${s.name}: ${s.labels.e2e}`,
        );
      }
    }
  }
});

const START = "2026-12-11T12:00:00.000Z";
const rec = (
  modelType: string,
  modelName: string,
  createdAt: string,
  attributes: Record<string, unknown> = {},
) => ({
  modelType,
  modelName,
  name: "",
  createdAt,
  lifecycle: "active",
  attributes,
});

function forEachIn(wf: Workflow, job: string): string {
  const s = wf.jobs.find((j) => j.name === job)!.steps[0];
  return expressions(s.forEach!.in)[0];
}

Deno.test("e2e teardown: a run's prefix picks only its own VMs, networks and images; the sweep only stale e2e ones", async () => {
  const wf = (await all()).get("teardown.yaml")!;
  const VM = "@ehazlett/vm/cloud-hypervisor";
  const NET = "@ehazlett/vm/network";
  const IMG = "@ehazlett/vm/image";
  const old = "2026-12-11T01:00:00.000Z";
  const fresh = "2026-12-11T11:30:00.000Z";
  const data = new DataNs([
    rec(VM, "e2e-aaaaaaaa-vm", old, { worker: "t1", nics: [] }),
    rec(VM, "e2e-bbbbbbbb-vm", fresh, { worker: "t1", nics: [] }),
    rec(VM, "web01", old, { worker: "hv1", nics: [] }),
    rec(VM, "e2e-not-a-run", old, { worker: "hv1", nics: [] }),
    rec(NET, "e2e-aaaaaaaa-t1", old),
    rec(NET, "e2e-bbbbbbbb-", fresh),
    rec(NET, "lan-hv1", old),
    rec(IMG, "e2e-aaaaaaaa-img-t1", old),
    rec(IMG, "ubuntu-24-04-hv1", old),
  ]);
  const e = env();
  const pick = (job: string, prefix: string, olderThanHours: number) =>
    (e.evaluate(forEachIn(wf, job), {
      data,
      inputs: { prefix, olderThanHours },
      run: { startedAt: START },
    }) as { modelName: string }[]).map((r) => r.modelName);
  assertEquals(pick("vms", "e2e-aaaaaaaa", 0), ["e2e-aaaaaaaa-vm"]);
  assertEquals(pick("vms", "e2e-bbbbbbbb", 0), ["e2e-bbbbbbbb-vm"]);
  assertEquals(pick("vms", "e2e-", 6), ["e2e-aaaaaaaa-vm"]);
  assertEquals(pick("vms", "e2e-", 0), ["e2e-aaaaaaaa-vm", "e2e-bbbbbbbb-vm"]);
  assertEquals(pick("networks", "e2e-", 6), ["e2e-aaaaaaaa-t1"]);
  assertEquals(pick("networks", "e2e-bbbbbbbb", 0), ["e2e-bbbbbbbb-"]);
  assertEquals(pick("images", "e2e-", 0), ["e2e-aaaaaaaa-img-t1"]);

  // The host comes from the name: <prefix>-<host>, <prefix>-img-<host>; local mode's is "".
  const net = wf.jobs.find((j) => j.name === "networks")!.steps[0];
  const host = (n: string) =>
    e.evaluate(expressions(net.target!)[0], { self: { n: { modelName: n } } });
  assertEquals(host("e2e-aaaaaaaa-t1"), "t1");
  assertEquals(host("e2e-bbbbbbbb-"), "");
  assertEquals(
    e.evaluate(expressions(net.labels!.e2e)[0], {
      self: { n: { modelName: "e2e-bbbbbbbb-" } },
    }),
    "",
  );
});

Deno.test("e2e teardown: nox deletes the VMs on an overlay bridge (with their overlay lease); vm's teardown deletes the rest, releasing only NAT leases", async () => {
  const wfs = await all();
  const VM = "@ehazlett/vm/cloud-hypervisor";
  const vm = (name: string, bridge: string | null) =>
    rec(VM, name, "2026-12-11T01:00:00.000Z", {
      worker: "t1",
      nics: bridge ? [{ bridge }] : [],
    });
  const data = new DataNs([
    vm("e2e-aaaaaaaa-a", "ov-x-1234"),
    vm("e2e-aaaaaaaa-b", "rz-x"),
    vm("e2e-aaaaaaaa-c", "e2aaaaaaaa"),
    vm("e2e-aaaaaaaa-d", null),
  ]);
  const e = env();
  const ctx = {
    data,
    inputs: { prefix: "e2e-aaaaaaaa", olderThanHours: 0 },
    run: { startedAt: START },
  };
  const outer = wfs.get("e2e-teardown.yaml")!;
  const picked = (e.evaluate(forEachIn(outer, "overlay-vms"), ctx) as {
    modelName: string;
  }[]).map((r) => r.modelName);
  assertEquals(picked, ["e2e-aaaaaaaa-a", "e2e-aaaaaaaa-b"]);
  const ovStep = outer.jobs.find((j) => j.name === "overlay-vms")!.steps[0];
  assertEquals(ovStep.task.workflowIdOrName, "@ehazlett/nox/delete-vm");
  assertEquals(
    outer.jobs.find((j) => j.name === "vms")!.dependsOn?.map((d) => d.job),
    ["overlay-vms"],
  );

  const inner = wfs.get("teardown.yaml")!;
  const s = inner.jobs.find((j) => j.name === "vms")!.steps[0];
  assertEquals(s.task.workflowIdOrName, "@ehazlett/vm/delete-vm");
  const task = s.task as unknown as { inputs: Record<string, string> };
  assert(!("overlay" in task.inputs), "vm's delete-vm has no overlay input");
  const net = expressions(task.inputs.network)[0];
  const v = (bridge: string | null) => ({
    v: {
      modelName: "e2e-aaaaaaaa-a",
      attributes: { nics: bridge ? [{ bridge }] : [] },
    },
  });
  assertEquals(e.evaluate(net, { self: v("ov-x-1234") }), "");
  assertEquals(e.evaluate(net, { self: v("rz-x") }), "");
  assertEquals(e.evaluate(net, { self: v("e2aaaaaaaa") }), "e2e-aaaaaaaa");
  assertEquals(e.evaluate(net, { self: v(null) }), "e2e-aaaaaaaa");
});

Deno.test("e2e gateway: refused when this serve has an edge that isn't a connected e2e worker", async () => {
  const wf = (await all()).get("gateway.yaml")!;
  const s = wf.jobs[0].steps.find((x) => x.name === "noedge")!;
  const EDGE = "@ehazlett/gateway/edge";
  const edge = (worker: string) =>
    rec(EDGE, `gateway-${worker}`, START, { worker, installed: true });
  const workers = new WorkersNs([
    { attributes: { name: "t1", labels: { e2e: "vm" } } },
    { attributes: { name: "t2", labels: { e2e: "vm" } } },
    { attributes: { name: "hv1", labels: {} } },
  ]);
  const e = env();
  const ok = (edges: ReturnType<typeof edge>[], host: string) =>
    e.evaluate(s.task.expr!, {
      data: new DataNs(edges),
      workers,
      inputs: { host },
    });
  assertEquals(ok([], "t1"), true);
  assertEquals(ok([edge("t2")], "t1"), true);
  assertEquals(ok([edge("t1")], "t1"), false, "the host is an edge already");
  assertEquals(ok([edge("hv1")], "t1"), false, "a fleet edge");
  assertEquals(ok([edge("gone")], "t1"), false, "an offline edge");
});

Deno.test("e2e: skip gates (Strata, two hosts) say why and don't fail the run", async () => {
  const wfs = await all();
  for (
    const [f, gate] of [
      ["volume-strata.yaml", "needs-strata"],
      ["two-host.yaml", "needs-two-hosts"],
    ]
  ) {
    const wf = wfs.get(f)!;
    const s = wf.jobs[0].steps[0] as Step & { allowFailure?: boolean };
    assertEquals(s.name, gate);
    assertEquals(s.allowFailure, true, f);
    assert(s.task.message!.startsWith("skipped:"), f);
    // Every later step but the teardown's carries the same gate as its guard.
    const g = `!(${s.task.expr})`;
    for (const j of wf.jobs.slice(1, -1)) {
      for (const st of j.steps) {
        assert(
          st.guard && expressions(st.guard)[0].includes(g),
          `${f} ${j.name}/${st.name} runs without the gate`,
        );
      }
    }
    const td = wf.jobs[wf.jobs.length - 1].steps[0];
    assert(expressions(td.guard!)[0].includes(g), `${f} teardown`);
  }
});

Deno.test("e2e teardown: a root disk whose VM record is gone is deleted on the run's only host, else left to verify", async () => {
  const wf = (await all()).get("teardown.yaml")!;
  const s = wf.jobs.find((j) => j.name === "disks")!.steps[0];
  const VM = "@ehazlett/vm/cloud-hypervisor";
  const DISK = "@ehazlett/vm/disk";
  const IMG = "@ehazlett/vm/image";
  const NET = "@ehazlett/vm/network";
  const t = "2026-12-11T11:00:00.000Z";
  const e = env();
  const data = new DataNs([
    rec(VM, "e2e-aaaaaaaa-b", t),
    rec(DISK, "e2e-aaaaaaaa-b-root", t),
    rec(DISK, "e2e-aaaaaaaa-vm-root", t),
    rec(DISK, "e2e-cccccccc-a-root", t),
    rec(DISK, "web01-root", t),
    rec(IMG, "e2e-aaaaaaaa-img-t1", t),
    rec(NET, "e2e-aaaaaaaa-t1", t),
    rec(IMG, "e2e-cccccccc-img-t1", t),
    rec(IMG, "e2e-cccccccc-img-t2", t),
  ]);
  const ctx = (d: string) => ({
    data,
    inputs: { prefix: "e2e-", olderThanHours: 0 },
    run: { startedAt: START },
    self: { d: { modelName: d } },
  });
  const picked = (e.evaluate(
    expressions(s.forEach!.in)[0],
    ctx(""),
  ) as { modelName: string }[]).map((r) => r.modelName);
  // e2e-aaaaaaaa-b still has its VM: delete-vm deletes its disk.
  assertEquals(picked, ["e2e-aaaaaaaa-vm-root", "e2e-cccccccc-a-root"]);
  const target = (d: string) => e.evaluate(expressions(s.target!)[0], ctx(d));
  const skip = (d: string) => e.evaluate(expressions(s.guard!)[0], ctx(d));
  assertEquals(target("e2e-aaaaaaaa-vm-root"), "t1");
  assertEquals(skip("e2e-aaaaaaaa-vm-root"), false);
  assertEquals(skip("e2e-cccccccc-a-root"), true, "two hosts: which one?");
  const local = new DataNs([rec(NET, "e2e-dddddddd-", t)]);
  assertEquals(
    e.evaluate(expressions(s.target!)[0], {
      ...ctx("e2e-dddddddd-vm-root"),
      data: local,
    }),
    "",
  );
});
