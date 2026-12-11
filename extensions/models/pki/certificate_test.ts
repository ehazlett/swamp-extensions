import { assertEquals, assertNotEquals } from "jsr:@std/assert@1.0.19";
import { behavior as certType } from "./certificate.ts";
import { createCA } from "./_lib/pki.ts";
import { fakeCtx, run } from "./fake_testing.ts";

Deno.test("certificate: issue signs once, then renews only for new names or a new CA", async () => {
  const ca = await createCA("test CA", 365);
  const args = (names: string[], c = ca) => ({
    names,
    issuer: "ca-test",
    caCertificate: c.certificate,
    caKey: c.key,
  });
  const f = fakeCtx("cert-ui");
  await run(certType, "issue", args(["ui.example.test"]), f.ctx);
  const first = f.data.get("certificate")!;
  assertEquals(first.name, "ui");
  assertEquals(first.dnsNames, ["ui.example.test"]);
  assertEquals(first.issuer, "ca-test");

  assertEquals(
    (await run(certType, "issue", args(["ui.example.test"]), f.ctx))
      .dataHandles,
    [],
  );
  assertEquals(f.writes(), 1);

  await run(
    certType,
    "issue",
    args(["ui.example.test", "api.example.test"]),
    f.ctx,
  );
  assertEquals(f.writes(), 2);
  assertEquals(f.data.get("certificate")!.dnsNames, [
    "ui.example.test",
    "api.example.test",
  ]);

  const other = await createCA("other CA", 365);
  await run(
    certType,
    "issue",
    args(["ui.example.test", "api.example.test"], other),
    f.ctx,
  );
  assertEquals(f.writes(), 3);
  assertNotEquals(
    f.data.get("certificate")!.issuerFingerprint,
    first.issuerFingerprint,
  );
});
