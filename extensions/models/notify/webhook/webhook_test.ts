import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261108.72";
import type { Transition } from "../../_lib/alert.ts";
import { DeliverySchema } from "../../_lib/notify.ts";
import { fakeFetch, transition } from "../../_lib/notify_testing.ts";
import {
  build,
  MAX_LINES,
  NTFY_BODY_BYTES,
  sign,
  slackEscape,
  truncateBytes,
} from "./format.ts";
import { model } from "./webhook.ts";

const URL_ = "https://hooks.example.com/services/T000/B000/s3cr3tXYZ";
const EVALUATED = "2026-11-11T12:05:01.000Z";
const NOW = new Date("2026-11-11T12:05:02Z");
const ENV = {
  notifier: "webhook-ops",
  source: "alerts",
  evaluatedAt: EVALUATED,
};

const lastRun = (ts: Transition[]) => [{
  name: "last-run",
  attributes: {
    schema: "ehazlett.alert.transitions/v1",
    evaluatedAt: EVALUATED,
    transitions: ts,
  },
}];

function ctx(
  args: Record<string, unknown>,
  ts: Transition[],
  stored: Record<string, Record<string, unknown>> = {},
) {
  const globalArgs = model.globalArguments.parse({ url: URL_, ...args });
  const t = createModelTestContext({
    globalArgs,
    methodName: "send",
    definition: { name: "webhook-ops" },
    storedResources: stored,
  });
  return {
    ...t,
    context: {
      ...t.context,
      readModelData: () => Promise.resolve(lastRun(ts)),
    },
  };
}

const noSleep = () => Promise.resolve();

// --- arguments ----------------------------------------------------------------

Deno.test("global arguments default to json, source alerts, and two retries", () => {
  const g = model.globalArguments.parse({ url: URL_ });
  assertEquals([g.format, g.source, g.retries, g.timeoutMs], [
    "json",
    "alerts",
    2,
    10_000,
  ]);
});

Deno.test("global arguments refuse a non-http URL, a short secret, and reserved headers", () => {
  const bad = [
    { url: "ftp://example.com/x" },
    { url: "not a url" },
    { url: URL_, secret: "short" },
    { url: URL_, headers: { "Content-Type": "text/plain" } },
    { url: URL_, headers: { "X-Signature-256": "forged" } },
    { url: URL_, format: "teams" },
  ];
  for (const b of bad) {
    assert(!model.globalArguments.safeParse(b).success, JSON.stringify(b));
  }
});

Deno.test("url, secret, and headers are marked sensitive", () => {
  const shape = model.globalArguments.shape;
  for (const k of ["url", "secret", "headers"] as const) {
    assertEquals(
      (shape[k].meta() as { sensitive?: boolean } | undefined)?.sensitive,
      true,
      k,
    );
  }
});

// --- formats ------------------------------------------------------------------

Deno.test("json carries the envelope and full transitions", () => {
  const t = transition();
  const b = build("json", ENV, [t]);
  assertEquals(b.headers["content-type"], "application/json");
  assertEquals(JSON.parse(b.body), {
    schema: "ehazlett.notify.webhook/v1",
    ...ENV,
    transitions: [t],
  });
});

Deno.test("slack and discord send one line per transition", () => {
  const ts = [transition(), transition({ key: "k2", kind: "resolved" })];
  const slack = JSON.parse(build("slack", ENV, ts).body);
  assertEquals(slack.text.split("\n").length, 2);
  assert(slack.text.startsWith("🔴 FIRING CRIT disk-full"));
  const discord = JSON.parse(build("discord", ENV, ts).body);
  assert(discord.content.includes("✅ RESOLVED"));
  // Alert text must never ping @everyone.
  assertEquals(discord.allowed_mentions, { parse: [] });
});

Deno.test("chat formats cap the lines and fit Discord's 2000 characters", () => {
  const many = Array.from(
    { length: 40 },
    (_, i) => transition({ key: `k${i}`, summary: "x".repeat(150) }),
  );
  const discord = JSON.parse(build("discord", ENV, many).body)
    .content as string;
  assert(discord.length <= 2000);
  const slack = JSON.parse(build("slack", ENV, many).body).text as string;
  assertEquals(slack.split("\n").length, MAX_LINES + 1);
  assert(slack.endsWith(`…and ${40 - MAX_LINES} more`));
});

Deno.test("ntfy sets an ASCII title, priority, and tags", () => {
  const crit = build("ntfy", ENV, [transition({ rule: "disk-fülle" })]);
  assertEquals(crit.headers.priority, "5");
  assertEquals(crit.headers.tags, "rotating_light");
  assert(/^[\x20-\x7e]+$/.test(crit.headers.title));
  assertEquals(crit.headers.title, "CRIT: disk-f?lle on web-01");
  const warn = build("ntfy", ENV, [transition({ severity: "warn" })]);
  assertEquals(warn.headers.priority, "4");
  const resolved = build("ntfy", ENV, [
    transition({ kind: "resolved" }),
    transition({ key: "k2", kind: "resolved" }),
  ]);
  assertEquals(resolved.headers.priority, "2");
  assertEquals(resolved.headers.title, "2 resolved");
  assertEquals(resolved.headers.tags, "white_check_mark");
});

Deno.test("sign produces an HMAC-SHA256 a receiver can verify", async () => {
  const secret = "0123456789abcdef0123";
  const body = '{"hello":"world"}';
  const h = await sign(secret, body, NOW);
  assertEquals(h["x-signature-timestamp"], String(NOW.getTime() / 1000));
  // Verify independently, the way a receiver would.
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const mac = h["x-signature-256"].replace(/^sha256=/, "");
  const bytes = new Uint8Array(mac.match(/../g)!.map((x) => parseInt(x, 16)));
  assert(
    await crypto.subtle.verify(
      "HMAC",
      key,
      bytes,
      new TextEncoder().encode(`${h["x-signature-timestamp"]}.${body}`),
    ),
  );
});

// --- send ---------------------------------------------------------------------

Deno.test("send POSTs the routed transitions once and records the delivery", async () => {
  const { fetch, calls } = fakeFetch([new Response("ok")]);
  const { context, getWrittenResources, getLogs } = ctx({}, [
    transition({ key: "a" }),
    transition({ key: "b", notify: ["pushover-oncall"] }),
  ]);
  const r = await model.methods.send.execute(
    { _fetch: fetch, _sleep: noSleep, _now: NOW },
    context,
  );
  assertEquals(calls.length, 1);
  assertEquals(calls[0].url, URL_);
  assertEquals(calls[0].init.method, "POST");
  const sent = JSON.parse(calls[0].init.body as string);
  assertEquals(sent.transitions.map((t: Transition) => t.key), ["a"]);
  const ledger = DeliverySchema.parse(getWrittenResources()[0].data);
  assertEquals(ledger.results.map((x) => [x.key, x.ok, x.status]), [[
    "a",
    true,
    200,
  ]]);
  assertEquals(r.dataHandles.length, 1);
  // The URL is a credential: only its origin may be logged.
  const logged = JSON.stringify(getLogs());
  assert(!logged.includes("s3cr3t"));
  assert(logged.includes("https://hooks.example.com"));
});

Deno.test("send signs the exact body it sends, and adds custom headers", async () => {
  const { fetch, calls } = fakeFetch([new Response("ok")]);
  const secret = "0123456789abcdef0123";
  const { context } = ctx(
    { secret, headers: { Authorization: "Bearer tok-123456" } },
    [transition()],
  );
  await model.methods.send.execute(
    { _fetch: fetch, _now: NOW, _clock: () => NOW },
    context,
  );
  const h = calls[0].init.headers as Record<string, string>;
  assertEquals(h.Authorization, "Bearer tok-123456");
  const expected = await sign(secret, calls[0].init.body as string, NOW);
  assertEquals(h["x-signature-256"], expected["x-signature-256"]);
});

Deno.test("send does nothing, writing nothing, when nothing is routed to it", async () => {
  const { fetch, calls } = fakeFetch([new Response("ok")]);
  const { context, getWrittenResources } = ctx({}, [
    transition({ notify: ["someone-else"] }),
  ]);
  const r = await model.methods.send.execute({ _fetch: fetch }, context);
  assertEquals(calls.length, 0);
  assertEquals(getWrittenResources(), []);
  assertEquals(r.dataHandles, []);
});

Deno.test("send is idempotent: a re-run for the same evaluation sends nothing", async () => {
  const { fetch, calls } = fakeFetch([new Response("ok")]);
  const ts = [transition()];
  const first = ctx({}, ts);
  await model.methods.send.execute({ _fetch: fetch, _now: NOW }, first.context);
  const ledger = first.getWrittenResources()[0].data;
  const again = ctx({}, ts, { last: ledger });
  await model.methods.send.execute({ _fetch: fetch, _now: NOW }, again.context);
  assertEquals(calls.length, 1);
});

Deno.test("a failed send records the failure, throws, and is retried by the next run", async () => {
  const failing = fakeFetch([new Response("down", { status: 503 })]);
  const ts = [transition()];
  const first = ctx({ retries: 1 }, ts);
  await assertRejects(
    () =>
      model.methods.send.execute(
        { _fetch: failing.fetch, _sleep: noSleep, _now: NOW },
        first.context,
      ),
    Error,
    "failed after 2 attempt(s): HTTP 503",
  );
  assertEquals(failing.calls.length, 2);
  const ledger = DeliverySchema.parse(first.getWrittenResources()[0].data);
  assertEquals(ledger.results[0].ok, false);
  assertEquals(ledger.results[0].attempts, 2);

  const ok = fakeFetch([new Response("ok")]);
  const again = ctx({}, ts, { last: ledger });
  await model.methods.send.execute(
    { _fetch: ok.fetch, _now: NOW },
    again.context,
  );
  assertEquals(ok.calls.length, 1);
});

Deno.test("a failure never puts the secret URL in the error or the ledger", async () => {
  const { fetch } = fakeFetch([
    new TypeError(`error sending request for url (${URL_})`),
  ]);
  const { context, getWrittenResources } = ctx({ retries: 0 }, [transition()]);
  const err = await assertRejects(() =>
    model.methods.send.execute({ _fetch: fetch, _now: NOW }, context)
  );
  assert(!(err as Error).message.includes("s3cr3t"));
  assert(!JSON.stringify(getWrittenResources()).includes("s3cr3t"));
});

Deno.test("the notifier argument overrides the model's name", async () => {
  const { fetch, calls } = fakeFetch([new Response("ok")]);
  const { context } = ctx({ notifier: "ops-chat" }, [
    transition({ notify: ["ops-chat"] }),
  ]);
  await model.methods.send.execute({ _fetch: fetch, _now: NOW }, context);
  assertEquals(calls.length, 1);
});

// --- regressions from review --------------------------------------------------

Deno.test("each retry carries a fresh signature timestamp", async () => {
  const { fetch, calls } = fakeFetch([
    new Response("", { status: 503 }),
    new Response("ok"),
  ]);
  let t = NOW.getTime();
  const { context } = ctx({ secret: "0123456789abcdef0123" }, [transition()]);
  await model.methods.send.execute({
    _fetch: fetch,
    _sleep: noSleep,
    _now: NOW,
    _clock: () => new Date(t += 120_000),
  }, context);
  const ts = calls.map((c) =>
    (c.init.headers as Record<string, string>)["x-signature-timestamp"]
  );
  assertEquals(Number(ts[1]) - Number(ts[0]), 120);
});

Deno.test("slack text is escaped so probe data cannot mention or link", () => {
  assertEquals(
    slackEscape("<!channel> a&b <x|y>"),
    "&lt;!channel&gt; a&amp;b &lt;x|y&gt;",
  );
  const body = JSON.parse(
    build("slack", ENV, [transition({ summary: "disk on <!channel> is full" })])
      .body,
  );
  assert(body.text.includes("&lt;!channel&gt;"));
  assert(!body.text.includes("<!channel>"));
});

Deno.test("ntfy bodies stay under ntfy's attachment threshold", () => {
  const many = Array.from(
    { length: 20 },
    (_, i) => transition({ key: `k${i}`, summary: "é🔥".repeat(120) }),
  );
  const b = build("ntfy", ENV, many);
  assert(new TextEncoder().encode(b.body).length <= NTFY_BODY_BYTES);
  assertEquals(truncateBytes("abc", 10), "abc");
  assert(truncateBytes("🔥🔥🔥🔥", 9).endsWith("…"));
});
