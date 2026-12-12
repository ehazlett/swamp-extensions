import { assert, assertEquals, assertNotEquals } from "jsr:@std/assert@1.0.19";
import { behavior as caType } from "./certificate-authority.ts";
import { behavior as certType } from "./certificate.ts";
import { behavior as acmeType } from "./acme-certificate.ts";
import { GATEWAY_VAULT } from "./_lib/pki.ts";
import { fakeCtx, run } from "./fake_testing.ts";

Deno.test("pki: type names, versions and vault are the ones existing data was written under", () => {
  assertEquals(
    [caType, certType, acmeType].map((b) => [b.type, b.version]),
    [
      ["@ehazlett/pki/ca", "2026.12.12.1"],
      ["@ehazlett/pki/certificate", "2026.12.12.1"],
      ["@ehazlett/pki/acme", "2026.12.12.1"],
    ],
  );
  assertEquals(GATEWAY_VAULT, "gateway");
  assertEquals(caType.resources.ca.vaultName, GATEWAY_VAULT);
  assertEquals(certType.resources.certificate.vaultName, GATEWAY_VAULT);
  assertEquals(acmeType.resources.certificate.vaultName, GATEWAY_VAULT);
  for (const b of [caType, certType, acmeType]) {
    assertEquals(b.upgrades.at(-1)!.toVersion, b.version, b.type);
    assert("adopt" in b.methods, `${b.type} has no adopt`);
    assert("delete" in b.methods, `${b.type} has no delete`);
  }
});

Deno.test("ca: create makes the CA once; a rerun keeps it; replace makes a new one", async () => {
  const f = fakeCtx("ca-test");
  await run(caType, "create", { commonName: "test CA" }, f.ctx);
  const first = f.data.get("ca")!;
  assertEquals(first.name, "test");
  assertEquals(first.commonName, "test CA");
  assert(String(first.certificate).startsWith("-----BEGIN CERTIFICATE-----"));
  assert(String(first.key).startsWith("-----BEGIN PRIVATE KEY-----"));

  const r = await run(caType, "create", { commonName: "test CA" }, f.ctx);
  assertEquals(r.dataHandles, []);
  assertEquals(f.writes(), 1);

  await run(caType, "create", { commonName: "test CA", replace: true }, f.ctx);
  assertEquals(f.writes(), 2);
  assertNotEquals(f.data.get("ca")!.fingerprint, first.fingerprint);
});
