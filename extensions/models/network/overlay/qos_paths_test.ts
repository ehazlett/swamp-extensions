// QoS path rules (swamp-extens-25): from/to impairments applied once, on the
// sender's IFB, nested under the sender's class.
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  checkPaths,
  compileQos,
  type PathRule,
  PathSchema,
  qosAlias,
  type QosSpec,
} from "./_lib/qos.ts";
import {
  netCheck,
  netUp,
  parseNetSpec,
  renderBootScript,
} from "./_lib/hostnet.ts";
import { FakeHost, fakeKey } from "./_lib/fakehost_testing.ts";
import { behavior as network } from "./network.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

const SUBNET = "10.250.0.0/16";
const LEASES = [
  { name: "web1", ip: "10.250.0.10", host: "hv1", tags: ["web"] },
  { name: "web2", ip: "10.250.0.11", host: "hv1", tags: ["web"] },
  { name: "db1", ip: "10.250.0.12", host: "hv1", tags: ["db"] },
  { name: "db2", ip: "10.250.0.20", host: "hv2", tags: ["db"] },
  { name: "cache1", ip: "10.250.0.21", host: "hv2", tags: ["cache"] },
  { name: "edge-hv1", ip: "10.250.0.2", host: "hv1", kind: "edge" },
];

Deno.test("qos paths: rules are checked: endpoints, an impairment, jitter and reorder need a delay, never from an edge", () => {
  assertEquals(
    checkPaths([{ from: " Web ", to: "tag:db", delay: "40ms" }]),
    [{ from: "web", to: "tag:db", delay: "40ms" }],
  );
  assertEquals(checkPaths([{ from: "any", to: "edge", loss: "1%" }]).length, 1);
  assertThrows(
    () => checkPaths([{ from: "edge", to: "web", delay: "1ms" }]),
    Error,
    "from: edge isn't supported",
  );
  assertThrows(
    () => checkPaths([{ from: "web", to: "db" }]),
    Error,
    "a rule needs rate, delay, loss, reorder or duplicate",
  );
  assertThrows(
    () => checkPaths([{ from: "web", to: "db", jitter: "1ms", loss: "1%" }]),
    Error,
    "jitter needs a delay",
  );
  assertThrows(
    () => checkPaths([{ from: "web", to: "db", reorder: "25%", loss: "1%" }]),
    Error,
    "reorder needs a delay",
  );
  assertThrows(
    () => checkPaths([{ from: "web", to: "Bad Tag!", delay: "1ms" }]),
    Error,
    "path rule 1",
  );
  assertThrows(
    () =>
      checkPaths(
        Array.from({ length: 201 }, () => ({
          from: "web",
          to: "db",
          delay: "1ms",
        })),
      ),
    Error,
    "at most 200",
  );
  for (
    const bad of [
      { delay: "1m" },
      { rate: "10Mbps" },
      { reorder: "25" },
      { duplicate: "101%" },
      { corrupt: "1%" },
    ]
  ) {
    assert(
      !PathSchema.safeParse({ from: "web", to: "db", ...bad }).success,
      JSON.stringify(bad),
    );
  }
  assert(
    PathSchema.safeParse({
      from: "web",
      to: "vm:db1",
      rate: "1mbit",
      delay: "40ms",
      jitter: "5ms",
      loss: "0.5%",
      reorder: "25%",
      duplicate: "1%",
      note: "WAN",
    }).success,
  );
});

Deno.test("qos paths: each sender here gets the rules its from matches, in order, with the destinations no earlier rule took; any is the subnet and ends the list", () => {
  const paths: PathRule[] = [
    { from: "web", to: "vm:db1", delay: "5ms" },
    { from: "web", to: "db", delay: "40ms", loss: "2%" },
    { from: "web", to: "edge", duplicate: "1%" },
    { from: "any", to: "any", loss: "1%" },
    { from: "web", to: "cache", delay: "1s" },
  ];
  const q = compileQos([], LEASES, "hv1", "ovq-lab", [], paths, SUBNET)!;
  assertEquals(q.down, []);
  assertEquals(q.up, [
    {
      ip: "10.250.0.10",
      paths: [
        { to: ["10.250.0.12/32"], delay: "5ms" },
        // db1 went to the first rule; db2 is on another host and still here.
        { to: ["10.250.0.20/32"], delay: "40ms", loss: "2%" },
        { to: ["10.250.0.2/32"], duplicate: "1%" },
        { to: [SUBNET], loss: "1%" },
        // after any: nothing is left for the cache rule
      ],
    },
    {
      ip: "10.250.0.11",
      paths: [
        { to: ["10.250.0.12/32"], delay: "5ms" },
        { to: ["10.250.0.20/32"], delay: "40ms", loss: "2%" },
        { to: ["10.250.0.2/32"], duplicate: "1%" },
        { to: [SUBNET], loss: "1%" },
      ],
    },
    // db1 matches only any -> any
    { ip: "10.250.0.12", paths: [{ to: [SUBNET], loss: "1%" }] },
  ]);
  assertEquals(
    compileQos([], LEASES, "hv2", "ovq-lab", [], [paths[1]], SUBNET),
    null,
    "nothing on hv2 is web",
  );
  assertEquals(
    compileQos(
      [],
      LEASES,
      "hv1",
      "x",
      [],
      [{ from: "db", to: "db", delay: "1ms" }],
      SUBNET,
    )?.up,
    [{ ip: "10.250.0.12", paths: [{ to: ["10.250.0.20/32"], delay: "1ms" }] }],
    "a sender is never its own destination",
  );
  assertEquals(
    compileQos(
      [],
      LEASES,
      "hv1",
      "x",
      [],
      [{ from: "web", to: "vm:nope", delay: "1ms" }],
      SUBNET,
    ),
    null,
    "a rule naming nothing leased is left out",
  );
});

Deno.test("qos paths: the network's own rules come before owners' (by owner); the sender's up profile adds to each rule and caps its rate", () => {
  const q = compileQos(
    [{ match: "vm:web1", up: { rate: "5mbit", delay: "10ms", loss: "10%" } }],
    LEASES,
    "hv1",
    "ovq-lab",
    [
      {
        owner: "sim-b",
        profiles: [],
        paths: [{ from: "web1", to: "db", delay: "1s" }],
      },
      {
        owner: "sim-a",
        profiles: [],
        paths: [{
          from: "vm:web1",
          to: "db",
          rate: "50mbit",
          delay: "40ms",
          jitter: "2ms",
          loss: "10%",
        }],
      },
    ],
    [{ from: "vm:web1", to: "vm:db2", rate: "1mbit" }],
    SUBNET,
  )!;
  assertEquals(q.up, [{
    ip: "10.250.0.10",
    rate: "5mbit",
    delay: "10ms",
    loss: "10%",
    paths: [
      // The network's own first: a rate under the sender's stays; its delay and loss add.
      { to: ["10.250.0.20/32"], rate: "1mbit", delay: "10ms", loss: "10%" },
      // sim-a before sim-b; 50mbit is capped at the sender's 5mbit; delays add, losses compound.
      {
        to: ["10.250.0.12/32"],
        rate: "5mbit",
        delay: "50000us",
        jitter: "2ms",
        loss: "19%",
      },
    ],
  }]);
});

Deno.test("qos paths: a tree without path rules is the same as step 1's (same alias, no reload)", () => {
  const profiles = [{ match: "web", up: { rate: "1mbit" } }];
  const a = compileQos(profiles, LEASES, "hv1", "x")!;
  const b = compileQos(profiles, LEASES, "hv1", "x", [], [], SUBNET)!;
  assertEquals(qosAlias(a), qosAlias(b));
  assert(b.up.every((c) => !("paths" in c)));
});

const SPEC_QOS: QosSpec = {
  ifb: "ovq-lab",
  down: [],
  up: [
    {
      ip: "10.250.0.10",
      rate: "5mbit",
      delay: "10ms",
      paths: [
        { to: ["10.250.0.12/32", "10.250.0.20/32"], delay: "40ms", loss: "2%" },
        { to: [SUBNET], rate: "1mbit", reorder: "25%", delay: "5ms" },
      ],
    },
    { ip: "10.250.0.11", rate: "2mbit" },
    { ip: "10.250.0.12", paths: [{ to: ["10.250.0.2/32"], duplicate: "1%" }] },
  ],
};

async function setup(qos?: QosSpec) {
  const dir = await Deno.makeTempDir();
  await Deno.mkdir(`${dir}/etc/wireguard`, { recursive: true });
  await Deno.writeTextFile(
    `${dir}/etc/wireguard/lab.key`,
    fakeKey("me") + "\n",
  );
  await Deno.writeTextFile(`${dir}/fw.nft`, "table inet overlay_lab {\n}\n");
  const spec = parseNetSpec(JSON.stringify({
    version: 1,
    name: "lab",
    bridge: "ov-lab",
    wg: "ovw-lab",
    mac: "02:5a:00:00:00:01",
    gateway: "10.250.0.1",
    subnet: SUBNET,
    mtu: 1380,
    local: ["10.250.0.10", "10.250.0.11", "10.250.0.12"],
    fwFile: `${dir}/fw.nft`,
    fwTable: "overlay_lab",
    keyFile: `${dir}/etc/wireguard/lab.key`,
    listenPort: 51820,
    peers: [],
    ...(qos ? { qos } : {}),
  }));
  return { spec, done: () => Deno.remove(dir, { recursive: true }) };
}

Deno.test("qos paths: up nests a child per path and a default child under the sender's class; filters pick them by source and destination, first rule first", async () => {
  const { spec, done } = await setup(SPEC_QOS);
  try {
    const h = new FakeHost();
    await netUp(h, spec);
    const t = h.links.get("ovq-lab")!.tc!;
    assertEquals(t.classes, [
      "1:10 rate 5mbit ceil 5mbit",
      "1:100 rate 1kbit ceil 5mbit quantum 1514",
      "1:101 rate 1kbit ceil 5mbit quantum 1514",
      "1:102 rate 1kbit ceil 1mbit quantum 1514",
      "1:11 rate 2mbit ceil 2mbit",
      "1:12 rate 10gbit ceil 10gbit",
      "1:300 rate 1kbit ceil 10gbit quantum 1514",
      "1:301 rate 1kbit ceil 10gbit quantum 1514",
    ]);
    for (const k of ["1:100", "1:101", "1:102"]) {
      assertEquals(h.parentOf("ovq-lab", k), "1:10");
    }
    assertEquals(h.parentOf("ovq-lab", "1:11"), "1:");
    assertEquals(h.leafOf("ovq-lab", "1:10"), null, "an inner class");
    // Every leaf has netem (the queue), the default one the sender's own shaping.
    assertEquals(h.leafOf("ovq-lab", "1:100"), "netem limit 10000 delay 10ms");
    assertEquals(
      h.leafOf("ovq-lab", "1:101"),
      "netem limit 10000 delay 40ms loss 2%",
    );
    assertEquals(
      h.leafOf("ovq-lab", "1:102"),
      "netem limit 10000 delay 5ms reorder 25%",
    );
    assertEquals(h.leafOf("ovq-lab", "1:11"), "netem limit 10000");
    assertEquals(h.leafOf("ovq-lab", "1:300"), "netem limit 10000");
    assertEquals(
      h.leafOf("ovq-lab", "1:301"),
      "netem limit 10000 duplicate 1%",
    );

    const at = (src: string, dst: string) => h.classify("ovq-lab", src, dst);
    assertEquals(at("10.250.0.10", "10.250.0.12"), "1:101", "web1 -> db1");
    assertEquals(at("10.250.0.10", "10.250.0.20"), "1:101", "web1 -> db2");
    assertEquals(at("10.250.0.10", "10.250.0.11"), "1:102", "any after db");
    assertEquals(at("10.250.0.10", "10.250.0.1"), "1:102", "the gateway too");
    assertEquals(
      at("10.250.0.10", "8.8.8.8"),
      "1:100",
      "outside the subnet: the sender's own class",
    );
    assertEquals(at("10.250.0.11", "10.250.0.12"), "1:11", "no paths: step 1");
    assertEquals(at("10.250.0.12", "10.250.0.2"), "1:301", "db1 -> edge");
    assertEquals(at("10.250.0.12", "10.250.0.10"), "1:300");
    assertEquals(at("10.250.0.99", "10.250.0.12"), null, "not ours");

    // Every sender (path rules alone too) is sent to the IFB.
    const br = h.links.get("ov-lab")!.tc!;
    assertEquals(
      br.filters.filter((f) => f.startsWith("ffff: ")).map((f) =>
        /src (\S+)/.exec(f)![1]
      ),
      ["10.250.0.10/32", "10.250.0.11/32", "10.250.0.12/32"],
    );

    h.log = [];
    await netUp(h, spec);
    assert(
      !h.mutations().some((l) => l.startsWith("tc ")),
      "loaded: no reload",
    );
    assertEquals(await netCheck(h, spec), []);

    // A changed rule reloads the whole tree.
    const next = {
      ...spec,
      qos: { ...SPEC_QOS, up: [SPEC_QOS.up[1]] },
    };
    await netUp(h, next);
    assertEquals(h.links.get("ovq-lab")!.tc!.classes, [
      "1:10 rate 2mbit ceil 2mbit",
    ]);
    assertEquals(h.links.get("ovq-lab")!.tc!.parents, undefined);
    assertEquals(h.classify("ovq-lab", "10.250.0.11", "10.250.0.12"), "1:10");
  } finally {
    await done();
  }
});

Deno.test("qos paths: the boot script loads the nested tree in order (parents before children, classes before leaves and filters)", async () => {
  const { spec, done } = await setup(SPEC_QOS);
  try {
    const script = renderBootScript(spec);
    const h = new FakeHost();
    // The fake host refuses a child before its parent, a leaf on an inner class, a filter to a missing class.
    await netUp(h, spec);
    const lines = script.split("\n");
    const idx = (s: string) => lines.findIndex((l) => l.includes(s));
    assert(idx("classid 1:10 ") < idx("classid 1:101 "));
    assert(idx("classid 1:102 ") < idx("flowid 1:101"));
    assertMatch(
      script,
      /match ip src 10\.250\.0\.10\/32 match ip dst 10\.250\.0\.12\/32 flowid 1:101/,
    );
    assertMatch(
      script,
      /prio 3 u32 match ip src 10\.250\.0\.10\/32 flowid 1:100/,
    );
  } finally {
    await done();
  }
});

Deno.test("qos paths: a kernel that refuses a duplicating netem beside others fails with a hint", async () => {
  const { spec, done } = await setup(SPEC_QOS);
  try {
    const h = new FakeHost();
    h.netemNoDuplicate = true;
    await assertRejects(
      () => netUp(h, spec),
      Error,
      "drop duplicate from the path rules",
    );
  } finally {
    await done();
  }
});

Deno.test("qos paths: network.json's paths are checked", () => {
  const base = {
    version: 1,
    name: "lab",
    bridge: "ov-lab",
    wg: "ovw-lab",
    mac: "02:5a:00:00:00:01",
    gateway: "10.250.0.1",
    subnet: SUBNET,
    mtu: 1380,
    local: [],
    fwFile: "/x/fw.nft",
    fwTable: "overlay_lab",
    keyFile: "/x/lab.key",
    listenPort: 51820,
    peers: [],
  };
  const withPath = (p: Record<string, unknown>) =>
    JSON.stringify({
      ...base,
      qos: {
        ifb: "ovq-lab",
        down: [],
        up: [{ ip: "10.250.0.10", paths: [{ to: ["10.250.0.12/32"], ...p }] }],
      },
    });
  parseNetSpec(withPath({ delay: "1ms" }));
  for (
    const bad of [
      { to: [] },
      { to: ["10.250.0.12"] },
      { to: ["10.250.0.12/33"] },
      { to: ["web"] },
      { delay: "1 ms" },
      { reorder: "x" },
      { duplicate: "200%" },
      { rate: "fast" },
    ]
  ) {
    assertThrows(
      () => parseNetSpec(withPath(bad)),
      Error,
      "qos",
      JSON.stringify(bad),
    );
  }
});

function netCtx(store: Map<string, Record<string, unknown>>) {
  return {
    globalArgs: {
      name: "lab",
      domain: "lab.internal",
      subnet: SUBNET,
      port: 51820,
      mtu: 1380,
      internet: false,
      nameservers: [],
      reserved: [],
      dns: true,
    },
    definition: { name: "overlay-lab" },
    logger: { info: () => {}, warning: () => {} },
    readResource: (n: string) => Promise.resolve(store.get(n) ?? null),
    writeResource: (_s: string, n: string, d: Record<string, unknown>) => {
      store.set(n, d);
      return Promise.resolve({ name: n });
    },
    deleteResource: (n: string) => {
      store.delete(n);
      return Promise.resolve();
    },
    readModelData: (_m: string, spec: string) =>
      Promise.resolve(
        [...store.entries()].filter(([k]) =>
          spec === "ownedQos"
            ? k.startsWith("qos-")
            : spec === "lease"
            ? k.startsWith("lease-")
            : k === spec
        ).map(([, v]) => ({ attributes: v })),
      ),
    queryData: () => Promise.resolve([]),
  } as Any;
}

Deno.test("qos paths: setQos keeps paths beside profiles (own and owned); an owner's set goes only when both are empty; bad rules are refused", async () => {
  const store = new Map<string, Record<string, unknown>>();
  const set = (args: Any) =>
    network.methods.setQos.execute({ owner: "", ...args }, netCtx(store));
  await set({
    profiles: [],
    paths: [{ from: "Web", to: "db", delay: "40ms" }],
  });
  assertEquals((store.get("qos") as Any).paths, [
    { from: "web", to: "db", delay: "40ms" },
  ]);
  await set({
    owner: "sim",
    profiles: [],
    paths: [{ from: "web", to: "edge", loss: "1%" }],
  });
  assertEquals((store.get("qos-sim") as Any).paths.length, 1);
  await assertRejects(
    () =>
      set({ profiles: [], paths: [{ from: "edge", to: "web", delay: "1ms" }] }),
    Error,
    "from: edge",
  );
  assertEquals((store.get("qos") as Any).paths.length, 1, "unchanged");
  await set({ owner: "sim", profiles: [], paths: [] });
  assert(!store.has("qos-sim"));
  await set({ profiles: [{ match: "web", up: { rate: "1mbit" } }] });
  assertEquals((store.get("qos") as Any).paths, [], "paths omitted: none");
});

Deno.test("qos paths: rename moves vm:<name> in path rules' from and to", async () => {
  const store = new Map<string, Record<string, unknown>>();
  store.set("lease-db1", {
    network: "lab",
    name: "db1",
    host: "hv1",
    ip: "10.250.0.12",
    kind: "attachment",
    tags: [],
  });
  store.set("qos", {
    profiles: [],
    paths: [
      { from: "vm:db1", to: "web", delay: "1ms" },
      { from: "web", to: "vm:db1", delay: "2ms" },
    ],
    updatedAt: "x",
  });
  store.set("qos-sim", {
    owner: "sim",
    profiles: [{ match: "web", up: { loss: "1%" } }],
    paths: [{ from: "any", to: "vm:db1", loss: "1%" }],
    updatedAt: "x",
  });
  await network.methods.rename.execute(
    { name: "db1", to: "db2" },
    netCtx(store),
  );
  assertEquals(
    (store.get("qos") as Any).paths.map((r: PathRule) => `${r.from}>${r.to}`),
    ["vm:db2>web", "web>vm:db2"],
  );
  assertEquals((store.get("qos-sim") as Any).paths[0].to, "vm:db2");
  assertEquals((store.get("qos-sim") as Any).profiles[0].match, "web");
});
