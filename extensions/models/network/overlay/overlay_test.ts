import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  bridgeOf,
  checkSubnet,
  dnsUnitOf,
  gatewayMac,
  ifaceId,
  leaseMac,
  MAC_SEED,
  type NetConfig,
  NetName,
  OLD_IFACES,
  oldIfacesOf,
  renderDnsmasq,
  renderDnsUnit,
  renderFirewall,
  renderHosts,
  renderNetJson,
  RETIRED,
  tableOf,
  unitOf,
  wgOf,
} from "./_lib/net.ts";
import { checkRules, compileRules, parsePorts } from "./_lib/rules.ts";
import {
  parseWgDump,
  portTakenBy,
  requireFreePort,
  withPort,
} from "./member.ts";
import { behavior as network } from "./network.ts";
import { behavior as member } from "./member.ts";

const NET: NetConfig = {
  name: "lab",
  domain: "lab.internal",
  subnet: "10.250.0.0/16",
  port: 51820,
  mtu: 1420,
  internet: true,
  nameservers: ["1.1.1.1"],
  dns: true,
};

Deno.test("types and upgrade chains", () => {
  assertEquals(network.type, "@ehazlett/network/overlay");
  assertEquals(member.type, "@ehazlett/network/overlay/member");
  for (const b of [network, member]) {
    assertEquals(b.upgrades.at(-1)?.toVersion, b.version);
  }
});

Deno.test("subnets", () => {
  assertEquals(checkSubnet("10.250.0.0/16").prefix, 16);
  assertThrows(() => checkSubnet("10.250.0.0/30"));
  assertThrows(() => checkSubnet("10.250.0.5/16"), Error, "network address");
});

Deno.test("firewall denies traffic to attachments by default; internet toggles NAT", () => {
  const on = renderFirewall(NET);
  assert(
    on.includes(
      'oifname "ov-lab" ip daddr 10.250.0.0/16 ct state established,related accept',
    ),
  );
  assert(on.includes('counter drop comment "default deny"'));
  assert(
    on.includes("ip saddr 10.250.0.0/16 ip daddr != 10.250.0.0/16 masquerade"),
  );
  assert(
    on.includes("delete table inet overlay_lab"),
    "replaced atomically",
  );
  const off = renderFirewall({ ...NET, internet: false });
  assert(
    !off.includes("masquerade") &&
      off.includes('counter drop comment "internet off"'),
  );
});

Deno.test("wg dump handshake ages", () => {
  const now = 1_000_000_000_000;
  const dump =
    "priv\tpub\t51820\toff\nPB\t(none)\t10.89.1.3:51820\t10.250.0.20/32\t999999990\t1\t2\t25\nPC\t(none)\t(none)\t(none)\t0\t0\t0\t25\n";
  const a = parseWgDump(dump, now);
  assertEquals(a.get("PB"), 10);
  assertEquals(a.get("PC"), null);
});

Deno.test("DNS answers <name>.<domain> and <name> on the gateway only; the domain is configurable", () => {
  const h = renderHosts(NET, [{ name: "web1", ip: "10.250.0.11" }, {
    name: "db1",
    ip: "10.250.0.20",
  }]);
  assert(h.includes("10.250.0.1 gateway.lab.internal"));
  assert(
    h.includes(
      "10.250.0.20 db1.lab.internal db1\n10.250.0.11 web1.lab.internal web1",
    ),
    "sorted, FQDN and short name",
  );
  const c = renderDnsmasq(
    NET,
    "/etc/overlay/dns/lab",
    "/run/systemd/resolve/resolv.conf",
  );
  for (
    const want of [
      "interface=ov-lab",
      "bind-interfaces",
      "listen-address=10.250.0.1",
      "no-dhcp-interface=ov-lab",
      "local=/lab.internal/",
      "addn-hosts=/etc/overlay/dns/lab/hosts",
      "no-hosts",
    ]
  ) {
    assert(c.includes(want), want);
  }
  assert(!/dhcp-range/.test(c), "DNS only");
  const other = renderDnsmasq(
    { ...NET, domain: "corp.example" },
    "/d",
    "/etc/resolv.conf",
  );
  assert(
    other.includes("local=/corp.example/") &&
      other.includes("domain=corp.example"),
  );
  const u = renderDnsUnit("lab", "/d");
  assert(
    u.includes("Requires=overlay-lab.service") &&
      u.includes("ExecReload=/bin/kill -HUP $MAINPID"),
  );
});

Deno.test("rules: parse and check", () => {
  assertEquals(parsePorts("tcp 80, 443"), {
    kind: "l4",
    proto: "tcp",
    ports: ["80", "443"],
  });
  assertEquals(parsePorts("UDP 53"), {
    kind: "l4",
    proto: "udp",
    ports: ["53"],
  });
  assertEquals(parsePorts("all"), { kind: "all" });
  assertThrows(() => parsePorts("tcp 70000"));
  assertThrows(() => parsePorts("tcp 90-80"));
  assertThrows(() => parsePorts("sctp 1"));
  assertEquals(
    checkRules([{ from: " Web ", to: "tag:db", ports: "TCP  5432" }])[0],
    { from: "web", to: "tag:db", ports: "tcp 5432" },
  );
  assertThrows(
    () =>
      checkRules([{ from: "any", to: "web", ports: "tcp 80" }, {
        from: "Bad Tag",
        to: "web",
        ports: "all",
      }]),
    Error,
    "rule 2",
  );
});

Deno.test("rules: compile to tag sets and accept lines ahead of the drop", () => {
  const leases = [
    { name: "web1", ip: "10.250.0.11", tags: ["web"] },
    { name: "web2", ip: "10.250.0.12", tags: ["web", "cluster"] },
    { name: "db1", ip: "10.250.0.20", tags: ["db", "cluster"] },
  ];
  const c = compileRules(
    [
      { from: "web", to: "db", ports: "tcp 5432" },
      { from: "cluster", to: "cluster", ports: "all" },
      { from: "any", to: "vm:web1", ports: "icmp" },
      { from: "web", to: "vm:gone", ports: "all" },
      { from: "empty-tag", to: "web", ports: "udp 53" },
    ],
    leases,
    "10.250.0.0/16",
  );
  assertEquals(
    c.rules[0],
    'ip saddr @tag_web ip daddr @tag_db tcp dport { 5432 } accept comment "web -> db : tcp 5432"',
  );
  assert(
    c.rules[1].startsWith("ip saddr @tag_cluster ip daddr @tag_cluster accept"),
  );
  assert(
    c.rules[2].startsWith(
      "ip saddr 10.250.0.0/16 ip daddr 10.250.0.11 meta l4proto icmp accept",
    ),
  );
  assert(c.rules[3].startsWith("# skipped (no such attachment)"));
  const set = (n: string) =>
    c.sets.find((x) => x.startsWith(`set ${n} `)) ?? "";
  assert(set("tag_web").includes("elements = { 10.250.0.11, 10.250.0.12 }"));
  assert(
    set("tag_cluster").includes("elements = { 10.250.0.12, 10.250.0.20 }"),
  );
  assert(
    set("tag_empty_tag") !== "" && !set("tag_empty_tag").includes("elements"),
    "a tag nothing has is an empty set",
  );
  const fw = renderFirewall(NET, c.rules, c.sets);
  assert(fw.indexOf("set tag_web") < fw.indexOf("chain forward"));
  assert(
    fw.indexOf("tcp dport { 5432 } accept") <
      fw.indexOf('counter drop comment "default deny"'),
  );
});

Deno.test("join refuses a WireGuard port another network on the host listens on", async () => {
  const dir = await Deno.makeTempDir();
  try {
    assertEquals(await portTakenBy(`${dir}/missing`, "edge", 51820, []), null);
    await Deno.mkdir(`${dir}/lab`);
    await Deno.writeTextFile(
      `${dir}/lab/network.json`,
      renderNetJson(NET, `${dir}/lab`, "02:00:00:00:00:01", [], null, []),
    );
    assertEquals(await portTakenBy(dir, "edge", 51820, []), "lab");
    assertEquals(await portTakenBy(dir, "edge", 51821, []), null);
    assertEquals(
      await portTakenBy(dir, "lab", 51820, []),
      null,
      "its own config isn't a clash",
    );
    // A network an apply before nox-host left: its wg.conf.
    await Deno.mkdir(`${dir}/old`);
    await Deno.writeTextFile(`${dir}/old/wg.conf`, "ListenPort = 51825\n\n");
    assertEquals(await portTakenBy(dir, "edge", 51825, []), "old");
    // A network still under an old state dir counts too.
    assertEquals(
      await portTakenBy(`${dir}/missing`, "edge", 51820, [dir]),
      "lab",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("network delete refuses while anything is attached or joined, then forgets config and rules", async () => {
  const deleted: string[] = [];
  const ctx = (leases: unknown[], members: unknown[]) => ({
    globalArgs: { name: "edge" },
    definition: { name: "overlay-edge" },
    logger: { info() {} },
    readModelData: () =>
      Promise.resolve(
        leases.map((attributes) => ({ name: "lease-x", attributes })),
      ),
    queryData: () => Promise.resolve(members),
    deleteResource: (n: string) => Promise.resolve(void deleted.push(n)),
  });
  // deno-lint-ignore no-explicit-any
  const del = (c: any) => network.methods.delete.execute({}, c);
  await assertRejects(
    () => del(ctx([{ name: "web1", ip: "10.251.0.2" }], [])),
    Error,
    "web1 still attached",
  );
  await assertRejects(
    () => del(ctx([], [{ attributes: { worker: "hv-dev2" } }])),
    Error,
    "hv-dev2 still joined",
  );
  assertEquals(deleted, []);
  await del(ctx([], []));
  assertEquals(deleted, ["qos", "rules", "network"]);
});

Deno.test("rename moves an attachment's lease and the rules that name it; edges aren't renamed", async () => {
  const store = new Map<string, Record<string, unknown>>([
    ["lease-web", {
      name: "web",
      ip: "10.251.0.2",
      mac: "02:00:00:00:00:07",
      kind: "attachment",
    }],
    ["lease-edge-hv1", {
      name: "edge-hv1",
      ip: "10.251.0.3",
      mac: "02:00:00:00:00:08",
      kind: "edge",
    }],
    ["rules", {
      rules: [{ from: "edge", to: "vm:web", ports: "tcp 80" }, {
        from: "vm:web",
        to: "db",
        ports: "tcp 5432",
      }, { from: "a", to: "vm:webby", ports: "all" }],
      updatedAt: "",
    }],
  ]);
  const ctx = {
    globalArgs: {
      name: "apps",
      subnet: "10.251.0.0/24",
      port: 51820,
      mtu: 1420,
      reserved: [],
      nameservers: [],
      dns: true,
      internet: true,
      domain: "apps.internal",
    },
    definition: { name: "overlay-apps" },
    logger: { info() {} },
    readResource: (n: string) => Promise.resolve(store.get(n) ?? null),
    writeResource: (_s: string, n: string, d: Record<string, unknown>) =>
      Promise.resolve(void store.set(n, d)).then(() => ({ name: n })),
    deleteResource: (n: string) => Promise.resolve(void store.delete(n)),
    readModelData: () =>
      Promise.resolve(
        [...store].filter(([k]) => k.startsWith("lease-")).map((
          [name, attributes],
        ) => ({ name, attributes })),
      ),
    queryData: () => Promise.resolve([]),
  };
  // deno-lint-ignore no-explicit-any
  const rename = (a: any) => network.methods.rename.execute(a, ctx as any);
  await rename({ name: "web", to: "shop" });
  assertEquals(store.has("lease-web"), false);
  assertEquals(store.get("lease-shop"), {
    name: "shop",
    ip: "10.251.0.2",
    mac: "02:00:00:00:00:07",
    kind: "attachment",
  });
  assertEquals(
    (store.get("rules") as { rules: { from: string; to: string }[] }).rules.map(
      (r) => `${r.from}>${r.to}`,
    ),
    ["edge>vm:shop", "vm:shop>db", "a>vm:webby"],
  );
  await rename({ name: "web", to: "shop" });
  await assertRejects(
    () => rename({ name: "edge-hv1", to: "x" }),
    Error,
    "edge lease",
  );
});

Deno.test("a port any other listener holds is refused; our own interface up on it isn't", async () => {
  const fake = (link: string, ours: string, ss: string) => ({
    run: (cmd: string, _args: string[]) => {
      const out = cmd === "ip"
        ? link
        : cmd === "wg"
        ? ours
        : cmd === "ss"
        ? ss
        : "";
      return Promise.resolve({
        code: cmd === "ip" && !link ? 1 : 0,
        stdout: out,
        stderr: "",
      });
    },
  });
  const g = { stateDir: "/nonexistent", network: "apps", worker: "hv1" };
  const busy = "UNCONN 0 0 0.0.0.0:51820 0.0.0.0:*\n";
  // deno-lint-ignore no-explicit-any
  const check = (r: any) => requireFreePort(r, g, 51820, []);
  await assertRejects(
    () => check(fake("", "", busy)),
    Error,
    "UDP port 51820 is already in use on hv1 (by another WireGuard tunnel",
  );
  await assertRejects(
    () =>
      check(
        fake(
          "9: ovw-apps: <POINTOPOINT,NOARP> mtu 1420 state DOWN",
          "51820",
          busy,
        ),
      ),
    Error,
    "already in use",
  );
  await check(
    fake(
      "9: ovw-apps: <POINTOPOINT,NOARP,UP,LOWER_UP> mtu 1420",
      "51820",
      busy,
    ),
  );
  await check(fake("", "", ""));
  await assertRejects(
    () =>
      check(
        fake(
          "",
          "",
          'UNCONN 0 0 0.0.0.0:51820 0.0.0.0:* users:(("tailscaled",pid=9,fd=3))',
        ),
      ),
    Error,
    "(by tailscaled). Pick another port for apps.",
  );
});

Deno.test("endpoints take the network's port (a changed port applies in one pass)", () => {
  assertEquals(withPort("10.89.1.3:51820", 51831), "10.89.1.3:51831");
  assertEquals(withPort("10.89.1.3", 51831), "10.89.1.3:51831");
});

Deno.test("edge: a source only, compiled to the edge addresses; vm: never matches an edge lease", () => {
  assertThrows(
    () => checkRules([{ from: "web", to: "edge", ports: "all" }]),
    Error,
    "source only",
  );
  const leases = [
    { name: "web1", ip: "10.250.0.2", tags: ["web"] },
    { name: "edge-starlight", ip: "10.250.0.3", tags: [], kind: "edge" },
    { name: "edge-other", ip: "10.250.0.9", tags: [], kind: "edge" },
  ];
  const c = compileRules(
    checkRules([{ from: "edge", to: "vm:web1", ports: "tcp 80" }, {
      from: "web",
      to: "vm:edge-starlight",
      ports: "all",
    }]),
    leases,
    NET.subnet,
  );
  assertEquals(
    c.rules[0],
    `ip saddr @edge_addrs ip daddr 10.250.0.2 tcp dport { 80 } accept comment "edge -> vm:web1 : tcp 80"`,
  );
  assert(c.rules[1].startsWith("# skipped"));
  assert(
    c.sets.some((x) =>
      x.includes("set edge_addrs") && x.includes("10.250.0.3, 10.250.0.9")
    ),
  );
});

Deno.test("network names: DNS labels; interfaces named by the name when short, else a hash", () => {
  for (
    const ok of [
      "apps",
      "lab",
      "prism-workers",
      "a",
      "web-01-eu-west",
      "x".padEnd(63, "y"),
    ]
  ) NetName.parse(ok);
  for (
    const bad of [
      "Apps",
      "1lab",
      "prism-",
      "-x",
      "a_b",
      "a.b",
      "x".padEnd(64, "y"),
      "",
    ]
  ) assertThrows(() => NetName.parse(bad));
  // Every network from before keeps its id and table; its links are ov-/ovw- now, rz-/rzw- before.
  assertEquals([bridgeOf("apps"), wgOf("apps"), tableOf("apps")], [
    "ov-apps",
    "ovw-apps",
    "overlay_apps",
  ]);
  assertEquals(oldIfacesOf("apps"), { bridge: "rz-apps", wg: "rzw-apps" });
  assertEquals(
    [OLD_IFACES.bridge("prism-workers"), bridgeOf("prism-workers")],
    [`rz-${ifaceId("prism-workers")}`, `ov-${ifaceId("prism-workers")}`],
  );
  assertEquals(ifaceId("abcdefghijk"), "abcdefghijk");
  // Longer or dashed names: x- and a stable hash, within Linux's 15 characters, never equal to a short name.
  const id = ifaceId("prism-workers");
  assertMatch(id, /^x-[0-9a-z]{7}$/);
  assertEquals(ifaceId("prism-workers"), id);
  assertEquals(ifaceId("abcdefghijkl").length, 9);
  for (const n of ["prism-workers", "abcdefghijkl", "x".padEnd(63, "y")]) {
    assert(wgOf(n).length <= 15 && bridgeOf(n).length <= 15, wgOf(n));
    assertMatch(tableOf(n), /^overlay_x_[0-9a-z]{7}$/);
  }
  assert(ifaceId("prism-workers") !== ifaceId("prism-worker"));
  // network-relink (nox) names a lease's VM bridges from its bridge: "rz-"/"ov-" + bridge.substring(3).
  for (const n of ["apps", "prism-workers", "x".padEnd(63, "y")]) {
    assertEquals(
      [bridgeOf(n).slice(3), OLD_IFACES.bridge(n).slice(3)],
      [ifaceId(n), ifaceId(n)],
      n,
    );
  }
});

Deno.test("network.json describes the network; the unit runs boot.sh beside it", async () => {
  const { renderUnit, gatewayMac } = await import("./_lib/net.ts");
  const cfg = {
    name: "prism-workers",
    domain: "prism.internal",
    subnet: "10.251.0.0/20",
    port: 51830,
    mtu: 1420,
    internet: true,
    nameservers: [],
    dns: true,
  };
  const mac = await gatewayMac(cfg.name);
  const peers = [{
    worker: "hv2",
    publicKey: "k2",
    endpoint: "10.0.0.2:51830",
    ips: ["10.251.0.9", "10.251.0.3"],
  }];
  const j = JSON.parse(
    renderNetJson(
      cfg,
      "/var/lib/overlay/prism-workers",
      mac,
      ["10.251.0.5", "10.251.0.2"],
      "10.251.0.7",
      peers,
    ),
  );
  assertEquals(j, {
    version: 1,
    name: "prism-workers",
    bridge: "ov-x-8x0pr6c",
    wg: "ovw-x-8x0pr6c",
    mac,
    gateway: "10.251.0.1",
    subnet: "10.251.0.0/20",
    mtu: 1420,
    edge: "10.251.0.7",
    local: ["10.251.0.2", "10.251.0.5"],
    fwFile: "/var/lib/overlay/prism-workers/fw.nft",
    fwTable: "overlay_x_8x0pr6c",
    keyFile: "/etc/wireguard/overlay/prism-workers.key",
    listenPort: 51830,
    peers: [{
      name: "hv2",
      publicKey: "k2",
      endpoint: "10.0.0.2:51830",
      allowedIps: ["10.251.0.3/32", "10.251.0.9/32"],
      keepalive: 25,
    }],
  });
  const unit = renderUnit(cfg.name, "/d");
  assert(unit.includes("ExecStart=/bin/sh /d/boot.sh"));
  assert(
    !unit.includes("ExecStop") && !unit.includes("nox-host"),
    "no stop action; no nox components",
  );
});

Deno.test("network create: a resize keeps the gateway and every lease", async () => {
  const { checkResize } = await import("./network.ts");
  const g = {
    name: "apps",
    domain: "apps.internal",
    subnet: "10.250.0.0/20",
    port: 51821,
    mtu: 1420,
    internet: true,
    nameservers: [],
    reserved: [],
    dns: true,
  };
  const leases = [{ name: "web1", ip: "10.250.0.2" }, {
    name: "web2",
    ip: "10.250.0.8",
  }];
  const ctx = (subnet: string | null, ls = leases) =>
    ({
      globalArgs: g,
      definition: { name: "overlay-apps" },
      logger: { info: () => {} },
      readResource: (n: string) =>
        Promise.resolve(
          n === "network" && subnet ? { subnet, gateway: "10.250.0.1" } : null,
        ),
      readModelData: () =>
        Promise.resolve(
          ls.map((l) => ({ name: `lease-${l.name}`, attributes: l })),
        ),
    }) as unknown as Parameters<typeof checkResize>[0];
  await checkResize(ctx(null)); // a new network
  await checkResize(ctx("10.250.0.0/20")); // unchanged
  await checkResize(ctx("10.250.0.0/16")); // shrinks: everything fits
  await assertRejects(
    () =>
      checkResize(
        ctx("10.250.0.0/16", [...leases, { name: "far", ip: "10.250.200.9" }]),
      ),
    Error,
    "far (10.250.200.9) is outside 10.250.0.0/20",
  );
  await assertRejects(
    () =>
      checkResize(
        {
          ...ctx("10.250.0.0/16"),
          globalArgs: { ...g, subnet: "10.250.16.0/20" },
        } as unknown as Parameters<typeof checkResize>[0],
      ),
    Error,
    "would move apps's gateway",
  );
});

Deno.test("member sync writes only when up, dns or a peer's freshness changed, or after the heartbeat", async () => {
  const { syncWorthWriting, withFresh } = await import("./member.ts");
  const now = Date.parse("2026-11-08T18:00:00Z");
  const base = {
    network: "lab",
    worker: "h1",
    hostname: "h1",
    publicKey: "k",
    endpoint: "10.0.0.1:51820",
    vms: [],
    edgeAddress: null,
    up: true,
    dns: true,
    appliedAt: "",
    checkedAt: "2026-11-08T17:59:00Z",
    peers: [
      withFresh({
        worker: "h2",
        endpoint: "10.0.0.2:51820",
        vms: 1,
        handshakeAgeSeconds: 40,
      }),
    ],
  };
  assertEquals(base.peers[0].fresh, true);
  const later = {
    ...base,
    checkedAt: "2026-11-08T18:00:00Z",
    peers: [withFresh({ ...base.peers[0], handshakeAgeSeconds: 100 })],
  };
  assertEquals(
    syncWorthWriting(base as never, later as never, now),
    false,
    "only the age moved",
  );
  const stale = {
    ...later,
    peers: [withFresh({ ...base.peers[0], handshakeAgeSeconds: 400 })],
  };
  assertEquals(
    syncWorthWriting(base as never, stale as never, now),
    true,
    "the peer went stale",
  );
  assertEquals(
    syncWorthWriting(base as never, { ...later, dns: false } as never, now),
    true,
  );
  assertEquals(
    syncWorthWriting(
      { ...base, checkedAt: "2026-11-08T17:45:00Z" } as never,
      later as never,
      now,
    ),
    true,
    "heartbeat",
  );
  assertEquals(withFresh({ handshakeAgeSeconds: null }).fresh, false);
});

Deno.test("member forget drops only the record, refuses while something runs there, and never touches the host", async () => {
  const deleted: string[] = [];
  const ctx = (me: unknown, leases: unknown[]) => ({
    globalArgs: { network: "lab", worker: "gone-1" },
    definition: { name: "overlay-lab-gone-1" },
    logger: { info() {}, warning() {} },
    readResource: () => Promise.resolve(me),
    readModelData: () =>
      Promise.resolve(
        leases.map((attributes) => ({ name: "lease-x", attributes })),
      ),
    deleteResource: (n: string) => Promise.resolve(void deleted.push(n)),
    // A runner that fails: forget must not run anything.
    _runner: { run: () => Promise.reject(new Error("ran a command")) },
  });
  // deno-lint-ignore no-explicit-any
  const forget = (c: any) => member.methods.forget.execute({}, c);
  await assertRejects(
    () => forget(ctx(null, [])),
    Error,
    "isn't a member of lab",
  );
  const me = { worker: "gone-1", hostname: "somewhere-else" };
  await assertRejects(
    () =>
      forget(
        ctx(me, [{
          name: "web1",
          ip: "10.251.0.2",
          host: "gone-1",
          kind: "attachment",
        }]),
      ),
    Error,
    "web1 still run",
  );
  assertEquals(deleted, []);
  // Its edge lease and another host's VM don't stop it (network-forget releases the edge lease).
  await forget(
    ctx(me, [{
      name: "edge-gone-1",
      ip: "10.251.0.3",
      host: "gone-1",
      kind: "edge",
    }, { name: "web2", ip: "10.251.0.4", host: "hv-2", kind: "attachment" }]),
  );
  assertEquals(deleted, ["member"]);
});

Deno.test("host names: overlay ones now; the old sets are the ones hosts had (apply retires them, leave removes them)", () => {
  assertEquals(
    [tableOf("apps"), unitOf("apps"), dnsUnitOf("apps")],
    ["overlay_apps", "overlay-apps.service", "overlay-apps-dns.service"],
  );
  assertEquals(
    RETIRED.map((r) => [
      r.label,
      r.table("apps"),
      r.unit("apps"),
      r.dnsUnit("apps"),
      r.stateDir,
      r.keyPath("apps"),
      r.dnsDir("apps"),
    ]),
    [
      [
        "nox-overlay",
        "nox_overlay_apps",
        "nox-overlay-apps.service",
        "nox-overlay-apps-dns.service",
        "/var/lib/nox-overlay",
        "/etc/nox/overlay/wg/apps.key",
        "/etc/nox/overlay/dns/apps",
      ],
      [
        "rhizome",
        "rhizome_apps",
        "rhizome-apps.service",
        "rhizome-apps-dns.service",
        "/var/lib/rhizome",
        "/etc/rhizome/wg/apps.key",
        "/etc/rhizome/dns/apps",
      ],
    ],
  );
  assertMatch(RETIRED[0].table("prism-workers"), /^nox_overlay_x_[0-9a-z]{7}$/);
  assertMatch(RETIRED[1].table("prism-workers"), /^rhizome_x_[0-9a-z]{7}$/);
  // nox's own directory is never one the overlay removes.
  for (const r of RETIRED) assert(!r.roots.includes("/etc/nox"), r.label);
});

Deno.test("MACs never change: the seed and the values it gives are pinned", async () => {
  assertEquals(MAC_SEED, "rhizome");
  assertEquals(await gatewayMac("lab"), "02:7d:31:de:8d:6b");
  assertEquals(await leaseMac("lab", "vm1"), "02:f7:96:1e:42:8e");
});

// ---- member methods on a host with no nox components (a fake host; see _lib/fakehost_testing.ts) ----

import { FakeHost, fakeKey, fakePub } from "./_lib/fakehost_testing.ts";

/** A member's ctx against a fake host under a temp root: the network's data, this member's record, the other members'. */
function memberCtx(
  root: string,
  h: FakeHost,
  data: {
    cfg: NetConfig;
    leases: unknown[];
    others: unknown[];
    rules?: unknown[];
    owned?: unknown[];
    qos?: unknown[];
    ownedQos?: unknown[];
  },
  stateDir = `${root}/var/lib/overlay`,
) {
  const store = new Map<string, Record<string, unknown>>();
  const logs: string[] = [];
  const ctx = {
    globalArgs: {
      network: data.cfg.name,
      worker: "hv1",
      stateDir,
    },
    definition: { name: `overlay-${data.cfg.name}-hv1` },
    logger: {
      info: (m: string, p: Record<string, unknown> = {}) =>
        void logs.push(m.replace(/\{(\w+)\}/g, (_, k) => String(p[k]))),
      warning: (m: string, p: Record<string, unknown> = {}) =>
        void logs.push(m.replace(/\{(\w+)\}/g, (_, k) => String(p[k]))),
    },
    writeResource: (_spec: string, name: string, d: Record<string, unknown>) =>
      Promise.resolve(void store.set(name, structuredClone(d))).then(() => ({
        name,
      })),
    readResource: (name: string) => Promise.resolve(store.get(name) ?? null),
    deleteResource: (name: string) => Promise.resolve(void store.delete(name)),
    readModelData: (_m: string, spec?: string) =>
      Promise.resolve(
        spec === "network"
          ? [{ name: "network", attributes: data.cfg }]
          : spec === "lease"
          ? data.leases.map((attributes) => ({ name: "lease", attributes }))
          : spec === "rules" && data.rules
          ? [{ name: "rules", attributes: { rules: data.rules } }]
          : spec === "ownedRules"
          ? (data.owned ?? []).map((attributes) => ({
            name: "owned",
            attributes,
          }))
          : spec === "qos" && data.qos
          ? [{ name: "qos", attributes: { profiles: data.qos } }]
          : spec === "ownedQos"
          ? (data.ownedQos ?? []).map((attributes) => ({
            name: "qos-owned",
            attributes,
          }))
          : [],
      ),
    queryData: () =>
      Promise.resolve(
        [...data.others, ...(store.has("member") ? [store.get("member")] : [])]
          .map((attributes) => ({ attributes })),
      ),
    _runner: h,
    _root: root,
    _asRoot: true,
  };
  return { ctx, store, logs };
}

const LAB: NetConfig = { ...NET, mtu: 1380, dns: false };
const OTHER = {
  network: "lab",
  worker: "hv2",
  hostname: "hv2",
  publicKey: fakeKey("peer-2"),
  endpoint: "192.168.1.20:51820",
  vms: [],
  peers: [],
  up: true,
  dns: false,
  appliedAt: "",
};
const LEASES = [
  {
    name: "web1",
    ip: "10.250.0.11",
    host: "hv1",
    kind: "attachment",
    tags: [],
  },
  { name: "db1", ip: "10.250.0.20", host: "hv2", kind: "attachment", tags: [] },
];
// deno-lint-ignore no-explicit-any
type AnyCtx = any;
const run = (m: string, ctx: AnyCtx, args: Record<string, unknown> = {}) =>
  (member.methods as Record<string, AnyCtx>)[m].execute(args, ctx);

Deno.test("member join, apply, check, sync and leave work on a host with no /opt/nox (and never run nox-host)", async () => {
  const root = await Deno.makeTempDir();
  try {
    const h = new FakeHost();
    const { ctx, store, logs } = memberCtx(root, h, {
      cfg: LAB,
      leases: LEASES,
      others: [OTHER],
    });
    await run("join", ctx, { address: "192.168.1.10" });
    const me = store.get("member") as Record<string, unknown>;
    assertEquals([me.appliedBy, me.endpoint, me.up, me.vms], [
      "overlay",
      "192.168.1.10:51820",
      true,
      ["10.250.0.11"],
    ]);
    const key = await Deno.readTextFile(
      `${root}/etc/wireguard/overlay/lab.key`,
    );
    assertEquals(me.publicKey, fakePub(key));
    assert(
      !(await exists(`${root}/etc/nox`)),
      "a fresh host gets nothing under /etc/nox",
    );
    // The host has the network.
    assertEquals([h.links.get("ov-lab")?.up, h.links.get("ovw-lab")?.mtu], [
      true,
      1380,
    ]);
    assertEquals([...h.wg.get("ovw-lab")!.peers.keys()], [OTHER.publicKey]);
    assert(
      h.routes.some((r) =>
        r.dst === "10.250.0.11/32" && r.dev === "ov-lab" && r.proto === "static"
      ),
    );
    // The boot unit runs the script apply wrote, which brings the same network up.
    const dir = `${root}/var/lib/overlay/lab`;
    assert(
      (await Deno.readTextFile(
        `${root}/etc/systemd/system/overlay-lab.service`,
      )).includes(`ExecStart=/bin/sh ${dir}/boot.sh`),
    );
    const boot = await Deno.readTextFile(`${dir}/boot.sh`);
    assert(
      boot.includes("ip link add ov-lab type bridge") &&
        boot.includes(
          "wg set ovw-lab listen-port 51820 private-key /etc/wireguard/overlay/lab.key",
        ),
    );
    assertEquals(
      (await new Deno.Command("sh", { args: ["-n", `${dir}/boot.sh`] })
        .output()).code,
      0,
      "boot.sh parses",
    );
    assert(h.log.includes("systemctl enable overlay-lab.service"));

    // apply again: nothing but the firewall load changes; check reports nothing.
    h.log = [];
    await run("apply", ctx);
    assertEquals(h.mutations().filter((l) => !l.startsWith("systemctl")), [
      `nft -f ${dir}/fw.nft`,
    ]);
    logs.length = 0;
    await run("check", ctx);
    assert(logs.some((l) => l.includes("already as wanted")), logs.join("\n"));
    assert(!logs.some((l) => l.includes("would")), logs.join("\n"));

    // sync reads the host and writes nothing new while nothing changed.
    await run("sync", ctx);
    assertEquals((store.get("member") as Record<string, unknown>).up, true);

    // leave: the VM must go first; then the links, table, unit and key go.
    await assertRejects(() => run("leave", ctx), Error, "web1 still run");
    const { ctx: ctx2 } = memberCtx(root, h, {
      cfg: LAB,
      leases: [LEASES[1]],
      others: [OTHER],
    });
    // deno-lint-ignore no-explicit-any
    (ctx2 as any).readResource = ctx.readResource;
    // deno-lint-ignore no-explicit-any
    (ctx2 as any).deleteResource = ctx.deleteResource;
    await run("leave", ctx2);
    assert(
      !h.links.has("ov-lab") && !h.links.has("ovw-lab") &&
        !h.tables.has("overlay_lab"),
    );
    assert(
      !(await Deno.stat(`${root}/etc/systemd/system/overlay-lab.service`)
        .then(() => true, () => false)),
    );
    assert(
      !(await Deno.stat(`${root}/etc/wireguard/overlay/lab.key`).then(
        () => true,
        () => false,
      )),
    );
    assertEquals(store.has("member"), false);
    assert(!h.log.some((l) => l.includes("nox-host")), "never runs nox-host");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("member apply shapes this host's attachments by the network's profiles (owners' after), at boot too; leave removes the IFB", async () => {
  const root = await Deno.makeTempDir();
  try {
    const h = new FakeHost();
    const data = {
      cfg: LAB,
      leases: [
        { ...LEASES[0], tags: ["web"] },
        { ...LEASES[1], tags: ["web"] },
      ],
      others: [OTHER],
      qos: [{ match: "web", down: { rate: "5mbit", delay: "30ms" } }],
      ownedQos: [{
        owner: "sim",
        profiles: [{ match: "any", up: { loss: "1%" } }],
      }],
    };
    const { ctx } = memberCtx(root, h, data);
    await run("join", ctx, { address: "192.168.1.10" });
    const dir = `${root}/var/lib/overlay/lab`;
    const spec = JSON.parse(await Deno.readTextFile(`${dir}/network.json`));
    assertEquals(spec.qos, {
      ifb: "ovq-lab",
      // db1 runs on hv2: its own host shapes it.
      down: [{ ip: "10.250.0.11", rate: "5mbit", delay: "30ms" }],
      up: [],
    }, "web1's first match is the network's own profile");
    assertEquals(h.links.get("ov-lab")!.tc!.classes, [
      "1:10 rate 5mbit ceil 5mbit",
    ]);
    const boot = await Deno.readTextFile(`${dir}/boot.sh`);
    assert(boot.includes("tc qdisc add dev ov-lab root handle 1: htb"));
    assertEquals(
      (await new Deno.Command("sh", { args: ["-n", `${dir}/boot.sh`] })
        .output()).code,
      0,
      "boot.sh parses",
    );
    h.log = [];
    await run("apply", ctx);
    assert(!h.mutations().some((l) => l.startsWith("tc ")), "loaded already");

    // The owner's profile only shapes what the network's own leave out.
    const { ctx: ctx2 } = memberCtx(root, h, { ...data, qos: [] });
    // deno-lint-ignore no-explicit-any
    (ctx2 as any).readResource = ctx.readResource;
    await run("apply", ctx2);
    assertEquals(h.links.get("ov-lab")!.tc!.classes, []);
    assertEquals(h.links.get("ovq-lab")!.tc!.classes, [
      "1:10 rate 10gbit ceil 10gbit",
    ]);

    const { ctx: ctx3 } = memberCtx(root, h, { ...data, leases: [LEASES[1]] });
    // deno-lint-ignore no-explicit-any
    (ctx3 as any).readResource = ctx.readResource;
    // deno-lint-ignore no-explicit-any
    (ctx3 as any).deleteResource = ctx.deleteResource;
    await run("leave", ctx3);
    assert(!h.links.has("ovq-lab") && !h.links.has("ov-lab"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("member apply finishes when a peer roams during it; leave finishes, and runs again, when network.json won't parse", async () => {
  const root = await Deno.makeTempDir();
  try {
    const h = new FakeHost();
    const { ctx, store, logs } = memberCtx(root, h, {
      cfg: LAB,
      leases: [LEASES[1]],
      others: [OTHER],
    });
    await run("join", ctx, { address: "192.168.1.10" });
    // Marks the record so the test sees apply write it again.
    (store.get("member") as Record<string, unknown>).appliedBy = "nox-host";
    const run0 = h.run.bind(h);
    h.run = async (cmd, args, opts) => {
      const r = await run0(cmd, args, opts);
      if (cmd === "nft" && args[0] === "-f") {
        h.wg.get("ovw-lab")!.peers.get(OTHER.publicKey)!.endpoint =
          "203.0.113.7:40000";
      }
      return r;
    };
    logs.length = 0;
    await run("apply", ctx);
    h.run = run0;
    assertEquals(
      (store.get("member") as Record<string, unknown>)?.appliedBy,
      "overlay",
      "the member record is still written",
    );
    assert(
      logs.some((l) => l.includes("a peer roamed during apply")),
      logs.join("\n"),
    );

    // A network.json that won't parse: leave takes down the network's own links and table by name.
    const dir = `${root}/var/lib/overlay/lab`;
    await Deno.writeTextFile(`${dir}/network.json`, "{not json");
    logs.length = 0;
    await run("leave", ctx);
    assert(
      !h.links.has("ov-lab") && !h.links.has("ovw-lab") &&
        !h.tables.has("overlay_lab"),
    );
    assert(logs.some((l) => l.includes("can't read")), logs.join("\n"));
    assertEquals(store.has("member"), false);
    // And again, with nothing left: it still finishes.
    await run("leave", ctx);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

const exists = (p: string) => Deno.stat(p).then(() => true, () => false);

/**
 * A host as an apply under an old set of names left it (the network up, its
 * unit, network.json, key and resolver unit), with nox's own file in /etc/nox.
 */
async function oldHost(
  root: string,
  r: (typeof RETIRED)[number],
  /** The links' names: the new ones, or the old ones (`rz-lab`, `rzw-lab`) every host had then. */
  links: "new" | "old" = "new",
) {
  const h = new FakeHost();
  const dir = `${root}${r.stateDir}/lab`;
  await Deno.mkdir(dir, { recursive: true });
  const keyFile = r.keyPath("lab");
  await Deno.mkdir(`${root}${keyFile.slice(0, keyFile.lastIndexOf("/"))}`, {
    recursive: true,
  });
  await Deno.mkdir(`${root}${r.dnsDir("lab")}`, { recursive: true });
  await Deno.writeTextFile(`${root}${r.dnsDir("lab")}/hosts`, "");
  await Deno.mkdir(`${root}/etc/systemd/system`, { recursive: true });
  await Deno.mkdir(`${root}/etc/nox`, { recursive: true });
  await Deno.writeTextFile(`${root}/etc/nox/host.json`, "{}");
  const priv = fakeKey("hv1");
  await Deno.writeTextFile(`${root}${keyFile}`, priv + "\n");
  await Deno.writeTextFile(
    `${root}/etc/systemd/system/${r.unit("lab")}`,
    `[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=/bin/sh ${dir}/boot.sh\n`,
  );
  await Deno.writeTextFile(
    `${root}/etc/systemd/system/${r.dnsUnit("lab")}`,
    "[Service]\nExecStart=/usr/sbin/dnsmasq\n",
  );
  const spec = {
    ...JSON.parse(renderNetJson(
      LAB,
      dir,
      await gatewayMac("lab"),
      ["10.250.0.11"],
      null,
      [{
        worker: "hv2",
        publicKey: OTHER.publicKey,
        endpoint: OTHER.endpoint,
        ips: ["10.250.0.20"],
      }],
    )),
    fwTable: r.table("lab"),
    keyFile,
    ...(links === "old" ? oldIfacesOf("lab") : {}),
  };
  await Deno.writeTextFile(`${dir}/network.json`, JSON.stringify(spec));
  h.setUpLikeNoxHost(spec, priv);
  h.active.add(r.dnsUnit("lab"));
  const member = {
    ...OTHER,
    worker: "hv1",
    hostname: Deno.hostname(),
    publicKey: fakePub(priv),
    endpoint: "192.168.1.10:51820",
    appliedBy: "overlay",
  };
  return { h, dir, priv, member };
}

for (const r of RETIRED) {
  Deno.test(`member apply moves a host off the ${r.label} names in place: same key, links, peers and routes; old units, table and files go`, async () => {
    const root = await Deno.makeTempDir();
    try {
      const { h, dir: oldDir, priv, member: rec } = await oldHost(root, r);
      const { ctx, store, logs } = memberCtx(root, h, {
        cfg: LAB,
        leases: LEASES,
        others: [OTHER],
      });
      store.set("member", rec);
      const before = JSON.stringify({
        links: [...h.links],
        routes: h.routes,
        peers: [...h.wg.get("ovw-lab")!.peers],
      });
      h.log = [];
      await run("apply", ctx);
      const dir = `${root}/var/lib/overlay/lab`;
      assertEquals(
        h.mutations().filter((l) => !l.startsWith("systemctl")),
        [
          `nft -f ${dir}/fw.nft`,
          "ip link property add dev ovw-lab altname rzw-lab",
          "ip link property add dev ov-lab altname rz-lab",
          `nft delete table inet ${r.table("lab")}`,
        ],
        "the new table loads, the links get their old names as altnames, then the old table goes",
      );
      assertEquals(
        [h.links.get("ov-lab")?.altnames, h.links.get("ovw-lab")?.altnames],
        [["rz-lab"], ["rzw-lab"]],
      );
      assertEquals(
        JSON.stringify({
          links: [...h.links].map((
            [n, l],
          ) => [n, { ...l, altnames: undefined }]),
          routes: h.routes,
          peers: [...h.wg.get("ovw-lab")!.peers],
        }),
        before,
        "the network stays up as it was",
      );
      assertEquals([...h.tables], ["overlay_lab"]);
      assertEquals(
        await Deno.readTextFile(`${root}/etc/wireguard/overlay/lab.key`),
        priv + "\n",
        "same WireGuard key",
      );
      assertEquals(
        (store.get("member") as Record<string, unknown>).publicKey,
        fakePub(priv),
      );
      assert(
        (await Deno.readTextFile(
          `${root}/etc/systemd/system/overlay-lab.service`,
        ))
          .includes(`ExecStart=/bin/sh ${dir}/boot.sh`),
      );
      // The old unit, resolver (DNS is off here), table, files and key are gone.
      for (const unit of [r.unit("lab"), r.dnsUnit("lab")]) {
        assert(!(await exists(`${root}/etc/systemd/system/${unit}`)), unit);
        assert(!h.active.has(unit), unit);
      }
      for (
        const p of [
          oldDir,
          `${root}${r.keyPath("lab")}`,
          `${root}${r.dnsDir("lab")}`,
        ]
      ) {
        assert(!(await exists(p)), p);
      }
      for (const d of r.roots) assert(!(await exists(`${root}${d}`)), d);
      // nox's own directory is left as it was.
      assertEquals(await Deno.readTextFile(`${root}/etc/nox/host.json`), "{}");
      assert(
        logs.some((l) => l.includes("moved off the old names")),
        logs.join("\n"),
      );
      // A second apply has nothing old left to retire.
      logs.length = 0;
      await run("apply", ctx);
      assert(!logs.some((l) => l.includes("moved off")), logs.join("\n"));
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  Deno.test(`member leave on a host still on the ${r.label} names removes them, quietly`, async () => {
    const root = await Deno.makeTempDir();
    try {
      const { h, dir: oldDir, member: rec } = await oldHost(root, r);
      const { ctx, store, logs } = memberCtx(root, h, {
        cfg: LAB,
        leases: [LEASES[1]],
        others: [OTHER],
      });
      store.set("member", rec);
      await run("leave", ctx);
      assert(!h.links.has("ov-lab") && !h.links.has("ovw-lab"));
      assertEquals(h.tables.size, 0);
      for (const unit of [r.unit("lab"), r.dnsUnit("lab")]) {
        assert(!(await exists(`${root}/etc/systemd/system/${unit}`)), unit);
        assert(!h.active.has(unit), unit);
      }
      for (const p of [oldDir, `${root}${r.keyPath("lab")}`]) {
        assert(!(await exists(p)), p);
      }
      assert(!logs.some((l) => l.includes("can't read")), logs.join("\n"));
      assertEquals(await Deno.readTextFile(`${root}/etc/nox/host.json`), "{}");
      assertEquals(store.has("member"), false);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("member sync, before a host's first apply on the new names, reports the old resolver that still runs", async () => {
  const root = await Deno.makeTempDir();
  try {
    const { h, member: rec } = await oldHost(root, RETIRED[0]);
    const { ctx, store } = memberCtx(root, h, {
      cfg: LAB,
      leases: LEASES,
      others: [OTHER],
    });
    store.set("member", { ...rec, dns: false, checkedAt: "" });
    await run("sync", ctx);
    const m = store.get("member") as Record<string, unknown>;
    assertEquals(m.dns, true);
    assertEquals(
      (m.ifaces as Record<string, unknown>).dnsUnit,
      "nox-overlay-lab-dns.service",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (const r of RETIRED) {
  Deno.test(`member checkPort refuses a port a network still under the ${r.label} state dir holds`, async () => {
    const root = await Deno.makeTempDir();
    try {
      // lab, not yet moved off the old names, listens on 51820 under the old state dir.
      const { h } = await oldHost(root, r);
      const { ctx } = memberCtx(root, h, {
        cfg: { ...LAB, name: "edge" },
        leases: [],
        others: [],
      });
      await assertRejects(
        () => run("checkPort", ctx, { port: LAB.port }),
        Error,
        `UDP port ${LAB.port} is already in use on hv1 by network lab`,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("member sync checks its resolver units in one systemctl is-active call; the current name wins", async () => {
  const root = await Deno.makeTempDir();
  try {
    const { h, member: rec } = await oldHost(root, RETIRED[0]);
    const { ctx, store } = memberCtx(root, h, {
      cfg: LAB,
      leases: LEASES,
      others: [OTHER],
    });
    const cases: Array<[string[], string | null]> = [
      [[], null],
      [[dnsUnitOf("lab")], dnsUnitOf("lab")],
      ...RETIRED.map((r): [string[], string] => [
        [r.dnsUnit("lab")],
        r.dnsUnit("lab"),
      ]),
      [RETIRED.map((r) => r.dnsUnit("lab")), RETIRED[0].dnsUnit("lab")],
      [
        [RETIRED[1].dnsUnit("lab"), dnsUnitOf("lab")],
        dnsUnitOf("lab"),
      ],
    ];
    for (const [active, want] of cases) {
      h.active = new Set(active);
      h.log = [];
      store.set("member", { ...rec, dns: !want, checkedAt: "" });
      await run("sync", ctx);
      const isActive = h.log.filter((l) => l.startsWith("systemctl is-active"));
      assertEquals(isActive.length, 1, `one is-active call with ${active}`);
      const m = store.get("member") as Record<string, unknown>;
      assertEquals(m.dns, want !== null, `dns with ${active}`);
      assertEquals(
        (m.ifaces as Record<string, unknown>).dnsUnit,
        want ?? dnsUnitOf("lab"),
        `dnsUnit with ${active}`,
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("member with stateDir set to an old default applies into /var/lib/overlay and retires the old one", async () => {
  const root = await Deno.makeTempDir();
  try {
    const { h, dir: oldDir, member: rec } = await oldHost(root, RETIRED[0]);
    const { ctx, store } = memberCtx(root, h, {
      cfg: LAB,
      leases: LEASES,
      others: [OTHER],
    }, `${root}/var/lib/nox-overlay`);
    store.set("member", rec);
    await run("apply", ctx);
    assert(await exists(`${root}/var/lib/overlay/lab/network.json`));
    assert(!(await exists(oldDir)));
    assert(!(await exists(`${root}/var/lib/nox-overlay`)));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("member records from before keep reading: appliedBy nox-host and scripts", () => {
  const schema = member.resources.member.schema;
  const base = {
    network: "lab",
    worker: "hv1",
    hostname: "hv1",
    publicKey: "k",
    endpoint: "e",
    vms: [],
    peers: [],
    up: true,
    dns: true,
    appliedAt: "",
  };
  for (const by of ["overlay", "nox-host", "scripts", undefined]) {
    assert(schema.safeParse({ ...base, appliedBy: by }).success, String(by));
  }
  assert(!schema.safeParse({ ...base, appliedBy: "other" }).success);
});

Deno.test("nothing in the overlay extension calls or requires nox-host", async () => {
  for (
    const f of [
      "member.ts",
      "network.ts",
      "_lib/host.ts",
      "_lib/net.ts",
      "_lib/hostnet.ts",
    ]
  ) {
    const src = await Deno.readTextFile(new URL(f, import.meta.url));
    assert(!src.includes("/opt/nox"), `${f} names /opt/nox`);
    assert(
      !/requireHostNets|hostRunsNets|HOST_BIN/.test(src),
      `${f} still checks for nox-host`,
    );
  }
});

// ---- the links' rename (rz-<id>, rzw-<id> to ov-<id>, ovw-<id>) ----

Deno.test("member apply renames a host's old links in place: the VM's tap and routes stay, altnames added, the resolver restarts on the new bridge", async () => {
  const root = await Deno.makeTempDir();
  try {
    const { h, member: rec } = await oldHost(root, RETIRED[0], "old");
    h.addTap("tap-web1", "rz-lab");
    const cfg = { ...LAB, dns: true };
    const { ctx, store, logs } = memberCtx(root, h, {
      cfg,
      leases: LEASES,
      others: [OTHER],
    });
    store.set("member", rec);
    const routes = () =>
      h.routes.filter((r) => r.dev !== "eth0").map((r) => `${r.dst} ${r.dev}`)
        .sort();
    const before = routes().map((r) =>
      r.replace(" rzw-", " ovw-").replace(" rz-", " ov-")
    );
    // check first (on a host already on /etc/overlay, as every host since 2026.11.30.4, its key
    // still in /etc/overlay/wg): it says it would rename, and plans nothing else.
    await Deno.mkdir(`${root}/etc/overlay/wg`, { recursive: true });
    await Deno.copyFile(
      `${root}${RETIRED[0].keyPath("lab")}`,
      `${root}/etc/overlay/wg/lab.key`,
    );
    const heldKey = await Deno.readTextFile(`${root}/etc/overlay/wg/lab.key`);
    await run("check", ctx);
    assert(
      logs.some((l) => l.includes("would rename rzw-lab to ovw-lab")) &&
        logs.some((l) => l.includes("would rename rz-lab to ov-lab")),
      logs.join("\n"),
    );
    assert(logs.some((l) => l.includes("already as wanted")), logs.join("\n"));
    assert(h.links.has("rz-lab"), "check changes nothing");
    logs.length = 0;
    h.log = [];
    // Our own WireGuard listens on the port under its old name: the port check lets it be.
    await run("apply", ctx);
    assert(!h.links.has("rz-lab") && !h.links.has("rzw-lab"));
    assertEquals(h.masterOf("tap-web1"), "ov-lab");
    assertEquals(routes(), before);
    assertEquals(
      [h.links.get("ov-lab")?.altnames, h.links.get("ovw-lab")?.altnames],
      [["rz-lab"], ["rzw-lab"]],
    );
    assert(
      logs.some((l) =>
        l.includes("renamed rzw-lab → ovw-lab, rz-lab → ov-lab")
      ),
      logs.join("\n"),
    );
    const conf = await Deno.readTextFile(
      `${root}/etc/overlay/dns/lab/dnsmasq.conf`,
    );
    assert(conf.includes("interface=ov-lab"), conf);
    const restart = h.log.indexOf("systemctl restart overlay-lab-dns.service");
    assert(
      restart > h.log.indexOf("ip link set dev rz-lab name ov-lab"),
      h.log.join("\n"),
    );
    const boot = await Deno.readTextFile(
      `${root}/var/lib/overlay/lab/boot.sh`,
    );
    assert(boot.trimEnd().endsWith("altname rz-lab || true"), boot);
    // The key moved where wg's AppArmor profile lets it read keys (same key), and the old one went.
    assert(boot.includes("private-key /etc/wireguard/overlay/lab.key"), boot);
    assertEquals(
      await Deno.readTextFile(`${root}/etc/wireguard/overlay/lab.key`),
      heldKey,
    );
    assertEquals(
      (await Deno.stat(`${root}/etc/wireguard/overlay`)).mode! & 0o777,
      0o700,
    );
    assert(
      !(await Deno.stat(`${root}/etc/overlay/wg`).then(
        () => true,
        () => false,
      )),
      "the old key dir goes",
    );
    assert(
      await Deno.stat(`${root}/etc/overlay/dns/lab`).then(
        () => true,
        () => false,
      ),
      "the resolver's files stay in /etc/overlay",
    );
    const m = store.get("member") as { ifaces: Record<string, unknown> };
    assertEquals([m.ifaces.bridge, m.ifaces.wg], ["ov-lab", "ovw-lab"]);
    // A second apply renames nothing.
    h.log = [];
    await run("apply", ctx);
    assert(!h.log.some((l) => / name |altname/.test(l)), h.log.join("\n"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("member apply whose rename fails leaves the host on its old names, routes and resolver as they were", async () => {
  const root = await Deno.makeTempDir();
  try {
    const { h, member: rec } = await oldHost(root, RETIRED[0], "old");
    h.addTap("tap-web1", "rz-lab");
    const { ctx, store } = memberCtx(root, h, {
      cfg: { ...LAB, dns: true },
      leases: LEASES,
      others: [OTHER],
    });
    store.set("member", rec);
    const before = JSON.stringify(h.routes);
    h.failOnce(/^ip link set dev rz-lab name ov-lab$/);
    await assertRejects(() => run("apply", ctx), Error, "renamed back");
    assert(h.links.get("rz-lab")?.up && h.links.get("rzw-lab")?.up);
    assertEquals(h.masterOf("tap-web1"), "rz-lab");
    assertEquals(
      JSON.parse(JSON.stringify(h.routes)).sort((
        a: { dst: string },
        b: { dst: string },
      ) => a.dst.localeCompare(b.dst)),
      JSON.parse(before).sort((a: { dst: string }, b: { dst: string }) =>
        a.dst.localeCompare(b.dst)
      ),
    );
    assert(
      !(await exists(`${root}/etc/overlay/dns/lab/dnsmasq.conf`)),
      "the resolver isn't pointed at a link that isn't there",
    );
    assert(h.active.has(RETIRED[0].dnsUnit("lab")), "the old resolver runs on");
    assertEquals(store.get("member"), rec, "the record isn't rewritten");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("member sync on a host not moved yet reads the old links and records their names; leave removes them", async () => {
  const root = await Deno.makeTempDir();
  try {
    const { h, member: rec } = await oldHost(root, RETIRED[0], "old");
    const { ctx, store } = memberCtx(root, h, {
      cfg: LAB,
      leases: [LEASES[1]],
      others: [OTHER],
    });
    store.set("member", { ...rec, up: false });
    await run("sync", ctx);
    const m = store.get("member") as {
      up: boolean;
      ifaces: Record<string, unknown>;
    };
    assertEquals([m.up, m.ifaces.bridge, m.ifaces.wg], [
      true,
      "rz-lab",
      "rzw-lab",
    ]);
    // The network.json in the new state dir names the new links; the old ones go anyway.
    await run("leave", ctx);
    assert(!h.links.has("rz-lab") && !h.links.has("rzw-lab"));
    assertEquals(store.has("member"), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a member that never had the old names gets them as altnames, at join and at boot", async () => {
  const root = await Deno.makeTempDir();
  try {
    const h = new FakeHost();
    const { ctx, logs } = memberCtx(root, h, {
      cfg: LAB,
      leases: LEASES,
      others: [OTHER],
    });
    await run("join", ctx, { address: "192.168.1.10" });
    assertEquals(
      [h.links.get("ov-lab")?.altnames, h.links.get("ovw-lab")?.altnames],
      [["rz-lab"], ["rzw-lab"]],
    );
    assert(
      (await Deno.readTextFile(`${root}/var/lib/overlay/lab/boot.sh`))
        .includes("ip link property add dev ov-lab altname rz-lab || true"),
    );
    // A host that refuses one: apply warns and finishes.
    h.links.get("ov-lab")!.altnames = [];
    h.failOnce(/altname rz-lab$/);
    logs.length = 0;
    await run("apply", ctx);
    assert(
      logs.some((l) => l.includes("refused altname rz-lab on ov-lab")),
      logs.join("\n"),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("network relink moves every lease to the current bridge; allocate returns an old lease with it", async () => {
  const store = new Map<string, Record<string, unknown>>([
    ["lease-web", {
      name: "web",
      ip: "10.251.0.2",
      bridge: "rz-apps",
      kind: "attachment",
    }],
    ["lease-db", {
      name: "db",
      ip: "10.251.0.3",
      bridge: "ov-apps",
      kind: "attachment",
    }],
  ]);
  const ctx = {
    globalArgs: {
      name: "apps",
      subnet: "10.251.0.0/24",
      port: 51820,
      mtu: 1420,
      reserved: [],
      nameservers: [],
      dns: true,
      internet: true,
      domain: "apps.internal",
    },
    definition: { name: "overlay-apps" },
    logger: { info() {} },
    readResource: (n: string) => Promise.resolve(store.get(n) ?? null),
    writeResource: (_s: string, n: string, d: Record<string, unknown>) =>
      Promise.resolve(void store.set(n, d)).then(() => ({ name: n })),
    deleteResource: (n: string) => Promise.resolve(void store.delete(n)),
    readModelData: () =>
      Promise.resolve(
        [...store].filter(([k]) => k.startsWith("lease-")).map((
          [name, attributes],
        ) => ({ name, attributes })),
      ),
    queryData: () => Promise.resolve([]),
  };
  // deno-lint-ignore no-explicit-any
  const m = network.methods as any;
  const r = await m.relink.execute({}, ctx);
  assertEquals(r.dataHandles, [{ name: "lease-web" }]);
  assertEquals(store.get("lease-web")?.bridge, "ov-apps");
  assertEquals((await m.relink.execute({}, ctx)).dataHandles, []);
  store.set("lease-web", { ...store.get("lease-web")!, bridge: "rz-apps" });
  await m.allocate.execute(
    { name: "web", host: "hv2", tags: [], kind: "attachment" },
    ctx,
  );
  assertEquals(
    [store.get("lease-web")?.bridge, store.get("lease-web")?.host],
    ["ov-apps", "hv2"],
  );
});

Deno.test("member apply on a host that refuses altnames keeps it on its old names: applied, warned, its resolver and record on them", async () => {
  const root = await Deno.makeTempDir();
  try {
    const { h, member: rec } = await oldHost(root, RETIRED[0], "old");
    const { ctx, store, logs } = memberCtx(root, h, {
      cfg: { ...LAB, dns: true },
      leases: LEASES,
      others: [OTHER],
    });
    store.set("member", rec);
    h.failOnce(/^ip link property add dev rzw-lab altname ovt-lab$/);
    await run("apply", ctx);
    assert(h.links.get("rz-lab")?.up && !h.links.has("ov-lab"));
    assert(
      logs.some((l) => l.includes("stays on its old link names")),
      logs.join("\n"),
    );
    const conf = await Deno.readTextFile(
      `${root}/etc/overlay/dns/lab/dnsmasq.conf`,
    );
    assert(conf.includes("interface=rz-lab"), conf);
    const m = store.get("member") as {
      up: boolean;
      ifaces: Record<string, unknown>;
    };
    assertEquals([m.up, m.ifaces.bridge, m.ifaces.wg], [
      true,
      "rz-lab",
      "rzw-lab",
    ]);
    const dir = `${root}/var/lib/overlay/lab`;
    assert(await exists(`${dir}/fw.old-names.nft`));
    // At boot it comes up on the names its VMs have, under the old names' firewall.
    let boot = await Deno.readTextFile(`${dir}/boot.sh`);
    assert(boot.includes("rz-lab") && boot.includes("rzw-lab"), boot);
    assert(!boot.includes("ov-lab") && !boot.includes("ovw-lab"), boot);
    assert(boot.includes(`${dir}/fw.old-names.nft`), boot);
    assert(!boot.includes("altname"), boot);
    // Once it takes them, apply moves it and the old names' firewall goes.
    logs.length = 0;
    await run("apply", ctx);
    assert(h.links.has("ov-lab") && !h.links.has("rz-lab"));
    assert(!(await exists(`${dir}/fw.old-names.nft`)));
    boot = await Deno.readTextFile(`${dir}/boot.sh`);
    assert(boot.includes(`${dir}/fw.nft`) && !boot.includes("old-names"), boot);
    assert(boot.includes("dev ov-lab") && boot.includes("dev ovw-lab"), boot);
    assert(boot.trimEnd().endsWith("altname rz-lab || true"), boot);
    assert(
      (await Deno.readTextFile(`${root}/etc/overlay/dns/lab/dnsmasq.conf`))
        .includes("interface=ov-lab"),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("member apply that fails on a host that refuses altnames still leaves boot.sh on its old names (a stale ov- one is replaced)", async () => {
  const root = await Deno.makeTempDir();
  try {
    const { h, member: rec } = await oldHost(root, RETIRED[0], "old");
    const { ctx, store } = memberCtx(root, h, {
      cfg: { ...LAB, dns: true },
      leases: LEASES,
      others: [OTHER],
    });
    store.set("member", rec);
    const dir = `${root}/var/lib/overlay/lab`;
    await Deno.mkdir(dir, { recursive: true });
    // What 2026.12.01.1 wrote: the new names, though the host can't move.
    await Deno.writeTextFile(
      `${dir}/boot.sh`,
      "#!/bin/sh\nip link add dev ov-lab type bridge\n",
    );
    h.failOnce(/^ip link property add dev rzw-lab altname ovt-lab$/);
    h.failOnce(/^nft -f .*fw\.old-names\.nft$/, "nft: boom");
    await assertRejects(() => run("apply", ctx));
    assert(h.links.has("rz-lab") && !h.links.has("ov-lab"));
    const boot = await Deno.readTextFile(`${dir}/boot.sh`);
    assert(boot.includes("rz-lab") && !boot.includes("ov-lab"), boot);
    assert(boot.includes(`${dir}/fw.old-names.nft`), boot);
    assert(await exists(`${dir}/fw.old-names.nft`));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("member apply whose links moved but whose apply then failed leaves boot.sh on the new names", async () => {
  const root = await Deno.makeTempDir();
  try {
    const { h, member: rec } = await oldHost(root, RETIRED[0], "old");
    h.addTap("tap-web1", "rz-lab");
    const { ctx, store } = memberCtx(root, h, {
      cfg: { ...LAB, dns: true },
      leases: LEASES,
      others: [OTHER],
    });
    store.set("member", rec);
    h.failOnce(/^ip route replace .* dev ov-lab/, "RTNETLINK answers: boom");
    await assertRejects(() => run("apply", ctx));
    assert(h.links.has("ov-lab") && !h.links.has("rz-lab"), "the move stands");
    const dir = `${root}/var/lib/overlay/lab`;
    const boot = await Deno.readTextFile(`${dir}/boot.sh`);
    assert(boot.includes("dev ov-lab") && !boot.includes("old-names"), boot);
    assert(boot.trimEnd().endsWith("altname rz-lab || true"), boot);
    assert(
      !(await exists(`${dir}/fw.old-names.nft`)),
      "the old names' firewall goes with the move",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("member apply whose links moved but whose boot.sh can't be rewritten after: it warns, and the old names' firewall boot.sh loads stays", async () => {
  const root = await Deno.makeTempDir();
  try {
    const { h, member: rec } = await oldHost(root, RETIRED[0], "old");
    const { ctx, store, logs } = memberCtx(root, h, {
      cfg: { ...LAB, dns: true },
      leases: LEASES,
      others: [OTHER],
    });
    store.set("member", rec);
    const dir = `${root}/var/lib/overlay/lab`;
    // Mid-move (boot.sh already on the old names), boot.sh stops being writable.
    const run0 = h.run.bind(h);
    h.run = async (cmd, args, opts) => {
      if (
        cmd === "ip" && args.join(" ") === "link set dev rz-lab name ov-lab"
      ) {
        assert(
          (await Deno.readTextFile(`${dir}/boot.sh`)).includes("rz-lab"),
        );
        await Deno.remove(`${dir}/boot.sh`);
        await Deno.mkdir(`${dir}/boot.sh`);
      }
      return run0(cmd, args, opts);
    };
    await run("apply", ctx);
    assert(h.links.has("ov-lab") && !h.links.has("rz-lab"), "moved");
    assert(
      logs.some((l) => l.includes("boot.sh not rewritten")),
      logs.join("\n"),
    );
    assert(
      (store.get("member") as { up: boolean }).up,
      "the record is written",
    );
    assert(
      await exists(`${dir}/fw.old-names.nft`),
      "boot.sh wasn't rewritten, so the firewall it may load stays",
    );
    // Once boot.sh can be written, the next apply puts it on the new names and the firewall goes.
    h.run = run0;
    await Deno.remove(`${dir}/boot.sh`);
    logs.length = 0;
    await run("apply", ctx);
    const boot = await Deno.readTextFile(`${dir}/boot.sh`);
    assert(boot.includes("dev ov-lab") && !boot.includes("old-names"), boot);
    assert(!(await exists(`${dir}/fw.old-names.nft`)));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("owned rule sets: each owner's rules compile into its own chain, jumped to from to_vm ahead of the drop", () => {
  const leases = [
    { name: "web1", ip: "10.250.0.11", tags: ["web"] },
    { name: "lb-shop", ip: "10.250.0.5", tags: ["lb"] },
    { name: "edge-hv1", ip: "10.250.0.3", kind: "edge" },
  ];
  const c = compileRules(
    [{ from: "web", to: "web", ports: "tcp 22" }],
    leases,
    "10.250.0.0/16",
    [
      {
        owner: "lb-shop",
        rules: [
          { from: "edge", to: "vm:lb-shop", ports: "tcp 80" },
          { from: "vm:lb-shop", to: "web", ports: "tcp 8080" },
        ],
      },
      {
        owner: "gateway",
        rules: [{ from: "edge", to: "any", ports: "tcp 22" }],
      },
      { owner: "empty", rules: [] },
    ],
  );
  // The network's own rule, then one jump per owner with rules (sorted).
  assert(c.rules[0].includes("@tag_web ip daddr @tag_web"));
  assertEquals(c.rules.slice(1), ["jump own_gateway", "jump own_lb_shop"]);
  assertEquals(c.chains.map((x) => x.name), ["own_gateway", "own_lb_shop"]);
  assert(c.chains[1].rules[0].startsWith(
    "ip saddr @edge_addrs ip daddr 10.250.0.5 tcp dport { 80 } accept",
  ));
  // Sets are shared: the owned rules' tags and edges are declared once.
  assert(c.sets.some((x) => x.startsWith("set edge_addrs ")));
  assertEquals(c.sets.filter((x) => x.startsWith("set tag_web ")).length, 1);

  const fw = renderFirewall(NET, c.rules, c.sets, c.chains);
  // Declared before the chain that jumps to them, after the sets.
  assert(fw.indexOf("set tag_web") < fw.indexOf("chain own_gateway {"));
  assert(fw.indexOf("chain own_lb_shop {") < fw.indexOf("chain to_vm {"));
  assert(fw.includes("# rules owned by lb-shop\n  chain own_lb_shop {\n"));
  assert(
    fw.indexOf("jump own_lb_shop") <
      fw.indexOf('counter drop comment "default deny"'),
  );
});

function ownedCtx(
  store: Map<string, { spec: string; data: Record<string, unknown> }>,
) {
  return {
    globalArgs: {
      name: "apps",
      subnet: "10.251.0.0/24",
      port: 51820,
      mtu: 1420,
      reserved: [],
      nameservers: [],
      dns: true,
      internet: true,
      domain: "apps.internal",
    },
    definition: { name: "overlay-apps" },
    logger: { info() {} },
    readResource: (n: string) => Promise.resolve(store.get(n)?.data ?? null),
    writeResource: (s: string, n: string, d: Record<string, unknown>) =>
      Promise.resolve(void store.set(n, { spec: s, data: d })).then(() => ({
        name: n,
      })),
    deleteResource: (n: string) => Promise.resolve(void store.delete(n)),
    readModelData: (_m: string, spec?: string) =>
      Promise.resolve(
        [...store].filter(([, v]) => !spec || v.spec === spec).map((
          [name, v],
        ) => ({ name, attributes: v.data })),
      ),
    queryData: () => Promise.resolve([]),
  };
}

Deno.test("setRules with owner replaces one owner's set and nothing else; without, only the network's own; empty removes it; rename and delete cover the sets", async () => {
  const store = new Map<
    string,
    { spec: string; data: Record<string, unknown> }
  >([
    ["rules", {
      spec: "rules",
      data: { rules: [{ from: "a", to: "b", ports: "all" }], updatedAt: "" },
    }],
    ["lease-web", {
      spec: "lease",
      data: { name: "web", ip: "10.251.0.2", mac: "02:00:00:00:00:07" },
    }],
  ]);
  const ctx = ownedCtx(store);
  // deno-lint-ignore no-explicit-any
  const set = (a: any) =>
    network.methods.setRules.execute(
      network.methods.setRules.arguments.parse(a),
      ctx as never,
    );
  await set({
    owner: "lb-shop",
    rules: [{ from: "Edge", to: "vm:web", ports: "TCP  80" }],
  });
  await set({
    owner: "gateway",
    rules: [{ from: "edge", to: "any", ports: "tcp 22" }],
  });
  assertEquals(store.get("owned-lb-shop")!.data.rules, [
    { from: "edge", to: "vm:web", ports: "tcp 80" },
  ]);
  // The network's own rules weren't touched.
  assertEquals(
    (store.get("rules")!.data.rules as unknown[]).length,
    1,
  );
  // Without owner: the network's own list is replaced, the sets aren't.
  await set({ rules: [{ from: "c", to: "d", ports: "icmp" }] });
  assertEquals(store.get("rules")!.data.rules, [
    { from: "c", to: "d", ports: "icmp" },
  ]);
  assertEquals((store.get("owned-gateway")!.data.rules as unknown[]).length, 1);
  await assertRejects(
    () =>
      set({
        owner: "lb-shop",
        rules: [{ from: "a", to: "edge", ports: "all" }],
      }),
    Error,
    "source only",
  );
  assertThrows(() =>
    network.methods.setRules.arguments.parse({ owner: "LB_x", rules: [] })
  );

  // rename: the sets naming vm:<old> follow.
  await network.methods.rename.execute(
    { name: "web", to: "shop" },
    ctx as never,
  );
  assertEquals(
    (store.get("owned-lb-shop")!.data.rules as { to: string }[])[0].to,
    "vm:shop",
  );

  // Empty removes the set.
  await set({ owner: "lb-shop", rules: [] });
  assertEquals(store.has("owned-lb-shop"), false);
  await set({ owner: "lb-shop", rules: [] }); // already gone: fine

  // delete forgets the remaining sets.
  store.delete("lease-shop");
  await network.methods.delete.execute({}, ctx as never);
  assertEquals(store.has("owned-gateway"), false);
});

Deno.test("member apply writes each owned rule set as its own chain in fw.nft", async () => {
  const root = await Deno.makeTempDir();
  try {
    const h = new FakeHost();
    const { ctx, logs } = memberCtx(root, h, {
      cfg: LAB,
      leases: LEASES,
      others: [OTHER],
      rules: [{ from: "any", to: "vm:db1", ports: "icmp" }],
      owned: [{
        owner: "lb-shop",
        rules: [{ from: "vm:web1", to: "vm:db1", ports: "tcp 5432" }],
        updatedAt: "",
      }, { owner: "bad name", rules: [], updatedAt: "" }],
    });
    await run("join", ctx, { address: "192.168.1.10" });
    const fw = await Deno.readTextFile(`${root}/var/lib/overlay/lab/fw.nft`);
    assert(fw.includes("chain own_lb_shop {"), fw);
    assert(
      fw.includes(
        'ip saddr 10.250.0.11 ip daddr 10.250.0.20 tcp dport { 5432 } accept comment "vm:web1 -> vm:db1 : tcp 5432"',
      ),
      fw,
    );
    assert(fw.indexOf("chain own_lb_shop {") < fw.indexOf("chain to_vm {"));
    assert(fw.includes("    jump own_lb_shop\n"), fw);
    assert(logs.some((l) => l.includes("2 rule(s)")), logs.join("\n"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
