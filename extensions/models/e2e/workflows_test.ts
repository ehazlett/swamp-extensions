/**
 * The e2e suites (workflows/): every expression parses with swamp's CEL
 * library; every suite's teardown runs whatever happened before it (`always`);
 * host inputs default to "" (refused: a caller names a worker, or `local` for
 * local mode) and no suite step a caller places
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
    inputs?: Record<string, unknown>;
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
    required?: string[];
    properties?: Record<string, { default?: unknown; pattern?: string }>;
  };
  jobs: Job[];
};

/** Every e2e suite (workflows/), by file name. */
const DIR = new URL("./workflows/", import.meta.url);

async function all(): Promise<Map<string, Workflow>> {
  const out = new Map<string, Workflow>();
  for await (const e of Deno.readDir(DIR)) {
    if (!e.isFile || !e.name.endsWith(".yaml")) continue;
    out.set(
      e.name,
      parse(await Deno.readTextFile(new URL(e.name, DIR))) as Workflow,
    );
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
      // A record with no name (rec's default) matches any name the query asks for.
      const names = [...q.matchAll(/\bname == "([^"]+)"/g)].map((m) => m[1]);
      return d.records.filter((r) =>
        types.includes(r.modelType as string) &&
        (!names.length || r.name === "" || names.includes(r.name as string))
      );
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

Deno.test("e2e: has() takes a field of a variable, never of a call (swamp rejects has(data.latest(...).x))", async () => {
  for (const [file, wf] of await all()) {
    for (const s of strings(wf)) {
      for (const x of expressions(s)) {
        assert(!/\bhas\(\s*[a-z]+\.[a-z]+\(/i.test(x), `${file}: ${x}`);
      }
    }
    for (const j of wf.jobs) {
      for (const st of j.steps) {
        const x = st.task.expr ?? "";
        assert(
          !/\bhas\(\s*[a-z]+\.[a-z]+\(/i.test(x),
          `${file} ${st.name}: ${x}`,
        );
      }
    }
  }
});

const SUITES = [
  "vm-lifecycle.yaml",
  "vm.yaml",
  "volume-strata.yaml",
  "gateway.yaml",
  "gateway-access.yaml",
  "two-host.yaml",
  "lb.yaml",
  "upgrade.yaml",
  "volume-strata-standalone.yaml",
  "lb-standalone.yaml",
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
      /^@ehazlett\/e2e\/(vm-teardown|teardown|lb-teardown|volume-strata-teardown)$/
        .test(
          td.task.workflowIdOrName!,
        ),
      f,
    );
  }
});

Deno.test('e2e: host inputs default to "" (the caller chooses), prefixes are e2e-<8>', async () => {
  for (const [f, wf] of await all()) {
    const props = wf.inputs?.properties ?? {};
    // The upgrade suites span two code versions, and the lb suites' overlay VM helpers are
    // called with the suite's host: they require a host (no local mode of their own).
    const required = /^(upgrade(-setup)?|lb-overlay-vm(-delete)?)\.yaml$/
      .test(f);
    for (const h of ["host", "hostA", "hostB"]) {
      if (!(h in props)) continue;
      if (required) {
        assert(wf.inputs?.required?.includes(h), `${f} ${h} not required`);
      } else assertEquals(props[h].default, "", `${f} ${h}`);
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
        // target "" (no labels) pins a step to the serve, e.g. one that deletes vault keys.
        const local = s.target === "" && !s.labels;
        if (s.task.type !== "behavior" || s.target === undefined || local) {
          continue;
        }
        assert(s.labels?.e2e, `${f} ${j.name}/${s.name} has no e2e label`);
        assert(
          s.labels.e2e === "vm" || s.labels.e2e.includes('"vm"'),
          `${f} ${j.name}/${s.name}: ${s.labels.e2e}`,
        );
      }
    }
  }
});

Deno.test("e2e: a step placed on a host drops the e2e label for the host local (local mode)", async () => {
  const e = new Environment({
    unlistedVariablesAreDyn: true,
    enableOptionalTypes: true,
    homogeneousAggregateLiterals: false,
  });
  const SIMPLE = /^([A-Za-z_][A-Za-z0-9_.]*) == "local" \? "" : \1$/;
  // The upgrade suites have no local mode.
  const noLocal = /^upgrade(-setup)?\.yaml$/;
  for (const [f, wf] of await all()) {
    if (noLocal.test(f)) continue;
    for (const j of wf.jobs) {
      for (const s of j.steps) {
        if (!s.target || !s.labels?.e2e) continue;
        const path = expressions(s.target)[0]?.match(SIMPLE)?.[1];
        if (!path) continue;
        const at = (v: string) => {
          const parts = path.split(".");
          let o: unknown = v;
          for (const k of parts.slice(1).reverse()) o = { [k]: o };
          return { [parts[0]]: o };
        };
        const label = (v: string) => {
          const x = expressions(s.labels!.e2e);
          return x.length ? e.evaluate(x[0], at(v)) : s.labels!.e2e;
        };
        const where = `${f} ${j.name}/${s.name}`;
        assertEquals(label("local"), "", `${where}: label on local`);
        assertEquals(label("sw-1"), "vm", `${where}: label on a worker`);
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

Deno.test("e2e teardown: an overlay lease whose VM was never made is released before the overlay goes (nox's and lb's)", async () => {
  const wfs = await all();
  const OV = "@ehazlett/network/overlay";
  const at = "2026-12-11T01:00:00.000Z";
  const lease = (net: string, name: string, kind = "attachment") => ({
    ...rec(OV, `overlay-${net}`, at, { network: net, name, kind }),
    name: `lease-${name}`,
  });
  const data = new DataNs([
    {
      ...rec("@ehazlett/vm/cloud-hypervisor", "e2e-aaaaaaaa-web2", at),
      name: "vm",
    },
    lease("e2e-aaaaaaaa", "e2e-aaaaaaaa-web1"),
    lease("e2e-aaaaaaaa", "e2e-aaaaaaaa-web2"),
    lease("e2e-aaaaaaaa", "e2e-aaaaaaaa-gw", "gateway"),
    lease("e2e-bbbbbbbb", "e2e-bbbbbbbb-web1"),
    {
      ...rec(OV, "overlay-e2e-aaaaaaaa", at, { name: "e2e-aaaaaaaa" }),
      name: "network",
    },
  ]);
  const ctx = {
    data,
    inputs: { prefix: "e2e-aaaaaaaa", olderThanHours: 0 },
    run: { startedAt: START },
  };
  for (const f of ["teardown.yaml", "lb-teardown.yaml"]) {
    const wf = wfs.get(f)!;
    const picked = (env().evaluate(forEachIn(wf, "overlay-leases"), ctx) as {
      attributes: { name: string };
    }[]).map((r) => r.attributes.name);
    assertEquals(picked, ["e2e-aaaaaaaa-web1"], f);
    const deps = (job: string) =>
      wf.jobs.find((j) => j.name === job)!.dependsOn?.map((d) => d.job);
    assertEquals(deps("overlay-leases"), ["vms"], f);
    assertEquals(deps("overlays"), ["overlay-leases"], f);
  }
});

Deno.test("vm teardown forgets failed transfers without images on the serve and verifies none remain", async () => {
  const wf = (await all()).get("vm-teardown.yaml")!;
  const transfer = (name: string) => ({
    ...rec("@ehazlett/vm/image", name, START),
    name: "transfer",
  });
  const failed = transfer("e2e-aaaaaaaa-img-first");
  const present = transfer("e2e-aaaaaaaa-img-second");
  const data = new DataNs(
    [failed, present, transfer("e2e-bbbbbbbb-img-other")],
    { [`${present.modelName}/image`]: {} },
  );
  const ctx = {
    data,
    inputs: { prefix: "e2e-aaaaaaaa", olderThanHours: 0 },
    run: { startedAt: START },
  };
  const e = env();
  assertEquals(e.evaluate(forEachIn(wf, "transfers"), ctx), [{
    modelName: failed.modelName,
  }]);
  const job = wf.jobs.find((j) => j.name === "transfers")!;
  assertEquals(job.steps[0].target, "");
  assertEquals(job.dependsOn, [{
    job: "images",
    condition: { type: "always" },
  }]);
  const verify = wf.jobs.find((j) => j.name === "verify")!;
  assertEquals(
    e.evaluate(verify.steps[0].task.expr!, {
      ...ctx,
      data: new DataNs([failed]),
    }),
    false,
  );
});

Deno.test("e2e teardown: a run's prefix picks only its own VMs, networks and images; the sweep only stale e2e ones", async () => {
  const wf = (await all()).get("vm-teardown.yaml")!;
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
    rec(NET, "e2e-bbbbbbbb-local", fresh),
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
  assertEquals(pick("networks", "e2e-bbbbbbbb", 0), ["e2e-bbbbbbbb-local"]);
  assertEquals(pick("images", "e2e-", 0), ["e2e-aaaaaaaa-img-t1"]);

  // The host comes from the name: <prefix>-<host>, <prefix>-img-<host>; local mode's is "local".
  const net = wf.jobs.find((j) => j.name === "networks")!.steps[0];
  const host = (n: string) =>
    e.evaluate(expressions(net.target!)[0], { self: { n: { modelName: n } } });
  assertEquals(host("e2e-aaaaaaaa-t1"), "t1");
  assertEquals(host("e2e-bbbbbbbb-local"), "");
  assertEquals(
    e.evaluate(expressions(net.labels!.e2e)[0], {
      self: { n: { modelName: "e2e-bbbbbbbb-local" } },
    }),
    "",
  );
});

Deno.test("e2e teardown: vm's console-keys job forgets only the prefix's console keys whose VM is gone (on the serve), and verify counts them", async () => {
  const wf = (await all()).get("vm-teardown.yaml")!;
  const VM = "@ehazlett/vm/cloud-hypervisor";
  const old = "2026-12-11T01:00:00.000Z";
  const fresh = "2026-12-11T11:30:00.000Z";
  const named = (name: string, modelName: string, at: string) => ({
    ...rec(VM, modelName, at),
    name,
  });
  const data = new DataNs([
    named("vm", "e2e-aaaaaaaa-vm", old),
    named("consoleKey", "e2e-aaaaaaaa-vm", old), // its VM is still here
    named("consoleKey", "e2e-aaaaaaaa-gone", old),
    named("consoleKey", "e2e-bbbbbbbb-gone", fresh),
    named("consoleKey", "web01", old),
    named("consoleKey", "e2e-not-a-run", old),
  ]);
  const e = env();
  const pick = (prefix: string, olderThanHours: number) =>
    (e.evaluate(forEachIn(wf, "console-keys"), {
      data,
      inputs: { prefix, olderThanHours },
      run: { startedAt: START },
    }) as { modelName: string }[]).map((r) => r.modelName);
  assertEquals(pick("e2e-aaaaaaaa", 0), ["e2e-aaaaaaaa-gone"]);
  assertEquals(pick("e2e-", 6), ["e2e-aaaaaaaa-gone"]);
  assertEquals(pick("e2e-", 0), ["e2e-aaaaaaaa-gone", "e2e-bbbbbbbb-gone"]);

  const job = wf.jobs.find((j) => j.name === "console-keys")!;
  assertEquals(job.steps[0].target, "", "a worker can't delete vault keys");
  assertEquals(job.dependsOn, [{ job: "vms", condition: { type: "always" } }]);
  const verify = wf.jobs.find((j) => j.name === "verify")!;
  assert(verify.dependsOn!.some((d) => d.job === "console-keys"));
  const left = (recs: Record<string, unknown>[]) =>
    e.evaluate(verify.steps[0].task.expr!, {
      data: new DataNs(recs),
      inputs: { prefix: "e2e-aaaaaaaa", olderThanHours: 0 },
      run: { startedAt: START },
    });
  assertEquals(left([named("consoleKey", "e2e-aaaaaaaa-gone", old)]), false);
  assertEquals(left([named("migration", "e2e-aaaaaaaa-gone", old)]), true);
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
  const outer = wfs.get("teardown.yaml")!;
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

  const inner = wfs.get("vm-teardown.yaml")!;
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

Deno.test("e2e teardown: a run's prefix picks only its own certificates (route gone), then its CA; the sweep only stale ones", async () => {
  const wfs = await all();
  const CERT = "@ehazlett/pki/certificate";
  const CA = "@ehazlett/pki/ca";
  const old = "2026-12-11T01:00:00.000Z";
  const fresh = "2026-12-11T11:30:00.000Z";
  const data = new DataNs([
    rec(CERT, "cert-e2e-aaaaaaaa-web", old),
    rec(CERT, "cert-e2e-aaaaaaaa-api", old),
    rec(CERT, "cert-e2e-bbbbbbbb-web", fresh),
    rec(CERT, "cert-ui", old),
    rec(CERT, "cert-wild-e2e-aaaaaaaa", old),
    rec(CERT, "cert-e2e-not-a-run", old),
    rec(CA, "ca-e2e-aaaaaaaa", old),
    rec(CA, "ca-e2e-bbbbbbbb", fresh),
    rec(CA, "ca-nox", old),
    rec(CA, "ca-e2e-aaaaaaaa-x", old),
  ], {
    // cert-e2e-aaaaaaaa-api's route is still there (its removal failed).
    "gateway-routes/routes": {
      attributes: { routes: [{ name: "e2e-aaaaaaaa-api" }, { name: "ui" }] },
    },
  });
  const e = env();
  for (const f of ["teardown.yaml", "lb-teardown.yaml"]) {
    const wf = wfs.get(f)!;
    const pick = (job: string, prefix: string, olderThanHours: number) =>
      (e.evaluate(forEachIn(wf, job), {
        data,
        inputs: { prefix, olderThanHours },
        run: { startedAt: START },
      }) as { modelName: string }[]).map((r) => r.modelName);
    assertEquals(pick("certificates", "e2e-aaaaaaaa", 0), [
      "cert-e2e-aaaaaaaa-web",
    ], f);
    assertEquals(pick("certificates", "e2e-bbbbbbbb", 0), [
      "cert-e2e-bbbbbbbb-web",
    ], f);
    assertEquals(pick("certificates", "e2e-", 6), ["cert-e2e-aaaaaaaa-web"], f);
    assertEquals(pick("cas", "e2e-aaaaaaaa", 0), ["ca-e2e-aaaaaaaa"], f);
    assertEquals(pick("cas", "e2e-", 6), ["ca-e2e-aaaaaaaa"], f);
    assertEquals(
      pick("cas", "e2e-", 0),
      ["ca-e2e-aaaaaaaa", "ca-e2e-bbbbbbbb"],
      f,
    );

    // Routes, then certificates, then CAs, then verify; each runs whatever
    // happened before it, and each delete is the pki type's own.
    const job = (n: string) => wf.jobs.find((j) => j.name === n)!;
    assertEquals(job("certificates").dependsOn, [
      { job: "routes", condition: { type: "always" } },
    ], f);
    assertEquals(job("cas").dependsOn, [
      { job: "certificates", condition: { type: "always" } },
    ], f);
    assert(job("verify").dependsOn!.some((d) => d.job === "cas"), f);
    for (const [n, type] of [["certificates", CERT], ["cas", CA]]) {
      const t = job(n).steps[0].task as unknown as Record<string, string>;
      assertEquals([t.behaviorType, t.methodName], [type, "delete"], f);
    }

    // verify reports what is left: here the certificate whose route stayed.
    const left = job("verify").steps.find((s) => s.name === "no-pki-left")!;
    const ok = (prefix: string, olderThanHours: number, d = data) =>
      e.evaluate(left.task.expr!, {
        data: d,
        inputs: { prefix, olderThanHours },
        run: { startedAt: START },
      });
    assertEquals(ok("e2e-aaaaaaaa", 0), false, f);
    assertEquals(
      ok(
        "e2e-aaaaaaaa",
        0,
        new DataNs(
          data.records.filter((r) => !String(r.modelName).includes("aaaaaaaa")),
        ),
      ),
      true,
      f,
    );
    assertEquals(
      ok(
        "e2e-",
        6,
        new DataNs([rec(CA, "ca-e2e-bbbbbbbb", fresh), rec(CA, "ca-nox", old)]),
      ),
      true,
      f,
    );
  }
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
      ["volume-strata-standalone.yaml", "needs-strata"],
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
  const wf = (await all()).get("vm-teardown.yaml")!;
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
  const local = new DataNs([rec(NET, "e2e-dddddddd-local", t)]);
  assertEquals(
    e.evaluate(expressions(s.target!)[0], {
      ...ctx("e2e-dddddddd-vm-root"),
      data: local,
    }),
    "",
  );
});

/** The standalone suites: a package (and those it needs) without nox. */
const STANDALONE = [
  "vm.yaml",
  "volume-strata-standalone.yaml",
  "lb-standalone.yaml",
];

/** Every workflow of the family by name, with what it calls. */
async function catalog(): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const root = new URL("../", import.meta.url);
  async function walk(dir: URL) {
    for await (const e of Deno.readDir(dir)) {
      if (e.isDirectory) await walk(new URL(`${e.name}/`, dir));
      else if (
        e.name.endsWith(".yaml") && dir.pathname.includes("/workflows/")
      ) {
        const text = await Deno.readTextFile(new URL(e.name, dir));
        const name = text.match(/^name:[ \t]*"([^"]+)"/m)?.[1];
        if (!name) continue;
        out.set(
          name,
          [
            ...text.matchAll(
              /^[ \t-]*(?:workflowIdOrName|behaviorType):[ \t]*"([^"]+)"/gm,
            ),
          ].map((m) => m[1]),
        );
      }
    }
  }
  await walk(root);
  return out;
}

Deno.test("e2e: the standalone suites reach no nox workflow or type, however deep", async () => {
  const wfs = await all();
  const cat = await catalog();
  for (const f of STANDALONE) {
    const start = wfs.get(f)!.name;
    const seen = new Set<string>();
    const path = new Map<string, string>([[start, start]]);
    const todo = [start];
    while (todo.length) {
      const w = todo.pop()!;
      for (const c of cat.get(w) ?? []) {
        assert(
          !c.startsWith("@ehazlett/nox/"),
          `${f}: ${path.get(w)} → ${c}`,
        );
        if (seen.has(c) || !cat.has(c)) continue;
        seen.add(c);
        path.set(c, `${path.get(w)} → ${c}`);
        todo.push(c);
      }
    }
    assert(seen.size > 3, `${f}: only ${seen.size} calls followed`);
  }
});

Deno.test("e2e: the standalone suites check that nox is out of reach first", async () => {
  const wfs = await all();
  for (const f of STANDALONE) {
    const calls = wfs.get(f)!.jobs.flatMap((j) =>
      j.steps.map((s) => s.task.workflowIdOrName)
    );
    const first = calls.indexOf("@ehazlett/e2e/vm-nonox");
    assert(first !== -1, `${f} doesn't run vm-nonox`);
    const preflight = calls.indexOf("@ehazlett/e2e/vm-preflight");
    assert(
      preflight === -1 || first < preflight,
      `${f}: vm-nonox after preflight`,
    );
  }
});

Deno.test("every workflow: a ${{ expression }} has no }} inside it (it would end there and pass the rest on as text)", async () => {
  const bad: string[] = [];
  const root = new URL("../", import.meta.url).pathname;
  for await (const pkg of Deno.readDir(root)) {
    if (!pkg.isDirectory) continue;
    const walk = async (dir: string) => {
      for await (const e of Deno.readDir(dir)) {
        const p = `${dir}/${e.name}`;
        if (e.isDirectory) await walk(p);
        else if (p.includes("/workflows/") && p.endsWith(".yaml")) {
          (await Deno.readTextFile(p)).split("\n").forEach((line, i) => {
            const opens = line.split("${{").length - 1;
            const closes = line.split("}}").length - 1;
            if (opens && closes > opens) bad.push(`${p}:${i + 1}`);
          });
        }
      }
    };
    await walk(`${root}${pkg.name}`);
  }
  assertEquals(bad, []);
});

Deno.test("e2e gateway-access: each check wants exactly the clients its rules let in, and takes no failure for a refusal", async () => {
  const wf = (await all()).get("gateway-access.yaml")!;
  const e = env();
  const SOURCES = ["127.0.0.2", "127.0.0.3", "127.0.0.4"];
  const passes = (job: string, outcome: (s: string) => string, n = 3) =>
    e.evaluate(
      wf.jobs.find((j) => j.name === job)!.steps.find((s) =>
        s.name === "check"
      )!.task.expr!,
      {
        inputs: { host: "t1" },
        data: new DataNs([], {
          [`testhost-t1/clients-${job}`]: {
            attributes: {
              results: SOURCES.slice(0, n).map((source) => ({
                source,
                https: { a: outcome(source), b: outcome(source) },
                tcp: outcome(source),
                detail: "",
              })),
            },
          },
        }),
      },
    );
  for (
    const [job, served] of [
      ["open", SOURCES],
      ["subnet", SOURCES.slice(0, 2)],
      ["nobody", []],
      ["reopen", SOURCES],
    ] as [string, string[]][]
  ) {
    const right = (s: string) => served.includes(s) ? "served" : "refused";
    assertEquals(passes(job, right), true, job);
    assertEquals(passes(job, right, 2), false, `${job}: a client missing`);
    assertEquals(passes(job, () => "failed"), false, `${job}: all failed`);
    assertEquals(
      passes(job, (s) => right(s) === "served" ? "refused" : "served"),
      false,
      `${job}: the other way round`,
    );
  }
});

Deno.test("e2e lb teardown: what a run published without a load balancer goes, and verify says when it didn't", async () => {
  const wf = (await all()).get("lb-teardown.yaml")!;
  const e = env();
  const P = "e2e-aaaaaaaa";
  const tables = (lb: string) => ({
    "gateway-routes/routes": { attributes: { routes: [{ name: `lb-${lb}` }] } },
    "gateway-routes/ports": { attributes: { ports: [{ lb }] } },
    "gateway-routes/access": { attributes: { lbs: [{ lb, rules: [] }] } },
  });
  const ctx = (latest: Record<string, unknown>, prefix = P) => ({
    data: new DataNs([], latest),
    inputs: { prefix, olderThanHours: 0 },
  });
  const step = (job: string, name: string) =>
    wf.jobs.find((j) => j.name === job)!.steps.find((s) => s.name === name)!;
  // A guard that holds skips its step.
  const skipped = (c: Record<string, unknown>) =>
    [
      step("published", "route"),
      step("published", "ports"),
      step("access", "remove"),
    ].map((s) => e.evaluate(expressions(s.guard!)[0], c));
  assertEquals(skipped(ctx(tables(P))), [false, false, false]);
  assertEquals(skipped(ctx({})), [true, true, true], "nothing published");
  assertEquals(skipped(ctx(tables("shop"))), [true, true, true], "another's");
  assertEquals(
    skipped(ctx(tables(P), "e2e-")),
    [true, true, true],
    "the sweep's prefix is no one run's",
  );
  assertEquals(
    skipped(ctx({ ...tables(P), [`loadbalancer-${P}/spec`]: {} })),
    [true, true, true],
    "a load balancer that is still there keeps its rules",
  );
  const none = step("verify", "published-none").task.expr!;
  assertEquals(e.evaluate(none, ctx({})), true);
  assertEquals(e.evaluate(none, ctx(tables("shop"))), true);
  for (
    const k of Object.keys(tables(P)) as (keyof ReturnType<typeof tables>)[]
  ) {
    assertEquals(e.evaluate(none, ctx({ [k]: tables(P)[k] })), false, k);
  }
  const deps = (job: string) =>
    wf.jobs.find((j) => j.name === job)!.dependsOn?.map((d) => d.job);
  assertEquals(deps("routes"), ["published"]);
  assertEquals(deps("access"), ["routes"]);
  assert(deps("verify")!.includes("access"));
});

Deno.test("e2e preflight: an aarch64 host with /dev/kvm is fit; nested is only checked when a suite asks", async () => {
  const wf = (await all()).get("vm-preflight.yaml")!;
  const e = env();
  // CEL's int is a BigInt here; a plain number is a double.
  const GiB = 1073741824n;
  const defaults = Object.fromEntries(
    Object.entries(wf.inputs!.properties!).map((
      [k, p],
    ) => [k, typeof p.default === "number" ? BigInt(p.default) : p.default]),
  );
  const failed = (
    inputs: Record<string, unknown>,
    capabilities: Record<string, unknown>,
  ) => {
    const ctx = {
      inputs: { ...defaults, host: "t1", ...inputs },
      data: new DataNs([], {
        "host-t1/host": {
          attributes: {
            capabilities: { noxHost: { version: "1" }, ...capabilities },
            memoryAvailableBytes: 8n * GiB,
            storage: { freeBytes: 40n * GiB },
            missingTools: [],
          },
        },
      }),
    };
    return wf.jobs.find((j) => j.name === "fit")!.steps.filter((s) =>
      !(s.guard && e.evaluate(expressions(s.guard)[0], ctx) === true) &&
      e.evaluate(s.task.expr!, ctx) !== true
    ).map((s) => s.name);
  };
  // What vm/host reports on aarch64: KVM, and never nested.
  assertEquals(failed({}, { kvm: true, nested: false }), []);
  assertEquals(failed({}, { kvm: false, nested: false }), ["kvm"]);
  assertEquals(failed({ nested: true }, { kvm: true, nested: false }), [
    "nested",
  ]);
  assertEquals(failed({ nested: true }, { kvm: true, nested: true }), []);
});

Deno.test("e2e: a suite that makes a VM with nested on asks the preflight for it", async () => {
  for (const [f, wf] of await all()) {
    const steps = wf.jobs.flatMap((j) => j.steps);
    const asks = (s: Step) =>
      ![undefined, false, ""].includes(
        s.task.inputs?.nested as undefined,
      );
    const preflight = (s: Step) =>
      s.task.workflowIdOrName === "@ehazlett/e2e/vm-preflight";
    if (steps.some((s) => !preflight(s) && asks(s))) {
      assert(steps.some((s) => preflight(s) && asks(s)), f);
    }
  }
});
