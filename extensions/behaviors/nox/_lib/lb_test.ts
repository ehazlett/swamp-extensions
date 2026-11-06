import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import { compile, LbSpecSchema } from "./lb.ts";

const spec = LbSpecSchema.parse({
  name: "shop",
  network: "lab",
  vm: "lb-shop",
  hostnames: ["shop.apps.example.com"],
  pools: [
    { name: "web", select: "web", port: 8080, check: { path: "/healthz" } },
    { name: "api", select: "vm:api1", port: 9000 },
  ],
  routes: [{ name: "api", path: "/api", pool: "api" }, { name: "all", path: "/", pool: "web" }],
});

Deno.test("LB spec: routes name pools, the VM is lb-<name>, names unique", () => {
  assertThrows(() => LbSpecSchema.parse({ ...spec, routes: [{ name: "x", path: "/", pool: "nope" }] }), Error, "no pool nope");
  assertThrows(() => LbSpecSchema.parse({ ...spec, vm: "other" }), Error, "lb-shop");
  assertThrows(() => LbSpecSchema.parse({ ...spec, pools: [spec.pools[0], spec.pools[0]] }), Error, "twice");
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
    { name: "web", backends: [{ vm: "web1", address: "10.250.0.4:8080" }, { vm: "web2", address: "10.250.0.5:8080" }] },
    { name: "api", backends: [{ vm: "api1", address: "10.250.0.6:9000" }] },
  ]);
  const cfg = JSON.parse(c.config);
  assertEquals(cfg.listen, { http: ":80", status: "127.0.0.1:7491" });
  assertEquals(cfg.trustedProxies, ["10.250.0.9"]);
  assertEquals(cfg.pools[0].check, { path: "/healthz", intervalSeconds: 5, timeoutSeconds: 2, rise: 2, fall: 3 });
  assertEquals(cfg.pools[1].check.path, "");
  assertEquals(cfg.routes, [{ name: "api", path: "/api", pool: "api" }, { name: "all", path: "/", pool: "web" }]);
  // Same inputs, same file (the config hash decides whether the LB reloads).
  assertEquals(compile(spec, [{ name: "web1", ip: "10.250.0.4", tags: ["web"] }]).config, compile(spec, [{ name: "web1", ip: "10.250.0.4", tags: ["web"] }]).config);
});
