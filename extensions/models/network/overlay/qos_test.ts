import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  checkProfiles,
  compileQos,
  parseQdiscs,
  type Profile,
  ProfileSchema,
  qosAlias,
  type QosSpec,
} from "./_lib/qos.ts";
import {
  netCheck,
  netDown,
  netUp,
  parseNetSpec,
  renderBootScript,
} from "./_lib/hostnet.ts";
import { FakeHost, fakeKey } from "./_lib/fakehost_testing.ts";
import { behavior as network } from "./network.ts";

const LEASES = [
  { name: "web1", ip: "10.250.0.10", host: "hv1", tags: ["web"] },
  { name: "web2", ip: "10.250.0.11", host: "hv1", tags: ["web", "slow"] },
  { name: "db1", ip: "10.250.0.12", host: "hv1", tags: ["db"] },
  { name: "web3", ip: "10.250.0.20", host: "hv2", tags: ["web"] },
  { name: "edge-hv1", ip: "10.250.0.2", host: "hv1", kind: "edge" },
];

Deno.test("qos: profiles are checked: shapes, units, jitter needs a delay, never an edge", () => {
  assertEquals(
    checkProfiles([{ match: "web", down: { rate: "10mbit" } }]).length,
    1,
  );
  assertThrows(
    () => checkProfiles([{ match: "edge", down: { rate: "1mbit" } }]),
    Error,
    "an edge isn't one",
  );
  assertThrows(
    () => checkProfiles([{ match: "web" }]),
    Error,
    "needs down or up",
  );
  assertThrows(
    () => checkProfiles([{ match: "web", up: {} }]),
    Error,
    "needs down or up",
  );
  assertThrows(
    () => checkProfiles([{ match: "web", up: { jitter: "5ms" } }]),
    Error,
    "jitter needs a delay",
  );
  assertThrows(
    () => checkProfiles([{ match: "Bad Tag!", up: { rate: "1mbit" } }]),
    Error,
  );
  for (
    const bad of [
      { rate: "10Mbps" },
      { rate: "10" },
      { delay: "40" },
      { delay: "1m" },
      { loss: "101%" },
      { loss: "1" },
      { burst: "1" },
    ]
  ) {
    assert(
      !ProfileSchema.safeParse({ match: "web", down: bad }).success,
      JSON.stringify(bad),
    );
  }
  assert(
    ProfileSchema.safeParse({
      match: "vm:db1",
      down: { rate: "1.5mbit", delay: "40ms", jitter: "500us", loss: "0.5%" },
      up: { loss: "100%" },
      note: "lossy",
    }).success,
  );
});

Deno.test("qos: each attachment here gets its first matching profile, the network's own before owners' (by owner); edges and other hosts' aren't shaped", () => {
  const own: Profile[] = [
    { match: "vm:web2", down: { rate: "1mbit" } },
    { match: "web", down: { rate: "10mbit", delay: "20ms" } },
  ];
  const q = compileQos(own, LEASES, "hv1", "ovq-lab", [
    { owner: "sim-b", profiles: [{ match: "any", up: { loss: "1%" } }] },
    {
      owner: "sim-a",
      profiles: [{ match: "db", up: { delay: "5ms", jitter: "1ms" } }],
    },
  ])!;
  assertEquals(q, {
    ifb: "ovq-lab",
    down: [
      { ip: "10.250.0.10", rate: "10mbit", delay: "20ms" },
      { ip: "10.250.0.11", rate: "1mbit" },
    ],
    up: [
      // db1: sim-a sorts before sim-b.
      { ip: "10.250.0.12", delay: "5ms", jitter: "1ms" },
    ],
  });
  assertEquals(
    compileQos([], LEASES, "hv1", "ovq-lab"),
    null,
    "nothing shaped",
  );
  assertEquals(
    compileQos([{ match: "web", up: { rate: "1mbit" } }], LEASES, "hv2", "x")
      ?.up,
    [{ ip: "10.250.0.20", rate: "1mbit" }],
  );
});

Deno.test("qos: tc qdisc JSON: the root (noqueue is none) and ingress", () => {
  assertEquals(
    parseQdiscs(
      '[{"kind":"noqueue","handle":"0:","root":true,"refcnt":2,"options":{}}]',
    ),
    { root: "", ingress: false },
  );
  assertEquals(
    parseQdiscs(JSON.stringify([
      { kind: "htb", handle: "1:", root: true, options: {} },
      { kind: "netem", handle: "10:", parent: "1:10" },
      { kind: "ingress", handle: "ffff:", parent: "ffff:fff1" },
    ])),
    { root: "htb 1:", ingress: true },
  );
  assertEquals(parseQdiscs(""), { root: "", ingress: false });
});

const QOS: QosSpec = {
  ifb: "ovq-lab",
  down: [
    { ip: "10.250.0.11", rate: "10mbit", delay: "40ms", jitter: "5ms" },
    { ip: "10.250.0.12", loss: "2%" },
  ],
  up: [{ ip: "10.250.0.11", rate: "2mbit" }],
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
    subnet: "10.250.0.0/16",
    mtu: 1380,
    local: ["10.250.0.11", "10.250.0.12"],
    fwFile: `${dir}/fw.nft`,
    fwTable: "overlay_lab",
    keyFile: `${dir}/etc/wireguard/lab.key`,
    listenPort: 51820,
    peers: [],
    ...(qos ? { qos } : {}),
  }));
  return { spec, done: () => Deno.remove(dir, { recursive: true }) };
}

const tcOf = (h: FakeHost, dev: string) => h.links.get(dev)?.tc;

Deno.test("qos: up builds the tree (down on the bridge, up on the IFB through the bridge's ingress); a second up leaves it", async () => {
  const { spec, done } = await setup(QOS);
  try {
    const h = new FakeHost();
    await netUp(h, spec);
    const ifb = h.links.get("ovq-lab")!;
    assertEquals([ifb.kind, ifb.up, ifb.alias], ["ifb", true, qosAlias(QOS)]);
    const br = tcOf(h, "ov-lab")!;
    assertEquals(br.root, "htb 1:");
    assertEquals(br.classes, [
      "1:10 rate 10mbit ceil 10mbit",
      "1:11 rate 10gbit ceil 10gbit",
    ]);
    assertEquals(br.qdiscs, [
      "1:10 10: netem limit 10000 delay 40ms 5ms",
      "1:11 11: netem limit 10000 loss 2%",
    ]);
    assertEquals(br.ingress, true);
    assertEquals(br.filters, [
      "1: protocol ip prio 1 u32 match ip dst 10.250.0.11/32 flowid 1:10",
      "1: protocol ip prio 1 u32 match ip dst 10.250.0.12/32 flowid 1:11",
      "ffff: protocol ip prio 1 u32 match ip src 10.250.0.11/32 action mirred egress redirect dev ovq-lab",
    ]);
    const up = tcOf(h, "ovq-lab")!;
    assertEquals(up.root, "htb 1:");
    assertEquals(up.classes, ["1:10 rate 2mbit ceil 2mbit"]);
    assertEquals(
      up.qdiscs,
      ["1:10 10: netem limit 10000"],
      "a rate alone still gets netem's queue (a bridge's txqueuelen is 0)",
    );
    assertEquals(up.filters, [
      "1: protocol ip prio 1 u32 match ip src 10.250.0.11/32 flowid 1:10",
    ]);
    h.log = [];
    const again = await netUp(h, spec);
    assertEquals(again.changed.map((c) => c.cmd), ["nft"]);
    assert(!h.mutations().some((l) => l.startsWith("tc ")));
    assertEquals(await netCheck(h, spec), []);
  } finally {
    await done();
  }
});

Deno.test("qos: a changed profile reloads the whole tree; a lost tree (qdisc gone) is loaded again; no profiles take it away", async () => {
  const { spec, done } = await setup(QOS);
  try {
    const h = new FakeHost();
    await netUp(h, spec);
    const changed: QosSpec = { ...QOS, down: [QOS.down[0]], up: [] };
    const next = { ...spec, qos: changed };
    const check = await netCheck(h, next);
    assert(check.some((c) => c.what.includes("mark ovq-lab loaded")));
    await netUp(h, next);
    const br = tcOf(h, "ov-lab")!;
    assertEquals(br.classes, ["1:10 rate 10mbit ceil 10mbit"]);
    assertEquals(br.ingress, false, "no up: no ingress");
    assertEquals(tcOf(h, "ovq-lab")!.root, undefined);
    assertEquals(h.links.get("ovq-lab")!.alias, qosAlias(changed));

    // Someone took the bridge's root away: apply puts it back.
    await h.run("tc", ["qdisc", "del", "dev", "ov-lab", "root"]);
    assert((await netCheck(h, next)).length > 0);
    await netUp(h, next);
    assertEquals(tcOf(h, "ov-lab")!.root, "htb 1:");

    const none = { ...spec, qos: undefined };
    const r = await netUp(h, none);
    assertEquals(
      r.changed.filter((c) => c.qos).map((c) => c.cmd + " " + c.args.join(" ")),
      ["tc qdisc del dev ov-lab root", "ip link del dev ovq-lab"],
    );
    assert(!h.links.has("ovq-lab"));
    assertEquals(tcOf(h, "ov-lab")!.root, undefined);
    assertEquals(await netCheck(h, none), []);
  } finally {
    await done();
  }
});

Deno.test("qos: a link named like the IFB that isn't one is refused, and never deleted", async () => {
  const { spec, done } = await setup(QOS);
  try {
    const h = new FakeHost();
    await netUp(h, { ...spec, qos: undefined });
    await h.run("ip", ["link", "add", "ovq-lab", "type", "bridge"]);
    await assertRejects(() => netUp(h, spec), Error, "isn't an IFB device");
    await netUp(h, { ...spec, qos: undefined });
    assert(h.links.has("ovq-lab"));
  } finally {
    await done();
  }
});

Deno.test("qos: a kernel without netem fails with a hint", async () => {
  const { spec, done } = await setup(QOS);
  try {
    const h = new FakeHost();
    h.failOnce(/netem/, "Error: Specified qdisc kind is unknown.");
    await assertRejects(() => netUp(h, spec), Error, "linux-modules-extra");
    // The alias is set last: the next apply loads the tree again.
    assert(h.links.get("ovq-lab")!.alias !== qosAlias(QOS));
    await netUp(h, spec);
    assertEquals(h.links.get("ovq-lab")!.alias, qosAlias(QOS));
  } finally {
    await done();
  }
});

Deno.test("qos: the boot script loads the tree after the links, its removals never stop it; down removes the IFB", async () => {
  const { spec, done } = await setup(QOS);
  try {
    const lines = renderBootScript(spec).split("\n");
    const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
    assert(at("type ifb") > at("dev ovw-lab up"));
    assertMatch(
      lines[at("qdisc del dev ov-lab root")],
      /2>\/dev\/null \|\| true$/,
    );
    assertMatch(lines[at(" alias ")], /overlay-qos /);
    assert(at(" alias ") === lines.length - 2, "the alias last");

    const h = new FakeHost();
    await netUp(h, spec);
    assertEquals(await netDown(h, spec), [
      "table inet overlay_lab",
      "ovw-lab",
      "ovq-lab",
      "ov-lab",
    ]);
    assertEquals(await netDown(h, { ...spec, qos: undefined }), []);
  } finally {
    await done();
  }
});

Deno.test("qos: network.json's qos is checked", () => {
  for (
    const bad of [
      { ...QOS, ifb: "a-name-far-too-long" },
      { ...QOS, down: [{ ip: "10.250.0.11; reboot" }] },
      { ...QOS, down: [{ ip: "10.250.0.11", rate: "1mbit; reboot" }] },
      { ...QOS, up: [{ ip: "10.250.0.11", delay: "$(id)" }] },
    ]
  ) {
    assertThrows(() =>
      parseNetSpec(JSON.stringify({
        version: 1,
        name: "lab",
        bridge: "ov-lab",
        wg: "ovw-lab",
        mac: "02:5a:00:00:00:01",
        gateway: "10.250.0.1",
        subnet: "10.250.0.0/16",
        mtu: 1380,
        local: [],
        fwFile: "/x/fw.nft",
        fwTable: "overlay_lab",
        keyFile: "/x/lab.key",
        listenPort: 51820,
        peers: [],
        qos: bad,
      }))
    );
  }
});

// deno-lint-ignore no-explicit-any
type Any = any;

function netCtx(store: Map<string, Record<string, unknown>>) {
  return {
    globalArgs: {
      name: "lab",
      domain: "lab.internal",
      subnet: "10.250.0.0/16",
      port: 51820,
      mtu: 1420,
      internet: true,
      nameservers: [],
      dns: true,
      reserved: [],
    },
    definition: { name: "overlay-lab" },
    logger: { info() {} },
    writeResource: (
      _spec: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      store.set(name, data);
      return Promise.resolve({ name });
    },
    readResource: (name: string) => Promise.resolve(store.get(name) ?? null),
    deleteResource: (name: string) => Promise.resolve(void store.delete(name)),
    readModelData: (_m: string, spec?: string) =>
      Promise.resolve(
        [...store].filter(([k]) =>
          spec === "ownedQos"
            ? k.startsWith("qos-")
            : spec === "lease"
            ? k.startsWith("lease-")
            : spec === "ownedRules"
            ? k.startsWith("owned-")
            : k === spec
        ).map(([name, attributes]) => ({ name, attributes })),
      ),
    queryData: () => Promise.resolve([]),
  } as Any;
}

Deno.test("qos: setQos keeps the network's own profiles and each owner's apart; empty removes an owner's set; bad profiles are refused", async () => {
  const store = new Map<string, Record<string, unknown>>();
  const set = (args: Any) =>
    network.methods.setQos.execute(
      { owner: "", ...args },
      netCtx(store),
    );
  await set({ profiles: [{ match: "web", down: { rate: "10mbit" } }] });
  await set({
    owner: "sim",
    profiles: [{ match: "vm:db1", up: { loss: "5%" } }],
  });
  assertEquals((store.get("qos") as Any).profiles, [
    { match: "web", down: { rate: "10mbit" } },
  ]);
  assertEquals((store.get("qos-sim") as Any).owner, "sim");
  await assertRejects(
    () => set({ profiles: [{ match: "web", up: { jitter: "1ms" } }] }),
    Error,
    "jitter needs a delay",
  );
  assertEquals((store.get("qos") as Any).profiles.length, 1, "unchanged");
  await set({ owner: "sim", profiles: [] });
  assert(!store.has("qos-sim"));
  assert(store.has("qos"));
});

Deno.test("qos: rename moves vm:<name> in the network's profiles and owners' sets", async () => {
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
    profiles: [
      { match: "vm:db1", down: { rate: "1mbit" } },
      { match: "web", up: { rate: "1mbit" } },
    ],
    updatedAt: "x",
  });
  store.set("qos-sim", {
    owner: "sim",
    profiles: [{ match: "vm:db1", up: { loss: "1%" } }],
    updatedAt: "x",
  });
  await network.methods.rename.execute(
    { name: "db1", to: "db2" },
    netCtx(store),
  );
  assertEquals(
    (store.get("qos") as Any).profiles.map((p: Profile) => p.match),
    ["vm:db2", "web"],
  );
  assertEquals((store.get("qos-sim") as Any).profiles[0].match, "vm:db2");
});
