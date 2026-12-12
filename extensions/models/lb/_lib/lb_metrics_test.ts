import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import { metricsArgv, metricsError, parseMetrics } from "./lb.ts";
import { EXAMPLE_METRICS } from "../../vm/_lib/fakeagent_testing.ts";

Deno.test("parseMetrics: reads the design doc's example document", () => {
  const d = parseMetrics(new TextEncoder().encode(EXAMPLE_METRICS));
  assertEquals(d.version, 1);
  assertEquals(d.stepSeconds, 300);
  assertEquals(d.retentionMinutes, 1440);
  assertEquals(d.topN, 10);
  assertEquals(d.since, "2026-11-14T12:00:41Z");
  assertEquals(d.http.length, 1);
  const h = d.http[0];
  assertEquals([h.route, h.pool, h.configured], ["web", "web", true]);
  const b = h.buckets[0];
  assertEquals(b.t, "2026-11-15T11:55:00Z");
  assertEquals(b.requests, 412);
  assertEquals(b.status["2xx"], 400);
  assertEquals(b.lb["502"], 2);
  assertEquals(b.canceled, 1);
  assertEquals(b.latency.counts.length, b.latency.boundsMs.length + 1);
  assertEquals(b.clients.byRequests, [{
    address: "203.0.113.7",
    requests: 300,
    bytes: 1200000,
  }]);
  assertEquals(b.clients.exact, true);
  const l = d.listeners[0];
  assertEquals([l.name, l.protocol, l.pool, l.configured], [
    "pg",
    "tcp",
    "db",
    true,
  ]);
  assertEquals(l.buckets[0].connections, 3);
  assertEquals(l.buckets[0].bytesOut, 880000);
  assertEquals(l.buckets[0].clients.byBytes, []);
});

Deno.test("parseMetrics: keeps fields a newer gateway adds; listeners default to none", () => {
  const raw = JSON.parse(EXAMPLE_METRICS);
  raw.region = "lab";
  raw.http[0].buckets[0].retries = 7;
  raw.http[0].buckets[0].clients.byRequests[0].country = "XX";
  delete raw.listeners;
  const d = parseMetrics(JSON.stringify(raw)) as
    & Record<string, unknown>
    & ReturnType<typeof parseMetrics>;
  assertEquals(d.region, "lab");
  assertEquals((d.http[0].buckets[0] as Record<string, unknown>).retries, 7);
  assertEquals(
    (d.http[0].buckets[0].clients.byRequests[0] as Record<string, unknown>)
      .country,
    "XX",
  );
  assertEquals(d.listeners, []);
});

Deno.test("parseMetrics: refuses what isn't a format-1 document", () => {
  assertThrows(
    () => parseMetrics(""),
    Error,
    "the gateway's metrics aren't JSON",
  );
  assertThrows(
    () => parseMetrics('{"version":1,"now":'),
    Error,
    "the gateway's metrics aren't JSON",
  );
  const raw = JSON.parse(EXAMPLE_METRICS);
  assertThrows(
    () => parseMetrics(JSON.stringify({ ...raw, version: 2 })),
    Error,
    "unknown metrics format 2",
  );
  assertThrows(() => parseMetrics("[]"), Error, "unknown metrics format null");
  delete raw.http[0].buckets[0].t;
  assertThrows(
    () => parseMetrics(JSON.stringify(raw)),
    Error,
    "http.0.buckets.0.t",
  );
});

Deno.test("metricsArgv: step and top always, since only when set", () => {
  assertEquals(metricsArgv({ step: 5, top: 10 }), [
    "/usr/local/bin/nox-gateway",
    "metrics",
    "--step",
    "5",
    "--top",
    "10",
  ]);
  assertEquals(metricsArgv({ step: 60, top: 3, since: null }), [
    "/usr/local/bin/nox-gateway",
    "metrics",
    "--step",
    "60",
    "--top",
    "3",
  ]);
  assertEquals(
    metricsArgv({ step: 1, top: 1, since: "2026-11-15T10:00:00Z" }),
    [
      "/usr/local/bin/nox-gateway",
      "metrics",
      "--step",
      "1",
      "--top",
      "1",
      "--since",
      "2026-11-15T10:00:00Z",
    ],
  );
});

Deno.test("metricsError: says why the gateway's metrics failed", () => {
  // A gateway from before metrics: its usage line doesn't list it.
  assertEquals(
    metricsError(
      { code: 2 },
      "usage: nox-gateway run|check|status|version [flags]\n",
    ),
    "nox-gateway in the LB is too old for metrics; run @ehazlett/nox/lb-apply with refresh",
  );
  // A current one prints usage for its own flag errors too, but lists metrics.
  assert(
    !metricsError(
      { code: 2 },
      "usage: nox-gateway run|check|status|metrics|version [flags]\n",
    ).includes("too old"),
  );
  assertEquals(
    metricsError(
      { code: 1 },
      "nox-gateway: 503 Service Unavailable: two queries are already running\n",
    ),
    "nox-gateway metrics failed: 503 Service Unavailable: two queries are already running",
  );
  assertEquals(
    metricsError(
      { code: 1 },
      "nox-gateway: the gateway isn't answering on 127.0.0.1:7491: connection refused\n",
    ),
    "nox-gateway metrics failed: the gateway isn't answering on 127.0.0.1:7491: connection refused",
  );
  assertEquals(
    metricsError({ code: 137, signal: "killed", timedOut: true }, ""),
    "nox-gateway metrics timed out in the LB VM",
  );
  assertEquals(
    metricsError({ code: 137, signal: "killed" }, ""),
    "nox-gateway metrics was killed (killed)",
  );
  assertEquals(
    metricsError({ code: 1 }, ""),
    "nox-gateway metrics exited 1 without saying why",
  );
  assertEquals(
    metricsError({ code: 3 }, "panic: oops\n"),
    "nox-gateway metrics exited 3: panic: oops",
  );
});
