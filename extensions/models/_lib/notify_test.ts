import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261108.72";
import type { Transition } from "./alert.ts";
import { fakeFetch, transition } from "./notify_testing.ts";
import {
  DELIVERY_INSTANCE,
  describeTransition,
  type Fetch,
  findWork,
  recordDelivery,
  redact,
  request,
  retryAfterMs,
  truncate,
} from "./notify.ts";

const noSleep = (sleeps: number[] = []) => (ms: number) => {
  sleeps.push(ms);
  return Promise.resolve();
};

// --- request ----------------------------------------------------------------

Deno.test("request returns the first success without retrying", async () => {
  const { fetch, calls } = fakeFetch([new Response("ok", { status: 200 })]);
  const r = await request("https://h/x", { method: "POST" }, {
    timeoutMs: 1000,
    retries: 2,
    fetch,
    sleep: noSleep(),
  });
  assertEquals([r.ok, r.attempts, r.status, r.body], [true, 1, 200, "ok"]);
  assertEquals(calls.length, 1);
});

Deno.test("request retries 5xx and network errors with exponential backoff", async () => {
  const sleeps: number[] = [];
  const { fetch, calls } = fakeFetch([
    new Response("busy", { status: 503 }),
    new TypeError("connection reset"),
    new Response("ok", { status: 200 }),
  ]);
  const r = await request("https://h/x", {}, {
    timeoutMs: 1000,
    retries: 3,
    fetch,
    sleep: noSleep(sleeps),
  });
  assertEquals([r.ok, r.attempts], [true, 3]);
  assertEquals(calls.length, 3);
  assertEquals(sleeps, [1000, 2000]);
});

Deno.test("request does not retry a 4xx", async () => {
  const { fetch, calls } = fakeFetch([new Response("bad", { status: 400 })]);
  const r = await request("https://h/x", {}, {
    timeoutMs: 1000,
    retries: 3,
    fetch,
    sleep: noSleep(),
  });
  assertEquals([r.ok, r.status, r.attempts], [false, 400, 1]);
  assertEquals(r.error, "HTTP 400: bad");
  assertEquals(calls.length, 1);
});

Deno.test("request honours Retry-After on a 429, capped at 30s", async () => {
  const sleeps: number[] = [];
  const { fetch } = fakeFetch([
    new Response("", { status: 429, headers: { "retry-after": "7" } }),
    new Response("", { status: 429, headers: { "retry-after": "999" } }),
    new Response("ok"),
  ]);
  const r = await request("https://h/x", {}, {
    timeoutMs: 1000,
    retries: 2,
    fetch,
    sleep: noSleep(sleeps),
  });
  assert(r.ok);
  assertEquals(sleeps, [7000, 30_000]);
});

Deno.test("request gives up after the configured retries", async () => {
  const { fetch, calls } = fakeFetch([new Response("", { status: 500 })]);
  const r = await request("https://h/x", {}, {
    timeoutMs: 1000,
    retries: 2,
    fetch,
    sleep: noSleep(),
  });
  assertEquals([r.ok, r.attempts, r.status], [false, 3, 500]);
  assertEquals(calls.length, 3);
});

Deno.test("request times out a request that never answers", async () => {
  const hang: Fetch = (_u, init) =>
    new Promise((_, reject) =>
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason))
    );
  const r = await request("https://h/x", {}, {
    timeoutMs: 50,
    retries: 0,
    fetch: hang,
  });
  assertEquals(r.ok, false);
  assertEquals(r.error, "timed out after 50ms");
});

Deno.test("request stops retrying once the method is cancelled", async () => {
  const ac = new AbortController();
  const { fetch, calls } = fakeFetch([new Response("", { status: 503 })]);
  const r = await request("https://h/x", {}, {
    timeoutMs: 1000,
    retries: 5,
    fetch,
    signal: ac.signal,
    sleep: () => {
      ac.abort();
      return Promise.resolve();
    },
  });
  assertEquals(r.ok, false);
  assertEquals(r.error, "cancelled");
  assertEquals(calls.length, 1);
});

Deno.test("request keeps the URL and other secrets out of errors", async () => {
  const url = "https://hooks.example.com/services/T000/B000/s3cr3tXYZ";
  const { fetch } = fakeFetch([
    new TypeError(`error sending request for url (${url})`),
    new Response(`token tok-abcdef rejected`, { status: 401 }),
  ]);
  const r1 = await request(url, {}, {
    timeoutMs: 1000,
    retries: 0,
    fetch,
    secrets: ["tok-abcdef"],
  });
  assert(!r1.error!.includes("s3cr3t"));
  assert(r1.error!.includes("[redacted]"));
  const r2 = await request(url, {}, {
    timeoutMs: 1000,
    retries: 0,
    fetch,
    secrets: ["tok-abcdef"],
  });
  assertEquals(r2.error, "HTTP 401: token [redacted] rejected");
});

Deno.test("retryAfterMs reads seconds and HTTP dates", () => {
  assertEquals(retryAfterMs("3", 0), 3000);
  assertEquals(
    retryAfterMs(
      "Wed, 11 Nov 2026 12:00:10 GMT",
      Date.parse("2026-11-11T12:00:00Z"),
    ),
    10_000,
  );
  assertEquals(retryAfterMs(null, 0), undefined);
  assertEquals(retryAfterMs("soon", 0), undefined);
});

Deno.test("redact ignores trivially short secrets", () => {
  assertEquals(redact("a b c", ["a"]), "a b c");
  assertEquals(redact("key=abcd", ["abcd"]), "key=[redacted]");
});

// --- text ---------------------------------------------------------------------

Deno.test("describeTransition names each kind", () => {
  assert(
    describeTransition(transition()).startsWith("🔴 FIRING CRIT disk-full"),
  );
  assert(
    describeTransition(
      transition({ kind: "changed", previousSeverity: "warn" }),
    )
      .includes("NOW CRIT (was WARN)"),
  );
  assert(
    describeTransition(transition({ kind: "reminder" })).includes(
      "STILL FIRING",
    ),
  );
  assert(
    describeTransition(transition({ kind: "resolved" })).startsWith(
      "✅ RESOLVED",
    ),
  );
});

Deno.test("truncate marks the cut", () => {
  assertEquals(truncate("abcdef", 4), "abc…");
  assertEquals(truncate("abc", 4), "abc");
});

// --- findWork and the ledger ------------------------------------------------

const TRANSITIONS = (
  ts: Transition[],
  evaluatedAt = "2026-11-11T12:05:01.000Z",
) => ({
  name: "last-run",
  attributes: {
    schema: "ehazlett.alert.transitions/v1",
    evaluatedAt,
    transitions: ts,
  },
});

function ctx(
  records: unknown[],
  stored: Record<string, Record<string, unknown>> = {},
) {
  const t = createModelTestContext({
    methodName: "send",
    definition: { name: "webhook-ops" },
    storedResources: stored,
  });
  const asked: [string, string | undefined][] = [];
  return {
    ...t,
    asked,
    context: {
      ...t.context,
      readModelData: (m: string, spec?: string) => {
        asked.push([m, spec]);
        return Promise.resolve(
          records as { name?: string; attributes?: unknown }[],
        );
      },
    },
  };
}

Deno.test("findWork returns only transitions routed to the notifier", async () => {
  const { context, asked } = ctx([
    TRANSITIONS([
      transition({ key: "a" }),
      transition({ key: "b", notify: ["pushover-oncall"] }),
      transition({ key: "c", notify: ["pushover-oncall", "webhook-ops"] }),
    ]),
  ]);
  const w = await findWork(context, "webhook-ops", "alerts");
  assertEquals(asked, [["alerts", "transitions"]]);
  assertEquals(w.todo.map((t) => t.key), ["a", "c"]);
  assertEquals(w.alreadyDelivered, 0);
});

Deno.test("findWork skips what an earlier run delivered for the same evaluation", async () => {
  const records = [
    TRANSITIONS([transition({ key: "a" }), transition({ key: "b" })]),
  ];
  const first = ctx(records);
  const w1 = await findWork(first.context, "webhook-ops", "alerts");
  await recordDelivery(first.context, w1, [
    { key: "a", kind: "firing", ok: true, attempts: 1 },
    { key: "b", kind: "firing", ok: false, attempts: 3, error: "HTTP 500" },
  ], new Date());
  const ledger = first.getWrittenResources()[0];
  assertEquals([ledger.specName, ledger.name], ["delivery", DELIVERY_INSTANCE]);

  const again = ctx(records, { [DELIVERY_INSTANCE]: ledger.data });
  const w2 = await findWork(again.context, "webhook-ops", "alerts");
  assertEquals(w2.todo.map((t) => t.key), ["b"]);
  assertEquals(w2.alreadyDelivered, 1);
  // Recording the retry keeps the earlier success.
  await recordDelivery(again.context, w2, [
    { key: "b", kind: "firing", ok: true, attempts: 1 },
  ], new Date());
  const merged = again.getWrittenResources()[0].data as {
    results: { key: string; ok: boolean }[];
  };
  assertEquals(merged.results.map((r) => [r.key, r.ok]), [["a", true], [
    "b",
    true,
  ]]);
});

Deno.test("findWork treats a newer evaluation as all new", async () => {
  const old = ctx([
    TRANSITIONS([transition({ key: "a" })], "2026-11-11T12:00:00.000Z"),
  ]);
  const w1 = await findWork(old.context, "webhook-ops", "alerts");
  await recordDelivery(old.context, w1, [
    { key: "a", kind: "firing", ok: true, attempts: 1 },
  ], new Date());
  const ledger = old.getWrittenResources()[0].data;
  const next = ctx(
    [TRANSITIONS(
      [transition({ key: "a", kind: "resolved" })],
      "2026-11-11T12:05:00.000Z",
    )],
    { [DELIVERY_INSTANCE]: ledger },
  );
  const w2 = await findWork(next.context, "webhook-ops", "alerts");
  assertEquals(w2.todo.map((t) => t.kind), ["resolved"]);
});

Deno.test("findWork fails clearly for a source that never evaluated", async () => {
  const { context } = ctx([]);
  await assertRejects(
    () => findWork(context, "webhook-ops", "alerts"),
    Error,
    "has no last-run transitions",
  );
});

Deno.test("findWork fails clearly for transitions it cannot read", async () => {
  const { context } = ctx([{
    name: "last-run",
    attributes: { schema: "other/v9" },
  }]);
  await assertRejects(
    () => findWork(context, "webhook-ops", "alerts"),
    Error,
    "cannot read",
  );
});

Deno.test("findWork treats an unreadable ledger as nothing delivered, with a warning", async () => {
  const { context, getLogsByLevel } = ctx(
    [TRANSITIONS([transition({ key: "a" })])],
    { [DELIVERY_INSTANCE]: { schema: "nope" } },
  );
  const w = await findWork(context, "webhook-ops", "alerts");
  assertEquals(w.todo.length, 1);
  assertEquals(getLogsByLevel("warning").length, 1);
});

// --- regressions from review --------------------------------------------------

Deno.test("request keeps a network error's cause, scrubbed", async () => {
  const url = "http://LOCALHOST:9/hooks/s3cr3tPATHsegment";
  const err = new TypeError("fetch failed", {
    cause: new Error(
      "error sending request for url (http://localhost:9/hooks/s3cr3tPATHsegment): connection refused",
    ),
  });
  const { fetch } = fakeFetch([err]);
  const r = await request(url, {}, { timeoutMs: 1000, retries: 0, fetch });
  assert(r.error!.startsWith("fetch failed: error sending request"));
  assert(r.error!.includes("connection refused"));
  assert(!r.error!.includes("s3cr3t"), r.error);
});

Deno.test("request scrubs secrets from the response body it returns", async () => {
  const { fetch } = fakeFetch([
    new Response("echo tok-abcdef", { status: 400 }),
  ]);
  const r = await request("https://h/x", {}, {
    timeoutMs: 1000,
    retries: 0,
    fetch,
    secrets: ["tok-abcdef"],
  });
  assertEquals(r.body, "echo [redacted]");
});

Deno.test("cancelling during a backoff returns at once", async () => {
  const ac = new AbortController();
  const { fetch } = fakeFetch([new Response("", { status: 503 })]);
  const started = Date.now();
  const pending = request("https://h/x", {}, {
    timeoutMs: 1000,
    retries: 3,
    fetch,
    signal: ac.signal,
    sleep: () => new Promise(() => {}), // a backoff that never ends
  });
  setTimeout(() => ac.abort(), 20);
  const r = await pending;
  assertEquals(r.error, "cancelled");
  assert(Date.now() - started < 1000);
});

Deno.test("request builds the request afresh for every attempt", async () => {
  const { fetch, calls } = fakeFetch([
    new Response("", { status: 500 }),
    new Response("ok"),
  ]);
  let n = 0;
  await request(
    "https://h/x",
    () => Promise.resolve({ headers: { "x-n": String(++n) } }),
    {
      timeoutMs: 1000,
      retries: 1,
      fetch,
      sleep: () => Promise.resolve(),
    },
  );
  assertEquals(
    calls.map((c) => (c.init.headers as Record<string, string>)["x-n"]),
    ["1", "2"],
  );
});

Deno.test("urlSecrets covers the normalised URL, path, query, and long segments", async () => {
  const { urlSecrets } = await import("./notify.ts");
  const s = urlSecrets(
    "https://discord.com/api/webhooks/123456789/AbCdEfGhIjKl?wait=true",
  );
  for (
    const part of [
      "/api/webhooks/123456789/AbCdEfGhIjKl",
      "wait=true",
      "AbCdEfGhIjKl",
      "123456789",
    ]
  ) {
    assert(s.includes(part), part);
  }
});

Deno.test("a secret straddling the body limit is not half-leaked", async () => {
  const token = "SECRETTOKENabcdefghij0123456789";
  const { fetch } = fakeFetch([
    new Response("x".repeat(1985) + token, { status: 400 }),
  ]);
  const r = await request("https://h/x", {}, {
    timeoutMs: 1000,
    retries: 0,
    fetch,
    secrets: [token],
  });
  assert(!r.body!.includes("SECRETTOKEN"));
});
