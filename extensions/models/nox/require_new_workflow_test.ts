/**
 * `requireNew` in the workflows that create a VM, a load balancer or a Strata
 * volume: declared after the inputs they had, false by default, passed on by
 * every caller (swamp ignores an input a workflow doesn't declare, without a
 * word), and checked before any step that makes, leases or records something.
 * The asserts and guards are evaluated as swamp does (the same CEL library and
 * options, `data.latest` null on a miss).
 *
 * And, with the same means, who may reach a load balancer (its access rules):
 * stored before the load balancer is, moved by a rename before anything else
 * is, and never replaced by a run that doesn't name any.
 */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { Environment } from "npm:@marcbachmann/cel-js@7.6.1";
import { behavior as gatewayRoutes } from "../gateway/gateway-routes.ts";

type Step = {
  name: string;
  guard?: string;
  target?: string;
  dependsOn?: { step: string; condition: unknown }[];
  task: {
    type: string;
    expr?: string;
    message?: string;
    workflowIdOrName?: string;
    behaviorType?: string;
    behaviorName?: string;
    methodName?: string;
    globalArgs?: unknown;
    inputs?: Record<string, unknown>;
  };
};
type Workflow = {
  name: string;
  target?: string;
  inputs: {
    properties: Record<string, { type: string; default?: unknown }>;
  };
  jobs: { name: string; dependsOn?: { job: string }[]; steps: Step[] }[];
};

const FILES = {
  "nox create-vm": "./workflows/create-vm.yaml",
  "vm create-vm": "../vm/workflows/create-vm.yaml",
  "lb-create": "../lb/workflows/lb-create.yaml",
  "lb-rename": "../lb/workflows/lb-rename.yaml",
  "volume-create": "../volume/strata/workflows/volume-create.yaml",
  "volume-clone": "../volume/strata/workflows/volume-clone.yaml",
};
const read = async (k: keyof typeof FILES) =>
  parse(
    await Deno.readTextFile(new URL(FILES[k], import.meta.url)),
  ) as Workflow;

class DataNs {
  constructor(readonly recs: Record<string, unknown>) {}
}
function evalIn(
  expr: string,
  inputs: unknown,
  recs: Record<string, unknown> = {},
  steps: unknown = {},
): unknown {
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
  return e.evaluate(expr, { inputs, steps, data: new DataNs(recs) });
}
const unwrap = (s: string) =>
  s.replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "");
const PASS = "${{ inputs.requireNew }}";

const inputs = {
  id: "",
  name: "web",
  host: "hv-1",
  network: "lan",
  overlay: "",
  to: "copy",
  requireNew: true,
};

for (const k of Object.keys(FILES) as (keyof typeof FILES)[]) {
  Deno.test(`${k}: requireNew is its last input, a boolean, false by default`, async () => {
    const props = (await read(k)).inputs.properties;
    assertEquals(Object.keys(props).at(-1), "requireNew");
    assertEquals(props.requireNew.type, "boolean");
    assertEquals(props.requireNew.default, false);
  });
}

/** What each workflow hands the flag to. */
const PASSES: Record<string, string[]> = {
  "nox create-vm": ["provision/vm"],
  "vm create-vm": ["provision/volume", "provision/vm-create"],
  "lb-create": ["spec/set", "vm/create"],
  "lb-rename": ["create/create"],
  "volume-create": ["create/strata"],
  "volume-clone": ["clone/clone", "clone/adopt"],
};
for (const k of Object.keys(FILES) as (keyof typeof FILES)[]) {
  Deno.test(`${k}: passes requireNew to every step that creates`, async () => {
    const wf = await read(k);
    const got = wf.jobs.flatMap((j) =>
      j.steps.filter((s) => s.task.inputs?.requireNew !== undefined).map(
        (s) => {
          assertEquals(s.task.inputs!.requireNew, PASS, s.name);
          return `${j.name}/${s.name}`;
        },
      )
    );
    assertEquals(got, PASSES[k]);
  });
}

type Check = {
  step: string;
  /** The record it refuses, and inputs it is skipped for besides the flag off. */
  record?: string;
  skipped?: Record<string, unknown>;
  /** checkNew: the VM it looks for. */
  vm?: string;
};
const CHECKS: Record<string, { in?: object; checks: Check[] }> = {
  "nox create-vm": {
    in: { overlay: "apps" },
    checks: [
      {
        step: "new-lease-check",
        record: "overlay-apps/lease-web",
        skipped: { overlay: "" },
      },
      { step: "new-check", vm: "web" },
    ],
  },
  "vm create-vm": {
    checks: [
      {
        step: "new-lease-check",
        record: "lan-hv-1/lease-web",
        // Its caller made the lease it passes as nic: the run mustn't refuse itself.
        skipped: { network: "" },
      },
      { step: "new-check", vm: "web" },
    ],
  },
  "lb-create": {
    in: { network: "apps" },
    checks: [
      { step: "record-check", record: "loadbalancer-web/spec" },
      { step: "lease-check", record: "overlay-apps/lease-lb-web" },
      { step: "vm-check", vm: "lb-web" },
    ],
  },
  "volume-create": {
    checks: [{ step: "record-check", record: "vol-web/volume" }],
  },
  "volume-clone": {
    checks: [{ step: "record-check", record: "vol-copy/volume" }],
  },
};

for (const [k, want] of Object.entries(CHECKS)) {
  Deno.test(`${k}: with requireNew, what exists is refused; without it the checks are skipped`, async () => {
    const wf = await read(k as keyof typeof FILES);
    const ins = { ...inputs, ...want.in };
    for (const c of want.checks) {
      const s = wf.jobs[0].steps.find((s) => s.name === c.step)!;
      const skips = (o: object) => evalIn(unwrap(s.guard!), { ...ins, ...o });
      assertEquals(skips({}), false, `${c.step} runs`);
      assertEquals(skips({ requireNew: false }), true, `${c.step} skipped`);
      if (c.skipped) assertEquals(skips(c.skipped), true);
      if (c.record) {
        assertEquals(s.task.type, "assert");
        const ok = (recs: Record<string, unknown>) =>
          evalIn(s.task.expr!, ins, recs);
        assertEquals(ok({}), true, "nothing there");
        assertEquals(ok({ [c.record]: { attributes: {} } }), false, c.record);
        const msg = s.task.message!.replace(
          /\$\{\{(.*?)\}\}/g,
          (_, e: string) => String(evalIn(e.trim(), ins)),
        );
        assert(msg.includes("already exists"), msg);
        assert(msg.includes("asked for a new one"), msg);
        assert(msg.includes("Nothing was changed"), msg);
      } else {
        assertEquals(s.task.behaviorType, "@ehazlett/vm/cloud-hypervisor");
        assertEquals(s.task.methodName, "checkNew");
        assertEquals(evalIn(unwrap(s.task.behaviorName!), ins), c.vm);
        // globalArgs would rewrite the definition of a VM that exists.
        assertEquals(s.task.globalArgs, undefined);
        const target = s.target ?? wf.target!;
        assertEquals(evalIn(unwrap(target), ins), "hv-1", "on the VM's host");
      }
    }
  });

  Deno.test(`${k}: when a check refuses, no other step or job runs`, async () => {
    const wf = await read(k as keyof typeof FILES);
    const ids = wf.jobs[0].steps.filter((s) => s.name === "id-check");
    const checks = [
      ...ids.map((s) => s.name),
      ...want.checks.map((c) => c.step),
    ]
      .map((n) => `${wf.jobs[0].name}/${n}`);
    for (const c of checks) {
      assertEquals(
        ranWhen(wf, c).filter((s) =>
          // nested-check only asserts, too.
          !checks.includes(s) && s !== "provision/nested-check"
        ),
        [],
        `after ${c} refuses`,
      );
    }
  });
}

/**
 * The steps swamp starts when `failing` (job/step) fails: a step or job starts
 * when each of its conditions holds, and one that didn't start is `skipped`,
 * which a `succeeded or skipped` condition lets through whatever the reason.
 */
function ranWhen(wf: Workflow, failing: string): string[] {
  type Cond = { type: string; conditions?: Cond[] };
  const holds = (c: Cond, status: string): boolean => {
    if (c.type === "or") return c.conditions!.some((x) => holds(x, status));
    if (c.type === "always") return true;
    if (c.type === "completed") return status !== "skipped";
    assert(["succeeded", "skipped", "failed"].includes(c.type), c.type);
    return c.type === status;
  };
  const ran: string[] = [];
  const settle = (
    names: string[],
    depsOf: (n: string) => [string, unknown][],
    run: (n: string) => string,
  ) => {
    const done = new Map<string, string>();
    while (done.size < names.length) {
      const next = names.find((n) =>
        !done.has(n) && depsOf(n).every(([d]) => done.has(d))
      )!;
      assert(next, "a cycle, or a dependency that isn't there");
      const ok = depsOf(next).every(([d, c]) => holds(c as Cond, done.get(d)!));
      done.set(next, ok ? run(next) : "skipped");
    }
    return done;
  };
  const jobs = new Map(wf.jobs.map((j) => [j.name, j]));
  settle(
    [...jobs.keys()],
    (n) =>
      (jobs.get(n)!.dependsOn ?? []).map((d) => [
        d.job,
        (d as { condition?: unknown }).condition,
      ]),
    (n) => {
      const steps = new Map(jobs.get(n)!.steps.map((s) => [s.name, s]));
      const done = settle(
        [...steps.keys()],
        (m) =>
          (steps.get(m)!.dependsOn ?? []).map((d) => [d.step, d.condition]),
        (m) => {
          ran.push(`${n}/${m}`);
          return `${n}/${m}` === failing ? "failed" : "succeeded";
        },
      );
      const all = [...done.values()];
      return all.includes("failed")
        ? "failed"
        : all.every((x) => x === "skipped")
        ? "skipped"
        : "succeeded";
    },
  );
  return ran;
}

Deno.test("lb-create: when its record, or its VM, is refused or fails later on, nothing is applied or routed", async () => {
  const wf = await read("lb-create");
  assertEquals(ranWhen(wf, "spec/set").filter((s) => !s.startsWith("new/")), [
    "access/record-check",
    "access/set",
    "spec/set",
  ]);
  const after = ranWhen(wf, "vm/create");
  for (const s of ["apply/apply", "ports/set", "ports/apply", "route/route"]) {
    assert(!after.includes(s), s);
  }
});

Deno.test("lb-rename: a refused or failed create leaves the old load balancer, its ports and its route alone", async () => {
  const wf = await read("lb-rename");
  assertEquals(ranWhen(wf, "create/create"), ["create/create"]);
  for (const failing of ["ports/set", "ports/apply", "switch/route"]) {
    assert(!ranWhen(wf, failing).includes("retire/delete"), failing);
  }
});

Deno.test("lb-create: when its access rules can't be stored, it is no load balancer and nothing after runs", async () => {
  const wf = await read("lb-create");
  const ran = (failing: string) =>
    ranWhen(wf, failing).filter((s) => !s.startsWith("new/"));
  assertEquals(ran("access/set"), ["access/record-check", "access/set"]);
  assertEquals(ran("access/record-check"), ["access/record-check"]);
  // The one that lost a race for the name is told so before it replaces the other's rules.
  const check = wf.jobs.find((j) => j.name === "access")!.steps[0];
  const first = wf.jobs[0].steps[0];
  assertEquals([check.guard, check.task], [first.guard, first.task]);
});

Deno.test("lb-rename: nothing moves, and the old one stays, unless its access rules were copied", async () => {
  const wf = await read("lb-rename");
  assertEquals(ranWhen(wf, "access/copy"), ["create/create", "access/copy"]);
  const order = ranWhen(wf, "");
  assert(order.indexOf("access/copy") < order.indexOf("ports/set"));
  assert(order.indexOf("access/copy") < order.indexOf("switch/route"));
  assert(order.indexOf("switch/route") < order.indexOf("retire/delete"));
});

Deno.test("lb-delete: its access rules go last, only once its record is gone; lb-update never names them", async () => {
  const at = async (f: string) =>
    await Deno.readTextFile(
      new URL(`../lb/workflows/${f}.yaml`, import.meta.url),
    );
  const wf = parse(await at("lb-delete")) as Workflow;
  assertEquals(ranWhen(wf, "").at(-1), "unaccess/remove");
  assert(!ranWhen(wf, "forget/delete").includes("unaccess/remove"));
  const t = wf.jobs.at(-1)!.steps[0].task;
  assertEquals(t.methodName, "accessRemove");
  assertEquals(evalIn(unwrap(String(t.inputs!.lb)), inputs), "web");
  assert(!/access/i.test(await at("lb-update")));
});

/** The access rules after these runs, each a workflow's step with these inputs, by the real method. */
type Rules = { subnet: string; note?: string }[];
type Table = { lb: string; rules: Rules }[];
async function settle(
  table: Table | null,
  ...runs: [keyof typeof FILES, string, Record<string, unknown>][]
): Promise<Table> {
  let rec = table && { lbs: table, updatedAt: "" } as Record<string, unknown>;
  for (const [k, step, given] of runs) {
    const wf = await read(k);
    const [job, name] = step.split("/");
    const t = wf.jobs.find((j) =>
      j.name === job
    )!.steps.find((s) => s.name === name)!.task;
    assertEquals([t.behaviorName, t.methodName], ["gateway-routes", "access"]);
    const defaults = Object.fromEntries(
      Object.entries(wf.inputs.properties).filter(([, p]) => "default" in p)
        .map(([n, p]) => [n, p.default]),
    );
    const args = Object.fromEntries(
      Object.entries(t.inputs!).map(([n, e]) => [
        n,
        evalIn(unwrap(String(e)), { ...defaults, ...given }),
      ]),
    );
    const m = gatewayRoutes.methods.access;
    await m.execute(m.arguments.parse(args), {
      logger: { info() {} },
      readResource: () => Promise.resolve(rec),
      writeResource: (_s, n, d) => {
        rec = d;
        return Promise.resolve({ name: n });
      },
    });
  }
  return rec!.lbs as Table;
}
const LIST = [{ subnet: "203.0.113.0/24", note: "office" }];
const OPEN = [{ subnet: "0.0.0.0/0", note: "" }];

Deno.test("lb-create: stores the given rules; without any, public for a new one, and a rerun keeps what is there", async () => {
  const create = (
    o: object = {},
  ): [keyof typeof FILES, string, Record<string, unknown>] => [
    "lb-create",
    "access/set",
    {
      name: "web",
      ...o,
    },
  ];
  assertEquals(await settle(null, create()), [{ lb: "web", rules: OPEN }]);
  for (const rules of [LIST, []]) {
    const want = [{ lb: "web", rules }];
    assertEquals(await settle(null, create({ access: rules })), want);
    assertEquals(await settle(want, create()), want, "a rerun");
  }
  // An entry left under the name doesn't outlive a create that says what it wants.
  assertEquals(
    await settle([{ lb: "web", rules: LIST }], create({ access: OPEN })),
    [{ lb: "web", rules: OPEN }],
  );
  // No default: swamp would hand one on as if it had been given.
  const p = (await read("lb-create")).inputs.properties;
  assert(p.access && !("default" in p.access));
});

Deno.test("lb-rename: the new one has the old one's rules at each step, also in a rerun after the old one is gone", async () => {
  const names = { from: "web", to: "web2" };
  const wf = await read("lb-rename");
  const nested = wf.jobs[0].steps[0].task.inputs!;
  assert(!("access" in nested));
  const made: [keyof typeof FILES, string, Record<string, unknown>] = [
    "lb-create",
    "access/set",
    {
      name: evalIn(unwrap(String(nested.name)), names),
      accessFrom: evalIn(unwrap(String(nested.accessFrom)), names),
    },
  ];
  const copy: typeof made = ["lb-rename", "access/copy", names];
  for (const rules of [LIST, [], OPEN]) {
    const old = { lb: "web", rules };
    const both = [old, { lb: "web2", rules }];
    assertEquals(await settle([old], made), both, "before it is recorded");
    assertEquals(await settle([old], made, copy), both);
    assertEquals(
      await settle([{ lb: "web2", rules }], made, copy),
      [{ lb: "web2", rules }],
      "a rerun once the old one's are gone",
    );
  }
  // Narrowed while the new one was being made: the second copy takes that.
  assertEquals(
    await settle(
      [{ lb: "web", rules: LIST }, { lb: "web2", rules: OPEN }],
      copy,
    ),
    [{ lb: "web", rules: LIST }, { lb: "web2", rules: LIST }],
  );
  // None stored is public, and stays so.
  assertEquals(await settle(null, made, copy), [{ lb: "web2", rules: OPEN }]);
});

Deno.test("gateway-access pushes what it stored; gateway-access-init covers every recorded load balancer and pushes nothing", async () => {
  const at = async (f: string) =>
    parse(
      await Deno.readTextFile(
        new URL(`../gateway/workflows/${f}.yaml`, import.meta.url),
      ),
    ) as Workflow;
  const wf = await at("gateway-access");
  assertEquals(ranWhen(wf, ""), ["access/set", "apply/apply"]);
  assertEquals(ranWhen(wf, "access/set"), ["access/set"]);
  assertEquals(
    wf.jobs[1].steps[0].task.workflowIdOrName,
    "@ehazlett/gateway/gateway-apply",
  );
  const init = await at("gateway-access-init");
  assertEquals(ranWhen(init, ""), ["init/init"]);
  const t = init.jobs[0].steps[0].task;
  assertEquals(t.methodName, "accessInit");
  const e = new Environment({ unlistedVariablesAreDyn: true });
  class QueryNs {}
  e.registerType("QueryNs", QueryNs);
  let asked = "";
  e.registerFunction("QueryNs.query(string): dyn", (_: QueryNs, q: string) => {
    asked = q;
    return [{ attributes: { name: "web" } }, { attributes: { name: "db" } }];
  });
  assertEquals(
    e.evaluate(unwrap(String(t.inputs!.lbs)), { data: new QueryNs() }),
    [
      "web",
      "db",
    ],
  );
  assertEquals(
    asked,
    'modelType == "@ehazlett/lb/balancer" && name == "spec"',
  );
  // The edges get the table, whichever run pushes it.
  const apply = await at("gateway-apply");
  const access = apply.jobs.at(-1)!.steps[0].task.inputs!.access;
  const x = unwrap(String(access));
  assertEquals(evalIn(x, {}), []);
  const lbs = [{ lb: "web", rules: [] }];
  assertEquals(
    evalIn(x, {}, { "gateway-routes/access": { attributes: { lbs } } }),
    lbs,
  );
});

for (const pkg of ["vm", "nox"]) {
  Deno.test(`${pkg} rename-vm: when the new name is refused, nothing else runs`, async () => {
    const wf = parse(
      await Deno.readTextFile(
        new URL(`../${pkg}/workflows/rename-vm.yaml`, import.meta.url),
      ),
    ) as Workflow;
    assertEquals(
      ranWhen(wf, "rename/vm").filter((s) => s !== "rename/id-check"),
      ["rename/vm"],
    );
  });
}

Deno.test("volume-clone: with requireNew the new record is of the volume the clone step made, by its id", async () => {
  const wf = await read("volume-clone");
  const adopt = wf.jobs[0].steps.find((s) => s.name === "adopt")!;
  const expr = unwrap(String(adopt.task.inputs!.providerId));
  const steps = { clone: { outputs: { providerId: "cvl_1" } } };
  assertEquals(evalIn(expr, inputs, {}, steps), "cvl_1");
  assertEquals(
    evalIn(expr, { ...inputs, requireNew: false }, {}, steps),
    null,
    "off: as before, by its labels",
  );
});
