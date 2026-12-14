import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import { compile, lbRules, LbSpecSchema, publishedPorts } from "./lb.ts";
import { setPorts } from "../../gateway/gateway-routes.ts";
import { renderConfig } from "../../gateway/_lib/gateway.ts";

const spec = LbSpecSchema.parse({
  name: "shop",
  network: "lab",
  vm: "lb-shop",
  hostnames: ["shop.apps.example.com"],
  pools: [
    { name: "web", select: "web", port: 8080, check: { path: "/healthz" } },
    { name: "api", select: "vm:api1", port: 9000 },
  ],
  routes: [{ name: "api", path: "/api", pool: "api" }, {
    name: "all",
    path: "/",
    pool: "web",
  }],
});

Deno.test("LB spec: routes name pools, the VM is lb-<name>, names unique", () => {
  assertThrows(
    () =>
      LbSpecSchema.parse({
        ...spec,
        routes: [{ name: "x", path: "/", pool: "nope" }],
      }),
    Error,
    "no pool nope",
  );
  assertThrows(
    () => LbSpecSchema.parse({ ...spec, vm: "other" }),
    Error,
    "lb-shop",
  );
  assertThrows(
    () =>
      LbSpecSchema.parse({ ...spec, pools: [spec.pools[0], spec.pools[0]] }),
    Error,
    "twice",
  );
  assertEquals(spec.pools[1].check.path, null);
});

Deno.test("compile: pools pick tagged or named attachments, never edges or the LB; edges are trusted proxies", () => {
  const c = compile(spec, [
    { name: "web2", ip: "10.250.0.5", tags: ["web"] },
    { name: "web1", ip: "10.250.0.4", tags: ["web", "frontend"] },
    { name: "api1", ip: "10.250.0.6", tags: [] },
    { name: "lb-shop", ip: "10.250.0.7", tags: ["web"] },
    { name: "edge-e1", ip: "10.250.0.9", tags: [], kind: "edge" },
  ]);
  assertEquals(c.pools, [
    {
      name: "web",
      backends: [{ vm: "web1", address: "10.250.0.4:8080" }, {
        vm: "web2",
        address: "10.250.0.5:8080",
      }],
    },
    { name: "api", backends: [{ vm: "api1", address: "10.250.0.6:9000" }] },
  ]);
  const cfg = JSON.parse(c.config);
  assertEquals(cfg.listen, { http: ":80", status: "127.0.0.1:7491" });
  assertEquals(cfg.trustedProxies, ["10.250.0.9"]);
  assertEquals(cfg.pools[0].check, {
    path: "/healthz",
    intervalSeconds: 5,
    timeoutSeconds: 2,
    rise: 2,
    fall: 3,
  });
  assertEquals(cfg.pools[1].check.path, "");
  assertEquals(cfg.routes, [{ name: "api", path: "/api", pool: "api" }, {
    name: "all",
    path: "/",
    pool: "web",
  }]);
  // Same inputs, same file (the config hash decides whether the LB reloads).
  assertEquals(
    compile(spec, [{ name: "web1", ip: "10.250.0.4", tags: ["web"] }]).config,
    compile(spec, [{ name: "web1", ip: "10.250.0.4", tags: ["web"] }]).config,
  );
});

const l4 = LbSpecSchema.parse({
  name: "db",
  network: "lab",
  vm: "lb-db",
  hostnames: [],
  pools: [{ name: "pg", select: "pg", port: 5432, check: { kind: "tcp" } }, {
    name: "dns",
    select: "dns",
    port: 53,
  }],
  routes: [],
  listeners: [
    {
      name: "pg",
      protocol: "tcp",
      port: 5432,
      pool: "pg",
      publish: true,
      publicPort: 28001,
      proxyProtocol: true,
    },
    {
      name: "dns",
      protocol: "udp",
      port: 53,
      pool: "dns",
      publish: true,
      publicPort: 28002,
      idleSeconds: 5,
    },
    { name: "pg-int", protocol: "tcp", port: 6432, pool: "pg" },
  ],
});

Deno.test("LB spec: TCP/UDP listeners", () => {
  const bad = (
    listeners: unknown[],
    msg: string,
    extra: Record<string, unknown> = {},
  ) =>
    assertThrows(
      () => LbSpecSchema.parse({ ...l4, listeners, ...extra }),
      Error,
      msg,
    );
  bad([], "an HTTP route or a TCP/UDP listener");
  bad(
    [{ name: "x", protocol: "tcp", port: 80, pool: "pg" }],
    "tcp 80 is taken",
  );
  bad(
    [{ name: "x", protocol: "tcp", port: 7491, pool: "pg" }],
    "tcp 7491 is taken",
  );
  bad([{ name: "x", protocol: "udp", port: 53, pool: "nope" }], "no pool nope");
  bad(
    [{ name: "x", protocol: "tcp", port: 5432, pool: "pg", publish: true }],
    "needs a publicPort",
  );
  bad(
    [{ name: "x", protocol: "tcp", port: 1, pool: "pg", idleSeconds: 3 }],
    "idleSeconds is for udp",
  );
  bad([{ name: "x", protocol: "tcp", port: 1, pool: "pg", publicPort: 28001 }, {
    name: "y",
    protocol: "udp",
    port: 1,
    pool: "pg",
    publicPort: 28001,
  }], "used twice");
  bad(l4.listeners, "hostnames need an HTTP route", {
    hostnames: ["db.example.com"],
  });
  // udp 80 is free: only tcp 80 is the HTTP listener.
  LbSpecSchema.parse({
    ...l4,
    listeners: [{ name: "x", protocol: "udp", port: 80, pool: "dns" }],
  });
});

Deno.test("compile: listeners and tcp checks; HTTP-only configs carry no listeners field", () => {
  const cfg = JSON.parse(
    compile(l4, [{ name: "pg1", ip: "10.250.0.4", tags: ["pg"] }]).config,
  );
  assertEquals(cfg.listeners, [
    {
      name: "pg",
      protocol: "tcp",
      listen: ":5432",
      pool: "pg",
      proxyProtocol: true,
    },
    {
      name: "dns",
      protocol: "udp",
      listen: ":53",
      pool: "dns",
      idleSeconds: 5,
    },
    { name: "pg-int", protocol: "tcp", listen: ":6432", pool: "pg" },
  ]);
  assertEquals(cfg.pools[0].check, {
    kind: "tcp",
    path: "",
    intervalSeconds: 5,
    timeoutSeconds: 2,
    rise: 2,
    fall: 3,
  });
  assertEquals(cfg.routes, []);
  assertEquals(JSON.parse(compile(spec, []).config).listeners, undefined);
});

Deno.test("published ports: one per published listener, kept across a rename, never shared", () => {
  const mine = publishedPorts(l4, "10.250.0.9");
  assertEquals(mine, [
    {
      name: "tcp-28001",
      lb: "db",
      listener: "pg",
      protocol: "tcp",
      port: 28001,
      upstream: "10.250.0.9:5432",
    },
    {
      name: "udp-28002",
      lb: "db",
      listener: "dns",
      protocol: "udp",
      port: 28002,
      upstream: "10.250.0.9:53",
      idleSeconds: 5,
    },
  ]);
  const table = setPorts([], "db", mine);
  assertThrows(
    () => setPorts(table, "other", [{ ...mine[0], lb: "other" }]),
    Error,
    "already published by load balancer db",
  );
  // A rename moves them: the old name's go, the new name's come.
  const moved = setPorts(
    table,
    "db2",
    publishedPorts({ ...l4, name: "db2" }, "10.250.0.10"),
    "db",
  );
  assertEquals(moved.map((p) => `${p.lb} ${p.name} ${p.upstream}`), [
    "db2 tcp-28001 10.250.0.10:5432",
    "db2 udp-28002 10.250.0.10:53",
  ]);
  assertEquals(setPorts(table, "db", []), []);
  // The edge relays them with PROXY v2, and old edges never see the field when there are none.
  const listen = { http: ":80", https: ":443", status: "127.0.0.1:7491" };
  assertEquals(
    JSON.parse(renderConfig(listen, [], [], null, null, mine)).ports,
    [
      {
        name: "tcp-28001",
        protocol: "tcp",
        listen: ":28001",
        upstream: "10.250.0.9:5432",
        proxyProtocol: true,
      },
      {
        name: "udp-28002",
        protocol: "udp",
        listen: ":28002",
        upstream: "10.250.0.9:53",
        proxyProtocol: true,
        idleSeconds: 5,
      },
    ],
  );
  assertEquals(JSON.parse(renderConfig(listen, [], [])).ports, undefined);
});

Deno.test("lbRules: edge → LB on HTTP, LB → each pool on its port", () => {
  assertEquals(lbRules("shop", spec), [
    {
      from: "edge",
      to: "vm:lb-shop",
      ports: "tcp 80",
      note: "load balancer shop",
    },
    {
      from: "vm:lb-shop",
      to: "web",
      ports: "tcp 8080",
      note: "load balancer shop: pool web",
    },
    {
      from: "vm:lb-shop",
      to: "vm:api1",
      ports: "tcp 9000",
      note: "load balancer shop: pool api",
    },
  ]);
});

Deno.test("lbRules: listeners open their port from any, pools get the listeners' protocols; no routes, no edge rule", () => {
  const s = LbSpecSchema.parse({
    ...spec,
    hostnames: [],
    routes: [],
    listeners: [
      { name: "dns", protocol: "udp", port: 53, pool: "web" },
      { name: "pg", protocol: "tcp", port: 5432, pool: "api" },
    ],
  });
  assertEquals(lbRules("shop", s).map((r) => `${r.from} ${r.to} ${r.ports}`), [
    "any vm:lb-shop udp 53",
    "any vm:lb-shop tcp 5432",
    "vm:lb-shop web udp 8080",
    "vm:lb-shop vm:api1 tcp 9000",
  ]);
  // A pool that's neither routed to nor listened for gets no rule.
  const unused = LbSpecSchema.parse({
    ...spec,
    routes: [{ name: "all", path: "/", pool: "web" }],
  });
  assertEquals(lbRules("shop", unused).filter((r) => r.to === "vm:api1"), []);
});
