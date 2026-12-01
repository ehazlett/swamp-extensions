import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  ensureAltnames,
  handshakeAge,
  type HostState,
  linkName,
  netCheck,
  netDown,
  type NetSpec,
  netUp,
  netUpMoving,
  parseNetSpec,
  parseRoutes,
  parseWgConf,
  pendingMoves,
  planNet,
  readHost,
  renderBootScript,
  specBefore,
} from "./_lib/hostnet.ts";
import { FakeHost, fakeKey, fakePub } from "./_lib/fakehost_testing.ts";

const K2 = fakeKey("peer-2"), K3 = fakeKey("peer-3"), K4 = fakeKey("peer-4");

async function setup(over: Partial<NetSpec> = {}) {
  const dir = await Deno.makeTempDir();
  const priv = fakeKey("me");
  // Under etc/wireguard: the fake's wg, like AppArmor's profile, reads keys only there.
  await Deno.mkdir(`${dir}/etc/wireguard`, { recursive: true });
  await Deno.writeTextFile(`${dir}/etc/wireguard/lab.key`, priv + "\n");
  await Deno.writeTextFile(
    `${dir}/fw.nft`,
    "table inet overlay_lab\ndelete table inet overlay_lab\ntable inet overlay_lab {\n}\n",
  );
  const spec: NetSpec = parseNetSpec(JSON.stringify({
    version: 1,
    name: "lab",
    bridge: "ov-lab",
    wg: "ovw-lab",
    mac: "02:5A:00:00:00:01",
    gateway: "10.250.0.1",
    subnet: "10.250.0.0/16",
    mtu: 1380,
    local: ["10.250.0.12", "10.250.0.11"],
    fwFile: `${dir}/fw.nft`,
    fwTable: "overlay_lab",
    keyFile: `${dir}/etc/wireguard/lab.key`,
    listenPort: 51820,
    peers: [
      {
        name: "hv2",
        publicKey: K2,
        endpoint: "192.168.1.20:51820",
        allowedIps: ["10.250.0.21/32", "10.250.0.20/32"],
        keepalive: 25,
      },
      {
        name: "hv3",
        publicKey: K3,
        endpoint: "192.168.1.30:51820",
        allowedIps: [],
        keepalive: 25,
      },
    ],
    ...over,
  }));
  return { dir, priv, spec, done: () => Deno.remove(dir, { recursive: true }) };
}

Deno.test("hostnet: ip -j routes read as CIDR, proto boot when absent, prefsrc as source; the default route is left out", () => {
  // As iproute2 6.1 prints them.
  const json = JSON.stringify([
    {
      dst: "default",
      gateway: "192.168.1.1",
      dev: "eth0",
      protocol: "dhcp",
      flags: [],
    },
    {
      dst: "10.250.0.0/16",
      dev: "ovw-lab",
      scope: "link",
      prefsrc: "10.250.0.9",
      flags: [],
    },
    {
      dst: "10.250.0.11",
      dev: "ov-lab",
      protocol: "static",
      scope: "link",
      prefsrc: "10.250.0.9",
      flags: [],
    },
    { type: "blackhole", dst: "10.9.0.0/16", protocol: "static", flags: [] },
  ]);
  assertEquals(parseRoutes(json), [
    { dst: "10.250.0.0/16", dev: "ovw-lab", src: "10.250.0.9", proto: "boot" },
    {
      dst: "10.250.0.11/32",
      dev: "ov-lab",
      src: "10.250.0.9",
      proto: "static",
    },
  ]);
});

Deno.test("hostnet: wg dump placeholders ((none), off, 0 for no handshake) and sorted allowed-ips", () => {
  const w = parseWgConf(
    `PRIV\tPUB\t51820\toff\n${K2}\t(none)\t192.168.1.20:51820\t10.250.0.21/32,10.250.0.20/32\t1700000000\t0\t0\t25\n${K3}\t(none)\t(none)\t(none)\t0\t0\t0\toff\n`,
    "",
  );
  assertEquals([w.publicKey, w.listenPort], ["PUB", 51820]);
  assertEquals(w.peers.get(K2), {
    endpoint: "192.168.1.20:51820",
    allowedIps: ["10.250.0.20/32", "10.250.0.21/32"],
    keepalive: 25,
    handshake: 1700000000,
  });
  assertEquals(w.peers.get(K3), {
    endpoint: "",
    allowedIps: [],
    keepalive: 0,
    handshake: 0,
  });
  assertEquals(handshakeAge(1700000000, 1700000030_000), 30);
  assertEquals(handshakeAge(0, 1700000030_000), null);
});

Deno.test("hostnet: network.json is checked", async () => {
  const { spec, done } = await setup();
  try {
    assertEquals(
      spec.peers[0].allowedIps,
      ["10.250.0.20/32", "10.250.0.21/32"],
      "sorted on read",
    );
    assertThrows(
      () => parseNetSpec(JSON.stringify({ ...spec, version: 2 })),
      Error,
      "version 2",
    );
    assertThrows(
      () =>
        parseNetSpec(JSON.stringify({ ...spec, bridge: "a-very-long-bridge" })),
      Error,
      "1-15",
    );
    assertThrows(
      () =>
        parseNetSpec(
          JSON.stringify({
            ...spec,
            peers: [{ ...spec.peers[0], publicKey: "k2" }],
          }),
        ),
      Error,
      "public key",
    );
    assertThrows(
      () => parseNetSpec(JSON.stringify({ ...spec, local: ["10.250.0.300"] })),
      Error,
      "IPv4",
    );
  } finally {
    await done();
  }
});

Deno.test("hostnet: from nothing, up builds the whole network (MTU and up included); a second up changes nothing but the firewall load", async () => {
  const { spec, priv, done } = await setup();
  try {
    const h = new FakeHost();
    const { changed: cs, roamed } = await netUp(h, spec);
    assertEquals(roamed, []);
    assertEquals(cs[0].cmd, "nft", "the firewall first");
    assertEquals(h.sysctls.get("net.ipv4.ip_forward"), "1");
    const br = h.links.get("ov-lab")!, wg = h.links.get("ovw-lab")!;
    assertEquals([br.kind, br.mac, br.up, br.addrs], [
      "bridge",
      "02:5a:00:00:00:01",
      true,
      ["10.250.0.1/32"],
    ]);
    assertEquals([
      h.sysctls.get("net.ipv4.conf.ov-lab.proxy_arp"),
      h.sysctls.get("net.ipv4.conf.ov-lab.proxy_arp_pvlan"),
    ], ["1", "1"]);
    assertEquals(
      [wg.kind, wg.mtu, wg.up],
      ["wireguard", 1380, true],
      "the network's MTU, not the interface's default",
    );
    const w = h.wg.get("ovw-lab")!;
    assertEquals([fakePub(w.privateKey), w.port], [fakePub(priv), 51820]);
    assertEquals(w.peers.get(K2), {
      endpoint: "192.168.1.20:51820",
      allowedIps: ["10.250.0.20/32", "10.250.0.21/32"],
      keepalive: 25,
    });
    assertEquals(w.peers.get(K3)?.allowedIps, [], "a peer with no VMs");
    assertEquals(
      h.routes.filter((r) => r.dev.startsWith("ov")).sort((a, b) =>
        a.dst.localeCompare(b.dst)
      ),
      [
        { dst: "10.250.0.0/16", dev: "ovw-lab", src: "", proto: "boot" },
        { dst: "10.250.0.11/32", dev: "ov-lab", src: "", proto: "static" },
        { dst: "10.250.0.12/32", dev: "ov-lab", src: "", proto: "static" },
      ],
    );
    assert(h.tables.has("overlay_lab"));
    assert(!h.log.some((l) => l.includes("nox-host")), "never runs nox-host");
    h.log = [];
    const again = await netUp(h, spec);
    assertEquals(again.changed.map((c) => c.cmd + " " + c.args.join(" ")), [
      `nft -f ${spec.fwFile}`,
    ]);
    assertEquals(await netCheck(h, spec), []);
  } finally {
    await done();
  }
});

Deno.test("hostnet: a host nox-host set up switches over with one change, the firewall load; nothing else is touched", async () => {
  const { spec, priv, done } = await setup(
    { edge: "10.250.0.9" } as Partial<NetSpec>,
  );
  try {
    const h = new FakeHost();
    h.setUpLikeNoxHost(spec, priv);
    const before = JSON.stringify({
      links: [...h.links],
      routes: h.routes,
      wg: [...h.wg.get("ovw-lab")!.peers],
    });
    assertEquals(await netCheck(h, spec), [], "check: nothing would change");
    h.log = [];
    await netUp(h, spec);
    assertEquals(h.mutations(), [`nft -f ${spec.fwFile}`]);
    assertEquals(
      JSON.stringify({
        links: [...h.links],
        routes: h.routes,
        wg: [...h.wg.get("ovw-lab")!.peers],
      }),
      before,
    );
  } finally {
    await done();
  }
});

Deno.test("hostnet: only the peers that differ are set; a gone peer is removed; sessions of the rest stay", async () => {
  const { spec, priv, done } = await setup();
  try {
    const h = new FakeHost();
    h.setUpLikeNoxHost(spec, priv);
    const next: NetSpec = {
      ...spec,
      peers: [
        { ...spec.peers[0], allowedIps: ["10.250.0.20/32"] }, // a VM moved away
        {
          name: "hv4",
          publicKey: K4,
          endpoint: "192.168.1.40:51820",
          allowedIps: ["10.250.0.21/32"],
          keepalive: 25,
        }, // ...to a new member
      ],
    };
    h.log = [];
    await netUp(h, next);
    const wgSets = h.mutations().filter((l) => l.startsWith("wg set"));
    assertEquals(wgSets, [
      `wg set ovw-lab peer ${[K2, K4].sort()[0]} endpoint ${
        [K2, K4].sort()[0] === K2
          ? "192.168.1.20:51820 allowed-ips 10.250.0.20/32"
          : "192.168.1.40:51820 allowed-ips 10.250.0.21/32"
      } persistent-keepalive 25`,
      `wg set ovw-lab peer ${[K2, K4].sort()[1]} endpoint ${
        [K2, K4].sort()[1] === K2
          ? "192.168.1.20:51820 allowed-ips 10.250.0.20/32"
          : "192.168.1.40:51820 allowed-ips 10.250.0.21/32"
      } persistent-keepalive 25`,
      `wg set ovw-lab peer ${K3} remove`,
    ]);
    assert(
      !wgSets.some((l) =>
        l.includes("private-key") || l.includes("listen-port")
      ),
      "key and port untouched",
    );
    assertEquals(
      [...h.wg.get("ovw-lab")!.peers.keys()].sort(),
      [K2, K4].sort(),
    );
  } finally {
    await done();
  }
});

Deno.test("hostnet: a changed edge address: the new one is added first, the old one's flushed routes come back, VMs keep their routes", async () => {
  const { spec, priv, done } = await setup(
    { edge: "10.250.0.9" } as Partial<NetSpec>,
  );
  try {
    const h = new FakeHost();
    h.setUpLikeNoxHost(spec, priv);
    const next: NetSpec = {
      ...spec,
      edge: "10.250.0.7",
      local: ["10.250.0.11"],
    };
    h.log = [];
    await netUp(h, next);
    const m = h.mutations();
    assert(
      m.indexOf("ip addr replace 10.250.0.7/32 dev ov-lab") <
        m.indexOf("ip addr del 10.250.0.9/32 dev ov-lab"),
      "add before remove",
    );
    assertEquals(h.links.get("ov-lab")!.addrs, [
      "10.250.0.1/32",
      "10.250.0.7/32",
    ]);
    assertEquals(
      h.routes.filter((r) => r.dev.startsWith("ov")).sort((a, b) =>
        a.dst.localeCompare(b.dst)
      ),
      [
        {
          dst: "10.250.0.0/16",
          dev: "ovw-lab",
          src: "10.250.0.7",
          proto: "boot",
        },
        {
          dst: "10.250.0.11/32",
          dev: "ov-lab",
          src: "10.250.0.7",
          proto: "static",
        },
      ],
      "the stale /32 (flushed with the old address) is gone, not an error",
    );
  } finally {
    await done();
  }
});

Deno.test("hostnet: a resize drops the old subnet's route; a kernel route on the bridge is left alone", async () => {
  const { spec, priv, done } = await setup();
  try {
    const h = new FakeHost();
    h.setUpLikeNoxHost({ ...spec, subnet: "10.250.0.0/20" }, priv);
    h.routes.push({
      dst: "10.250.0.128/25",
      dev: "ov-lab",
      src: "",
      proto: "kernel",
    });
    await netUp(h, spec);
    const rz = h.routes.filter((r) => r.dev.startsWith("ov")).map((r) => r.dst)
      .sort();
    assertEquals(rz, [
      "10.250.0.0/16",
      "10.250.0.11/32",
      "10.250.0.12/32",
      "10.250.0.128/25",
    ]);
  } finally {
    await done();
  }
});

Deno.test("hostnet: refuses a link of the wrong kind, and fails when the host won't take a change", async () => {
  const { spec, done } = await setup();
  try {
    const empty: HostState = await readHost(new FakeHost(), spec);
    assertThrows(
      () =>
        planNet(spec, {
          ...empty,
          bridge: { ...empty.bridge, exists: true, kind: "dummy" },
        }, ""),
      Error,
      "isn't a bridge",
    );
    const h = new FakeHost();
    const run = h.run.bind(h);
    // A host whose sysctl write silently does nothing: the check after the run says so.
    h.run = (
      cmd,
      args,
      opts,
    ) => (cmd === "sysctl" && args[0] === "-qw" &&
        args[1].includes("proxy_arp_pvlan")
      ? Promise.resolve({ code: 0, stdout: "", stderr: "" })
      : run(cmd, args, opts));
    await assertRejects(
      () => netUp(h, spec),
      Error,
      "still differs after apply: turn on proxy_arp_pvlan",
    );
  } finally {
    await done();
  }
});

Deno.test("hostnet: a peer that roams during up is reported, not an error; any other difference still is", async () => {
  const { spec, done } = await setup();
  try {
    const h = new FakeHost();
    await netUp(h, spec);
    const run = h.run.bind(h);
    // A peer's packet arrives from a new address while up runs: WireGuard moves its endpoint.
    h.run = async (cmd, args, opts) => {
      const r = await run(cmd, args, opts);
      if (cmd === "nft" && args[0] === "-f") {
        h.wg.get("ovw-lab")!.peers.get(K2)!.endpoint = "203.0.113.7:40000";
      }
      return r;
    };
    const { changed, roamed } = await netUp(h, spec);
    assertEquals(changed.map((c) => c.cmd), ["nft"]);
    assertEquals(roamed.map((c) => [c.roam, c.what]), [[
      true,
      "set peer hv2 endpoint on ovw-lab (203.0.113.7:40000 → 192.168.1.20:51820)",
    ]]);
    // A peer whose allowed-ips don't stay as set is still an error.
    h.run = async (cmd, args, opts) => {
      const r = await run(cmd, args, opts);
      if (cmd === "wg" && args[2] === "peer" && args[3] === K2) {
        h.wg.get("ovw-lab")!.peers.get(K2)!.allowedIps = [];
      }
      return r;
    };
    await assertRejects(
      () => netUp(h, spec),
      Error,
      "still differs after apply: update peer hv2",
    );
  } finally {
    await done();
  }
});

Deno.test("hostnet: a roamed peer with a recent handshake keeps its learned endpoint; without one it is pinned again", async () => {
  const { spec, done } = await setup();
  try {
    const NOW = 1_800_000_000_000, LEARNED = "203.0.113.7:40000";
    const now = () => NOW;
    const h = new FakeHost();
    await netUp(h, spec, now);
    const hv2 = () => h.wg.get("ovw-lab")!.peers.get(K2)!;
    // WireGuard learned hv2's address behind NAT from its packets.
    const roam = (handshake: number) => {
      hv2().endpoint = LEARNED;
      hv2().handshake = handshake;
    };
    const wgSets = (cs: { cmd: string; args: string[] }[]) =>
      cs.filter((c) => c.cmd === "wg").map((c) => c.args.join(" "));

    // A recent handshake (30 s): nothing to change, check is quiet, the learned endpoint stays.
    roam(NOW / 1000 - 30);
    assertEquals(await netCheck(h, spec, now), []);
    let r = await netUp(h, spec, now);
    assertEquals(r.changed.map((c) => c.cmd), ["nft"]);
    assertEquals(r.roamed, []);
    assertEquals(hv2().endpoint, LEARNED);

    // Its VMs change too (an attach): the peer is updated, its learned endpoint left out.
    const attached = {
      ...spec,
      peers: spec.peers.map((p) =>
        p.publicKey === K2
          ? { ...p, allowedIps: [...p.allowedIps, "10.250.0.22/32"].sort() }
          : p
      ),
    };
    assertEquals((await netCheck(h, attached, now)).map((c) => c.what), [
      `update peer hv2 on ovw-lab (keeps its learned endpoint ${LEARNED})`,
    ]);
    r = await netUp(h, attached, now);
    assertEquals(wgSets(r.changed), [
      `set ovw-lab peer ${K2} allowed-ips 10.250.0.20/32,10.250.0.21/32,10.250.0.22/32 persistent-keepalive 25`,
    ]);
    assertEquals(hv2().endpoint, LEARNED);
    assertEquals(hv2().allowedIps, [
      "10.250.0.20/32",
      "10.250.0.21/32",
      "10.250.0.22/32",
    ]);

    // And detached again: the same.
    r = await netUp(h, spec, now);
    assertEquals(wgSets(r.changed), [
      `set ovw-lab peer ${K2} allowed-ips 10.250.0.20/32,10.250.0.21/32 persistent-keepalive 25`,
    ]);
    assertEquals(hv2().endpoint, LEARNED);

    // A stale handshake (400 s) or none: the configured endpoint is set again.
    for (const handshake of [NOW / 1000 - 400, 0]) {
      roam(handshake);
      assertEquals(
        (await netCheck(h, spec, now)).map((c) => [c.roam, c.what]),
        [[
          true,
          `set peer hv2 endpoint on ovw-lab (${LEARNED} → 192.168.1.20:51820)`,
        ]],
      );
      r = await netUp(h, spec, now);
      assertEquals(wgSets(r.changed), [
        `set ovw-lab peer ${K2} endpoint 192.168.1.20:51820 allowed-ips 10.250.0.20/32,10.250.0.21/32 persistent-keepalive 25`,
      ]);
      assertEquals(r.roamed, []);
      assertEquals(hv2().endpoint, "192.168.1.20:51820");
    }
  } finally {
    await done();
  }
});

Deno.test("hostnet: down removes the table and both links; what's gone already is fine", async () => {
  const { spec, done } = await setup();
  try {
    const h = new FakeHost();
    await netUp(h, spec);
    assertEquals(await netDown(h, spec), [
      "table inet overlay_lab",
      "ovw-lab",
      "ov-lab",
    ]);
    assert(
      !h.links.has("ov-lab") && !h.links.has("ovw-lab") &&
        !h.tables.has("overlay_lab"),
    );
    assertEquals(h.routes.filter((r) => r.dev.startsWith("ov")), []);
    assertEquals(await netDown(h, spec), []);
  } finally {
    await done();
  }
});

Deno.test("hostnet: the boot script is the plan from nothing, in order, safe to run again", async () => {
  const { spec, done } = await setup(
    { edge: "10.250.0.9" } as Partial<NetSpec>,
  );
  try {
    const s = renderBootScript(spec);
    const lines = s.split("\n");
    assertEquals(lines.slice(0, 3), ["#!/bin/sh", lines[1], "set -e"]);
    const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
    assert(
      at("nft -f") < at("ip_forward=1") &&
        at("ip_forward=1") < at("type bridge") &&
        at("type bridge") < at("type wireguard") &&
        at("type wireguard") < at("route replace"),
    );
    assert(
      s.includes(
        "ip link show dev ov-lab >/dev/null 2>&1 || ip link add ov-lab type bridge",
      ),
    );
    assert(
      s.includes(
        `wg set ovw-lab listen-port 51820 private-key ${spec.keyFile}`,
      ),
    );
    assert(
      s.includes(
        `wg set ovw-lab peer ${K3} endpoint 192.168.1.30:51820 allowed-ips '' persistent-keepalive 25`,
      ),
      "no VMs: an empty, quoted list",
    );
    assert(s.includes("ip link set dev ovw-lab mtu 1380"));
    assert(
      s.includes(
        "ip route replace 10.250.0.11/32 dev ov-lab proto static src 10.250.0.9",
      ),
    );
    assert(
      !s.includes(" del ") && !s.includes("remove"),
      "nothing to remove at boot",
    );
    assert(!s.includes("nox-host"));
  } finally {
    await done();
  }
});

// ---- moving a host's links off their old names (rz-<id>, rzw-<id>) in place ----

const OLD = { bridge: "rz-lab", wg: "rzw-lab" };

/** A host up on the old names with a VM's tap on the bridge, and the spec (new names) apply brings. */
async function oldNamesHost() {
  const s = await setup({
    bridge: "ov-lab",
    wg: "ovw-lab",
    edge: "10.250.0.9",
  } as Partial<NetSpec>);
  await Deno.writeTextFile(
    s.spec.fwFile,
    [
      "table inet overlay_lab",
      "delete table inet overlay_lab",
      "table inet overlay_lab {",
      "  chain forward {",
      '    oifname "ov-lab" ip daddr 10.250.0.0/16 jump to_vm',
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  const h = new FakeHost();
  h.setUpLikeNoxHost({ ...s.spec, ...OLD }, s.priv);
  h.addTap("tap-web1", "rz-lab");
  h.tableText.set("overlay_lab", 'oifname "rz-lab"');
  const routes = () =>
    h.routes.filter((r) => r.dev !== "eth0").map((r) => ({
      ...r,
      dev: r.dev.replace(/^rzw-/, "ovw-").replace(/^rz-/, "ov-"),
    })).sort((a, b) => a.dst.localeCompare(b.dst));
  return { ...s, h, routes, before: routes() };
}

Deno.test("hostnet: a host on the old names moves in place: the tap stays, routes come back, the firewall loads before the links are up", async () => {
  const { spec, h, routes, before, done } = await oldNamesHost();
  try {
    h.log = [];
    const r = await netUpMoving(h, spec, OLD);
    assertEquals(r.moved, ["rzw-lab → ovw-lab, rz-lab → ov-lab"]);
    assert(!h.links.has("rz-lab") && !h.links.has("rzw-lab"));
    assertEquals(h.masterOf("tap-web1"), "ov-lab", "the VM's tap stays");
    assertEquals(routes(), before, "every route is back, on the new names");
    assertEquals(
      [h.links.get("ov-lab")?.altnames, h.links.get("ovw-lab")?.altnames],
      [["rz-lab"], ["rzw-lab"]],
    );
    assertEquals(
      h.sysctls.get("net.ipv4.conf.ov-lab.proxy_arp_pvlan"),
      "1",
      "the bridge's sysctls go with it",
    );
    assertEquals(h.wg.get("ovw-lab")!.peers.size, 2, "peers stay");
    const m = h.mutations();
    const at = (l: string) => m.indexOf(l);
    assert(at("ip link set dev rzw-lab down") >= 0, m.join("\n"));
    assert(
      at(`nft -f ${spec.fwFile}`) > at("ip link set dev rz-lab name ov-lab") &&
        at(`nft -f ${spec.fwFile}`) < at("ip link set dev ovw-lab up") &&
        at(`nft -f ${spec.fwFile}`) < at("ip link set dev ov-lab up"),
      "the new firewall loads while both links are down\n" + m.join("\n"),
    );
    assert(
      h.log.indexOf(`nft -c -f ${spec.fwFile}`) <
        h.log.indexOf("ip link set dev rzw-lab down"),
      "checked first",
    );
    assert(!m.some((l) => l.includes("link add")), "nothing is recreated");
    assert(
      m.includes("ip link property del dev rzw-lab altname ovt-lab"),
      "the probe's altname goes",
    );
    // Again: nothing to move, nothing renamed.
    h.log = [];
    assertEquals((await netUpMoving(h, spec, OLD)).moved, []);
    assert(!h.log.some((l) => / name |altname/.test(l)), h.log.join("\n"));
  } finally {
    await done();
  }
});

Deno.test("hostnet: a failed rename is undone: old names, routes, the tap and the old names' firewall are back", async () => {
  const { spec, h, before, done } = await oldNamesHost();
  try {
    const was = h.routes.filter((r) => r.dev !== "eth0");
    h.failOnce(/^ip link set dev rz-lab name ov-lab$/);
    await assertRejects(
      () => netUpMoving(h, spec, OLD),
      Error,
      "renamed back",
    );
    assert(h.links.get("rz-lab")?.up && h.links.get("rzw-lab")?.up);
    assert(!h.links.has("ov-lab") && !h.links.has("ovw-lab"));
    assertEquals(h.links.get("rzw-lab")?.altnames ?? [], []);
    assertEquals(h.masterOf("tap-web1"), "rz-lab");
    assertEquals(h.routes.filter((r) => r.dev !== "eth0"), was);
    assert(before.length === was.length);
    const fw = h.tableText.get("overlay_lab")!;
    assert(fw.includes('"rz-lab"') && !fw.includes('"ov-lab"'), fw);
  } finally {
    await done();
  }
});

Deno.test("hostnet: a failure in the new firewall's load is undone the same way", async () => {
  const { spec, h, done } = await oldNamesHost();
  try {
    const was = h.routes.filter((r) => r.dev !== "eth0");
    h.failOnce(new RegExp(`^nft -f ${spec.fwFile}$`));
    await assertRejects(() => netUpMoving(h, spec, OLD), Error, "renamed back");
    assert(h.links.has("rz-lab") && h.links.has("rzw-lab"));
    assertEquals(h.routes.filter((r) => r.dev !== "eth0"), was);
  } finally {
    await done();
  }
});

Deno.test("hostnet: once the links moved, a failing netUp leaves them moved and their routes in place, and raises", async () => {
  const { spec, h, routes, before, done } = await oldNamesHost();
  try {
    h.failOnce(/^ip route replace 10\.250\.0\.11\/32 dev ov-lab /);
    await assertRejects(() => netUpMoving(h, spec, OLD));
    assert(h.links.get("ov-lab")?.up && h.links.get("ovw-lab")?.up);
    assert(!h.links.has("rz-lab"));
    assertEquals(h.masterOf("tap-web1"), "ov-lab");
    assertEquals(
      routes(),
      before,
      "the saved routes are back on the new names",
    );
  } finally {
    await done();
  }
});

Deno.test("hostnet: nothing is renamed when the new firewall doesn't check", async () => {
  const { spec, h, done } = await oldNamesHost();
  try {
    h.failOnce(/^nft -c -f /, "Error: nope");
    h.log = [];
    await assertRejects(
      () => netUpMoving(h, spec, OLD),
      Error,
      "the new firewall doesn't load",
    );
    assert(h.links.get("rz-lab")?.up && h.links.get("rzw-lab")?.up);
    assert(
      !h.mutations().some((l) => / down$| name /.test(l)),
      h.mutations().join("\n"),
    );
  } finally {
    await done();
  }
});

Deno.test("hostnet: a host that refuses altnames stays on its old names, in line, with the firewall for them; it tries again next time", async () => {
  const { spec, h, done } = await oldNamesHost();
  try {
    const was = JSON.stringify(h.routes);
    h.failOnce(
      /^ip link property add dev rzw-lab altname ovt-lab$/,
      "Error: nope",
    );
    h.log = [];
    const r = await netUpMoving(h, spec, OLD);
    assertEquals([r.moved, r.links], [[], OLD]);
    assertMatch(r.stayed ?? "", /refuses altnames \(Error: nope/);
    assert(h.links.get("rz-lab")?.up && h.links.get("rzw-lab")?.up);
    assert(!h.links.has("ov-lab") && !h.links.has("ovw-lab"));
    assertEquals(h.masterOf("tap-web1"), "rz-lab");
    assertEquals(JSON.stringify(h.routes), was);
    assert(
      !h.mutations().some((l) => / down$| name | link add /.test(l)),
      h.mutations().join("\n"),
    );
    const fw = h.tableText.get("overlay_lab")!;
    assert(fw.includes('"rz-lab"') && !fw.includes('"ov-lab"'), fw);
    assert(
      (await Deno.readTextFile(spec.fwFile)).includes('"ov-lab"'),
      "fw.nft, which boot loads, is left as written",
    );
    // A kernel that takes them now: the next run moves the host.
    assertEquals((await netUpMoving(h, spec, OLD)).links, {
      bridge: "ov-lab",
      wg: "ovw-lab",
    });
    assert(h.links.has("ov-lab") && !h.links.has("rz-lab"));
  } finally {
    await done();
  }
});

Deno.test("hostnet: a probe altname left by a run that stopped half-way doesn't read as a refusal", async () => {
  const { spec, h, done } = await oldNamesHost();
  try {
    h.links.get("rzw-lab")!.altnames = ["ovt-lab"];
    const r = await netUpMoving(h, spec, OLD);
    assertEquals(r.stayed, undefined);
    assertEquals(r.moved, ["rzw-lab → ovw-lab, rz-lab → ov-lab"]);
    assertEquals(h.links.get("ovw-lab")?.altnames, ["rzw-lab"]);
  } finally {
    await done();
  }
});

Deno.test("hostnet: an old link beside a new one isn't renamed (leftover); the check plans on the old names", async () => {
  const { spec, h, done } = await oldNamesHost();
  try {
    const { moves } = await pendingMoves(h, spec, OLD);
    assertEquals(moves, [["rzw-lab", "ovw-lab"], ["rz-lab", "ov-lab"]]);
    assertEquals(
      await netCheck(h, specBefore(spec, moves)),
      [],
      "the old links are what the network needs, but for their names",
    );
    await h.run("ip", ["link", "add", "ov-lab", "type", "bridge"]);
    const p = await pendingMoves(h, spec, OLD);
    assertEquals([p.moves, p.leftover], [[["rzw-lab", "ovw-lab"]], [
      "rz-lab",
    ]]);
  } finally {
    await done();
  }
});

Deno.test("hostnet: altnames: added once on links that never had the old names; a refusal is reported, not raised", async () => {
  const { spec, done } = await setup({
    bridge: "ov-lab",
    wg: "ovw-lab",
  } as Partial<NetSpec>);
  try {
    const h = new FakeHost();
    await netUp(h, spec);
    h.failOnce(/altname rz-lab$/);
    const a = await ensureAltnames(h, spec, OLD);
    assertEquals(a.added, ["rzw-lab on ovw-lab"]);
    assertEquals(a.refused.length, 1);
    assertMatch(a.refused[0], /^rz-lab on ov-lab: /);
    assertEquals(await ensureAltnames(h, spec, OLD), {
      added: ["rz-lab on ov-lab"],
      refused: [],
    });
    h.log = [];
    assertEquals(await ensureAltnames(h, spec, OLD), {
      added: [],
      refused: [],
    });
    assertEquals(h.mutations(), []);
    // The old name finds the new link.
    assertEquals(await linkName(h, "rz-lab"), "ov-lab");
  } finally {
    await done();
  }
});

Deno.test("hostnet: the boot script ends by adding the old names as altnames, never failing on them", async () => {
  const { spec, done } = await setup({
    bridge: "ov-lab",
    wg: "ovw-lab",
  } as Partial<NetSpec>);
  try {
    const lines = renderBootScript(spec, OLD).trimEnd().split("\n");
    assertEquals(lines.slice(-2), [
      "ip link property add dev ovw-lab altname rzw-lab || true",
      "ip link property add dev ov-lab altname rz-lab || true",
    ]);
    assert(!renderBootScript(spec).includes("altname"));
  } finally {
    await done();
  }
});
