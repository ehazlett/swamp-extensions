import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import { dnsSecretKey, domainCertificate, DomainSchema } from "./domains.ts";
import { release, setDomain } from "../gateway-domains.ts";

const acme = (name: string, extra: Record<string, unknown> = {}) =>
  DomainSchema.parse({
    name,
    certificates: "acme",
    provider: "route53",
    providerEnv: { AWS_REGION: "us-east-1" },
    acmeServer: "https://acme-v02.api.letsencrypt.org/directory",
    email: "ops@example.com",
    ...extra,
  });

Deno.test("domain schema: acme needs a provider and server; settings must be the provider's", () => {
  assertEquals(acme("apps.example.com").generatedNames, true);
  assertThrows(() =>
    DomainSchema.parse({ name: "apps.example.com", certificates: "acme" })
  );
  assertThrows(() =>
    acme("apps.example.com", { providerEnv: { CF_DNS_API_TOKEN: "x" } })
  );
  assertThrows(() => acme("*.example.com"));
  assertThrows(() => acme("com"));
  assertEquals(
    DomainSchema.parse({ name: "apps.example.com", certificates: "nox-ca" }).ca,
    "nox",
  );
});

Deno.test("certificate and vault key names", () => {
  assertEquals(
    domainCertificate({ name: "apps.example.com", certificates: "acme" }),
    "acme-apps-example-com",
  );
  assertEquals(
    domainCertificate({ name: "apps.example.com", certificates: "nox-ca" }),
    "wild-apps-example-com",
  );
  assertEquals(
    dnsSecretKey("apps.example.com", "AWS_SECRET_ACCESS_KEY"),
    "dns-apps-example-com-aws-secret-access-key",
  );
});

Deno.test("setDomain keeps one default and refuses nested domains", () => {
  let l = setDomain([], acme("b.example.com"));
  assertEquals(l.map((d) => [d.name, d.default]), [["b.example.com", true]]);
  l = setDomain(l, acme("a.example.com"));
  assertEquals(l.map((d) => [d.name, d.default]), [["a.example.com", false], [
    "b.example.com",
    true,
  ]]);
  l = setDomain(l, acme("a.example.com", { default: true }));
  assertEquals(l.map((d) => [d.name, d.default]), [["a.example.com", true], [
    "b.example.com",
    false,
  ]]);
  assertThrows(() => setDomain(l, acme("x.a.example.com")), Error, "overlaps");
  assertThrows(() => setDomain(l, acme("example.com")), Error, "overlaps");
});

Deno.test("released names expire after 30 days", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const prev = [{ name: "old.example.com", at: "2026-10-01T00:00:00Z" }, {
    name: "recent.example.com",
    at: "2026-11-20T00:00:00Z",
  }];
  assertEquals(release(prev, ["new.example.com"], now).map((r) => r.name), [
    "new.example.com",
    "recent.example.com",
  ]);
});
