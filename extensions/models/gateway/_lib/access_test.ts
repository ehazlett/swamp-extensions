import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  AccessRulesSchema,
  allowOf,
  initAccess,
  type LbAccess,
  lbOfRoute,
  settleAccess,
  subnet,
} from "./access.ts";
import { EdgePortSchema } from "./edgeports.ts";
import {
  type GatewayRoute,
  GatewayStatusSchema,
  renderConfig,
  RouteSchema,
  SshConfigSchema,
} from "./gateway.ts";
import { behavior as routes } from "../gateway-routes.ts";
import { behavior as edge } from "../gateway.ts";

const PUBLIC = { subnet: "0.0.0.0/0", note: "" };
const OFFICE = { subnet: "203.0.113.0/24", note: "office" };
const HOME = { subnet: "198.51.100.7/32", note: "" };

Deno.test("subnet: one spelling, a bare address is a /32, host bits name the network", () => {
  for (
    const [text, want] of [
      ["0.0.0.0/0", "0.0.0.0/0"],
      [" 203.0.113.0/24 ", "203.0.113.0/24"],
      ["198.51.100.7", "198.51.100.7/32"],
      ["255.255.255.255/32", "255.255.255.255/32"],
      ["128.0.0.0/1", "128.0.0.0/1"],
    ]
  ) assertEquals(subnet(text), want);
  for (
    const text of [
      "",
      "anyone",
      "::/0",
      "2001:db8::/32",
      "::ffff:10.0.0.0/104",
      "10.0.0.0/33",
      "10.0.0.0/",
      "10.0.0/8",
      "10.0.0.256",
      "010.0.0.0/8",
      "10.0.0.0/08",
      "10.0.0.0/-1",
      "10.0.0.0/8, 11.0.0.0/8",
    ]
  ) assertThrows(() => subnet(text), Error, "isn't an IPv4 subnet", text);
  assertThrows(
    () => subnet("203.0.113.5/24"),
    Error,
    "the network is 203.0.113.0/24",
  );
  assertThrows(() => subnet("10.0.0.0/0"), Error, "0.0.0.0/0");
});

Deno.test("rules: repeats and more than 100 are refused; a note is trimmed and cut", () => {
  assertThrows(
    () =>
      AccessRulesSchema.parse([{ subnet: "10.0.0.1" }, {
        subnet: "10.0.0.1/32",
      }]),
    Error,
    "listed twice",
  );
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ subnet: `10.0.0.${i}` }));
  assertEquals(AccessRulesSchema.parse(many(100)).length, 100);
  assertThrows(() => AccessRulesSchema.parse(many(101)));
  const [r] = AccessRulesSchema.parse([{
    subnet: "10.0.0.1",
    note: `  ${"n".repeat(300)}`,
  }]);
  assertEquals(r, { subnet: "10.0.0.1/32", note: "n".repeat(200) });
});

Deno.test("settle: given rules win; else a copy of from's; else its own; else public", () => {
  const t: LbAccess[] = [
    { lb: "closed", rules: [] },
    { lb: "shop", rules: [OFFICE] },
  ];
  const of = (n: string, next: LbAccess[]) =>
    next.find((e) => e.lb === n)?.rules;
  assertEquals(of("shop", settleAccess(t, "shop", [HOME])), [HOME]);
  assertEquals(of("shop", settleAccess(t, "shop", [])), []);
  assertEquals(settleAccess(t, "shop", null), t, "a rerun changes nothing");
  assertEquals(settleAccess(t, "closed", null), t, "nor an empty list");
  assertEquals(of("new", settleAccess(t, "new", null)), [PUBLIC]);
  assertEquals(of("new", settleAccess(t, "new", null, "shop")), [OFFICE]);
  assertEquals(of("new", settleAccess(t, "new", null, "closed")), []);
  assertEquals(of("new", settleAccess(t, "new", null, "nowhere")), [PUBLIC]);
  assertEquals(of("shop", settleAccess(t, "shop", null, "gone")), [OFFICE]);
  assertEquals(t.length, 2, "the table it was given is left alone");
});

Deno.test("init: only what has no entry becomes public", () => {
  const t: LbAccess[] = [{ lb: "closed", rules: [] }, {
    lb: "shop",
    rules: [OFFICE],
  }];
  const next = initAccess(t, ["web", "closed", "shop", "web"]);
  assertEquals(next, [...t, { lb: "web", rules: [PUBLIC] }]);
  assertEquals(initAccess(next, ["web", "closed", "shop"]), next);
});

Deno.test("a route's load balancer is its own name's, or its parent's", () => {
  for (
    const [name, parent, want] of [
      ["lb-shop", undefined, "shop"],
      ["h-www", "lb-shop", "shop"],
      ["lb-a", "lb-b", "a"],
      ["ui", undefined, ""],
      ["h-x", "ui", ""],
      ["h-y", null, ""],
    ] as const
  ) assertEquals(lbOfRoute({ name, parent }), want, name);
});

// ---- the edge's config

const listen = { http: ":80", https: ":443", status: "127.0.0.1:7491" };
const ROUTES: GatewayRoute[] = [
  {
    name: "ui",
    hosts: ["ui.example.test"],
    kind: "http",
    upstream: "https://10.0.0.5:7444/",
    certificate: "ui",
    upstreamServerName: "ui.example.test",
    system: true,
  },
  {
    name: "lb-shop",
    hosts: ["shop.example.test"],
    kind: "http",
    upstream: "http://10.250.0.5:80",
    certificate: "wild",
    holdSeconds: 10,
  },
  {
    name: "h-www",
    hosts: ["www.shop.test"],
    kind: "http",
    upstream: "http://10.250.0.5:80",
    certificate: "h-www",
    parent: "lb-shop",
  },
  {
    name: "lb-raw",
    hosts: ["raw.example.test"],
    kind: "passthrough",
    upstream: "10.250.0.7:443",
    httpUpstream: "10.250.0.7:80",
  },
].map((r) => RouteSchema.parse(r));
const PORTS = [
  {
    name: "udp-28001",
    lb: "shop",
    listener: "dns",
    protocol: "udp",
    port: 28001,
    upstream: "10.250.0.5:53",
    idleSeconds: 60,
  },
  {
    name: "tcp-28000",
    lb: "shop",
    listener: "pg",
    protocol: "tcp",
    port: 28000,
    upstream: "10.250.0.5:5432",
  },
].map((p) => EdgePortSchema.parse(p));
const CERTS = ["ui", "wild", "h-www"].map((name) => ({
  name,
  chain: "C",
  key: "K",
}));
const config = (access?: LbAccess[]) =>
  renderConfig(
    listen,
    ROUTES,
    CERTS,
    "10.0.0.5:8089",
    SshConfigSchema.parse({ enabled: true }),
    PORTS,
    ...(access ? [access] : []),
  );

/** What gateway 2026.12.15.1, before there were access rules, wrote for these tables. */
const BEFORE = {
  "listen": {
    "http": ":80",
    "https": ":443",
    "status": "127.0.0.1:7491",
  },
  "certificates": [
    {
      "name": "h-www",
      "certFile": "/etc/nox/gateway/certs/h-www.crt",
      "keyFile": "/etc/nox/gateway/certs/h-www.key",
    },
    {
      "name": "ui",
      "certFile": "/etc/nox/gateway/certs/ui.crt",
      "keyFile": "/etc/nox/gateway/certs/ui.key",
    },
    {
      "name": "wild",
      "certFile": "/etc/nox/gateway/certs/wild.crt",
      "keyFile": "/etc/nox/gateway/certs/wild.key",
    },
  ],
  "routes": [
    {
      "name": "h-www",
      "hosts": [
        "www.shop.test",
      ],
      "kind": "http",
      "upstream": "http://10.250.0.5:80",
      "certificate": "h-www",
    },
    {
      "name": "lb-raw",
      "hosts": [
        "raw.example.test",
      ],
      "kind": "passthrough",
      "upstream": "10.250.0.7:443",
      "httpUpstream": "10.250.0.7:80",
    },
    {
      "name": "lb-shop",
      "hosts": [
        "shop.example.test",
      ],
      "kind": "http",
      "upstream": "http://10.250.0.5:80",
      "certificate": "wild",
      "holdSeconds": 10,
    },
    {
      "name": "ui",
      "hosts": [
        "ui.example.test",
      ],
      "kind": "http",
      "upstream": "https://10.0.0.5:7444",
      "certificate": "ui",
      "upstreamServerName": "ui.example.test",
    },
  ],
  "acme": {
    "http01": "10.0.0.5:8089",
  },
  "ports": [
    {
      "name": "tcp-28000",
      "protocol": "tcp",
      "listen": ":28000",
      "upstream": "10.250.0.5:5432",
      "proxyProtocol": true,
    },
    {
      "name": "udp-28001",
      "protocol": "udp",
      "listen": ":28001",
      "upstream": "10.250.0.5:53",
      "proxyProtocol": true,
      "idleSeconds": 60,
    },
  ],
  "ssh": {
    "listen": "auto",
    "hostKey": "/etc/nox/gateway/ssh_host_key",
    "users": [],
    "targets": [],
  },
};

Deno.test("config: with no access table, or every load balancer public, it is byte for byte what it was", () => {
  const want = JSON.stringify(BEFORE, null, 2) + "\n";
  assertEquals(config(), want);
  assertEquals(config([]), want);
  assertEquals(
    config([{ lb: "shop", rules: [PUBLIC] }, {
      lb: "raw",
      rules: [OFFICE, PUBLIC],
    }]),
    want,
  );
});

Deno.test("config: a list goes on the load balancer's route, custom hostnames and ports, and on nothing else", () => {
  type Named = { name: string; allow?: string[] };
  const allows = (access: LbAccess[]) => {
    const c = JSON.parse(config(access)) as { routes: Named[]; ports: Named[] };
    return Object.fromEntries(
      [...c.routes, ...c.ports].map((x) => [x.name, x.allow]),
    );
  };
  const list = [OFFICE.subnet, HOME.subnet];
  assertEquals(allows([{ lb: "shop", rules: [OFFICE, HOME] }]), {
    "ui": undefined,
    "lb-raw": undefined,
    "lb-shop": list,
    "h-www": list,
    "tcp-28000": list,
    "udp-28001": list,
  });
  assertEquals(
    allows([{ lb: "raw", rules: [] }, { lb: "ui", rules: [] }]),
    {
      "ui": undefined,
      "lb-raw": [],
      "lb-shop": undefined,
      "h-www": undefined,
      "tcp-28000": undefined,
      "udp-28001": undefined,
    },
    "an empty list is written, on a passthrough route too",
  );
  assertEquals(allowOf([{ lb: "", rules: [] }], ""), null);
});

Deno.test("the edge's apply takes the table, refuses a bad one, and its record keeps what the edge enforces", () => {
  const args = edge.methods.apply.arguments;
  assertEquals(args.parse({}).access, []);
  assertThrows(() => args.parse({ access: [{ lb: "shop" }] }));
  assertThrows(() =>
    args.parse({ access: [{ lb: "shop", rules: [{ subnet: "::/0" }] }] })
  );
  const route = {
    name: "lb-shop",
    kind: "http",
    hosts: ["shop.test"],
    upstream: "http://x:80",
    active: 0,
    total: 0,
  };
  const st = GatewayStatusSchema.parse({
    version: "1",
    role: "edge",
    config: "x",
    loadedAt: "",
    restartNeeded: false,
    features: ["access"],
    certificates: [],
    routes: [route, { ...route, allow: [] }],
    ports: [{
      name: "tcp-28000",
      protocol: "tcp",
      listen: ":28000",
      upstream: "x:1",
      active: 0,
      total: 0,
      bytesIn: 0,
      bytesOut: 0,
      allow: [HOME.subnet],
    }],
  });
  assertEquals(st.features, ["access"]);
  assertEquals(st.routes.map((r) => r.allow), [undefined, []]);
  assertEquals(st.ports?.[0].allow, [HOME.subnet]);
});

// ---- the methods, over a store in memory

function fake(recs: Record<string, Record<string, unknown>> = {}) {
  const store = new Map(Object.entries(recs));
  let writes = 0;
  return {
    get writes() {
      return writes;
    },
    get lbs() {
      return store.get("access")?.lbs as LbAccess[] | undefined;
    },
    ctx: {
      logger: { info() {} },
      writeResource: (
        _s: string,
        name: string,
        data: Record<string, unknown>,
      ) => {
        writes++;
        store.set(name, data);
        return Promise.resolve({ name });
      },
      readResource: (name: string) => Promise.resolve(store.get(name) ?? null),
    },
  };
}
const M = routes.methods;
const table = (...lbs: LbAccess[]) => ({ access: { lbs, updatedAt: "" } });

Deno.test("access: stores the rules in one spelling, and writes nothing when nothing changed", async () => {
  const f = fake();
  const rules = [{ subnet: "198.51.100.7" }, OFFICE];
  await M.access.execute(
    M.access.arguments.parse({ lb: "shop", rules }),
    f.ctx,
  );
  assertEquals(f.lbs, [{ lb: "shop", rules: [HOME, OFFICE] }]);
  await M.access.execute(
    M.access.arguments.parse({ lb: "shop", rules }),
    f.ctx,
  );
  await M.access.execute(M.access.arguments.parse({ lb: "shop" }), f.ctx);
  await M.access.execute(
    M.access.arguments.parse({ lb: "shop", rules: null }),
    f.ctx,
  );
  assertEquals(f.writes, 1);
});

Deno.test("accessInit: adds what is missing once, and leaves an empty list empty", async () => {
  const f = fake(table({ lb: "closed", rules: [] }));
  const a = M.accessInit.arguments.parse({ lbs: ["closed", "web"] });
  await M.accessInit.execute(a, f.ctx);
  assertEquals(f.lbs, [{ lb: "closed", rules: [] }, {
    lb: "web",
    rules: [PUBLIC],
  }]);
  await M.accessInit.execute(a, f.ctx);
  assertEquals(f.writes, 1);
});

Deno.test("accessRemove: kept while a route, a custom hostname or a port of it is left", async () => {
  const entry: LbAccess = { lb: "shop", rules: [OFFICE] };
  const only = (name: string) => ({
    routes: {
      routes: ROUTES.filter((r) => r.name === name),
      updatedAt: "",
      history: [],
    },
  });
  const cases: [string, Record<string, Record<string, unknown>>, boolean][] = [
    ["its route", only("lb-shop"), true],
    ["a custom hostname", only("h-www"), true],
    ["a port", { ports: { ports: [PORTS[1]], updatedAt: "" } }, true],
    ["others only", only("lb-raw"), false],
    ["no tables", {}, false],
  ];
  for (const [what, recs, kept] of cases) {
    const f = fake({
      ...table(entry, { lb: "web", rules: [PUBLIC] }),
      ...recs,
    });
    await M.accessRemove.execute({ lb: "shop" }, f.ctx);
    assertEquals(f.lbs!.some((e) => e.lb === "shop"), kept, what);
    assert(f.lbs!.some((e) => e.lb === "web"), "another's entry stays");
  }
  const f = fake({ ...table(entry), routes: { routes: "?" } });
  await assertRejects(() => M.accessRemove.execute({ lb: "shop" }, f.ctx));
  assertEquals(
    f.lbs,
    [entry],
    "a route table that can't be read removes nothing",
  );
});

Deno.test("an access table that can't be read is never replaced", async () => {
  const bad = { access: { lbs: [{ lb: "shop", rules: "?" }] } };
  for (
    const run of [
      (c: ReturnType<typeof fake>["ctx"]) =>
        M.access.execute({ lb: "web", from: "" }, c),
      (c: ReturnType<typeof fake>["ctx"]) =>
        M.accessInit.execute({ lbs: ["web"] }, c),
      (c: ReturnType<typeof fake>["ctx"]) =>
        M.accessRemove.execute({ lb: "web" }, c),
    ]
  ) {
    const f = fake(bad);
    await assertRejects(() => run(f.ctx), Error, "can't be read");
    assertEquals(f.writes, 0);
  }
});
