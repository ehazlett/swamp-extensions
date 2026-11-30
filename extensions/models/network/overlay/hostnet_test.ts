import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  handshakeAge,
  type HostState,
  netCheck,
  netDown,
  type NetSpec,
  netUp,
  parseNetSpec,
  parseRoutes,
  parseWgConf,
  planNet,
  readHost,
  renderBootScript,
} from "./_lib/hostnet.ts";
import { FakeHost, fakeKey, fakePub } from "./_lib/fakehost_testing.ts";

const K2 = fakeKey("peer-2"), K3 = fakeKey("peer-3"), K4 = fakeKey("peer-4");

async function setup(over: Partial<NetSpec> = {}) {
  const dir = await Deno.makeTempDir();
  const priv = fakeKey("me");
  await Deno.writeTextFile(`${dir}/lab.key`, priv + "\n");
  await Deno.writeTextFile(
    `${dir}/fw.nft`,
    "table inet overlay_lab\ndelete table inet overlay_lab\ntable inet overlay_lab {\n}\n",
  );
  const spec: NetSpec = parseNetSpec(JSON.stringify({
    version: 1,
    name: "lab",
    bridge: "rz-lab",
    wg: "rzw-lab",
    mac: "02:5A:00:00:00:01",
    gateway: "10.250.0.1",
    subnet: "10.250.0.0/16",
    mtu: 1380,
    local: ["10.250.0.12", "10.250.0.11"],
    fwFile: `${dir}/fw.nft`,
    fwTable: "overlay_lab",
    keyFile: `${dir}/lab.key`,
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
      dev: "rzw-lab",
      scope: "link",
      prefsrc: "10.250.0.9",
      flags: [],
    },
    {
      dst: "10.250.0.11",
      dev: "rz-lab",
      protocol: "static",
      scope: "link",
      prefsrc: "10.250.0.9",
      flags: [],
    },
    { type: "blackhole", dst: "10.9.0.0/16", protocol: "static", flags: [] },
  ]);
  assertEquals(parseRoutes(json), [
    { dst: "10.250.0.0/16", dev: "rzw-lab", src: "10.250.0.9", proto: "boot" },
    {
      dst: "10.250.0.11/32",
      dev: "rz-lab",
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
    const br = h.links.get("rz-lab")!, wg = h.links.get("rzw-lab")!;
    assertEquals([br.kind, br.mac, br.up, br.addrs], [
      "bridge",
      "02:5a:00:00:00:01",
      true,
      ["10.250.0.1/32"],
    ]);
    assertEquals([
      h.sysctls.get("net.ipv4.conf.rz-lab.proxy_arp"),
      h.sysctls.get("net.ipv4.conf.rz-lab.proxy_arp_pvlan"),
    ], ["1", "1"]);
    assertEquals(
      [wg.kind, wg.mtu, wg.up],
      ["wireguard", 1380, true],
      "the network's MTU, not the interface's default",
    );
    const w = h.wg.get("rzw-lab")!;
    assertEquals([fakePub(w.privateKey), w.port], [fakePub(priv), 51820]);
    assertEquals(w.peers.get(K2), {
      endpoint: "192.168.1.20:51820",
      allowedIps: ["10.250.0.20/32", "10.250.0.21/32"],
      keepalive: 25,
    });
    assertEquals(w.peers.get(K3)?.allowedIps, [], "a peer with no VMs");
    assertEquals(
      h.routes.filter((r) => r.dev.startsWith("rz")).sort((a, b) =>
        a.dst.localeCompare(b.dst)
      ),
      [
        { dst: "10.250.0.0/16", dev: "rzw-lab", src: "", proto: "boot" },
        { dst: "10.250.0.11/32", dev: "rz-lab", src: "", proto: "static" },
        { dst: "10.250.0.12/32", dev: "rz-lab", src: "", proto: "static" },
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
      wg: [...h.wg.get("rzw-lab")!.peers],
    });
    assertEquals(await netCheck(h, spec), [], "check: nothing would change");
    h.log = [];
    await netUp(h, spec);
    assertEquals(h.mutations(), [`nft -f ${spec.fwFile}`]);
    assertEquals(
      JSON.stringify({
        links: [...h.links],
        routes: h.routes,
        wg: [...h.wg.get("rzw-lab")!.peers],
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
      `wg set rzw-lab peer ${[K2, K4].sort()[0]} endpoint ${
        [K2, K4].sort()[0] === K2
          ? "192.168.1.20:51820 allowed-ips 10.250.0.20/32"
          : "192.168.1.40:51820 allowed-ips 10.250.0.21/32"
      } persistent-keepalive 25`,
      `wg set rzw-lab peer ${[K2, K4].sort()[1]} endpoint ${
        [K2, K4].sort()[1] === K2
          ? "192.168.1.20:51820 allowed-ips 10.250.0.20/32"
          : "192.168.1.40:51820 allowed-ips 10.250.0.21/32"
      } persistent-keepalive 25`,
      `wg set rzw-lab peer ${K3} remove`,
    ]);
    assert(
      !wgSets.some((l) =>
        l.includes("private-key") || l.includes("listen-port")
      ),
      "key and port untouched",
    );
    assertEquals(
      [...h.wg.get("rzw-lab")!.peers.keys()].sort(),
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
      m.indexOf("ip addr replace 10.250.0.7/32 dev rz-lab") <
        m.indexOf("ip addr del 10.250.0.9/32 dev rz-lab"),
      "add before remove",
    );
    assertEquals(h.links.get("rz-lab")!.addrs, [
      "10.250.0.1/32",
      "10.250.0.7/32",
    ]);
    assertEquals(
      h.routes.filter((r) => r.dev.startsWith("rz")).sort((a, b) =>
        a.dst.localeCompare(b.dst)
      ),
      [
        {
          dst: "10.250.0.0/16",
          dev: "rzw-lab",
          src: "10.250.0.7",
          proto: "boot",
        },
        {
          dst: "10.250.0.11/32",
          dev: "rz-lab",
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
      dev: "rz-lab",
      src: "",
      proto: "kernel",
    });
    await netUp(h, spec);
    const rz = h.routes.filter((r) => r.dev.startsWith("rz")).map((r) => r.dst)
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
        h.wg.get("rzw-lab")!.peers.get(K2)!.endpoint = "203.0.113.7:40000";
      }
      return r;
    };
    const { changed, roamed } = await netUp(h, spec);
    assertEquals(changed.map((c) => c.cmd), ["nft"]);
    assertEquals(roamed.map((c) => [c.roam, c.what]), [[
      true,
      "set peer hv2 endpoint on rzw-lab (203.0.113.7:40000 → 192.168.1.20:51820)",
    ]]);
    // A peer whose allowed-ips don't stay as set is still an error.
    h.run = async (cmd, args, opts) => {
      const r = await run(cmd, args, opts);
      if (cmd === "wg" && args[2] === "peer" && args[3] === K2) {
        h.wg.get("rzw-lab")!.peers.get(K2)!.allowedIps = [];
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
    const hv2 = () => h.wg.get("rzw-lab")!.peers.get(K2)!;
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
      `update peer hv2 on rzw-lab (keeps its learned endpoint ${LEARNED})`,
    ]);
    r = await netUp(h, attached, now);
    assertEquals(wgSets(r.changed), [
      `set rzw-lab peer ${K2} allowed-ips 10.250.0.20/32,10.250.0.21/32,10.250.0.22/32 persistent-keepalive 25`,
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
      `set rzw-lab peer ${K2} allowed-ips 10.250.0.20/32,10.250.0.21/32 persistent-keepalive 25`,
    ]);
    assertEquals(hv2().endpoint, LEARNED);

    // A stale handshake (400 s) or none: the configured endpoint is set again.
    for (const handshake of [NOW / 1000 - 400, 0]) {
      roam(handshake);
      assertEquals(
        (await netCheck(h, spec, now)).map((c) => [c.roam, c.what]),
        [[
          true,
          `set peer hv2 endpoint on rzw-lab (${LEARNED} → 192.168.1.20:51820)`,
        ]],
      );
      r = await netUp(h, spec, now);
      assertEquals(wgSets(r.changed), [
        `set rzw-lab peer ${K2} endpoint 192.168.1.20:51820 allowed-ips 10.250.0.20/32,10.250.0.21/32 persistent-keepalive 25`,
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
      "rzw-lab",
      "rz-lab",
    ]);
    assert(
      !h.links.has("rz-lab") && !h.links.has("rzw-lab") &&
        !h.tables.has("overlay_lab"),
    );
    assertEquals(h.routes.filter((r) => r.dev.startsWith("rz")), []);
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
        "ip link show dev rz-lab >/dev/null 2>&1 || ip link add rz-lab type bridge",
      ),
    );
    assert(
      s.includes(
        `wg set rzw-lab listen-port 51820 private-key ${spec.keyFile}`,
      ),
    );
    assert(
      s.includes(
        `wg set rzw-lab peer ${K3} endpoint 192.168.1.30:51820 allowed-ips '' persistent-keepalive 25`,
      ),
      "no VMs: an empty, quoted list",
    );
    assert(s.includes("ip link set dev rzw-lab mtu 1380"));
    assert(
      s.includes(
        "ip route replace 10.250.0.11/32 dev rz-lab proto static src 10.250.0.9",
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
