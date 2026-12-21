import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261108.72";
import type { Transition } from "../../_lib/alert.ts";
import { DeliverySchema, type Fetch } from "../../_lib/notify.ts";
import { transition } from "../../_lib/notify_testing.ts";
import {
  API,
  messageFor,
  model,
  RECEIPTS_INSTANCE,
  RECEIPTS_SCHEMA,
  summaryFor,
} from "./pushover.ts";

const TOKEN = "T".repeat(30); // fake: the format, not a real token
const USER = "U".repeat(30);
const NOW = new Date("2026-11-11T12:05:02Z");
const EVALUATED = "2026-11-11T12:05:01.000Z";

const g = (over: Record<string, unknown> = {}) =>
  model.globalArguments.parse({ token: TOKEN, user: USER, ...over });

const routed = (over: Partial<Transition> = {}) =>
  transition({ notify: ["pushover-oncall"], ...over });

/** A fake Pushover API: records form posts and answers by path. */
function pushover(answer: (path: string, form: URLSearchParams) => Response) {
  const calls: { path: string; form: URLSearchParams }[] = [];
  let receipts = 0;
  const fetch: Fetch = (url, init) => {
    const path = url.slice(API.length);
    const form = new URLSearchParams(init.body as URLSearchParams);
    calls.push({ path, form });
    return Promise.resolve(answer(path, form));
  };
  const ok = (_p: string, form: URLSearchParams) =>
    new Response(
      JSON.stringify({
        status: 1,
        request: "req",
        ...(form.get("priority") === "2"
          ? { receipt: `rcpt${++receipts}` }
          : {}),
      }),
    );
  return { fetch, calls, ok };
}

function ctx(
  ts: Transition[],
  over: Record<string, unknown> = {},
  stored: Record<string, Record<string, unknown>> = {},
) {
  const t = createModelTestContext({
    globalArgs: g(over),
    methodName: "send",
    definition: { name: "pushover-oncall" },
    storedResources: stored,
  });
  return {
    ...t,
    context: {
      ...t.context,
      readModelData: () =>
        Promise.resolve([{
          name: "last-run",
          attributes: {
            schema: "ehazlett.alert.transitions/v1",
            evaluatedAt: EVALUATED,
            transitions: ts,
          },
        }]),
    },
  };
}

const noSleep = () => Promise.resolve();
const written = (
  w: { specName: string; data: Record<string, unknown> }[],
  spec: string,
) => w.filter((x) => x.specName === spec).at(-1)?.data;

// --- arguments ----------------------------------------------------------------

Deno.test("defaults: warn 0, crit emergency, resolved quiet, 5 messages", () => {
  const a = g();
  assertEquals(a.priorities, { warn: 0, crit: 2, resolved: -1 });
  assertEquals([a.retry, a.expire, a.maxMessages], [300, 3600, 5]);
});

Deno.test("arguments refuse malformed keys and out-of-range values", () => {
  for (
    const bad of [
      { token: "short", user: USER },
      { token: TOKEN, user: "x".repeat(29) },
      { token: TOKEN, user: USER, priorities: { crit: 3 } },
      { token: TOKEN, user: USER, retry: 10 },
      { token: TOKEN, user: USER, expire: 20_000 },
      { token: TOKEN, user: USER, priorities: { fatal: 2 } },
    ]
  ) assert(!model.globalArguments.safeParse(bad).success, JSON.stringify(bad));
});

Deno.test("token and user are marked sensitive", () => {
  for (const k of ["token", "user"] as const) {
    assertEquals(
      (model.globalArguments.shape[k].meta() as { sensitive?: boolean })
        ?.sensitive,
      true,
    );
  }
});

// --- messages -----------------------------------------------------------------

Deno.test("messages map severity and kind to priority", () => {
  const a = g();
  assertEquals(messageFor(routed(), a).priority, 2);
  assertEquals(messageFor(routed({ severity: "warn" }), a).priority, 0);
  assertEquals(messageFor(routed({ kind: "resolved" }), a).priority, -1);
  assertEquals(
    messageFor(routed({ kind: "reminder", severity: "warn" }), a).priority,
    0,
  );
  const m = messageFor(routed({ description: "Runbook: disk" }), a);
  assertEquals(m.title, "CRIT disk-full on web-01");
  assert(m.message.endsWith("\nRunbook: disk"));
  assertEquals(m.timestamp, Date.parse("2026-11-11T12:05:00Z") / 1000);
});

Deno.test("messages fit Pushover's title and message limits", () => {
  const m = messageFor(
    routed({ rule: "r".repeat(400), summary: "s".repeat(2000) }),
    g(),
  );
  assert(m.title.length <= 250);
  assert(m.message.length <= 1024);
});

Deno.test("a summary is never an emergency", () => {
  const s = summaryFor([routed(), routed({ key: "k2" })], g());
  assertEquals(s.priority, 1);
  assertEquals(s.title, "2 more alert changes");
  assertEquals(summaryFor([routed({ kind: "resolved" })], g()).priority, -1);
});

// --- send ---------------------------------------------------------------------

Deno.test("send posts each transition with its priority and emergency fields", async () => {
  const api = pushover((p, f) => api.ok(p, f));
  const { context, getWrittenResources } = ctx([
    routed({ key: "a" }),
    routed({ key: "b", severity: "warn" }),
    transition({ key: "c" }), // routed elsewhere
  ], { device: "phone", sound: "siren" });
  await model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context);
  assertEquals(api.calls.map((c) => c.path), [
    "/messages.json",
    "/messages.json",
  ]);
  const [crit, warn] = api.calls.map((c) => c.form);
  assertEquals(crit.get("token"), TOKEN);
  assertEquals(crit.get("user"), USER);
  assertEquals([crit.get("priority"), crit.get("retry"), crit.get("expire")], [
    "2",
    "300",
    "3600",
  ]);
  assertEquals([crit.get("device"), crit.get("sound")], ["phone", "siren"]);
  assertEquals([warn.get("priority"), warn.get("retry")], ["0", null]);
  const ledger = DeliverySchema.parse(
    written(getWrittenResources(), "delivery"),
  );
  assertEquals(ledger.results.map((r) => [r.key, r.ok]), [["a", true], [
    "b",
    true,
  ]]);
  // The emergency's receipt is kept so the alert's resolve can cancel it.
  const receipts = written(getWrittenResources(), "receipts") as {
    schema: string;
    receipts: { key: string; receipt: string; expiresAt: string }[];
  };
  assertEquals(receipts.schema, RECEIPTS_SCHEMA);
  assertEquals(receipts.receipts.map((r) => [r.key, r.receipt]), [[
    "a",
    "rcpt1",
  ]]);
  assertEquals(receipts.receipts[0].expiresAt, "2026-11-11T13:05:02.000Z");
});

Deno.test("resolving an alert cancels its emergency", async () => {
  const api = pushover((p, f) => api.ok(p, f));
  const stored = {
    [RECEIPTS_INSTANCE]: {
      schema: RECEIPTS_SCHEMA,
      receipts: [{
        key: "a",
        receipt: "rcptOLD",
        expiresAt: "2026-11-11T13:00:00.000Z",
      }],
    },
  };
  const { context, getWrittenResources } = ctx(
    [routed({ key: "a", kind: "resolved" })],
    {},
    stored,
  );
  await model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context);
  assertEquals(api.calls.map((c) => c.path), [
    "/messages.json",
    "/receipts/rcptOLD/cancel.json",
  ]);
  assertEquals(api.calls[1].form.get("token"), TOKEN);
  const receipts = written(getWrittenResources(), "receipts") as {
    receipts: unknown[];
  };
  assertEquals(receipts.receipts, []);
});

Deno.test("a crit alert dropping to warn cancels its emergency", async () => {
  const api = pushover((p, f) => api.ok(p, f));
  const stored = {
    [RECEIPTS_INSTANCE]: {
      schema: RECEIPTS_SCHEMA,
      receipts: [{
        key: "a",
        receipt: "rcptOLD",
        expiresAt: "2026-11-11T13:00:00.000Z",
      }],
    },
  };
  const { context } = ctx(
    [routed({
      key: "a",
      kind: "changed",
      severity: "warn",
      previousSeverity: "crit",
    })],
    {},
    stored,
  );
  await model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context);
  assertEquals(api.calls[1].path, "/receipts/rcptOLD/cancel.json");
});

Deno.test("expired receipts are dropped without a cancel call", async () => {
  const api = pushover((p, f) => api.ok(p, f));
  const stored = {
    [RECEIPTS_INSTANCE]: {
      schema: RECEIPTS_SCHEMA,
      receipts: [{
        key: "a",
        receipt: "rcptOLD",
        expiresAt: "2026-11-11T12:00:00.000Z",
      }],
    },
  };
  const { context } = ctx([routed({ key: "a", kind: "resolved" })], {}, stored);
  await model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context);
  assertEquals(api.calls.map((c) => c.path), ["/messages.json"]);
});

Deno.test("a cancel that fails on the network keeps the receipt and warns", async () => {
  const api = pushover((p, f) =>
    p.includes("cancel") ? new Response("", { status: 502 }) : api.ok(p, f)
  );
  const stored = {
    [RECEIPTS_INSTANCE]: {
      schema: RECEIPTS_SCHEMA,
      receipts: [{
        key: "a",
        receipt: "rcptOLD",
        expiresAt: "2026-11-11T13:00:00.000Z",
      }],
    },
  };
  const { context, getWrittenResources, getLogsByLevel } = ctx(
    [routed({ key: "a", kind: "resolved" })],
    { retries: 0 },
    stored,
  );
  await model.methods.send.execute({
    _fetch: api.fetch,
    _sleep: noSleep,
    _now: NOW,
  }, context);
  assertEquals(getLogsByLevel("warning").length, 1);
  // Unchanged receipts are not rewritten.
  assertEquals(written(getWrittenResources(), "receipts"), undefined);
});

Deno.test("transitions past maxMessages go into one summary", async () => {
  const api = pushover((p, f) => api.ok(p, f));
  const ts = Array.from({ length: 7 }, (_, i) => routed({ key: `k${i}` }));
  const { context, getWrittenResources } = ctx(ts, { maxMessages: 3 });
  await model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context);
  assertEquals(api.calls.length, 4);
  const summary = api.calls[3].form;
  assertEquals(summary.get("title"), "4 more alert changes");
  assertEquals([summary.get("priority"), summary.get("retry")], ["1", null]);
  const ledger = DeliverySchema.parse(
    written(getWrittenResources(), "delivery"),
  );
  assertEquals(ledger.results.length, 7);
});

Deno.test("a rejected message is not retried, and Pushover's reason is recorded", async () => {
  const api = pushover(() =>
    new Response(
      JSON.stringify({ status: 0, errors: ["user identifier is invalid"] }),
      {
        status: 400,
      },
    )
  );
  const { context, getWrittenResources } = ctx([routed()], { retries: 3 });
  await assertRejects(
    () =>
      model.methods.send.execute({
        _fetch: api.fetch,
        _sleep: noSleep,
        _now: NOW,
      }, context),
    Error,
    "user identifier is invalid",
  );
  assertEquals(api.calls.length, 1);
  const ledger = DeliverySchema.parse(
    written(getWrittenResources(), "delivery"),
  );
  assertEquals(ledger.results[0].error, "HTTP 400: user identifier is invalid");
});

Deno.test("Pushover's quota refusal (429) is not retried", async () => {
  const api = pushover(() => new Response("{}", { status: 429 }));
  const { context } = ctx([routed()], { retries: 3 });
  await assertRejects(() =>
    model.methods.send.execute({
      _fetch: api.fetch,
      _sleep: noSleep,
      _now: NOW,
    }, context)
  );
  assertEquals(api.calls.length, 1);
});

Deno.test("a re-run sends only what failed before", async () => {
  let fail = true;
  const api = pushover((p, f) =>
    fail && f.get("title")?.includes("web-02")
      ? new Response("", { status: 500 })
      : api.ok(p, f)
  );
  const ts = [routed({ key: "a" }), routed({ key: "b", target: "web-02" })];
  const first = ctx(ts, { retries: 0 });
  await assertRejects(() =>
    model.methods.send.execute({
      _fetch: api.fetch,
      _sleep: noSleep,
      _now: NOW,
    }, first.context)
  );
  const ledger = written(first.getWrittenResources(), "delivery")!;
  const receipts = written(first.getWrittenResources(), "receipts")!;
  fail = false;
  api.calls.length = 0;
  const again = ctx(ts, { retries: 0 }, {
    last: ledger,
    [RECEIPTS_INSTANCE]: receipts,
  });
  await model.methods.send.execute(
    { _fetch: api.fetch, _now: NOW },
    again.context,
  );
  assertEquals(api.calls.map((c) => c.form.get("title")), [
    "CRIT disk-full on web-02",
  ]);
});

Deno.test("secrets never reach the logs, ledger, or error", async () => {
  const api = pushover(() =>
    new Response(`bad token ${TOKEN} for ${USER}`, { status: 400 })
  );
  const { context, getWrittenResources, getLogs } = ctx([routed()]);
  const err = await assertRejects(() =>
    model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context)
  );
  const everything = JSON.stringify([
    getLogs(),
    getWrittenResources(),
    (err as Error).message,
  ]);
  assert(!everything.includes(TOKEN));
  assert(!everything.includes(USER));
});

// --- regressions from review --------------------------------------------------

const OLD = (key = "a") => ({
  [RECEIPTS_INSTANCE]: {
    schema: RECEIPTS_SCHEMA,
    receipts: [{
      key,
      receipt: "rcptOLD",
      expiresAt: "2026-11-11T13:00:00.000Z",
    }],
  },
});
type Stored = { receipts: { key: string; receipt: string }[] };

Deno.test("a JSON error that echoes the token is redacted everywhere", async () => {
  const api = pushover(() =>
    new Response(
      JSON.stringify({ status: 0, errors: [`token ${TOKEN} is invalid`] }),
      {
        status: 400,
      },
    )
  );
  const { context, getWrittenResources, getLogs } = ctx([routed()]);
  const err = await assertRejects(() =>
    model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context)
  );
  const all = JSON.stringify([
    getLogs(),
    getWrittenResources(),
    (err as Error).message,
  ]);
  assert(!all.includes(TOKEN));
  assert((err as Error).message.includes("token [redacted] is invalid"));
});

Deno.test("a failed re-send of a critical alert keeps the old emergency paging", async () => {
  const api = pushover((p) =>
    p === "/messages.json"
      ? new Response("", { status: 500 })
      : new Response("{}")
  );
  const { context, getWrittenResources } = ctx(
    [routed({ key: "a", kind: "reminder" })],
    { retries: 0 },
    OLD(),
  );
  await assertRejects(() =>
    model.methods.send.execute({
      _fetch: api.fetch,
      _sleep: noSleep,
      _now: NOW,
    }, context)
  );
  assertEquals(api.calls.map((c) => c.path), ["/messages.json"]);
  assertEquals(written(getWrittenResources(), "receipts"), undefined);
});

Deno.test("a successful re-send replaces the old emergency", async () => {
  const api = pushover((p, f) => api.ok(p, f));
  const { context, getWrittenResources } = ctx(
    [routed({ key: "a", kind: "reminder" })],
    {},
    OLD(),
  );
  await model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context);
  assertEquals(api.calls.map((c) => c.path), [
    "/messages.json",
    "/receipts/rcptOLD/cancel.json",
  ]);
  const r = written(getWrittenResources(), "receipts") as Stored;
  assertEquals(r.receipts.map((x) => x.receipt), ["rcpt1"]);
});

Deno.test("a failed cancel keeps both emergencies' receipts", async () => {
  const api = pushover((p, f) =>
    p.includes("cancel") ? new Response("", { status: 502 }) : api.ok(p, f)
  );
  const { context, getWrittenResources } = ctx(
    [routed({ key: "a", kind: "reminder" })],
    { retries: 0 },
    OLD(),
  );
  await model.methods.send.execute({
    _fetch: api.fetch,
    _sleep: noSleep,
    _now: NOW,
  }, context);
  const r = written(getWrittenResources(), "receipts") as Stored;
  assertEquals(r.receipts.map((x) => x.receipt).sort(), ["rcpt1", "rcptOLD"]);
});

Deno.test("a cancel refused for a bad token keeps the receipt; a gone receipt is dropped", async () => {
  const run = async (status: number, body: string) => {
    const api = pushover((p, f) =>
      p.includes("cancel") ? new Response(body, { status }) : api.ok(p, f)
    );
    const { context, getWrittenResources } = ctx(
      [routed({ key: "a", kind: "resolved" })],
      { retries: 0 },
      OLD(),
    );
    await model.methods.send.execute({
      _fetch: api.fetch,
      _sleep: noSleep,
      _now: NOW,
    }, context);
    return written(getWrittenResources(), "receipts") as Stored | undefined;
  };
  assertEquals(
    await run(401, '{"status":0,"errors":["application token is invalid"]}'),
    undefined,
  );
  assertEquals(
    (await run(
      404,
      '{"status":0,"errors":["receipt not found; may be invalid or expired"]}',
    ))
      ?.receipts,
    [],
  );
});

Deno.test("critical transitions are sent individually ahead of the summary", async () => {
  const api = pushover((p, f) => api.ok(p, f));
  const ts = [
    ...Array.from(
      { length: 5 },
      (_, i) => routed({ key: `r${i}`, kind: "resolved" }),
    ),
    routed({ key: "crit" }),
  ];
  const { context } = ctx(ts, { maxMessages: 5 });
  await model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context);
  assertEquals(api.calls[0].form.get("priority"), "2");
  assertEquals(api.calls[0].form.get("title"), "CRIT disk-full on web-01");
  assertEquals(api.calls.at(-1)!.form.get("title"), "1 more alert change");
});

Deno.test("the summary never cancels a still-critical alert's emergency", async () => {
  const api = pushover((p, f) => api.ok(p, f));
  const ts = [
    ...Array.from({ length: 2 }, (_, i) => routed({ key: `k${i}` })),
    routed({ key: "a", kind: "reminder" }),
  ];
  const { context } = ctx(ts, { maxMessages: 2 }, OLD("a"));
  // Two crit firings fill the cap, so the crit reminder for "a" is summarized.
  await model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context);
  assert(!api.calls.some((c) => c.path.includes("cancel")));
});

Deno.test("receipts are written before the delivery ledger", async () => {
  const api = pushover((p, f) => api.ok(p, f));
  const { context, getWrittenResources } = ctx([routed()]);
  await model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context);
  assertEquals(getWrittenResources().map((w) => w.specName), [
    "receipts",
    "delivery",
  ]);
});

Deno.test("Pushover retries wait at least five seconds", async () => {
  const sleeps: number[] = [];
  const api = pushover(() => new Response("", { status: 503 }));
  const { context } = ctx([routed()], { retries: 2 });
  await assertRejects(() =>
    model.methods.send.execute({
      _fetch: api.fetch,
      _sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      _now: NOW,
    }, context)
  );
  assertEquals(sleeps, [5000, 10_000]);
});

Deno.test("an unreadable receipts record is reported", async () => {
  const api = pushover((p, f) => api.ok(p, f));
  const { context, getLogsByLevel } = ctx([routed({ kind: "resolved" })], {}, {
    [RECEIPTS_INSTANCE]: { schema: "nope" },
  });
  await model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context);
  assertEquals(getLogsByLevel("warning").length, 1);
});

Deno.test("each emergency's receipt is saved as soon as it is sent", async () => {
  const api = pushover((p, f) => api.ok(p, f));
  const { context, getWrittenResources } = ctx([
    routed({ key: "a" }),
    routed({ key: "b" }),
  ]);
  await model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context);
  // Each emergency's receipt, then the ledger, after every send: a run that
  // died after the first send would still have recorded it, and not resend it.
  const w = getWrittenResources();
  assertEquals(w.map((x) => x.specName), [
    "receipts",
    "delivery",
    "receipts",
    "delivery",
  ]);
  assertEquals(
    w.filter((x) => x.specName === "delivery").map((x) =>
      (x.data as { results: { key: string }[] }).results.map((r) => r.key)
    ),
    [["a"], ["a", "b"]],
  );
  assertEquals(
    w.filter((x) => x.specName === "receipts").map((x) =>
      (x.data as Stored).receipts.map((r) => r.key)
    ),
    [["a"], ["a", "b"]],
  );
});

Deno.test("resolved may not be an emergency", () => {
  assertEquals(
    model.globalArguments.safeParse({
      token: TOKEN,
      user: USER,
      priorities: { warn: 0, crit: 2, resolved: 2 },
    }).success,
    false,
  );
  assertEquals(
    g({ priorities: { warn: 0, crit: 1, resolved: 1 } }).priorities
      .resolved,
    1,
  );
});

Deno.test("an emergency accepted without a receipt is warned about", async () => {
  const api = pushover(() =>
    new Response(JSON.stringify({ status: 1, request: "req" }))
  );
  const { context, getLogsByLevel, getWrittenResources } = ctx([routed()]);
  await model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, context);
  const warnings = getLogsByLevel("warning");
  assertEquals(warnings.length, 1);
  assert(warnings[0].message.includes("without a receipt"));
  assertEquals(
    getWrittenResources().map((x) => x.specName),
    ["delivery"],
  );
});

Deno.test("nothing routed means no request and no write", async () => {
  const api = pushover((p, f) => api.ok(p, f));
  const { context, getWrittenResources } = ctx([
    routed({ notify: ["someone-else"] }),
  ]);
  const out = await model.methods.send.execute(
    { _fetch: api.fetch, _now: NOW },
    context,
  );
  assertEquals(api.calls.length, 0);
  assertEquals(getWrittenResources().length, 0);
  assertEquals(out.dataHandles, []);
});

Deno.test("a re-run after a mid-batch failure sends only what was not delivered", async () => {
  let n = 0;
  const api = pushover((p, f) =>
    ++n === 2
      ? new Response(JSON.stringify({ status: 0, errors: ["x"] }), {
        status: 400,
      })
      : api.ok(p, f)
  );
  const first = ctx([routed({ key: "a" }), routed({ key: "b" })]);
  await assertRejects(() =>
    model.methods.send.execute({ _fetch: api.fetch, _now: NOW }, first.context)
  );
  // Carry the stored data into the next run.
  const stored: Record<string, Record<string, unknown>> = {};
  for (const w of first.getWrittenResources()) {
    stored[w.name] = w.data as Record<string, unknown>;
  }
  const again = pushover((p, f) => again.ok(p, f));
  const second = ctx([routed({ key: "a" }), routed({ key: "b" })], {}, stored);
  await model.methods.send.execute(
    { _fetch: again.fetch, _now: NOW },
    second.context,
  );
  const sent = again.calls.filter((c) => c.path === "/messages.json");
  assertEquals(sent.length, 1);
});
