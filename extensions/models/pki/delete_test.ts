import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { behavior as caType } from "./certificate-authority.ts";
import { behavior as certType } from "./certificate.ts";
import { vaultRefs } from "../_lib/host/forget.ts";
import { fakeCtx, newWorld, run } from "./fake_testing.ts";

/** A CA (ca-t) and one certificate it issued (cert-t-web), sharing one world. */
async function setup() {
  const world = newWorld();
  const ca = fakeCtx("ca-t", undefined, world);
  await run(caType, "create", { commonName: "t CA" }, ca.ctx);
  const caData = ca.data.get("ca")!;
  const cert = fakeCtx("cert-t-web", undefined, world);
  await run(certType, "issue", {
    names: ["t.e2e.internal"],
    issuer: "ca-t",
    caCertificate: caData.certificate,
    caKey: caData.key,
  }, cert.ctx);
  return { world, ca, cert };
}

Deno.test("forget: finds each vault reference in a stored record, once", () => {
  const ref = (v: string, k: string) => `\${{ vault.get('${v}', '${k}') }}`;
  assertEquals(
    vaultRefs({
      key: ref("gateway", "a"),
      nested: { files: [ref("nox-gateway", "b"), ref("gateway", "a")] },
      text: `prefix ${ref("gateway", "c")}`,
      n: 3,
    }),
    [{ vault: "gateway", key: "a" }, { vault: "nox-gateway", key: "b" }],
  );
});

Deno.test("certificate: delete removes its key from the vault, then its data", async () => {
  const { world, cert } = await setup();
  assertEquals(world.vault.size, 2);
  await run(certType, "delete", {}, cert.ctx);
  assertEquals(cert.data.get("certificate"), undefined);
  assertEquals([...world.vault.keys()], ["gateway/ca-t-ca-key"]);
  // Again: nothing left to do, and no error.
  await run(certType, "delete", {}, cert.ctx);
});

Deno.test("certificate: delete reaches every version's key, and the renamed vault's copy", async () => {
  const { world, cert } = await setup();
  // An older version written before the vault rename (or by adopt) names
  // another key in nox-gateway; vault-rename.sh copied it into gateway too.
  const old = "ehazlett-pki-certificate-x-adopt-certificate-certificate-key";
  world.records.unshift({
    modelType: "@ehazlett/pki/certificate",
    modelName: "cert-t-web",
    name: "certificate",
    version: 0,
    attributes: { key: `\${{ vault.get('nox-gateway', '${old}') }}` },
  });
  world.vault.set(`nox-gateway/${old}`, "old key");
  world.vault.set(`gateway/${old}`, "old key");
  world.vault.set("nox-gateway/cert-t-web-certificate-key", "copied key");
  await run(certType, "delete", {}, cert.ctx);
  assertEquals([...world.vault.keys()], ["gateway/ca-t-ca-key"]);
  assertEquals(world.records.filter((r) => r.modelName === "cert-t-web"), []);
});

Deno.test("certificate: a vault error other than a missing key keeps the data, so the delete can run again", async () => {
  const { world, cert } = await setup();
  const failing = {
    ...cert.ctx,
    vaultService: {
      delete: () => Promise.reject(new Error("Vault 'gateway' not found.")),
    },
  };
  await assertRejects(
    () => run(certType, "delete", {}, failing),
    Error,
    "not found",
  );
  assert(cert.data.get("certificate"));
  assertEquals(world.vault.size, 2);
});

Deno.test("ca: delete is refused while a certificate it issued exists, unless forced", async () => {
  const { world, ca, cert } = await setup();
  await assertRejects(
    () => run(caType, "delete", {}, ca.ctx),
    Error,
    "ca-t issued cert-t-web; delete them first, or pass force",
  );
  assert(ca.data.get("ca"));

  await run(certType, "delete", {}, cert.ctx);
  await run(caType, "delete", {}, ca.ctx);
  assertEquals(ca.data.get("ca"), undefined);
  assertEquals(world.records, []);
  assertEquals(world.vault.size, 0);
});

Deno.test("ca: force deletes it with its certificates left", async () => {
  const { world, ca, cert } = await setup();
  await run(caType, "delete", { force: true }, ca.ctx);
  assertEquals(ca.data.get("ca"), undefined);
  assert(cert.data.get("certificate"));
  assertEquals([...world.vault.keys()], ["gateway/cert-t-web-certificate-key"]);
});

Deno.test("ca: a certificate another CA issued doesn't hold it", async () => {
  const { world } = await setup();
  const other = fakeCtx("ca-other", undefined, world);
  await run(caType, "create", {}, other.ctx);
  await run(caType, "delete", {}, other.ctx);
  assertEquals(other.data.get("ca"), undefined);
  assertEquals(world.vault.size, 2);
});
