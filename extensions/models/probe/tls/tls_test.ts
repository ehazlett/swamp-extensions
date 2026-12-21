import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261108.72";
import { SampleSchema } from "../../_lib/sample.ts";
import type { Runner } from "./collect.ts";
import { instanceName, model } from "./tls.ts";

const PEM = `-----BEGIN CERTIFICATE-----
MIIBdummy
-----END CERTIFICATE-----`;

/** Every endpoint answers with the same healthy wildcard certificate. */
const healthy: Runner = (_cmd, args) =>
  Promise.resolve(
    args[0] === "s_client"
      ? {
        code: 0,
        stdout: `${PEM}\n    Verify return code: 0 (ok)\n`,
        stderr: "",
      }
      : {
        code: 0,
        stdout:
          "notAfter=Jan  4 00:00:00 2027 GMT\nissuer=C = US, O = Let's Encrypt, CN = YE1\n" +
          "            X509v3 Subject Alternative Name: \n                DNS:*.example.test, DNS:example.test\n",
        stderr: "",
      },
  );

function ctx(targets: unknown[]) {
  const globalArgs = model.globalArguments.parse({ targets });
  return createModelTestContext({ globalArgs, methodName: "sample" });
}

Deno.test("defaults: port 443, 10s timeout, 4 at once", () => {
  const g = model.globalArguments.parse({
    targets: [{ host: "a.example.test" }],
  });
  assertEquals(g.targets[0].port, 443);
  assertEquals(g.timeoutMs, 10_000);
  assertEquals(g.concurrency, 4);
});

Deno.test("arguments refuse no targets, a bad host name, and a bad port", () => {
  assertEquals(model.globalArguments.safeParse({ targets: [] }).success, false);
  assertEquals(
    model.globalArguments.safeParse({ targets: [{ host: "a b; rm" }] }).success,
    false,
  );
  assertEquals(
    model.globalArguments.safeParse({ targets: [{ host: "a.test", port: 0 }] })
      .success,
    false,
  );
  assertEquals(
    model.globalArguments.safeParse({
      targets: [{ host: "a.test", connect: "10.0.0.1 -proxy x" }],
    }).success,
    false,
  );
  assertEquals(
    model.globalArguments.safeParse({
      targets: [{ host: "a.test", connect: "-proxy" }],
    }).success,
    false,
  );
  for (const ok of ["192.0.2.7", "2001:db8::5", "::1", "lb-1.example.test"]) {
    assertEquals(
      model.globalArguments.safeParse({
        targets: [{ host: "a.test", connect: ok }],
      }).success,
      true,
      ok,
    );
  }
});

Deno.test("sample writes one validated instance per endpoint", async () => {
  const { context, getWrittenResources } = ctx([
    { host: "a.example.test" },
    { host: "b.example.test", port: 8443 },
  ]);
  await model.methods.sample.execute(
    { _run: healthy, _now: new Date("2026-12-21T00:00:00Z") },
    context,
  );
  const written = getWrittenResources();
  assertEquals(written.map((w) => w.name).sort(), [
    "a.example.test",
    "b.example.test-8443",
  ]);
  for (const w of written) {
    const s = SampleSchema.parse(w.data);
    assertEquals(s.metrics[0].name, "tls.cert.days_left");
    assertEquals(s.metrics[0].value, 14);
  }
});

Deno.test("two endpoints that would share an instance are refused before probing", async () => {
  let probed = 0;
  const counting: Runner = (cmd, args, opts) => {
    probed++;
    return healthy(cmd, args, opts);
  };
  const { context } = ctx([
    { host: "a.example.test", name: "edge" },
    { host: "b.example.test", name: "edge" },
  ]);
  await assertRejects(
    () => model.methods.sample.execute({ _run: counting }, context),
    Error,
    "would both be stored as edge",
  );
  assertEquals(probed, 0);
});

Deno.test("instanceName replaces unsafe characters and drops a trailing dot", () => {
  assertEquals(instanceName("a.example.test:8443"), "a.example.test-8443");
  assertEquals(instanceName("a.example.test."), "a.example.test");
});
