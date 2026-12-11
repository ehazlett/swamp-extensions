import { assert, assertEquals, assertMatch } from "jsr:@std/assert@1.0.19";
import { certInfo, createCA, issue, needsRenewal } from "./_lib/pki.ts";

Deno.test("CA signs a server certificate that chains to it", async () => {
  const ca = await createCA("test CA", 365);
  const caInfo = await certInfo(ca.certificate);
  const { chain, key } = await issue(ca, [
    "ui.example.test",
    "*.apps.example.test",
  ], 90);
  const leaf = await certInfo(chain);
  assertEquals(leaf.dnsNames, ["ui.example.test", "*.apps.example.test"]);
  assertMatch(key, /^-----BEGIN PRIVATE KEY-----/);
  assertEquals(chain.match(/BEGIN CERTIFICATE/g)?.length, 2);
  assert(chain.includes(ca.certificate.trim()));
  assert(Date.parse(leaf.notAfter) - Date.now() < 91 * 86_400_000);
  assert(caInfo.fingerprint !== leaf.fingerprint);
  // openssl agrees (when it's here).
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${dir}/ca.pem`, ca.certificate);
    await Deno.writeTextFile(`${dir}/leaf.pem`, chain);
    const r = await new Deno.Command("openssl", {
      args: ["verify", "-CAfile", `${dir}/ca.pem`, `${dir}/leaf.pem`],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(
      new TextDecoder().decode(r.stdout).trim(),
      `${dir}/leaf.pem: OK`,
    );
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a key that isn't the CA's is refused", async () => {
  const a = await createCA("a", 365), b = await createCA("b", 365);
  let err = "";
  try {
    await issue({ certificate: a.certificate, key: b.key }, ["x.test"], 30);
  } catch (e) {
    err = (e as Error).message;
  }
  assertMatch(err, /doesn't match/);
});

Deno.test("renewal: new, names, issuer, a third of the lifetime", () => {
  const day = 86_400_000, now = Date.parse("2026-11-05T00:00:00Z");
  const cur = {
    dnsNames: ["a.test"],
    notBefore: new Date(now - 10 * day).toISOString(),
    notAfter: new Date(now + 80 * day).toISOString(),
    issuerFingerprint: "f",
  };
  assertEquals(needsRenewal(null, ["a.test"], "f", now), "new");
  assertEquals(needsRenewal(cur, ["a.test"], "f", now), null);
  assertMatch(
    needsRenewal(cur, ["a.test", "b.test"], "f", now)!,
    /names changed/,
  );
  assertEquals(needsRenewal(cur, ["a.test"], "g", now), "the CA changed");
  assertMatch(needsRenewal(cur, ["a.test"], "f", now + 51 * day)!, /due/);
});
