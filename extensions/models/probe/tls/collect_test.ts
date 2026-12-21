import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import {
  collectTarget,
  type CommandResult,
  dnsNames,
  issuerName,
  leafPem,
  mapLimit,
  nameMatches,
  notAfter,
  type Runner,
  targetName,
  verifyResult,
} from "./collect.ts";
import { SampleSchema } from "../../_lib/sample.ts";

// Shapes taken from OpenSSL 3.0 output (s_client, then x509 -enddate -issuer -text).
const LEAF = `-----BEGIN CERTIFICATE-----
MIIDtTCCAzugAwIBAgISBdummyleafcertificatebodyAAAAAAAAAAAAAAAAAAA
-----END CERTIFICATE-----`;
const INTERMEDIATE = `-----BEGIN CERTIFICATE-----
MIIEintermediatebodyBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB
-----END CERTIFICATE-----`;

function sClient(verify = "0 (ok)"): string {
  return `CONNECTED(00000003)
---
Certificate chain
 0 s:CN = example.com
   i:C = US, O = Let's Encrypt, CN = YE1
---
Server certificate
${LEAF}
subject=CN = example.com
issuer=C = US, O = Let's Encrypt, CN = YE1
---
${INTERMEDIATE}
---
SSL handshake has read 2889 bytes and written 393 bytes
Verification: OK
---
    Verify return code: ${verify}
---
`;
}

function x509(
  end = "Mar 21 18:17:22 2027 GMT",
  sans = "DNS:*.example.com, DNS:example.com",
): string {
  return `notAfter=${end}
issuer=C = US, O = Let's Encrypt, CN = YE1
Certificate:
    Data:
        Version: 3 (0x2)
        X509v3 extensions:
            X509v3 Key Usage: critical
                Digital Signature
            X509v3 Subject Alternative Name:
                ${sans}
            X509v3 Certificate Policies:
                Policy: 2.23.140.1.2.1
`;
}

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });

/** A runner that answers s_client and x509 and records what it was asked. */
function runner(
  hello: CommandResult | Error,
  info: CommandResult | Error = ok(x509()),
): Runner & { calls: { cmd: string; args: string[]; stdin?: string }[] } {
  const calls: { cmd: string; args: string[]; stdin?: string }[] = [];
  const fn: Runner = (cmd, args, opts) => {
    calls.push({ cmd, args, stdin: opts.stdin });
    const r = args[0] === "s_client" ? hello : info;
    return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
  };
  return Object.assign(fn, { calls });
}

const NOW = new Date("2026-12-21T18:17:22Z");
const target = { host: "r.example.com", port: 443 };

Deno.test("leafPem returns the first certificate only", () => {
  assertEquals(leafPem(sClient()), LEAF + "\n");
  assertEquals(
    leafPem("CONNECTED\nno peer certificate available\n"),
    undefined,
  );
});

Deno.test("verifyResult reads the code and text", () => {
  assertEquals(verifyResult(sClient()), { code: 0, text: "ok" });
  assertEquals(verifyResult(sClient("10 (certificate has expired)")), {
    code: 10,
    text: "certificate has expired",
  });
  assertEquals(verifyResult("nothing"), undefined);
});

Deno.test("notAfter parses OpenSSL and LibreSSL dates, single-digit days included", () => {
  assertEquals(notAfter(x509())?.toISOString(), "2027-03-21T18:17:22.000Z");
  assertEquals(
    notAfter("notAfter=Jan  1 05:18:00 2027 GMT")?.toISOString(),
    "2027-01-01T05:18:00.000Z",
  );
  assertEquals(notAfter("notAfter=garbage"), undefined);
});

Deno.test("dnsNames reads only DNS entries, lowercased", () => {
  assertEquals(dnsNames(x509()), ["*.example.com", "example.com"]);
  assertEquals(
    dnsNames(x509(undefined, "DNS:Example.Test, IP Address:10.0.0.1")),
    ["example.test"],
  );
  assertEquals(dnsNames("no extensions"), []);
});

Deno.test("issuerName prefers the CN", () => {
  assertEquals(issuerName(x509()), "YE1");
  assertEquals(issuerName("issuer=O = Example\n"), "O = Example");
  assertEquals(issuerName("nothing"), undefined);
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
  const run = runner(ok(sClient()));
  const s = await collectTarget(target, run, { timeoutMs: 5000, now: NOW });
  SampleSchema.parse(s);
  assertEquals(s.target, "r.example.com");
  assertEquals(s.metrics, [{
    name: "tls.cert.days_left",
    value: 90,
    unit: "d",
    labels: { servername: "r.example.com", port: "443" },
  }]);
  assertEquals(s.status?.map((x) => [x.name, x.state]), [
    ["tls.handshake", "ok"],
    ["tls.cert.verify", "ok"],
  ]);
  assertEquals(s.errors, undefined);
  // SNI and connect address, and the leaf (not the chain) fed to x509.
  assertEquals(run.calls[0].args, [
    "s_client",
    "-connect",
    "r.example.com:443",
    "-servername",
    "r.example.com",
  ]);
  assertEquals(run.calls[0].stdin, "");
  assertEquals(run.calls[1].stdin, LEAF + "\n");
});

Deno.test("connect address and servername are used separately", async () => {
  const run = runner(ok(sClient()));
  await collectTarget(
    { host: "r.example.com", port: 8443, connect: "192.0.2.60" },
    run,
    { timeoutMs: 5000, now: NOW },
  );
  assertEquals(run.calls[0].args.slice(1), [
    "-connect",
    "192.0.2.60:8443",
    "-servername",
    "r.example.com",
  ]);
});

Deno.test("an IPv6 connect address is bracketed", async () => {
  const run = runner(ok(sClient()));
  await collectTarget(
    { host: "r.example.com", port: 443, connect: "2001:db8::5" },
    run,
    { timeoutMs: 5000, now: NOW },
  );
  assertEquals(run.calls[0].args[2], "[2001:db8::5]:443");
});

Deno.test("expired certificate: negative days and verify crit", async () => {
  const s = await collectTarget(
    target,
    runner(
      ok(sClient("10 (certificate has expired)")),
      ok(x509("Mar  1 02:43:00 2026 GMT")),
    ),
    { timeoutMs: 5000, now: NOW },
  );
  assert(s.metrics[0].value < -290);
  const v = s.status?.find((x) => x.name === "tls.cert.verify");
  assertEquals(v?.state, "crit");
  assert(v?.detail?.includes("certificate has expired"));
});

Deno.test("name mismatch is crit even when the chain verifies", async () => {
  const s = await collectTarget(
    { host: "cloud.example.test", port: 443 },
    runner(ok(sClient())),
    { timeoutMs: 5000, now: NOW },
  );
  const v = s.status?.find((x) => x.name === "tls.cert.verify");
  assertEquals(v?.state, "crit");
  assert(v?.detail?.includes("cloud.example.test is not among"));
  assertEquals(s.metrics.length, 1);
});

Deno.test("no verification line leaves verify unknown", async () => {
  const s = await collectTarget(
    target,
    runner(ok(sClient().replace(/ +Verify return code.*\n/, ""))),
    { timeoutMs: 5000, now: NOW },
  );
  assertEquals(
    s.status?.find((x) => x.name === "tls.cert.verify")?.state,
    "unknown",
  );
});

Deno.test("connection refused: handshake crit, verify unknown, no metrics, an error", async () => {
  const s = await collectTarget(
    target,
    runner({
      code: 1,
      stdout: "",
      stderr:
        "4017D4:error:10000067:BIO routines:BIO_connect:connect error\nconnect:errno=111\n",
    }),
    { timeoutMs: 5000, now: NOW },
  );
  SampleSchema.parse(s);
  assertEquals(s.metrics, []);
  assertEquals(s.status?.map((x) => [x.name, x.state]), [
    ["tls.handshake", "crit"],
    ["tls.cert.verify", "unknown"],
  ]);
  assert(s.errors?.[0].includes("errno=111"));
});

Deno.test("a timeout becomes a handshake failure, not a thrown error", async () => {
  const s = await collectTarget(
    target,
    runner(new Error("openssl timed out after 5000ms")),
    { timeoutMs: 5000, now: NOW },
  );
  assertEquals(s.status?.[0].state, "crit");
  assert(s.errors?.[0].includes("timed out"));
});

Deno.test("unreadable expiry is a failure", async () => {
  const s = await collectTarget(
    target,
    runner(ok(sClient()), {
      code: 1,
      stdout: "",
      stderr: "unable to load certificate",
    }),
    { timeoutMs: 5000, now: NOW },
  );
  assertEquals(s.metrics, []);
  assert(s.errors?.[0].includes("expiry"));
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
