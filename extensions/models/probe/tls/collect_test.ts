import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import {
  certTime,
  chainError,
  collectTarget,
  dnsNames,
  issuerName,
  mapLimit,
  nameMatches,
  type Target,
  targetName,
} from "./collect.ts";
import type { Connector, ConnectRequest, PeerCertificate } from "./connect.ts";
import { SampleSchema } from "../../_lib/sample.ts";

// Shaped as node:tls reports a publicly trusted certificate.
const GOOD: PeerCertificate = {
  authorized: true,
  validFrom: "Dec 21 18:17:23 2026 GMT",
  validTo: "Mar 21 18:17:22 2027 GMT",
  subjectAltName: "DNS:*.example.com, DNS:example.com",
  issuer: { C: "US", O: "Let's Encrypt", CN: "YE1" },
};

/** A connector that answers with one result and records what it was asked. */
function connector(
  answer: PeerCertificate | Error,
): Connector & { calls: ConnectRequest[] } {
  const calls: ConnectRequest[] = [];
  const fn: Connector = (req) => {
    calls.push(req);
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(answer);
  };
  return Object.assign(fn, { calls });
}

const NOW = new Date("2026-12-21T18:17:22Z");
const LATER = new Date("2026-12-22T18:17:22Z");
const target: Target = { host: "r.example.com", port: 443 };

const collect = (answer: PeerCertificate | Error, t = target, now = LATER) =>
  collectTarget(t, connector(answer), { timeoutMs: 5000, now });

Deno.test("certTime parses strictly, single-digit days included", () => {
  assertEquals(
    certTime(GOOD.validTo)?.toISOString(),
    "2027-03-21T18:17:22.000Z",
  );
  assertEquals(
    certTime("Jan  1 05:18:00 2027 GMT")?.toISOString(),
    "2027-01-01T05:18:00.000Z",
  );
  for (
    const bad of [
      undefined,
      "",
      "garbage",
      "2027-01-01T05:18:00Z",
      "Foo  1 05:18:00 2027 GMT",
      "Jan  1 05:18:00 2027",
    ]
  ) assertEquals(certTime(bad), undefined);
});

Deno.test("dnsNames reads only DNS entries, lowercased", () => {
  assertEquals(dnsNames(GOOD.subjectAltName), ["*.example.com", "example.com"]);
  assertEquals(dnsNames("DNS:Example.Test, IP Address:192.0.2.1"), [
    "example.test",
  ]);
  assertEquals(dnsNames(undefined), []);
});

Deno.test("issuerName prefers the CN", () => {
  assertEquals(issuerName(GOOD.issuer), "YE1");
  assertEquals(issuerName({ CN: ["first", "second"] }), "first");
  assertEquals(issuerName({ C: "US", O: "Example" }), "C = US, O = Example");
  assertEquals(issuerName({}), undefined);
  assertEquals(issuerName(undefined), undefined);
});

Deno.test("chainError: readable text, unknown codes as is, never silent", () => {
  const error = (authorizationError?: string) =>
    chainError({ ...GOOD, authorized: false, authorizationError }, LATER);
  assertEquals(chainError(GOOD, LATER), undefined);
  assertEquals(error("DEPTH_ZERO_SELF_SIGNED_CERT"), "self-signed certificate");
  assertEquals(error("SOMETHING_NEW"), "SOMETHING_NEW");
  assertEquals(error(undefined), "no reason given");
  // A name failure is reported as one, not as a broken chain.
  assertEquals(error("ERR_TLS_CERT_ALTNAME_INVALID"), undefined);
});

Deno.test("nameMatches: exact, one-label wildcard, case and trailing dot", () => {
  const names = ["*.example.com", "example.com"];
  assert(nameMatches("r.example.com", names));
  assert(nameMatches("R.Example.COM.", names));
  assert(nameMatches("example.com", names));
  assert(!nameMatches("a.b.example.com", names));
  assert(!nameMatches("example.com.evil.test", names));
  assert(!nameMatches("example.test", names));
});

Deno.test("targetName: server name, port when not 443, explicit name wins", () => {
  assertEquals(targetName({ host: "a.test", port: 443 }), "a.test");
  assertEquals(targetName({ host: "a.test", port: 8443 }), "a.test:8443");
  assertEquals(
    targetName({ host: "a.test", port: 443, servername: "b.test" }),
    "b.test",
  );
  assertEquals(targetName({ host: "a.test", port: 443, name: "edge" }), "edge");
});

Deno.test("healthy endpoint: days left, handshake ok, verify ok", async () => {
  const connect = connector(GOOD);
  const s = await collectTarget(target, connect, {
    timeoutMs: 5000,
    now: LATER,
  });
  SampleSchema.parse(s);
  const labels = { servername: "r.example.com", port: "443" };
  assertEquals(s.target, "r.example.com");
  assertEquals(s.metrics, [{
    name: "tls.cert.days_left",
    value: 89,
    unit: "d",
    labels,
  }]);
  assertEquals(s.status, [
    { name: "tls.handshake", state: "ok", labels },
    {
      name: "tls.cert.verify",
      state: "ok",
      detail: "expires 2027-03-21T18:17:22.000Z, issuer YE1",
      labels,
    },
  ]);
  assertEquals(s.errors, undefined);
  assertEquals(connect.calls, [{
    address: "r.example.com",
    port: 443,
    servername: "r.example.com",
    timeoutMs: 5000,
  }]);
});

Deno.test("connect address and servername are used separately, IPv6 unbracketed", async () => {
  for (const address of ["192.0.2.60", "2001:db8::5"]) {
    const connect = connector(GOOD);
    const s = await collectTarget(
      { host: "r.example.com", port: 8443, connect: address },
      connect,
      { timeoutMs: 5000, now: LATER },
    );
    assertEquals(connect.calls[0].address, address);
    assertEquals(connect.calls[0].servername, "r.example.com");
    assertEquals(s.metrics[0].labels, {
      servername: "r.example.com",
      port: "8443",
    });
  }
});

/** The verify status of a sample. */
const verifyOf = (s: Awaited<ReturnType<typeof collect>>) =>
  s.status?.find((x) => x.name === "tls.cert.verify");

Deno.test("expired certificate: negative days, and the detail says expired", async () => {
  const s = await collect({
    ...GOOD,
    validFrom: "Dec  1 02:43:00 2025 GMT",
    validTo: "Mar  1 02:43:00 2026 GMT",
    authorized: false,
    // What the TLS stack really reports for an expired certificate.
    authorizationError: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  });
  assert(s.metrics[0].value < -290);
  assertEquals(verifyOf(s)?.state, "crit");
  assertEquals(
    verifyOf(s)?.detail,
    "chain does not verify: certificate has expired",
  );
  assertEquals(s.status?.[0].state, "ok");
});

Deno.test("a certificate from the future is crit as not yet valid", async () => {
  const s = await collect(
    { ...GOOD, authorized: false, authorizationError: "CERT_X" },
    target,
    NOW,
  );
  assertEquals(
    verifyOf(s)?.detail,
    "chain does not verify: certificate is not yet valid",
  );
});

Deno.test("untrusted chain is crit but still records days left", async () => {
  const s = await collect({
    ...GOOD,
    authorized: false,
    authorizationError: "SELF_SIGNED_CERT_IN_CHAIN",
  });
  assertEquals(verifyOf(s)?.state, "crit");
  assert(verifyOf(s)?.detail?.includes("self-signed certificate in"));
  assertEquals(s.metrics.length, 1);
});

Deno.test("name mismatch is crit, whichever side notices it", async () => {
  for (
    const cert of [GOOD, {
      ...GOOD,
      authorized: false,
      authorizationError: "ERR_TLS_CERT_ALTNAME_INVALID",
    }]
  ) {
    const s = await collect(cert, { host: "cloud.example.test", port: 443 });
    assertEquals(verifyOf(s)?.state, "crit");
    assertEquals(
      verifyOf(s)?.detail,
      "cloud.example.test is not among the certificate's names (*.example.com, example.com)",
    );
    assertEquals(s.metrics.length, 1);
  }
});

Deno.test("no certificate: handshake crit, verify unknown, no metrics, an error", async () => {
  const s = await collect(
    new Error("connect ECONNREFUSED 2001:db8::5:443"),
    { ...target, connect: "2001:db8::5" },
  );
  SampleSchema.parse(s);
  assertEquals(s.metrics, []);
  assertEquals(s.status?.map((x) => [x.name, x.state]), [
    ["tls.handshake", "crit"],
    ["tls.cert.verify", "unknown"],
  ]);
  assertEquals(
    s.errors?.[0],
    "no certificate from [2001:db8::5]:443: connect ECONNREFUSED 2001:db8::5:443",
  );
});

Deno.test("a missing or unreadable expiry is a failure, not zero days", async () => {
  for (const validTo of [undefined, "someday"]) {
    const s = await collect({ ...GOOD, validTo });
    assertEquals(s.metrics, []);
    assertEquals(s.status?.[0].state, "crit");
    assert(s.errors?.[0].includes("expiry"));
  }
});

Deno.test("mapLimit keeps order and never exceeds the limit", async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5 * (8 - n)));
    inFlight--;
    return n * 10;
  });
  assertEquals(out, [10, 20, 30, 40, 50, 60, 70]);
  assert(peak <= 3);
});
