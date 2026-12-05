import {
  assert,
  assertEquals,
  assertMatch,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { certInfo, createCA, issue, needsRenewal } from "./pki.ts";
import {
  configHash,
  type GatewayRoute,
  renderConfig,
  RouteSchema,
  usedCertificates,
} from "./gateway.ts";
import { renameRoute, setRoute } from "../gateway-routes.ts";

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

const ui: GatewayRoute = RouteSchema.parse({
  name: "ui",
  hosts: ["nox.example.test"],
  kind: "http",
  upstream: "https://10.0.0.5:7444/",
  certificate: "ui",
  upstreamCA: "-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----\n",
  upstreamServerName: "upstream.example.com",
  system: true,
});
const old: GatewayRoute = RouteSchema.parse({
  name: "old",
  hosts: ["*.old.test"],
  kind: "passthrough",
  upstream: "10.0.0.9:443",
  httpUpstream: "10.0.0.9:80",
  system: true,
});

Deno.test("route checks", () => {
  assertThrows(
    () =>
      RouteSchema.parse({
        name: "a",
        hosts: ["a.test"],
        kind: "http",
        upstream: "https://x:1",
      }),
    Error,
    "certificate",
  );
  assertThrows(() =>
    RouteSchema.parse({
      name: "a",
      hosts: ["a.test"],
      kind: "passthrough",
      upstream: "x:1",
      certificate: "c",
    })
  );
  assertThrows(() =>
    RouteSchema.parse({
      name: "a",
      hosts: ["A.test"],
      kind: "passthrough",
      upstream: "x:1",
    })
  );
  assertThrows(() =>
    RouteSchema.parse({
      name: "a",
      hosts: ["a.test"],
      kind: "http",
      upstream: "https://x:1/path",
      certificate: "c",
    })
  );
});

Deno.test("config: files by name, sorted, only used certificates", async () => {
  const listen = { http: ":80", https: ":443", status: "127.0.0.1:7491" };
  const certs = [{ name: "ui", chain: "C", key: "K" }, {
    name: "unused",
    chain: "C",
    key: "K",
  }];
  const text = renderConfig(listen, [ui, old], certs);
  const cfg = JSON.parse(text);
  assertEquals(cfg.certificates, [{
    name: "ui",
    certFile: "/etc/nox/gateway/certs/ui.crt",
    keyFile: "/etc/nox/gateway/certs/ui.key",
  }]);
  assertEquals(cfg.routes.map((r: { name: string }) => r.name), ["old", "ui"]);
  assertEquals(cfg.routes[1].upstream, "https://10.0.0.5:7444");
  assertEquals(cfg.routes[1].upstreamCA, "/etc/nox/gateway/upstream-ca/ui.pem");
  assertEquals(cfg.routes[0].httpUpstream, "10.0.0.9:80");
  assert(
    !("system" in cfg.routes[0]),
    "swamp-only fields stay out of the gateway's config",
  );
  assertEquals(usedCertificates([ui, old]), ["ui"]);
  assertThrows(() => renderConfig(listen, [ui], []), Error, "isn't issued");
  assertEquals((await configHash(text)).length, 16);
});

Deno.test("route table: replace by name, refuse a host another route has", () => {
  let t = setRoute([], ui);
  t = setRoute(t, old);
  assertEquals(t.map((r) => r.name), ["old", "ui"]);
  t = setRoute(t, { ...ui, upstream: "https://10.0.0.6:7444" });
  assertEquals(
    t.find((r) => r.name === "ui")?.upstream,
    "https://10.0.0.6:7444",
  );
  assertThrows(
    () => setRoute(t, { ...old, name: "other", hosts: ["nox.example.test"] }),
    Error,
    "already routed by ui",
  );
});

Deno.test("renameRoute: the route and its custom hostnames move to the new name and upstream together", () => {
  const lb = {
    name: "lb-shop",
    hosts: ["shop.a.example"],
    kind: "http" as const,
    upstream: "http://10.250.0.5:80",
    certificate: "wild-a-example",
    system: false,
  };
  const kid = {
    name: "h-www-shop-com",
    hosts: ["www.shop.com"],
    kind: "http" as const,
    upstream: "http://10.250.0.5:80",
    certificate: "h-www-shop-com",
    system: false,
    parent: "lb-shop",
  };
  const other = {
    name: "ui",
    hosts: ["ui.a.example"],
    kind: "http" as const,
    upstream: "https://10.0.0.1:7444",
    certificate: "ui",
    system: true,
  };
  const t = renameRoute(
    [lb, kid, other],
    "lb-shop",
    "lb-store",
    "http://10.250.0.9:80",
  );
  assertEquals(t.map((r) => r.name), ["h-www-shop-com", "lb-store", "ui"]);
  assertEquals(
    t.find((r) => r.name === "lb-store")!.upstream,
    "http://10.250.0.9:80",
  );
  assertEquals(t.find((r) => r.name === "lb-store")!.hosts, ["shop.a.example"]);
  assertEquals(t.find((r) => r.name === "h-www-shop-com")!.parent, "lb-store");
  assertEquals(
    t.find((r) => r.name === "h-www-shop-com")!.upstream,
    "http://10.250.0.9:80",
  );
  assertEquals(
    t.find((r) => r.name === "ui")!.upstream,
    "https://10.0.0.1:7444",
  );
  assertThrows(
    () => renameRoute([lb, other], "lb-shop", "ui", "x"),
    Error,
    "exists",
  );
  assertThrows(
    () => renameRoute([other], "lb-shop", "lb-store", "x"),
    Error,
    "no route",
  );
});

Deno.test("renderConfig: the SSH jump host only when it's on (old gateways refuse the field)", () => {
  const listen = { http: ":80", https: ":443", status: "127.0.0.1:7491" };
  const ssh = {
    enabled: true,
    listen: "auto",
    users: [{ name: "bob", keys: ["ssh-ed25519 AAAA b"] }, {
      name: "alice",
      keys: ["ssh-ed25519 AAAA a"],
    }],
    targets: [{ name: "web", network: "lab", address: "10.250.0.2" }],
  };
  const on = JSON.parse(renderConfig(listen, [], [], null, ssh));
  assertEquals(on.ssh.listen, "auto");
  assertEquals(on.ssh.hostKey, "/etc/nox/gateway/ssh_host_key");
  assertEquals(on.ssh.users.map((u: { name: string }) => u.name), [
    "alice",
    "bob",
  ]);
  assertEquals(
    JSON.parse(renderConfig(listen, [], [], null, { ...ssh, enabled: false }))
      .ssh,
    undefined,
  );
  assertEquals(JSON.parse(renderConfig(listen, [], [])).ssh, undefined);
});
