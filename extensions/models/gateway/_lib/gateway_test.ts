import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import {
  binaryRoute,
  configHash,
  type GatewayRoute,
  renderConfig,
  renderUnit,
  RouteSchema,
  unitRunsSame,
  usedCertificates,
} from "./gateway.ts";
import { renameRoute, setRoute } from "../gateway-routes.ts";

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

Deno.test("binaryRoute: a chosen source means the release; nox hosts keep nox otherwise; others the release", () => {
  const r = (sourceChosen: boolean, bootstrap: boolean, agent: boolean) =>
    binaryRoute({ sourceChosen, bootstrap, agent });
  assertEquals(r(false, false, false), "release");
  assertEquals(r(false, true, true), "bootstrap");
  assertEquals(r(false, false, true), "agent");
  assertEquals(r(true, true, true), "release");
});

Deno.test("renderUnit: runs the binary it is given", () => {
  const unit = renderUnit("/opt/vm/nox-gateway/nox-gateway");
  assert(unit.includes("ExecStart=/opt/vm/nox-gateway/nox-gateway run"));
  assert(unit.includes("ExecStartPre=/opt/vm/nox-gateway/nox-gateway check"));
});

Deno.test("unitRunsSame: a label-only change (comments, Description=) needs no restart", () => {
  const unit = renderUnit("/opt/vm/nox-gateway/nox-gateway");
  assert(unit.startsWith("# Managed by @ehazlett/gateway"));
  const old = unit
    .replace(
      "# Managed by @ehazlett/gateway (gateway install).",
      "# Managed by @ehazlett/nox (gateway install).",
    )
    .replace(
      "Description=nox-gateway (edge, @ehazlett/gateway)",
      "Description=nox gateway (edge)",
    );
  assert(old !== unit);
  assert(unitRunsSame(old, unit));
  assert(!unitRunsSame(unit, renderUnit("/opt/other/nox-gateway")));
});
