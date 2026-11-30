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
  ifaceId,
  LEGACY,
  type NetConfig,
  NetName,
  renderDnsmasq,
  renderDnsUnit,
  renderFirewall,
  renderHosts,
  renderNetJson,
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
      'oifname "rz-lab" ip daddr 10.250.0.0/16 ct state established,related accept',
    ),
  );
  assert(on.includes('counter drop comment "default deny"'));
  assert(
    on.includes("ip saddr 10.250.0.0/16 ip daddr != 10.250.0.0/16 masquerade"),
  );
  assert(
    on.includes("delete table inet nox_overlay_lab"),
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
    "/etc/nox/overlay/dns/lab",
    "/run/systemd/resolve/resolv.conf",
  );
  for (
    const want of [
      "interface=rz-lab",
      "bind-interfaces",
      "listen-address=10.250.0.1",
      "no-dhcp-interface=rz-lab",
      "local=/lab.internal/",
      "addn-hosts=/etc/nox/overlay/dns/lab/hosts",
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
    u.includes("Requires=nox-overlay-lab.service") &&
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
    assertEquals(await portTakenBy(`${dir}/missing`, "edge", 51820), null);
    await Deno.mkdir(`${dir}/lab`);
    await Deno.writeTextFile(
      `${dir}/lab/network.json`,
      renderNetJson(NET, `${dir}/lab`, "02:00:00:00:00:01", [], null, []),
    );
    assertEquals(await portTakenBy(dir, "edge", 51820), "lab");
    assertEquals(await portTakenBy(dir, "edge", 51821), null);
    assertEquals(
      await portTakenBy(dir, "lab", 51820),
      null,
      "its own config isn't a clash",
    );
    // A network an apply before nox-host left: its wg.conf.
    await Deno.mkdir(`${dir}/old`);
    await Deno.writeTextFile(`${dir}/old/wg.conf`, "ListenPort = 51825\n\n");
    assertEquals(await portTakenBy(dir, "edge", 51825), "old");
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
    () => del(ctx([], [{ attributes: { worker: "nox-dev2" } }])),
    Error,
    "nox-dev2 still joined",
  );
  assertEquals(deleted, []);
  await del(ctx([], []));
  assertEquals(deleted, ["rules", "network"]);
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
  const check = (r: any) => requireFreePort(r, g, 51820);
  await assertRejects(
    () => check(fake("", "", busy)),
    Error,
    "UDP port 51820 is already in use on hv1 (by another WireGuard tunnel",
  );
  await assertRejects(
    () =>
      check(
        fake(
          "9: rzw-apps: <POINTOPOINT,NOARP> mtu 1420 state DOWN",
          "51820",
          busy,
        ),
      ),
    Error,
    "already in use",
  );
  await check(
    fake(
      "9: rzw-apps: <POINTOPOINT,NOARP,UP,LOWER_UP> mtu 1420",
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
  // Every network from before keeps its interfaces and table.
  assertEquals([bridgeOf("apps"), wgOf("apps"), tableOf("apps")], [
    "rz-apps",
    "rzw-apps",
    "nox_overlay_apps",
  ]);
  assertEquals(ifaceId("abcdefghijk"), "abcdefghijk");
  // Longer or dashed names: x- and a stable hash, within Linux's 15 characters, never equal to a short name.
  const id = ifaceId("prism-workers");
  assertMatch(id, /^x-[0-9a-z]{7}$/);
  assertEquals(ifaceId("prism-workers"), id);
  assertEquals(ifaceId("abcdefghijkl").length, 9);
  for (const n of ["prism-workers", "abcdefghijkl", "x".padEnd(63, "y")]) {
    assert(wgOf(n).length <= 15 && bridgeOf(n).length <= 15, wgOf(n));
    assertMatch(tableOf(n), /^nox_overlay_x_[0-9a-z]{7}$/);
  }
  assert(ifaceId("prism-workers") !== ifaceId("prism-worker"));
});

Deno.test("network.json describes the network; the unit runs nox-host with it", async () => {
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
      "/var/lib/nox-overlay/prism-workers",
      mac,
      ["10.251.0.5", "10.251.0.2"],
      "10.251.0.7",
      peers,
    ),
  );
  assertEquals(j, {
    version: 1,
    name: "prism-workers",
    bridge: "rz-x-8x0pr6c",
    wg: "rzw-x-8x0pr6c",
    mac,
    gateway: "10.251.0.1",
    subnet: "10.251.0.0/20",
    mtu: 1420,
    edge: "10.251.0.7",
    local: ["10.251.0.2", "10.251.0.5"],
    fwFile: "/var/lib/nox-overlay/prism-workers/fw.nft",
    fwTable: "nox_overlay_x_8x0pr6c",
    keyFile: "/etc/nox/overlay/wg/prism-workers.key",
    listenPort: 51830,
    peers: [{
      name: "hv2",
      publicKey: "k2",
      endpoint: "10.0.0.2:51830",
      allowedIps: ["10.251.0.3/32", "10.251.0.9/32"],
      keepalive: 25,
    }],
  });
  assert(
    renderUnit(cfg.name, "/d", "/opt/nox/nox-host/nox-host").includes(
      "ExecStart=/opt/nox/nox-host/nox-host net up /d/network.json",
    ),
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

Deno.test("the legacy names are the ones hosts had before the rename (apply retires them, leave removes them)", () => {
  assertEquals([
    LEGACY.table("apps"),
    LEGACY.unit("apps"),
    LEGACY.dnsUnit("apps"),
    LEGACY.keyPath("apps"),
    LEGACY.dnsDir("apps"),
  ], [
    "rhizome_apps",
    "rhizome-apps.service",
    "rhizome-apps-dns.service",
    "/etc/rhizome/wg/apps.key",
    "/etc/rhizome/dns/apps",
  ]);
  assertMatch(LEGACY.table("prism-workers"), /^rhizome_x_[0-9a-z]{7}$/);
  assertEquals([tableOf("apps"), unitOf("apps")], [
    "nox_overlay_apps",
    "nox-overlay-apps.service",
  ]);
});
