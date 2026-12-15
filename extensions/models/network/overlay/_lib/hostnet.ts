/**
 * The member's own network applier: what `nox-host net up|down|check` did,
 * with `ip`, `wg`, `nft` and `sysctl` through the {@link Runner}.
 *
 * network.json (rendered by `renderNetJson`) says what the host should have.
 * {@link readHost} reads what it has, {@link planNet} lists the changes in
 * order, and {@link netUp} runs them, then reads the host again and fails if
 * anything but the firewall load still differs (a peer's endpoint aside:
 * WireGuard moves it to wherever the peer's packets come from, so a peer
 * behind NAT may roam in between; that is reported, not an error). Nothing that already matches
 * is touched: on a host nox-host set up, the only change is the firewall load
 * (an atomic replace of the network's table), so the bridge, its VM ports,
 * the routes and the WireGuard sessions stay. A peer with a handshake in the
 * last {@link HANDSHAKE_FRESH_S} seconds keeps the endpoint WireGuard learned
 * for it; only a peer without one is set back to its configured endpoint.
 *
 * The order is nox-host's (firewall, forwarding, bridge, WireGuard, routes),
 * except that wanted addresses and routes are added before stale ones are
 * removed. Every address here is a /32, so none is a secondary that goes with
 * a removed one; removing an address does flush the routes sourced from it,
 * so those are planned again after it and a removal of what is already gone
 * isn't an error.
 *
 * {@link renderBootScript} is the plan against an empty host, as the shell
 * script the network's unit runs at boot.
 *
 * {@link netUpMoving} first moves a host whose links still have their old
 * names (`rz-<id>`, `rzw-<id>`) onto the new ones in place: a rename keeps the
 * link (its ifindex), so its VM taps, addresses, sysctls and WireGuard key and
 * peers stay; only its routes, which go when the link goes down, are put back.
 * The old names stay as altnames ({@link ensureAltnames}) for whatever still
 * names them.
 *
 * @module
 */
import { CommandError, type Runner, shQuote } from "./exec.ts";
import {
  checkQosSpec,
  NO_QOS,
  parseQdiscs,
  planQos,
  qosHint,
  type QosSpec,
  type QosState,
} from "./qos.ts";

/** A member's network.json. */
export interface NetSpec {
  version: 1;
  name: string;
  bridge: string;
  wg: string;
  /** The bridge's (the gateway's) MAC, the same on every member. */
  mac: string;
  gateway: string;
  subnet: string;
  mtu: number;
  /** This host's edge address on the network, if it has one: on the bridge, and the source of its routes. */
  edge?: string;
  /** This host's VMs' addresses: /32 routes on the bridge. */
  local: string[];
  fwFile: string;
  fwTable: string;
  keyFile: string;
  listenPort: number;
  peers: SpecPeer[];
  /** This host's attachments' link profiles (`_lib/qos.ts`); none: no QoS tree. */
  qos?: QosSpec;
}

/** Another member, as this one reaches it. */
export interface SpecPeer {
  name?: string;
  publicKey: string;
  endpoint: string;
  allowedIps: string[];
  keepalive: number;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const isIpv4 = (s: string) =>
  IPV4.test(s) && s.split(".").every((o) => Number(o) <= 255);
const isCidr = (s: string) => {
  const [ip, len, ...rest] = s.split("/");
  return rest.length === 0 && isIpv4(ip) && /^\d{1,2}$/.test(len ?? "") &&
    Number(len) <= 32;
};
const IFNAME = /^[A-Za-z0-9_.-]{1,15}$/;
const WG_KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$/;

/** Parse and check network.json (what nox-host's loadNet checked). */
export function parseNetSpec(text: string, from = "network.json"): NetSpec {
  let n: NetSpec;
  try {
    n = JSON.parse(text) as NetSpec;
  } catch (e) {
    throw new Error(`${from}: ${(e as Error).message}`);
  }
  const bad = (what: string): never => {
    throw new Error(`${from}: ${what}`);
  };
  if (n?.version !== 1) bad(`version ${n?.version} (this member reads 1)`);
  for (const i of [n.bridge, n.wg]) {
    if (typeof i !== "string" || !IFNAME.test(i)) {
      bad("bridge and wg must be 1-15 characters");
    }
  }
  if (!/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(n.mac ?? "")) bad(`mac ${n.mac}`);
  if (!isCidr(n.subnet ?? "")) bad(`subnet ${n.subnet}`);
  for (
    const ip of [n.gateway, ...(n.edge ? [n.edge] : []), ...(n.local ?? [])]
  ) if (!isIpv4(ip ?? "")) bad(`not an IPv4 address: ${ip}`);
  if (!Array.isArray(n.local)) bad("local must be a list");
  if (
    !(n.mtu >= 1280) || !(n.listenPort >= 1 && n.listenPort <= 65535) ||
    !n.fwFile || !n.fwTable || !n.keyFile
  ) {
    bad("needs gateway, mtu (1280+), listenPort, fwFile, fwTable and keyFile");
  }
  if (!Array.isArray(n.peers)) bad("peers must be a list");
  for (const p of n.peers) {
    if (!WG_KEY.test(p.publicKey ?? "")) bad(`peer public key ${p.publicKey}`);
    const m = /^(.+):(\d{1,5})$/.exec(p.endpoint ?? "");
    if (!m || !isIpv4(m[1])) bad(`peer endpoint ${p.endpoint}`);
    for (const a of p.allowedIps ?? []) {
      if (!isCidr(a)) bad(`peer allowed ip ${a}`);
    }
    p.allowedIps = [...(p.allowedIps ?? [])].sort();
    p.keepalive = Number(p.keepalive ?? 0);
  }
  if (n.qos !== undefined) checkQosSpec(n.qos, bad);
  return n;
}

/** A link as the host has it. */
export interface LinkState {
  exists: boolean;
  /** linkinfo.info_kind ("bridge", "wireguard"; "" for none). */
  kind: string;
  mac: string;
  mtu: number;
  /** Administratively up (IFF_UP), whatever its carrier: a bridge with no ports is UP but operstate DOWN. */
  up: boolean;
  /** IPv4 addresses as CIDR. */
  addrs: string[];
  /** The link's alias (ifalias), "" for none. */
  alias?: string;
}

/** A main-table IPv4 route. */
export interface RouteState {
  /** CIDR (a host route reads as /32). */
  dst: string;
  dev: string;
  /** prefsrc, "" for none. */
  src: string;
  /** "boot" when `ip -j` prints none, as it does for proto boot. */
  proto: string;
}

/** A WireGuard peer as the interface has it. */
export interface WgPeerState {
  endpoint: string;
  allowedIps: string[];
  keepalive: number;
  /** Its latest handshake, in epoch seconds; 0 or absent for never. */
  handshake?: number;
}

/** A handshake this recent means the tunnel to that peer works (WireGuard rekeys every 2 minutes; older counts as stale). */
export const HANDSHAKE_FRESH_S = 300;

/** Is a handshake `ageSeconds` old (null: never) recent enough to count as fresh? */
export const isFresh = (ageSeconds: number | null) =>
  ageSeconds !== null && ageSeconds <= HANDSHAKE_FRESH_S;

/** Seconds from a handshake at `handshake` (epoch seconds; 0 for never) to `nowMs`; null for never. */
export const handshakeAge = (handshake: number | undefined, nowMs: number) =>
  handshake && handshake > 0
    ? Math.max(0, Math.round(nowMs / 1000 - handshake))
    : null;

/** The WireGuard interface's configuration. */
export interface WgState {
  publicKey: string;
  listenPort: number;
  peers: Map<string, WgPeerState>;
}

/** What {@link planNet} compares against. */
export interface HostState {
  forwarding: string;
  bridge: LinkState;
  /** The bridge's sysctls ("" when it doesn't exist). */
  proxyArp: string;
  proxyArpPvlan: string;
  wg: LinkState;
  wgConf: WgState;
  routes: RouteState[];
  /** The QoS tree's state (`_lib/qos.ts`); missing: none. */
  qos?: QosState;
}

const NO_LINK: LinkState = {
  exists: false,
  kind: "",
  mac: "",
  mtu: 0,
  up: false,
  addrs: [],
};
const NO_WG: WgState = { publicKey: "", listenPort: 0, peers: new Map() };

/** The empty host (nothing of the network's yet): what the boot script is planned against. */
export const EMPTY_HOST: HostState = {
  forwarding: "",
  bridge: NO_LINK,
  proxyArp: "",
  proxyArpPvlan: "",
  wg: NO_LINK,
  wgConf: NO_WG,
  routes: [],
};

/** One step of a plan. */
export interface Change {
  /** What it does, for logs and `check`. */
  what: string;
  cmd: string;
  args: string[];
  /** A removal: what's already gone is fine. */
  remove?: boolean;
  /** The firewall load, which runs on every apply. */
  firewall?: boolean;
  /** A known peer whose endpoint alone differs (WireGuard follows a roaming peer). */
  roam?: boolean;
  /** In the boot script, run only when this shell test fails (e.g. the link isn't there yet). */
  unless?: string;
  /** A step of the QoS tree (`_lib/qos.ts`). */
  qos?: boolean;
}

/** An address or route destination as CIDR (`ip -j` prints host routes without /32). */
export const toCidr = (s: string) => (s.includes("/") ? s : `${s}/32`);

const sysctlKey = (iface: string, k: string) => `net.ipv4.conf.${iface}.${k}`;
const FORWARD = "net.ipv4.ip_forward";

async function readLink(runner: Runner, name: string): Promise<LinkState> {
  const r = await runner.run("ip", ["-j", "-d", "link", "show", "dev", name], {
    allowFailure: true,
  });
  if (r.code !== 0) {
    if (/does not exist/i.test(r.stderr)) return NO_LINK;
    throw new Error(`ip link show dev ${name}: ${r.stderr.trim()}`);
  }
  const l = (JSON.parse(r.stdout) as Array<
    {
      flags?: string[];
      mtu?: number;
      address?: string;
      ifalias?: string;
      linkinfo?: { info_kind?: string };
    }
  >)[0];
  if (!l) return NO_LINK;
  const a = await runner.run("ip", ["-j", "-4", "addr", "show", "dev", name]);
  const info = (JSON.parse(a.stdout || "[]") as Array<
    {
      addr_info?: Array<
        { family?: string; local?: string; prefixlen?: number }
      >;
    }
  >)[0];
  const addrs = (info?.addr_info ?? []).filter((x) =>
    x.family === "inet" && x.local
  ).map((x) => `${x.local}/${x.prefixlen ?? 32}`);
  return {
    exists: true,
    kind: l.linkinfo?.info_kind ?? "",
    mac: (l.address ?? "").toLowerCase(),
    mtu: l.mtu ?? 0,
    up: (l.flags ?? []).includes("UP"),
    addrs: addrs.sort(),
    alias: l.ifalias ?? "",
  };
}

async function readSysctl(runner: Runner, key: string): Promise<string> {
  const r = await runner.run("sysctl", ["-n", key], { allowFailure: true });
  return r.code === 0 ? r.stdout.trim() : "";
}

/** The main table's IPv4 routes, the default route left out (no network's route is one). */
export function parseRoutes(json: string): RouteState[] {
  const rs = JSON.parse(json || "[]") as Array<
    {
      dst?: string;
      dev?: string;
      prefsrc?: string;
      protocol?: string;
      type?: string;
    }
  >;
  return rs
    .filter((r) =>
      r.dst && r.dst !== "default" && r.dev &&
      (r.type ?? "unicast") === "unicast"
    )
    .map((r) => ({
      dst: toCidr(r.dst!),
      dev: r.dev!,
      src: r.prefsrc ?? "",
      proto: r.protocol ?? "boot",
    }));
}

/** `wg show <if> dump`: the interface (its private key is skipped) and its peers. */
export function parseWgConf(dump: string, publicKeyOf: string): WgState {
  const lines = dump.trim().split("\n").filter((l) => l);
  const head = (lines[0] ?? "").split("\t");
  const peers = new Map<string, WgPeerState>();
  for (const line of lines.slice(1)) {
    const f = line.split("\t");
    if (f.length < 8) continue;
    peers.set(f[0], {
      endpoint: f[2] === "(none)" ? "" : f[2],
      allowedIps: f[3] === "(none)"
        ? []
        : f[3].split(",").filter((x) => x).sort(),
      keepalive: f[7] === "off" ? 0 : Number(f[7]) || 0,
      handshake: Number(f[4]) || 0,
    });
  }
  return {
    publicKey: head.length >= 3 ? head[1] : publicKeyOf,
    listenPort: Number(head[2]) || 0,
    peers,
  };
}

/** Read what the host has of the network. */
export async function readHost(
  runner: Runner,
  spec: NetSpec,
): Promise<HostState> {
  const bridge = await readLink(runner, spec.bridge);
  const wg = await readLink(runner, spec.wg);
  const wgConf = wg.exists && wg.kind === "wireguard"
    ? parseWgConf(
      (await runner.run("wg", ["show", spec.wg, "dump"])).stdout,
      "",
    )
    : NO_WG;
  return {
    forwarding: await readSysctl(runner, FORWARD),
    bridge,
    proxyArp: bridge.exists
      ? await readSysctl(runner, sysctlKey(spec.bridge, "proxy_arp"))
      : "",
    proxyArpPvlan: bridge.exists
      ? await readSysctl(runner, sysctlKey(spec.bridge, "proxy_arp_pvlan"))
      : "",
    wg,
    wgConf,
    routes: parseRoutes(
      (await runner.run("ip", ["-j", "-4", "route", "show", "table", "main"]))
        .stdout,
    ),
    qos: await readQos(runner, spec, bridge.exists),
  };
}

/** The QoS tree's state: the IFB link (and its alias) and the bridge's qdiscs. */
async function readQos(
  runner: Runner,
  spec: NetSpec,
  bridge: boolean,
): Promise<QosState> {
  const ifb = await readLink(runner, ifbOf(spec));
  const tc = bridge
    ? parseQdiscs(
      (await runner.run("tc", ["-j", "qdisc", "show", "dev", spec.bridge]))
        .stdout,
    )
    : { root: "", ingress: false };
  return {
    ifb: ifb.exists,
    ifbKind: ifb.kind,
    ifbUp: ifb.up,
    alias: ifb.alias ?? "",
    ...tc,
  };
}

/** The network's IFB device: the spec's, else `ovq-<id>` beside the bridge (`ov-<id>`, or the old `rz-<id>`). */
export const ifbOf = (spec: Pick<NetSpec, "bridge" | "qos">) =>
  spec.qos?.ifb ?? `ovq-${spec.bridge.replace(/^[a-z]+-/, "")}`;

/** This host's WireGuard public key, from its private key file (`wg pubkey`). */
export async function publicKeyOf(
  runner: Runner,
  keyFile: string,
): Promise<string> {
  return (await runner.run("wg", ["pubkey"], {
    stdin: await Deno.readTextFile(keyFile),
  })).stdout.trim();
}

const sameList = (a: string[], b: string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);
const srcArgs = (src?: string) => (src ? ["src", src] : []);
const srcNote = (src?: string) => (src ? ` from ${src}` : "");
const peerName = (p: SpecPeer) => p.name || p.publicKey.slice(0, 8);

/**
 * The changes that bring the host in line with `spec`, in order. `publicKey`
 * is this host's (from the key file); it decides whether the key is set again.
 * `now` (ms) dates the peers' handshakes: a known peer with a fresh one keeps
 * the endpoint WireGuard learned (a peer behind NAT roams), so its endpoint
 * alone is no change, and a change to its other settings leaves it out.
 */
export function planNet(
  spec: NetSpec,
  s: HostState,
  publicKey: string,
  now: number = Date.now(),
): Change[] {
  const cs: Change[] = [];
  const add = (c: Change) => cs.push(c);
  const br = spec.bridge, wg = spec.wg;

  // The firewall first: default-deny is in place before the bridge exists. `nft -f` replaces the table atomically.
  add({
    what: `load ${spec.fwFile} (table inet ${spec.fwTable})`,
    cmd: "nft",
    args: ["-f", spec.fwFile],
    firewall: true,
  });
  if (s.forwarding !== "1") {
    add({
      what: "turn on IPv4 forwarding",
      cmd: "sysctl",
      args: ["-qw", `${FORWARD}=1`],
    });
  }

  // The bridge: the gateway's MAC and address, this host's edge address, proxy ARP, up.
  if (s.bridge.exists && s.bridge.kind !== "bridge") {
    throw new Error(`${br} exists and isn't a bridge`);
  }
  if (!s.bridge.exists) {
    add({
      what: `create bridge ${br}`,
      cmd: "ip",
      args: ["link", "add", br, "type", "bridge"],
      unless: `ip link show dev ${br} >/dev/null 2>&1`,
    });
  }
  if (s.bridge.mac !== spec.mac.toLowerCase()) {
    add({
      what: `set ${br} address ${spec.mac}`,
      cmd: "ip",
      args: ["link", "set", "dev", br, "address", spec.mac],
    });
  }
  const want = [
    `${spec.gateway}/32`,
    ...(spec.edge ? [`${spec.edge}/32`] : []),
  ];
  for (const a of want) {
    if (!s.bridge.addrs.includes(a)) {
      add({
        what: `add ${a} to ${br}`,
        cmd: "ip",
        args: ["addr", "replace", a, "dev", br],
      });
    }
  }
  const stale = s.bridge.addrs.filter((a) => !want.includes(a));
  for (const a of stale) {
    add({
      what: `remove ${a} from ${br}`,
      cmd: "ip",
      args: ["addr", "del", a, "dev", br],
      remove: true,
    });
  }
  if (s.proxyArp !== "1") {
    add({
      what: `turn on proxy_arp on ${br}`,
      cmd: "sysctl",
      args: ["-qw", `${sysctlKey(br, "proxy_arp")}=1`],
    });
  }
  if (s.proxyArpPvlan !== "1") {
    add({
      what: `turn on proxy_arp_pvlan on ${br}`,
      cmd: "sysctl",
      args: ["-qw", `${sysctlKey(br, "proxy_arp_pvlan")}=1`],
    });
  }
  if (!s.bridge.up) {
    add({
      what: `bring ${br} up`,
      cmd: "ip",
      args: ["link", "set", "dev", br, "up"],
    });
  }

  // WireGuard: the key and port, then only the peers that differ (sessions stay), MTU, up.
  if (s.wg.exists && s.wg.kind !== "wireguard") {
    throw new Error(`${wg} exists and isn't a WireGuard interface`);
  }
  if (!s.wg.exists) {
    add({
      what: `create WireGuard interface ${wg}`,
      cmd: "ip",
      args: ["link", "add", wg, "type", "wireguard"],
      unless: `ip link show dev ${wg} >/dev/null 2>&1`,
    });
  }
  const keyArgs: string[] = [], keyWhat: string[] = [];
  if (s.wgConf.listenPort !== spec.listenPort) {
    keyArgs.push("listen-port", String(spec.listenPort)),
      keyWhat.push(`port ${spec.listenPort}`);
  }
  if (!publicKey || s.wgConf.publicKey !== publicKey) {
    keyArgs.push("private-key", spec.keyFile), keyWhat.push("key");
  }
  if (keyArgs.length) {
    add({
      what: `configure ${wg}: ${keyWhat.join(", ")}`,
      cmd: "wg",
      args: ["set", wg, ...keyArgs],
    });
  }
  const wanted = new Set<string>();
  for (
    const p of [...spec.peers].sort((a, b) =>
      a.publicKey.localeCompare(b.publicKey)
    )
  ) {
    wanted.add(p.publicKey);
    const h = s.wgConf.peers.get(p.publicKey);
    // A fresh handshake from somewhere else: WireGuard learned where the peer is now; keep it.
    const learned = !!h && h.endpoint !== "" && h.endpoint !== p.endpoint &&
      isFresh(handshakeAge(h.handshake, now));
    // Only the endpoint differs (or nothing does).
    const roam = !!h && sameList(h.allowedIps, p.allowedIps) &&
      h.keepalive === p.keepalive;
    if (roam && (h!.endpoint === p.endpoint || learned)) continue;
    add({
      what: roam
        ? `set peer ${peerName(p)} endpoint on ${wg} (${
          h?.endpoint || "none"
        } → ${p.endpoint})`
        : `${h ? "update" : "add"} peer ${peerName(p)} on ${wg}${
          learned ? ` (keeps its learned endpoint ${h!.endpoint})` : ""
        }`,
      ...(roam ? { roam } : {}),
      cmd: "wg",
      args: [
        "set",
        wg,
        "peer",
        p.publicKey,
        ...(learned ? [] : ["endpoint", p.endpoint]),
        "allowed-ips",
        p.allowedIps.join(","),
        "persistent-keepalive",
        String(p.keepalive || "off"),
      ],
    });
  }
  for (const k of [...s.wgConf.peers.keys()].sort()) {
    if (!wanted.has(k)) {
      add({
        what: `remove peer ${k.slice(0, 8)} from ${wg}`,
        cmd: "wg",
        args: ["set", wg, "peer", k, "remove"],
        remove: true,
      });
    }
  }
  if (s.wg.mtu !== spec.mtu) {
    add({
      what: `set ${wg} mtu ${spec.mtu}`,
      cmd: "ip",
      args: ["link", "set", "dev", wg, "mtu", String(spec.mtu)],
    });
  }
  if (!s.wg.up) {
    add({
      what: `bring ${wg} up`,
      cmd: "ip",
      args: ["link", "set", "dev", wg, "up"],
    });
  }

  // Routes: the subnet into WireGuard, this host's VMs as /32s on the bridge (more specific; proto static,
  // as nox-host marked them). A removed address flushed the routes sourced from it: plan them as missing.
  const routes = s.routes.filter((r) =>
    !(r.src && stale.includes(`${r.src}/32`))
  );
  const sub = routes.find((r) => r.dst === spec.subnet);
  if (
    !sub || sub.dev !== wg || sub.src !== (spec.edge ?? "") ||
    sub.proto === "static"
  ) {
    add({
      what: `route ${spec.subnet} via ${wg}${srcNote(spec.edge)}`,
      cmd: "ip",
      args: ["route", "replace", spec.subnet, "dev", wg, ...srcArgs(spec.edge)],
    });
  }
  const keep = new Set(spec.local.map(toCidr));
  const onBridge = new Map(
    routes.filter((r) => r.dev === br && r.proto === "static").map((
      r,
    ) => [r.dst, r]),
  );
  for (const ip of [...spec.local].sort()) {
    const dst = toCidr(ip), r = onBridge.get(dst);
    if (!r || r.src !== (spec.edge ?? "")) {
      add({
        what: `route ${dst} on ${br}${srcNote(spec.edge)}`,
        cmd: "ip",
        args: [
          "route",
          "replace",
          dst,
          "dev",
          br,
          "proto",
          "static",
          ...srcArgs(spec.edge),
        ],
      });
    }
  }
  // Anything else into WireGuard is a subnet the network had before (a resize); stale VM routes on the bridge go.
  for (
    const r of routes.filter((r) => r.dev === wg && r.dst !== spec.subnet).sort(
      (a, b) => a.dst.localeCompare(b.dst),
    )
  ) {
    add({
      what: `remove route ${r.dst} via ${wg}`,
      cmd: "ip",
      args: ["route", "del", r.dst, "dev", wg],
      remove: true,
    });
  }
  for (const dst of [...onBridge.keys()].sort()) {
    if (!keep.has(dst)) {
      add({
        what: `remove route ${dst} on ${br}`,
        cmd: "ip",
        args: ["route", "del", dst, "dev", br, "proto", "static"],
        remove: true,
      });
    }
  }
  // QoS last: the bridge it hangs on is up.
  cs.push(...planQos(br, ifbOf(spec), spec.qos, s.qos ?? NO_QOS));
  return cs;
}

/** Run a plan. A removal whose target is already gone isn't an error (the check after the run says if it stayed). */
export async function runPlan(runner: Runner, cs: Change[]): Promise<void> {
  for (const c of cs) {
    try {
      await runner.run(c.cmd, c.args, { allowFailure: c.remove });
    } catch (e) {
      const hint = c.qos && e instanceof CommandError &&
        qosHint(e.result.stderr);
      if (hint) throw new Error(`${(e as Error).message} (${hint})`);
      throw e;
    }
  }
}

/** What {@link netUp} did: the changes it ran, and peers whose endpoint differed again when read after. */
export interface NetUpResult {
  changed: Change[];
  /** Endpoint-only peer differences after the run: the peer roamed (WireGuard follows its packets). Not an error. */
  roamed: Change[];
}

/**
 * Bring the host in line with `spec`, then read it again: anything still
 * different (the firewall load aside, which always runs, and a peer's
 * endpoint alone, which WireGuard updates as the peer roams) is an error.
 * `now` gives the time (ms) the peers' handshakes are dated against.
 */
export async function netUp(
  runner: Runner,
  spec: NetSpec,
  now: () => number = Date.now,
): Promise<NetUpResult> {
  const pub = await publicKeyOf(runner, spec.keyFile);
  const changed = planNet(spec, await readHost(runner, spec), pub, now());
  await runPlan(runner, changed);
  const left = planNet(spec, await readHost(runner, spec), pub, now()).filter((
    c,
  ) => !c.firewall);
  const still = left.filter((c) => !c.roam);
  if (still.length) {
    throw new Error(
      `${spec.name}: still differs after apply: ${
        still.map((c) => c.what).join("; ")
      }`,
    );
  }
  return { changed, roamed: left.filter((c) => c.roam) };
}

/** What {@link netUp} would change, changing nothing (the firewall load is left out: it always runs). */
export async function netCheck(
  runner: Runner,
  spec: NetSpec,
  now: () => number = Date.now,
): Promise<Change[]> {
  return planNet(
    spec,
    await readHost(runner, spec),
    await publicKeyOf(runner, spec.keyFile),
    now(),
  ).filter((c) => !c.firewall);
}

/** The links' names a host had before (`OLD_IFACES` in net.ts). */
export interface LinkNames {
  bridge: string;
  wg: string;
}

/**
 * The real name of the link `name` finds, or null: `ip` resolves an altname
 * too, so after a move the old name finds the new link.
 */
export async function linkName(
  runner: Runner,
  name: string,
): Promise<string | null> {
  const r = await runner.run("ip", ["-j", "-d", "link", "show", "dev", name], {
    allowFailure: true,
  });
  if (r.code !== 0) {
    if (/does not exist/i.test(r.stderr)) return null;
    throw new Error(`ip link show dev ${name}: ${r.stderr.trim()}`);
  }
  return (JSON.parse(r.stdout) as Array<{ ifname?: string }>)[0]?.ifname ??
    null;
}

/** A link's altnames (none when it doesn't exist). */
async function altnamesOf(runner: Runner, name: string): Promise<string[]> {
  const r = await runner.run("ip", ["-j", "-d", "link", "show", "dev", name], {
    allowFailure: true,
  });
  if (r.code !== 0) return [];
  return (JSON.parse(r.stdout) as Array<{ altnames?: string[] }>)[0]
    ?.altnames ?? [];
}

/** A link to rename: the old name, the new one. */
export type Move = [from: string, to: string];

/**
 * The links to move, WireGuard first: those a link has the old name of (its
 * real name, not an altname) and none has the new name of. `leftover` lists an
 * old link beside a new one of the same kind: nothing renames it; leave
 * deletes it.
 */
export async function pendingMoves(
  runner: Runner,
  spec: Pick<NetSpec, "bridge" | "wg">,
  old: LinkNames,
): Promise<{ moves: Move[]; leftover: string[] }> {
  const moves: Move[] = [], leftover: string[] = [];
  for (const [from, to] of [[old.wg, spec.wg], [old.bridge, spec.bridge]]) {
    if (from === to || (await linkName(runner, from)) !== from) continue;
    if ((await linkName(runner, to)) === null) moves.push([from, to]);
    else leftover.push(from);
  }
  return { moves, leftover };
}

/** A spec whose link names are the old ones for each move not done yet (what `check` plans against). */
export function specBefore(spec: NetSpec, moves: Move[]): NetSpec {
  const back = (n: string) => moves.find(([, to]) => to === n)?.[0] ?? n;
  return { ...spec, bridge: back(spec.bridge), wg: back(spec.wg) };
}

/** The firewall text with each quoted link name swapped (the network's table, for the old names). */
export function swapLinkNames(text: string, pairs: Move[]): string {
  let out = text;
  for (const [a, b] of pairs) out = out.replaceAll(`"${a}"`, `"${b}"`);
  return out;
}

const routeArgs = (r: RouteState, dev: string) => [
  "route",
  "replace",
  r.dst,
  "dev",
  dev,
  "proto",
  r.proto,
  ...srcArgs(r.src),
];

/** What {@link netUpMoving} did: {@link netUp}'s result, and each link it renamed (`old → new`). */
export interface MoveUpResult extends NetUpResult {
  moved: string[];
  /** An old link left beside a new one of its kind (see {@link pendingMoves}). */
  leftover: string[];
  /** The links' names the host has now: the new ones, or the old ones when it stayed on them. */
  links: LinkNames;
  /** Why the host stayed on its old names (it refuses altnames), when it did. */
  stayed?: string;
}

/**
 * {@link netUp}, after moving the host's links off their old names, if it
 * has them. In order: check the new firewall (`nft -c`; a failure renames
 * nothing); make sure the kernel takes altnames (on a refusal the host stays
 * on its old names, since whatever names them would stop finding them: it is
 * brought in line on them, with the firewall for them, and `stayed` says
 * why; the next apply tries again); save the old
 * links' routes; for WireGuard then the bridge, take it down, rename it and
 * give it its old name as an altname; load the new firewall while both are
 * down, so the default deny never lapses; set them up. Any failure up to
 * here renames them back, loads the firewall for the old names, sets them up,
 * puts the routes back and raises. Then {@link netUp}, which puts the routes
 * back on the new names; if it fails, the move stands (it isn't why), the
 * saved routes are put back on the new names and the error is raised, as any
 * failed apply.
 */
export async function netUpMoving(
  runner: Runner,
  spec: NetSpec,
  old: LinkNames,
  now: () => number = Date.now,
): Promise<MoveUpResult> {
  const { moves, leftover } = await pendingMoves(runner, spec, old);
  const links = { bridge: spec.bridge, wg: spec.wg };
  if (!moves.length) {
    return { ...(await netUp(runner, spec, now)), moved: [], leftover, links };
  }
  const what = moves.map(([f, t]) => `${f} → ${t}`).join(", ");
  const check = await runner.run("nft", ["-c", "-f", spec.fwFile], {
    allowFailure: true,
  });
  if (check.code !== 0) {
    throw new Error(
      `${spec.name}: the new firewall doesn't load (${
        check.stderr.trim() || `nft exit ${check.code}`
      }); ${what} not renamed`,
    );
  }
  // A throwaway altname on the old WireGuard link: the kernel (5.5+) must take them. One left by
  // a run that stopped half-way goes first, so it isn't read as a refusal.
  const probe = `ovt-${moves[0][1].replace(/^[a-z]+-/, "")}`.slice(0, 15);
  await runner.run(
    "ip",
    ["link", "property", "del", "dev", moves[0][0], "altname", probe],
    { allowFailure: true },
  );
  const pr = await runner.run(
    "ip",
    ["link", "property", "add", "dev", moves[0][0], "altname", probe],
    { allowFailure: true },
  );
  if (pr.code !== 0) {
    return await stayOnOld(
      runner,
      spec,
      moves,
      `this host refuses altnames (${
        pr.stderr.trim() || `ip exit ${pr.code}`
      }; Linux 5.5+ has them), so VMs naming ${old.bridge} would lose it; ${what} not renamed`,
      leftover,
      now,
    );
  }
  await runner.run(
    "ip",
    ["link", "property", "del", "dev", moves[0][0], "altname", probe],
    { allowFailure: true },
  );
  const saved = parseRoutes(
    (await runner.run("ip", ["-j", "-4", "route", "show", "table", "main"]))
      .stdout,
  ).filter((r) => moves.some(([from]) => r.dev === from));
  const renamed: Move[] = [];
  try {
    for (const [from, to] of moves) {
      await runner.run("ip", ["link", "set", "dev", from, "down"]);
      await runner.run("ip", ["link", "set", "dev", from, "name", to]);
      renamed.push([from, to]);
      await runner.run("ip", [
        "link",
        "property",
        "add",
        "dev",
        to,
        "altname",
        from,
      ]);
    }
    await runner.run("nft", ["-f", spec.fwFile]);
    for (const [, to] of moves) {
      await runner.run("ip", ["link", "set", "dev", to, "up"]);
    }
  } catch (e) {
    const errs = await moveBack(runner, spec, moves, renamed, saved);
    throw new Error(
      `${spec.name}: moving ${what} failed (${
        (e as Error).message
      }); renamed back${errs.length ? `, but: ${errs.join("; ")}` : ""}`,
    );
  }
  try {
    return {
      ...(await netUp(runner, spec, now)),
      moved: [what],
      leftover,
      links,
    };
  } catch (e) {
    const to = new Map(moves);
    for (const r of saved) {
      await runner.run("ip", routeArgs(r, to.get(r.dev) ?? r.dev), {
        allowFailure: true,
      });
    }
    throw e;
  }
}

/** The firewall for the old link names, beside the network's own (`fw.nft` is what a moved host loads). */
export const oldNamesFw = (fwFile: string) =>
  `${fwFile.replace(/\.nft$/, "")}.old-names.nft`;

/**
 * Write {@link oldNamesFw}: the network's firewall with each move's new link
 * name swapped back to its old one. Returns the spec on the old names, with
 * that firewall (what a host that hasn't moved runs, now and at boot).
 */
export async function writeOldNamesFw(
  spec: NetSpec,
  moves: Move[],
): Promise<NetSpec> {
  const fwFile = oldNamesFw(spec.fwFile);
  await Deno.writeTextFile(
    fwFile,
    swapLinkNames(
      await Deno.readTextFile(spec.fwFile),
      moves.map(([from, to]) => [to, from]),
    ),
    { mode: 0o600 },
  );
  return { ...specBefore(spec, moves), fwFile };
}

/**
 * Bring the host in line on the links' old names (a host that can't keep
 * them as altnames): the plan against the old links, with the network's
 * firewall rewritten for them so the default deny holds on the links there are.
 */
async function stayOnOld(
  runner: Runner,
  spec: NetSpec,
  moves: Move[],
  stayed: string,
  leftover: string[],
  now: () => number,
): Promise<MoveUpResult> {
  const before = await writeOldNamesFw(spec, moves);
  return {
    ...(await netUp(runner, before, now)),
    moved: [],
    leftover,
    links: { bridge: before.bridge, wg: before.wg },
    stayed,
  };
}

/** Undo a partial move: rename back, the firewall for the old names, up, the saved routes. Returns what failed. */
async function moveBack(
  runner: Runner,
  spec: NetSpec,
  moves: Move[],
  renamed: Move[],
  saved: RouteState[],
): Promise<string[]> {
  const errs: string[] = [];
  const step = async (args: string[], cmd = "ip", stdin?: string) => {
    const r = await runner.run(cmd, args, { allowFailure: true, stdin });
    if (r.code !== 0) {
      errs.push(`${cmd} ${args.join(" ")}: ${r.stderr.trim() || r.code}`);
    }
  };
  for (const [from, to] of [...renamed].reverse()) {
    await step(["link", "set", "dev", to, "down"]);
    await runner.run("ip", [
      "link",
      "property",
      "del",
      "dev",
      to,
      "altname",
      from,
    ], {
      allowFailure: true,
    });
    await step(["link", "set", "dev", to, "name", from]);
  }
  let fw = "";
  try {
    fw = swapLinkNames(
      await Deno.readTextFile(spec.fwFile),
      moves.map(([from, to]) => [to, from]),
    );
  } catch (e) {
    errs.push(`read ${spec.fwFile}: ${(e as Error).message}`);
  }
  if (fw) await step(["-f", "-"], "nft", fw);
  for (const [from] of moves) await step(["link", "set", "dev", from, "up"]);
  for (const r of saved) await step(routeArgs(r, r.dev));
  return errs;
}

/**
 * Give the network's links their old names as altnames, so a VM spec, a
 * route or a migration that still names `rz-<id>` finds the link. Adds only
 * what's missing; returns a warning for each the host refused.
 */
export async function ensureAltnames(
  runner: Runner,
  spec: Pick<NetSpec, "bridge" | "wg">,
  old: LinkNames,
): Promise<{ added: string[]; refused: string[] }> {
  const added: string[] = [], refused: string[] = [];
  for (const [link, alt] of [[spec.wg, old.wg], [spec.bridge, old.bridge]]) {
    if (link === alt || (await linkName(runner, link)) !== link) continue;
    if ((await altnamesOf(runner, link)).includes(alt)) continue;
    const r = await runner.run(
      "ip",
      ["link", "property", "add", "dev", link, "altname", alt],
      { allowFailure: true },
    );
    if (r.code === 0) added.push(`${alt} on ${link}`);
    else refused.push(`${alt} on ${link}: ${r.stderr.trim() || r.code}`);
  }
  return { added, refused };
}

/** Delete links with these exact names (not ones an altname finds); returns what went. Never fails. */
export async function deleteLinks(
  runner: Runner,
  names: string[],
): Promise<string[]> {
  const done: string[] = [];
  for (const n of names) {
    if ((await linkName(runner, n).catch(() => null)) !== n) continue;
    if (
      (await runner.run("ip", ["link", "del", "dev", n], {
        allowFailure: true,
      })).code === 0
    ) done.push(n);
  }
  return done;
}

/** Take down what {@link netUp} made: the firewall table, WireGuard, the QoS IFB and the bridge (routes and qdiscs go with the links). Never fails. */
export async function netDown(
  runner: Runner,
  spec: Pick<NetSpec, "bridge" | "wg" | "fwTable" | "qos">,
): Promise<string[]> {
  const done: string[] = [];
  if (
    (await runner.run("nft", ["list", "table", "inet", spec.fwTable], {
      allowFailure: true,
    })).code === 0
  ) {
    if (
      (await runner.run("nft", ["delete", "table", "inet", spec.fwTable], {
        allowFailure: true,
      })).code === 0
    ) done.push(`table inet ${spec.fwTable}`);
  }
  for (const l of [spec.wg, ifbOf(spec), spec.bridge]) {
    if (
      (await runner.run("ip", ["link", "show", "dev", l], {
        allowFailure: true,
      })).code !== 0
    ) continue;
    if (
      (await runner.run("ip", ["link", "del", "dev", l], {
        allowFailure: true,
      })).code === 0
    ) done.push(l);
  }
  return done;
}

/**
 * The script the network's unit runs at boot: the plan against an empty host,
 * as idempotent shell (a link is made only when missing; the rest are
 * replaces and sets), so running it again on a host that has the network is
 * harmless. With `altnames`, it ends by giving the links those old names
 * (`|| true`: one there already, or a kernel without them, doesn't stop it).
 */
export function renderBootScript(spec: NetSpec, altnames?: LinkNames): string {
  const lines = planNet(spec, EMPTY_HOST, "").map((c) => {
    const cmd = [c.cmd, ...c.args].map(shQuote).join(" ");
    // A removal (the QoS tree's, before it's loaded again) finds nothing at boot.
    if (c.remove) return `${cmd} 2>/dev/null || true`;
    return c.unless ? `${c.unless} || ${cmd}` : cmd;
  });
  if (altnames) {
    for (
      const [link, alt] of [[spec.wg, altnames.wg], [
        spec.bridge,
        altnames.bridge,
      ]]
    ) {
      if (link === alt) continue;
      lines.push(
        `${
          ["ip", "link", "property", "add", "dev", link, "altname", alt].map(
            shQuote,
          ).join(" ")
        } || true`,
      );
    }
  }
  return `#!/bin/sh
# Managed by @ehazlett/network/overlay — do not edit. Brings overlay network ${spec.name} up at boot.
set -e
${lines.join("\n")}
`;
}
