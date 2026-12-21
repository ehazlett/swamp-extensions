import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import type { Sample } from "../../_lib/sample.ts";
import {
  alertKey,
  evaluate,
  type EvaluateOutput,
  latestSamples,
  parseDuration,
  type Route,
  RouteSchema,
  type Rule,
  RulesSchema,
  type State,
  StateSchema,
  TransitionsSchema,
} from "./engine.ts";

// --- helpers ------------------------------------------------------------------

const T0 = Date.parse("2026-11-11T12:00:00Z");
const min = (n: number) => new Date(T0 + n * 60_000);

function sample(
  at: Date,
  metrics: Sample["metrics"],
  over: Partial<Sample> = {},
): Sample {
  return {
    schema: "ehazlett.probe.sample/v1",
    probe: "@ehazlett/probe/system",
    target: "web-01",
    collectedAt: at.toISOString(),
    metrics,
    ...over,
  };
}

const disk = (v: number, path = "/") => ({
  name: "system.filesystem.utilization",
  value: v,
  unit: "1",
  labels: { path, mountpoint: path },
});

const rules = (r: unknown[]): Rule[] => RulesSchema.parse(r);
const routes = (r: unknown[]): Route[] => r.map((x) => RouteSchema.parse(x));

const DISK = rules([{
  name: "disk-full",
  metric: "system.filesystem.utilization",
  warn: 0.8,
  crit: 0.95,
}]);

/** Run evaluations in sequence, threading state through. */
function run(
  ruleSet: Rule[],
  steps: { now: Date; samples: unknown[] }[],
  routeSet: Route[] = [],
  initial: State | null = null,
): EvaluateOutput[] {
  let previous = initial;
  return steps.map(({ now, samples }) => {
    const out = evaluate({
      rules: ruleSet,
      routes: routeSet,
      samples,
      previous,
      now,
    });
    // Everything the engine emits must satisfy the persisted schemas.
    StateSchema.parse(out.state);
    TransitionsSchema.parse({
      schema: "ehazlett.alert.transitions/v1",
      evaluatedAt: out.state.evaluatedAt,
      transitions: out.transitions,
    });
    previous = out.state;
    return out;
  });
}

const kinds = (o: EvaluateOutput) => o.transitions.map((t) => t.kind);

// --- configuration ------------------------------------------------------------

Deno.test("parseDuration reads single and compound units", () => {
  assertEquals(parseDuration("90s"), 90_000);
  assertEquals(parseDuration("30m"), 1_800_000);
  assertEquals(parseDuration("1h30m"), 5_400_000);
  assertEquals(parseDuration("2d"), 172_800_000);
  assertThrows(() => parseDuration("30"), Error, "invalid");
  assertThrows(() => parseDuration("0m"), Error, "positive");
  assertThrows(() => parseDuration("1.5h"), Error, "invalid");
});

Deno.test("rules parse into threshold, status, and stale kinds with defaults", () => {
  const [t, s, st] = rules([
    { name: "a", metric: "m", crit: 1 },
    { name: "b", status: "zfs.pool.health" },
    { name: "c", staleAfter: "15m" },
  ]);
  assertEquals((t as { op: string; for: number }).op, ">=");
  assertEquals((t as { for: number }).for, 1);
  assertEquals((s as { unknownAs: string }).unknownAs, "warn");
  assertEquals((st as { severity: string }).severity, "crit");
});

Deno.test("rules reject a threshold rule with neither warn nor crit", () => {
  assert(!RulesSchema.safeParse([{ name: "a", metric: "m" }]).success);
});

Deno.test("rules reject warn beyond crit in the rule's direction", () => {
  assert(
    !RulesSchema.safeParse([{ name: "a", metric: "m", warn: 0.9, crit: 0.8 }])
      .success,
  );
  assert(
    RulesSchema.safeParse([{
      name: "a",
      metric: "m",
      op: "<",
      warn: 0.2,
      crit: 0.1,
    }]).success,
  );
  assert(
    !RulesSchema.safeParse([{
      name: "a",
      metric: "m",
      op: "<",
      warn: 0.1,
      crit: 0.2,
    }]).success,
  );
});

Deno.test("rules reject duplicate names, unknown fields, and mixed kinds", () => {
  assert(
    !RulesSchema.safeParse([
      { name: "a", metric: "m", crit: 1 },
      { name: "a", staleAfter: "5m" },
    ]).success,
  );
  assert(
    !RulesSchema.safeParse([{ name: "a", metric: "m", crit: 1, critical: 2 }])
      .success,
  );
  assert(
    !RulesSchema.safeParse([{ name: "a", metric: "m", status: "s", crit: 1 }])
      .success,
  );
  // `for` means nothing to a stale rule, so it is refused rather than ignored.
  assert(
    !RulesSchema.safeParse([{ name: "a", staleAfter: "5m", for: 3 }]).success,
  );
});

Deno.test("rules reject an invalid name or duration", () => {
  assert(!RulesSchema.safeParse([{ name: "a b", staleAfter: "5m" }]).success);
  assert(!RulesSchema.safeParse([{ name: "a", staleAfter: "5" }]).success);
  assert(!RulesSchema.safeParse([{ name: "a", staleAfter: "0s" }]).success);
});

// --- samples ------------------------------------------------------------------

Deno.test("latestSamples keeps the newest sample per probe and target", () => {
  const { samples, problems } = latestSamples([
    sample(min(0), [disk(0.1)]),
    sample(min(5), [disk(0.2)]),
    sample(min(3), [disk(0.3)]),
    sample(min(1), [disk(0.4)], { target: "web-02" }),
  ], min(5));
  // Reads return each source's latest only, so three are three sources.
  assertEquals(problems, [
    "3 sources report @ehazlett/probe/system on web-01; only the newest sample is evaluated",
  ]);
  assertEquals(samples.length, 2);
  assertEquals(
    samples.find((s) => s.target === "web-01")?.metrics[0].value,
    0.2,
  );
});

Deno.test("latestSamples skips and reports invalid records", () => {
  const { samples, problems } = latestSamples([
    { schema: "ehazlett.probe.sample/v1", probe: "p", target: "t" },
    sample(min(0), [], { collectedAt: "yesterday" }),
    "junk",
    sample(min(0), [disk(0.1)]),
  ], min(0));
  assertEquals(samples.length, 1);
  assertEquals(problems.length, 3);
  assert(problems[0].includes("p on t"));
});

// --- threshold state machine --------------------------------------------------

Deno.test("a breach with for: 1 fires at once and notifies once", () => {
  const [a, b] = run(DISK, [
    { now: min(0), samples: [sample(min(0), [disk(0.85)])] },
    { now: min(5), samples: [sample(min(5), [disk(0.86)])] },
  ]);
  assertEquals(kinds(a), ["firing"]);
  assertEquals(a.transitions[0].severity, "warn");
  assertEquals(a.transitions[0].threshold, 0.8);
  assertEquals(a.state.alerts[0].state, "firing");
  assertEquals(kinds(b), []);
  assertEquals(b.state.alerts[0].value, 0.86);
});

Deno.test("for: 2 stays pending for one sample, then fires", () => {
  const r = rules([{
    name: "disk-full",
    metric: "system.filesystem.utilization",
    crit: 0.9,
    for: 2,
  }]);
  const [a, b] = run(r, [
    { now: min(0), samples: [sample(min(0), [disk(0.95)])] },
    { now: min(5), samples: [sample(min(5), [disk(0.95)])] },
  ]);
  assertEquals(kinds(a), []);
  assertEquals(a.state.alerts[0].state, "pending");
  assertEquals(kinds(b), ["firing"]);
  assertEquals(b.state.alerts[0].activeSince, min(0).toISOString());
});

Deno.test("re-evaluating the same sample does not count as another breach", () => {
  const r = rules([{
    name: "disk-full",
    metric: "system.filesystem.utilization",
    crit: 0.9,
    for: 2,
  }]);
  const s = sample(min(0), [disk(0.95)]);
  const outs = run(r, [
    { now: min(0), samples: [s] },
    { now: min(1), samples: [s] },
    { now: min(2), samples: [s] },
  ]);
  assertEquals(outs.flatMap(kinds), []);
  assertEquals(outs[2].state.alerts[0].breaches, 1);
});

Deno.test("a pending alert that recovers is dropped without notifying", () => {
  const r = rules([{
    name: "disk-full",
    metric: "system.filesystem.utilization",
    crit: 0.9,
    for: 3,
  }]);
  const [, b] = run(r, [
    { now: min(0), samples: [sample(min(0), [disk(0.95)])] },
    { now: min(5), samples: [sample(min(5), [disk(0.5)])] },
  ]);
  assertEquals(kinds(b), []);
  assertEquals(b.state.alerts, []);
});

Deno.test("a firing alert that recovers resolves and is dropped", () => {
  const [, b, c] = run(DISK, [
    { now: min(0), samples: [sample(min(0), [disk(0.97)])] },
    { now: min(5), samples: [sample(min(5), [disk(0.5)])] },
    { now: min(10), samples: [sample(min(10), [disk(0.5)])] },
  ]);
  assertEquals(kinds(b), ["resolved"]);
  assertEquals(b.transitions[0].severity, "crit");
  assert(b.transitions[0].summary.includes("is 0.5"));
  assertEquals(b.state.alerts, []);
  assertEquals(kinds(c), []);
});

Deno.test("a severity change while firing is one changed transition", () => {
  const [, b, c] = run(DISK, [
    { now: min(0), samples: [sample(min(0), [disk(0.85)])] },
    { now: min(5), samples: [sample(min(5), [disk(0.97)])] },
    { now: min(10), samples: [sample(min(10), [disk(0.85)])] },
  ]);
  assertEquals(kinds(b), ["changed"]);
  assertEquals(b.transitions[0].severity, "crit");
  assertEquals(b.transitions[0].previousSeverity, "warn");
  assertEquals(kinds(c), ["changed"]);
  assertEquals(c.transitions[0].previousSeverity, "crit");
  // The alert is the same one throughout.
  assertEquals(c.state.alerts[0].firingSince, min(0).toISOString());
});

Deno.test("renotifyAfter sends reminders at the interval while firing", () => {
  const r = rules([{
    name: "disk-full",
    metric: "system.filesystem.utilization",
    crit: 0.9,
    renotifyAfter: "10m",
  }]);
  const outs = run(
    r,
    [0, 5, 10, 15, 20].map((m) => ({
      now: min(m),
      samples: [sample(min(m), [disk(0.95)])],
    })),
  );
  assertEquals(outs.map(kinds), [
    ["firing"],
    [],
    ["reminder"],
    [],
    ["reminder"],
  ]);
});

Deno.test("op < fires when a value falls below the threshold", () => {
  const r = rules([{
    name: "low-free",
    metric: "system.memory.usage",
    where: { state: "available" },
    op: "<",
    warn: 1000,
    crit: 100,
  }]);
  const [a] = run(r, [{
    now: min(0),
    samples: [sample(min(0), [
      {
        name: "system.memory.usage",
        value: 50,
        labels: { state: "available" },
      },
      { name: "system.memory.usage", value: 50, labels: { state: "used" } },
    ])],
  }]);
  assertEquals(kinds(a), ["firing"]);
  assertEquals(a.transitions[0].severity, "crit");
  assertEquals(a.transitions[0].labels, { state: "available" });
});

Deno.test("each labelled series is its own alert", () => {
  const [a, b] = run(DISK, [
    {
      now: min(0),
      samples: [sample(min(0), [disk(0.97, "/"), disk(0.97, "/var")])],
    },
    {
      now: min(5),
      samples: [sample(min(5), [disk(0.97, "/"), disk(0.1, "/var")])],
    },
  ]);
  assertEquals(kinds(a), ["firing", "firing"]);
  assertEquals(kinds(b), ["resolved"]);
  assertEquals(b.transitions[0].labels?.path, "/var");
  assertEquals(b.state.alerts.length, 1);
});

Deno.test("where restricts a rule to matching series", () => {
  const r = rules([{
    name: "root-full",
    metric: "system.filesystem.utilization",
    where: { path: "/" },
    crit: 0.9,
  }]);
  const [a] = run(r, [{
    now: min(0),
    samples: [sample(min(0), [disk(0.97, "/var"), disk(0.2, "/")])],
  }]);
  assertEquals(kinds(a), []);
});

Deno.test("probe and target restrict a rule to matching samples", () => {
  const r = rules([{
    name: "db-full",
    metric: "system.filesystem.utilization",
    target: "db-01",
    crit: 0.9,
  }]);
  const [a] = run(r, [{
    now: min(0),
    samples: [
      sample(min(0), [disk(0.97)]),
      sample(min(0), [disk(0.97)], { target: "db-01" }),
    ],
  }]);
  assertEquals(a.transitions.map((t) => t.target), ["db-01"]);
});

Deno.test("non-finite and null values are dropped, keeping the rest of the sample", () => {
  const out = evaluate({
    rules: DISK,
    routes: [],
    samples: [sample(min(0), [
      disk(Number.NaN, "/a"),
      // A NaN written to JSON comes back as null.
      { name: "system.filesystem.utilization", value: null } as never,
      disk(0.97, "/b"),
    ])],
    previous: null,
    now: min(0),
  });
  assertEquals(out.state.alerts.map((a) => a.labels?.path), ["/b"]);
  assertEquals(out.problems, [
    "dropped 2 invalid metric or status entries from @ehazlett/probe/system on web-01",
  ]);
});

Deno.test("one bad value does not resolve the target's other alerts", () => {
  const r = rules([
    { name: "probe-stale", staleAfter: "15m" },
    { name: "disk-full", metric: "system.filesystem.utilization", crit: 0.9 },
  ]);
  const [, b] = run(r, [
    { now: min(0), samples: [sample(min(0), [disk(0.97)])] },
    {
      now: min(5),
      samples: [sample(min(5), [disk(0.97), disk(Number.NaN, "/x")])],
    },
  ]);
  assertEquals(kinds(b), []);
  assertEquals(b.state.alerts.map((a) => a.rule), ["disk-full"]);
});

// --- vanished series, removed rules, missing targets --------------------------

Deno.test("a firing series absent from a newer sample resolves", () => {
  const [, b] = run(DISK, [
    { now: min(0), samples: [sample(min(0), [disk(0.97, "/mnt")])] },
    { now: min(5), samples: [sample(min(5), [disk(0.1, "/")])] },
  ]);
  assertEquals(kinds(b), ["resolved"]);
  assert(b.transitions[0].summary.endsWith("series no longer reported"));
});

Deno.test("an alert is held, not resolved, while no newer sample arrives", () => {
  const s = sample(min(0), [disk(0.97)]);
  const [, b] = run(DISK, [
    { now: min(0), samples: [s] },
    { now: min(60), samples: [s] },
  ]);
  assertEquals(kinds(b), []);
  assertEquals(b.state.alerts.length, 1);
});

Deno.test("removing a rule resolves its firing alerts", () => {
  const [a] = run(DISK, [{
    now: min(0),
    samples: [sample(min(0), [disk(0.97)])],
  }]);
  const [b] = run(
    [],
    [{
      now: min(5),
      samples: [sample(min(5), [disk(0.97)])],
    }],
    [],
    a.state,
  );
  assertEquals(kinds(b), ["resolved"]);
  assert(b.transitions[0].summary.endsWith("rule removed"));
  assertEquals(b.state.alerts, []);
});

Deno.test("an empty read holds every alert, the stale alert included", () => {
  const r = rules([
    { name: "probe-stale", staleAfter: "15m" },
    { name: "disk-full", metric: "system.filesystem.utilization", crit: 0.9 },
  ]);
  const old = sample(min(0), [disk(0.97)]);
  const [, b, c] = run(r, [
    { now: min(0), samples: [old] },
    { now: min(30), samples: [old] }, // stale fires
    { now: min(35), samples: [] }, // a typo'd source, a datastore hiccup
  ]);
  assertEquals(kinds(b), ["firing"]);
  assertEquals(kinds(c), []);
  assertEquals(c.state.alerts.map((a) => a.rule).sort(), [
    "disk-full",
    "probe-stale",
  ]);
  assertEquals(c.problems, [
    "no usable samples were read; holding 2 active alert(s)",
  ]);
});

Deno.test("an alert silent for longer than forgetAfter resolves", () => {
  const first = evaluate({
    rules: DISK,
    routes: [],
    samples: [sample(min(0), [disk(0.97)])],
    previous: null,
    now: min(0),
  });
  const later = (m: number) =>
    evaluate({
      rules: DISK,
      routes: [],
      // The fleet still reports; only web-01 (decommissioned) has gone.
      samples: [sample(min(m), [disk(0.1)], { target: "web-02" })],
      previous: first.state,
      now: min(m),
      forgetAfterMs: 60 * 60_000,
    });
  assertEquals(kinds(later(59)), []);
  const gone = later(61);
  assertEquals(kinds(gone), ["resolved"]);
  assert(gone.transitions[0].summary.endsWith("no data for 1h1m"));
  assertEquals(gone.state.alerts, []);
});

// --- status rules -------------------------------------------------------------

const pool = (state: "ok" | "warn" | "crit" | "unknown", detail?: string) =>
  sample(min(0), [], {
    probe: "@ehazlett/probe/zfs",
    status: [{
      name: "zfs.pool.health",
      state,
      ...(detail ? { detail } : {}),
      labels: { pool: "tank" },
    }],
  });

Deno.test("a status rule follows the probe's classification", () => {
  const r = rules([{ name: "pool", status: "zfs.pool.health" }]);
  const [a] = run(r, [{ now: min(0), samples: [pool("crit", "DEGRADED")] }]);
  assertEquals(kinds(a), ["firing"]);
  assertEquals(a.transitions[0].severity, "crit");
  assert(a.transitions[0].summary.includes("DEGRADED"));
  const [b] = run(r, [{ now: min(0), samples: [pool("ok")] }]);
  assertEquals(b.state.alerts, []);
});

Deno.test("unknownAs decides what an unclassified status means", () => {
  const ignore = rules([{
    name: "pool",
    status: "zfs.pool.health",
    unknownAs: "ignore",
  }]);
  assertEquals(
    run(ignore, [{ now: min(0), samples: [pool("unknown")] }])[0].state.alerts,
    [],
  );
  const dflt = rules([{ name: "pool", status: "zfs.pool.health" }]);
  assertEquals(
    run(dflt, [{ now: min(0), samples: [pool("unknown")] }])[0].transitions[0]
      .severity,
    "warn",
  );
});

// --- staleness ----------------------------------------------------------------

const STALE = rules([{ name: "probe-stale", staleAfter: "15m" }]);

Deno.test("a stale target fires, and resolves when samples resume", () => {
  const old = sample(min(0), [disk(0.1)]);
  const [a, b, c] = run(STALE, [
    { now: min(10), samples: [old] },
    { now: min(20), samples: [old] },
    { now: min(25), samples: [sample(min(25), [disk(0.1)])] },
  ]);
  assertEquals(kinds(a), []);
  assertEquals(kinds(b), ["firing"]);
  assertEquals(b.transitions[0].severity, "crit");
  assert(b.transitions[0].summary.includes("for 20m"));
  assertEquals(kinds(c), ["resolved"]);
  assertEquals(
    c.transitions[0].summary,
    "web-01 is reporting again: latest sample from @ehazlett/probe/system is 0m old (limit 15m)",
  );
});

Deno.test("a stale target keeps its other alerts held, not resolved", () => {
  const r = rules([
    { name: "probe-stale", staleAfter: "15m" },
    { name: "disk-full", metric: "system.filesystem.utilization", crit: 0.9 },
  ]);
  const old = sample(min(0), [disk(0.97)]);
  const [a, b] = run(r, [
    { now: min(0), samples: [old] },
    { now: min(30), samples: [old] },
  ]);
  assertEquals(kinds(a), ["firing"]);
  assertEquals(kinds(b), ["firing"]); // the stale alert only
  assertEquals(b.transitions[0].rule, "probe-stale");
  assertEquals(b.state.alerts.map((x) => x.rule).sort(), [
    "disk-full",
    "probe-stale",
  ]);
});

Deno.test("staleness is checked per probe and target", () => {
  const [a] = run(STALE, [{
    now: min(30),
    samples: [
      sample(min(29), [disk(0.1)]),
      sample(min(0), [disk(0.1)], { target: "web-02" }),
    ],
  }]);
  assertEquals(a.transitions.map((t) => t.target), ["web-02"]);
});

// --- routing ------------------------------------------------------------------

Deno.test("each transition goes to the first matching route", () => {
  const rs = routes([
    { match: { severity: "crit" }, notify: ["pushover-oncall", "webhook-ops"] },
    { match: { target: "lab-01" }, notify: ["nowhere"] },
    { notify: ["webhook-ops"] },
  ]);
  const [a] = run(DISK, [{
    now: min(0),
    samples: [
      sample(min(0), [disk(0.97)]),
      sample(min(0), [disk(0.85)], { target: "web-02" }),
      sample(min(0), [disk(0.85)], { target: "lab-01" }),
    ],
  }], rs);
  const by = Object.fromEntries(a.transitions.map((t) => [t.target, t.notify]));
  assertEquals(by["web-01"], ["pushover-oncall", "webhook-ops"]);
  assertEquals(by["web-02"], ["webhook-ops"]);
  assertEquals(by["lab-01"], ["nowhere"]);
});

Deno.test("routes can match the transition kind and series labels", () => {
  const rs = routes([
    { match: { kind: "resolved" }, notify: ["quiet"] },
    { match: { labels: { path: "/var" } }, notify: ["var-team"] },
  ]);
  const [a, b] = run(DISK, [
    { now: min(0), samples: [sample(min(0), [disk(0.97, "/var")])] },
    { now: min(5), samples: [sample(min(5), [disk(0.1, "/var")])] },
  ], rs);
  assertEquals(a.transitions[0].notify, ["var-team"]);
  assertEquals(b.transitions[0].notify, ["quiet"]);
});

Deno.test("a transition no route matches has no notifiers", () => {
  const [a] = run(DISK, [{
    now: min(0),
    samples: [sample(min(0), [disk(0.97)])],
  }], routes([{ match: { severity: "warn" }, notify: ["x"] }]));
  assertEquals(a.transitions[0].notify, []);
});

// --- identity -----------------------------------------------------------------

Deno.test("alertKey ignores label order", () => {
  assertEquals(
    alertKey("r", "p", "t", { a: "1", b: "2" }),
    alertKey("r", "p", "t", { b: "2", a: "1" }),
  );
  assert(alertKey("r", "p", "t") !== alertKey("r", "p", "t2"));
});

Deno.test("descriptions are carried onto transitions", () => {
  const r = rules([{
    name: "disk-full",
    description: "See runbook/disk",
    metric: "system.filesystem.utilization",
    crit: 0.9,
  }]);
  const [a] = run(r, [{
    now: min(0),
    samples: [sample(min(0), [disk(0.97)])],
  }]);
  assertEquals(a.transitions[0].description, "See runbook/disk");
});

// --- regressions from review --------------------------------------------------

const STALE_RULE = rules([{ name: "probe-stale", staleAfter: "15m" }]);

Deno.test("an invalid value on a firing series holds it rather than resolving it", () => {
  const [, b, c] = run(DISK, [
    { now: min(0), samples: [sample(min(0), [disk(0.97)])] },
    {
      now: min(5),
      samples: [sample(min(5), [{ ...disk(0.97), value: null } as never])],
    },
    { now: min(10), samples: [sample(min(10), [disk(0.97)])] },
  ]);
  assertEquals(kinds(b), []);
  assertEquals(b.state.alerts.length, 1);
  assertEquals(kinds(c), []); // no re-fire: it never resolved
});

Deno.test("an invalid entry with unreadable labels holds every series of that metric", () => {
  const [, b] = run(DISK, [
    { now: min(0), samples: [sample(min(0), [disk(0.97, "/a")])] },
    {
      now: min(5),
      samples: [sample(min(5), [{
        name: "system.filesystem.utilization",
        value: 0.97,
        labels: { path: 7 },
      } as never])],
    },
  ]);
  assertEquals(kinds(b), []);
});

Deno.test("an invalid entry for another metric does not hold a vanished series", () => {
  const [, b] = run(DISK, [
    { now: min(0), samples: [sample(min(0), [disk(0.97, "/a")])] },
    {
      now: min(5),
      samples: [sample(min(5), [{ name: "other", value: null } as never])],
    },
  ]);
  assertEquals(kinds(b), ["resolved"]);
});

Deno.test("an invalid status entry holds a firing status alert", () => {
  const r = rules([{ name: "pool", status: "zfs.pool.health" }]);
  const zfs = (m: number, status: unknown[]) =>
    sample(min(m), [], {
      probe: "@ehazlett/probe/zfs",
      status: status as never,
    });
  const [, b] = run(r, [
    {
      now: min(0),
      samples: [zfs(0, [{
        name: "zfs.pool.health",
        state: "crit",
        labels: { pool: "tank" },
      }])],
    },
    {
      now: min(5),
      samples: [zfs(5, [{
        name: "zfs.pool.health",
        state: "DEGRADED",
        labels: { pool: "tank" },
      }])],
    },
  ]);
  assertEquals(kinds(b), []);
  assertEquals(b.state.alerts.length, 1);
});

Deno.test("forgetAfter does not apply while nothing at all can be read", () => {
  const first = evaluate({
    rules: DISK,
    routes: [],
    samples: [sample(min(0), [disk(0.97)])],
    previous: null,
    now: min(0),
  });
  const out = evaluate({
    rules: DISK,
    routes: [],
    samples: [],
    previous: first.state,
    now: min(60 * 24 * 30),
  });
  assertEquals(kinds(out), []);
  assertEquals(out.state.alerts.length, 1);
});

Deno.test("raising for while an alert fires keeps it firing until it clears", () => {
  const once = rules([
    { name: "disk-full", metric: "system.filesystem.utilization", crit: 0.9 },
  ]);
  const thrice = rules([{
    name: "disk-full",
    metric: "system.filesystem.utilization",
    crit: 0.9,
    for: 3,
  }]);
  const [a] = run(once, [{
    now: min(0),
    samples: [sample(min(0), [disk(0.97)])],
  }]);
  const [b, c] = run(
    thrice,
    [
      { now: min(5), samples: [sample(min(5), [disk(0.97)])] },
      { now: min(10), samples: [sample(min(10), [disk(0.1)])] },
    ],
    [],
    a.state,
  );
  assertEquals(kinds(b), []);
  assertEquals(b.state.alerts[0].state, "firing");
  assertEquals(kinds(c), ["resolved"]);
});

Deno.test("a sample once dated in the future cannot stall later samples", () => {
  const r = rules([{
    name: "disk-full",
    metric: "system.filesystem.utilization",
    crit: 0.9,
    for: 2,
  }]);
  const outs = run(r, [
    { now: min(0), samples: [sample(min(600), [disk(0.97)])] },
    { now: min(5), samples: [sample(min(5), [disk(0.97)])] },
    { now: min(10), samples: [sample(min(10), [disk(0.97)])] },
  ]);
  assert(outs[0].problems[0].includes("dated in the future"));
  // The later, earlier-dated samples still count as new.
  assertEquals(outs.map(kinds), [[], ["firing"], []]);
});

Deno.test("a host whose clock runs fast stays visible", () => {
  const r = rules([
    { name: "probe-stale", staleAfter: "15m" },
    { name: "disk-full", metric: "system.filesystem.utilization", crit: 0.9 },
  ]);
  // Every sample is stamped ten minutes ahead of the evaluator.
  const outs = run(
    r,
    [0, 5, 10, 15, 20, 25].map((m) => ({
      now: min(m),
      samples: [sample(min(m + 10), [disk(0.97)])],
    })),
  );
  assertEquals(outs[0].transitions.map((t) => t.rule), ["disk-full"]);
  assertEquals(outs.slice(1).flatMap(kinds), []); // never stale, never flaps
  assert(outs.every((o) => o.problems.some((p) => p.includes("future"))));
});

Deno.test("a stale sample from a fast host is judged by its real age", () => {
  const [a] = run(STALE_RULE, [{
    now: min(60),
    samples: [sample(min(30), [disk(0.1)])],
  }]);
  assertEquals(kinds(a), ["firing"]);
});

Deno.test("a sample within the clock-skew allowance is accepted", () => {
  const [a] = run(DISK, [{
    now: min(0),
    samples: [sample(min(4), [disk(0.97)])],
  }]);
  assertEquals(kinds(a), ["firing"]);
});

Deno.test("unknownAs ignore holds a firing status alert instead of resolving it", () => {
  const r = rules([{
    name: "pool",
    status: "zfs.pool.health",
    unknownAs: "ignore",
  }]);
  const zfs = (m: number, state: "crit" | "unknown" | "ok") =>
    sample(min(m), [], {
      probe: "@ehazlett/probe/zfs",
      status: [{ name: "zfs.pool.health", state, labels: { pool: "tank" } }],
    });
  const outs = run(r, [
    { now: min(0), samples: [zfs(0, "crit")] },
    { now: min(5), samples: [zfs(5, "unknown")] },
    { now: min(10), samples: [zfs(10, "ok")] },
  ]);
  assertEquals(outs.map(kinds), [["firing"], [], ["resolved"]]);
  assertEquals(outs[1].state.alerts[0].state, "firing");
});

Deno.test("routes match series labels that share a name with a built-in field", () => {
  const rs = routes([
    { match: { labels: { kind: "db" } }, notify: ["db-team"] },
    { match: { kind: "firing" }, notify: ["everyone"] },
  ]);
  const m = {
    name: "system.filesystem.utilization",
    value: 0.97,
    labels: { kind: "db" },
  };
  const [a] = run(DISK, [{ now: min(0), samples: [sample(min(0), [m])] }], rs);
  assertEquals(a.transitions[0].notify, ["db-team"]);
});

Deno.test("routes reject unknown match fields", () => {
  assert(
    !RouteSchema.safeParse({ match: { path: "/" }, notify: ["x"] }).success,
  );
});

Deno.test("the same instant written two ways is one sample", () => {
  const r = rules([{
    name: "disk-full",
    metric: "system.filesystem.utilization",
    crit: 0.9,
    for: 2,
  }]);
  const outs = run(r, [
    {
      now: min(1),
      samples: [sample(min(0), [disk(0.97)], {
        collectedAt: "2026-11-11T12:00:00Z",
      })],
    },
    {
      now: min(2),
      samples: [sample(min(0), [disk(0.97)], {
        collectedAt: "2026-11-11T12:00:00.000Z",
      })],
    },
  ]);
  assertEquals(outs.flatMap(kinds), []);
  assertEquals(outs[1].state.alerts[0].breaches, 1);
});

// --- partial samples, retired targets, resolved values -----------------------

const DAYS = rules([{
  name: "cert-expiring",
  metric: "tls.cert.days_left",
  op: "<=",
  warn: 14,
  crit: 7,
}]);
const days = (v: number) => ({
  name: "tls.cert.days_left",
  value: v,
  unit: "d",
});

Deno.test("a newer sample with errors and no series holds the alert", () => {
  const [a, b] = run(DAYS, [
    { now: min(0), samples: [sample(min(0), [days(5)])] },
    {
      now: min(5),
      samples: [sample(min(5), [], { errors: ["connection refused"] })],
    },
  ]);
  assertEquals(kinds(a), ["firing"]);
  assertEquals(kinds(b), []);
  assertEquals(b.state.alerts.map((x) => x.state), ["firing"]);
});

Deno.test("once the series returns clean, the held alert resolves normally", () => {
  const outs = run(DAYS, [
    { now: min(0), samples: [sample(min(0), [days(5)])] },
    { now: min(5), samples: [sample(min(5), [], { errors: ["timeout"] })] },
    { now: min(10), samples: [sample(min(10), [days(89)])] },
  ]);
  assertEquals(outs.map(kinds), [["firing"], [], ["resolved"]]);
});

Deno.test("a newer sample without errors that drops the series still resolves", () => {
  const outs = run(DAYS, [
    { now: min(0), samples: [sample(min(0), [days(5)])] },
    { now: min(5), samples: [sample(min(5), [])] },
  ]);
  assertEquals(kinds(outs[1]), ["resolved"]);
});

Deno.test("a retired target's persisted sample is forgotten after forgetAfter", () => {
  const stale = rules([{ name: "probe-stale", staleAfter: "15m" }]);
  const both = [...DISK, ...stale];
  const old = sample(min(0), [disk(0.97)]); // web-01: never updated again
  const ev = (m: number, previous: State | null) =>
    evaluate({
      rules: both,
      routes: [],
      samples: [old, sample(min(m), [disk(0.1)], { target: "web-02" })],
      previous,
      now: min(m),
      forgetAfterMs: 60 * 60_000,
    });
  const first = ev(0, null);
  const quiet = ev(30, first.state); // stale fires for web-01
  assertEquals(kinds(quiet), ["firing"]);
  const gone = ev(61, quiet.state);
  assertEquals(kinds(gone), ["resolved", "resolved"]);
  assert(gone.transitions.every((t) => t.summary.includes("no data for")));
  assertEquals(gone.state.alerts, []);
});

Deno.test("when every sample is older than forgetAfter, alerts are held", () => {
  const first = evaluate({
    rules: DISK,
    routes: [],
    samples: [sample(min(0), [disk(0.97)])],
    previous: null,
    now: min(0),
  });
  const later = evaluate({
    rules: DISK,
    routes: [],
    samples: [sample(min(0), [disk(0.97)])],
    previous: first.state,
    now: min(120),
    forgetAfterMs: 60 * 60_000,
  });
  assertEquals(kinds(later), []);
  assertEquals(later.state.alerts.length, 1);
});

Deno.test("a resolve carries the clearing value, not the breaching one", () => {
  const outs = run(DAYS, [
    { now: min(0), samples: [sample(min(0), [days(5)])] },
    { now: min(5), samples: [sample(min(5), [days(89)])] },
  ]);
  const r = outs[1].transitions[0];
  assertEquals(r.kind, "resolved");
  assertEquals(r.value, 89);
});

Deno.test("a resolve with no current measurement carries no value", () => {
  const outs = run(DAYS, [
    { now: min(0), samples: [sample(min(0), [days(5)])] },
    { now: min(5), samples: [sample(min(5), [])] },
  ]);
  assertEquals(outs[1].transitions[0].value, undefined);
  assertEquals(outs[1].transitions[0].threshold, undefined);
});

Deno.test("a value exactly at the threshold: <= and >= breach, < and > do not", () => {
  const at = (op: string, v: number, warn: number) =>
    kinds(
      run(rules([{ name: "r", metric: "tls.cert.days_left", op, warn }]), [
        { now: min(0), samples: [sample(min(0), [days(v)])] },
      ])[0],
    );
  assertEquals(at("<=", 14, 14), ["firing"]);
  assertEquals(at("<", 14, 14), []);
  assertEquals(at(">=", 14, 14), ["firing"]);
  assertEquals(at(">", 14, 14), []);
});
