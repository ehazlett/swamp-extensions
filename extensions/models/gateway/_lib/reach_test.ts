import { assertEquals } from "jsr:@std/assert@1.0.19";
import { gatewayRules, upstreamAddress } from "./reach.ts";
import { behavior as routes } from "../gateway-routes.ts";
import type { GatewayRoute } from "./gateway.ts";

const route = (name: string, upstream: string, extra = {}) =>
  ({
    name,
    hosts: [`${name}.example.com`],
    kind: "http",
    upstream,
    holdSeconds: 10,
    system: false,
    ...extra,
  }) as unknown as GatewayRoute;

const LEASES = [
  { name: "api-01", ip: "10.250.0.12" },
  { name: "git", ip: "10.250.0.7" },
  { name: "edge-hv1", ip: "10.250.0.3", kind: "edge" },
];

Deno.test("upstreamAddress: URLs (with or without a port) and host:port", () => {
  assertEquals(upstreamAddress("http://10.0.0.1:8080"), {
    host: "10.0.0.1",
    port: 8080,
  });
  assertEquals(upstreamAddress("http://10.0.0.1/"), {
    host: "10.0.0.1",
    port: 80,
  });
  assertEquals(upstreamAddress("https://API-01.apps.internal"), {
    host: "api-01.apps.internal",
    port: 443,
  });
  assertEquals(upstreamAddress("10.0.0.7:443"), {
    host: "10.0.0.7",
    port: 443,
  });
  assertEquals(upstreamAddress("not an upstream"), null);
});

Deno.test("gatewayRules: edge → each upstream on the network (by address or name), once; others and edges ignored", () => {
  const rules = gatewayRules(
    { name: "apps", domain: "apps.internal." },
    LEASES,
    [
      route("web", "http://10.250.0.12:8080"),
      route("web2", "http://api-01.apps.internal:8080"), // the same rule
      route("git", "10.250.0.7:443", {
        kind: "passthrough",
        httpUpstream: "10.250.0.7:80",
      }),
      route("lan", "http://192.168.1.5:80"), // not on the network
      route("edge", "http://10.250.0.3:80"), // an edge address isn't a VM
    ],
    null,
  );
  assertEquals(rules.map((r) => `${r.to} ${r.ports} ${r.note}`), [
    "vm:git tcp 443 gateway route git",
    "vm:git tcp 80 gateway route git",
    "vm:api-01 tcp 8080 gateway route web",
  ]);
  assertEquals(new Set(rules.map((r) => r.from)), new Set(["edge"]));
});

Deno.test("gatewayRules: the SSH jump host's targets on this network get tcp 22 while it's on", () => {
  const ssh = {
    enabled: true,
    listen: "auto",
    users: [],
    targets: [
      { name: "api", network: "apps", address: "10.250.0.12" },
      { name: "other", network: "lab", address: "10.250.0.7" },
    ],
  };
  const net = { name: "apps", domain: "apps.internal" };
  assertEquals(
    gatewayRules(net, LEASES, [], ssh).map((r) => `${r.to} ${r.ports}`),
    ["vm:api-01 tcp 22"],
  );
  assertEquals(gatewayRules(net, LEASES, [], { ...ssh, enabled: false }), []);
});

Deno.test("routes.reach: records each network's set (empty where none is needed, or the network is gone)", async () => {
  const store = new Map<string, Record<string, unknown>>([
    ["routes", {
      routes: [route("web", "http://10.250.0.12:8080", { certificate: "web" })],
      updatedAt: "",
      history: [],
    }],
  ]);
  const ctx = {
    logger: { info() {} },
    readResource: (n: string) => Promise.resolve(store.get(n) ?? null),
    writeResource: (_s: string, n: string, d: Record<string, unknown>) =>
      Promise.resolve(void store.set(n, d)).then(() => ({ name: n })),
    readModelData: (model: string, spec?: string) =>
      Promise.resolve(
        model === "overlay-apps"
          ? spec === "network"
            ? [{
              name: "network",
              attributes: { name: "apps", domain: "apps.internal" },
            }]
            : LEASES.map((attributes) => ({ name: "lease", attributes }))
          : model === "overlay-lab" && spec === "network"
          ? [{
            name: "network",
            attributes: { name: "lab", domain: "lab.internal" },
          }]
          : [],
      ),
  };
  await routes.methods.reach.execute(
    { networks: ["lab", "apps", "gone", "apps"] },
    ctx as never,
  );
  const r = store.get("reach") as {
    owner: string;
    networks: { network: string; rules: { to: string }[] }[];
  };
  assertEquals(r.owner, "gateway");
  assertEquals(
    r.networks.map((n) => [n.network, n.rules.map((x) => x.to)]),
    [["apps", ["vm:api-01"]], ["gone", []], ["lab", []]],
  );
});
