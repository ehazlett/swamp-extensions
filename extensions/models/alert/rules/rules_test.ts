import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261108.72";
import type { Sample } from "../../_lib/sample.ts";
import { StateSchema, TransitionsSchema } from "./engine.ts";
import { model, STATE_INSTANCE, TRANSITIONS_INSTANCE } from "./rules.ts";

const T0 = Date.parse("2026-11-11T12:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000);

const sample = (min: number, util: number, target = "web-01"): Sample => ({
  schema: "ehazlett.probe.sample/v1",
  probe: "@ehazlett/probe/system",
  target,
  collectedAt: at(min).toISOString(),
  metrics: [{
    name: "system.filesystem.utilization",
    value: util,
    labels: { path: "/" },
  }],
});

const globalArgs = model.globalArguments.parse({
  rules: [
    { name: "disk-full", metric: "system.filesystem.utilization", crit: 0.9 },
    { name: "probe-stale", staleAfter: "15m" },
  ],
  routes: [{ match: {}, notify: ["webhook-ops"] }],
});

type Records = { attributes: unknown }[];

/** A test context whose queryData serves `records` and records predicates. */
function ctx(
  records: () => Records,
  args = globalArgs,
  extra: Record<string, unknown> = {},
) {
  const t = createModelTestContext({
    globalArgs: args,
    methodName: "evaluate",
  });
  const predicates: string[] = [];
  const context = {
    ...t.context,
    queryData: (p: string) => {
      predicates.push(p);
      return Promise.resolve(records());
    },
    ...extra,
  };
  return { ...t, context, predicates };
}

const latest = (
  written: { specName: string; data: Record<string, unknown> }[],
  spec: string,
) => written.filter((w) => w.specName === spec).at(-1)!.data;

Deno.test("global arguments default to a single 15-minute staleness rule", () => {
  const g = model.globalArguments.parse({});
  assertEquals(g.rules, [{
    name: "probe-stale",
    staleAfter: "15m",
    severity: "crit",
  }]);
  assertEquals(g.routes, []);
  assertEquals(g.forgetAfter, "7d");
  assertEquals(g.sources, undefined);
});

Deno.test("global arguments reject an invalid rule", () => {
  assert(
    !model.globalArguments.safeParse({ rules: [{ name: "x", metric: "m" }] })
      .success,
  );
});

Deno.test("evaluate reads every v1 sample and writes state and transitions", async () => {
  const { context, getWrittenResources, predicates, getLogsByLevel } = ctx(
    () => [{ attributes: sample(0, 0.95) }],
  );
  const result = await model.methods.evaluate.execute(
    { _now: at(1) },
    context,
  );
  assertEquals(predicates, ['attributes.schema == "ehazlett.probe.sample/v1"']);
  const written = getWrittenResources();
  assertEquals(written.map((w) => [w.specName, w.name]), [
    ["transitions", TRANSITIONS_INSTANCE],
    ["state", STATE_INSTANCE],
  ]);
  assertEquals(result.dataHandles.length, 2);
  const state = StateSchema.parse(latest(written, "state"));
  assertEquals(state.alerts.map((a) => a.state), ["firing"]);
  const tr = TransitionsSchema.parse(latest(written, "transitions"));
  assertEquals(tr.transitions.map((t) => [t.kind, t.notify]), [
    ["firing", ["webhook-ops"]],
  ]);
  assertEquals(getLogsByLevel("warning"), []);
});

Deno.test("evaluate carries state between runs and notifies on change only", async () => {
  let records: Records = [{ attributes: sample(0, 0.95) }];
  const { context, getWrittenResources } = ctx(() => records);
  const transitionsOf = () =>
    TransitionsSchema.parse(latest(getWrittenResources(), "transitions"))
      .transitions.map((t) => t.kind);

  await model.methods.evaluate.execute({ _now: at(1) }, context);
  assertEquals(transitionsOf(), ["firing"]);

  records = [{ attributes: sample(5, 0.96) }];
  await model.methods.evaluate.execute({ _now: at(6) }, context);
  assertEquals(transitionsOf(), []); // still firing, nothing new to say

  records = [{ attributes: sample(10, 0.2) }];
  await model.methods.evaluate.execute({ _now: at(11) }, context);
  assertEquals(transitionsOf(), ["resolved"]);
  assertEquals(
    StateSchema.parse(latest(getWrittenResources(), "state")).alerts,
    [],
  );
});

Deno.test("evaluate ignores non-sample records and logs invalid samples", async () => {
  const { context, getWrittenResources, getLogsByLevel } = ctx(() => [
    { attributes: { schema: "something.else/v1" } },
    { attributes: { schema: "ehazlett.probe.sample/v1", probe: "p" } },
    { attributes: sample(0, 0.1) },
  ]);
  await model.methods.evaluate.execute({ _now: at(1) }, context);
  assertEquals(getLogsByLevel("warning").length, 1);
  assertEquals(
    TransitionsSchema.parse(latest(getWrittenResources(), "transitions"))
      .transitions,
    [],
  );
});

Deno.test("evaluate with sources reads only the named models", async () => {
  const asked: string[] = [];
  const args = model.globalArguments.parse({
    ...globalArgs,
    sources: ["fleet-metrics", "typo-model"],
  });
  const { context, predicates, getWrittenResources, getLogsByLevel } = ctx(
    () => [],
    args,
    {
      readModelData: (m: string) => {
        asked.push(m);
        return Promise.resolve(
          m === "fleet-metrics" ? [{ attributes: sample(0, 0.95) }] : [],
        );
      },
    },
  );
  await model.methods.evaluate.execute({ _now: at(1) }, context);
  assertEquals(asked.sort(), ["fleet-metrics", "typo-model"]);
  assertEquals(predicates, []);
  assertEquals(
    StateSchema.parse(latest(getWrittenResources(), "state")).alerts.length,
    1,
  );
  // The empty source is called out: it is usually a misspelled model name.
  const warnings = getLogsByLevel("warning");
  assertEquals(warnings.length, 1);
});

Deno.test("evaluate starts fresh, with a warning, from an unreadable state", async () => {
  const t = createModelTestContext({
    globalArgs,
    methodName: "evaluate",
    storedResources: { [STATE_INSTANCE]: { schema: "old/v0", alerts: 3 } },
  });
  const context = {
    ...t.context,
    queryData: () => Promise.resolve([{ attributes: sample(0, 0.95) }]),
  };
  await model.methods.evaluate.execute({ _now: at(1) }, context);
  assertEquals(t.getLogsByLevel("warning").length, 1);
  assertEquals(
    TransitionsSchema.parse(latest(t.getWrittenResources(), "transitions"))
      .transitions.map((x) => x.kind),
    ["firing"],
  );
});

Deno.test("evaluate fails clearly, writing nothing, without queryData", async () => {
  const t = createModelTestContext({ globalArgs, methodName: "evaluate" });
  await assertRejects(
    () => model.methods.evaluate.execute({ _now: at(1) }, t.context),
    Error,
    "queryData",
  );
  assertEquals(t.getWrittenResources(), []);
});

Deno.test("evaluate fails, writing nothing, when the sample read fails", async () => {
  const { context, getWrittenResources } = ctx(() => {
    throw new Error("datastore unavailable");
  });
  await assertRejects(
    () => model.methods.evaluate.execute({ _now: at(1) }, context),
    Error,
    "datastore unavailable",
  );
  assertEquals(getWrittenResources(), []);
});

Deno.test("a failed state write repeats the transitions rather than losing them", async () => {
  const { context, getWrittenResources } = ctx(() => [
    { attributes: sample(0, 0.95) },
  ]);
  const write = context.writeResource;
  let failState = true;
  const flaky = {
    ...context,
    writeResource: (
      spec: string,
      name: string,
      data: Record<string, unknown>,
    ) =>
      spec === "state" && failState
        ? Promise.reject(new Error("disk full"))
        : write(spec, name, data),
  };
  await assertRejects(
    () => model.methods.evaluate.execute({ _now: at(1) }, flaky),
    Error,
    "disk full",
  );
  // The transitions were recorded before the failure...
  assertEquals(
    TransitionsSchema.parse(latest(getWrittenResources(), "transitions"))
      .transitions.map((t) => t.kind),
    ["firing"],
  );
  // ...and the next run, still holding the old state, sends them again.
  failState = false;
  await model.methods.evaluate.execute({ _now: at(2) }, flaky);
  assertEquals(
    TransitionsSchema.parse(latest(getWrittenResources(), "transitions"))
      .transitions.map((t) => t.kind),
    ["firing"],
  );
});

Deno.test("evaluate logs each transition and a summary at info", async () => {
  const { context, getLogsByLevel } = ctx(() => [
    { attributes: sample(0, 0.95) },
    { attributes: sample(0, 0.95, "web-02") },
  ]);
  await model.methods.evaluate.execute({ _now: at(1) }, context);
  // entry, two transitions, summary
  assertEquals(getLogsByLevel("info").length, 4);
});

Deno.test("a misspelt global argument is refused, not silently dropped", () => {
  assertEquals(
    model.globalArguments.safeParse({ sources: ["host-probe"], rule: [] })
      .success,
    false,
  );
});

Deno.test("evaluate refuses to run when stored state cannot be read", async () => {
  const { context } = ctx(() => [], globalArgs, { readResource: undefined });
  await assertRejects(
    () => model.methods.evaluate.execute({ _now: at(1) }, context),
    Error,
    "readResource",
  );
});
