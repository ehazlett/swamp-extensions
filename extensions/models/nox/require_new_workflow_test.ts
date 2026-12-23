/**
 * `requireNew` in the workflows that create a VM, a load balancer or a Strata
 * volume: declared after the inputs they had, false by default, passed on by
 * every caller (swamp ignores an input a workflow doesn't declare, without a
 * word), and checked before any step that makes, leases or records something.
 * The asserts and guards are evaluated as swamp does (the same CEL library and
 * options, `data.latest` null on a miss).
 */
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { Environment } from "npm:@marcbachmann/cel-js@7.6.1";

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
