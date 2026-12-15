/**
 * Tests only: a {@link Runner} that keeps a Linux host's network state (links,
 * addresses, routes, sysctls, WireGuard, nft tables, systemd units) and
 * answers `ip -j`, `wg show … dump` and `sysctl -n` in the shapes iproute2,
 * wireguard-tools and procps print (checked against iproute2 6.1): host routes
 * without `/32`, no `protocol` for proto boot, the source as `prefsrc`, a
 * bridge with no ports UP but `operstate` DOWN, `(none)` and `off` in dumps.
 * Like the kernel, deleting an address flushes the routes sourced from it,
 * deleting a link its addresses and routes, and setting a link down its
 * routes. A link is found by its name or an altname; a rename keeps its
 * ifindex, so its ports (taps, enslaved by ifindex), addresses, sysctls and
 * WireGuard state go with it. Any command it doesn't know (nox-host included)
 * fails the test, and {@link FakeHost.failOnce} makes a command fail once.
 *
 * @module
 */
import {
  CommandError,
  type CommandResult,
  type Runner,
  type RunOptions,
} from "./exec.ts";

export interface FakeLink {
  kind: string;
  /** Other names the link answers to (`ip link property add ... altname`). */
  altnames?: string[];
  /** A port's bridge, by ifindex (a VM's tap). */
  master?: number;
  mac: string;
  mtu: number;
  up: boolean;
  addrs: string[];
  /** `ip link set dev … alias …` (ifalias). */
  alias?: string;
  /** Its qdiscs, classes and filters (`tc`); gone with the link. */
  tc?: FakeTc;
}
/** A link's tc state, as lines of what was added. */
export interface FakeTc {
  /** The root qdisc as `<kind> <handle>`; none: noqueue. */
  root?: string;
  ingress: boolean;
  /** Child qdiscs (`<parent> <handle> <kind> <args>`), classes and filters, as added. */
  qdiscs: string[];
  /** `<classid> <args>`; a class under another class is in `parents` too. */
  classes: string[];
  filters: string[];
  /** A nested class's parent class, by classid. */
  parents?: Record<string, string>;
}
export interface FakeRoute {
  dst: string;
  dev: string;
  src: string;
  proto: string;
}
export interface FakePeer {
  endpoint: string;
  allowedIps: string[];
  keepalive: number;
  /** Latest handshake, epoch seconds (0 or absent: never). */
  handshake?: number;
}
export interface FakeWg {
  privateKey: string;
  port: number;
  peers: Map<string, FakePeer>;
}

/** A WireGuard-shaped key (44 base64 characters) made from `seed`. */
export function fakeKey(seed: string): string {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    let h = 2166136261 ^ i;
    for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
    b[i] = h & 0xff;
  }
  return btoa(String.fromCharCode(...b));
}

/** The public key the fake's `wg pubkey` gives for a private key. */
export const fakePub = (priv: string) => fakeKey(`pub:${priv.trim()}`);

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string, code = 1): CommandResult => ({
  code,
  stdout: "",
  stderr,
});

export class FakeHost implements Runner {
  links = new Map<string, FakeLink>([["eth0", {
    kind: "",
    mac: "52:54:00:12:34:56",
    mtu: 1500,
    up: true,
    addrs: ["192.168.1.10/24"],
  }]]);
  routes: FakeRoute[] = [
    { dst: "default", dev: "eth0", src: "", proto: "dhcp" },
    {
      dst: "192.168.1.0/24",
      dev: "eth0",
      src: "192.168.1.10",
      proto: "kernel",
    },
  ];
  sysctls = new Map<string, string>([["net.ipv4.ip_forward", "0"]]);
  wg = new Map<string, FakeWg>();
  tables = new Set<string>();
  active = new Set<string>();
  /** Every command run, as `cmd arg …`. */
  log: string[] = [];
  /** One-shot failures: the next command matching a pattern fails with its message. */
  private failures: { re: RegExp; stderr: string }[] = [];
  private nextIndex = 10;

  /** Make the next command whose `cmd arg …` matches `re` fail (exit 2) with `stderr`, once. */
  failOnce(
    re: RegExp,
    stderr = "RTNETLINK answers: Operation not permitted",
  ): void {
    this.failures.push({ re, stderr });
  }

  /** Add a VM's tap, up and enslaved to `bridge` (by its ifindex, as the kernel holds it). */
  addTap(name: string, bridge: string): void {
    const br = this.link(bridge);
    if (!br) throw new Error(`fake host: no bridge ${bridge}`);
    this.links.set(name, {
      kind: "tun",
      mac: "fe:00:00:00:00:01",
      mtu: 1500,
      up: true,
      addrs: [],
      master: this.indexOf(bridge),
    });
  }

  /** The name of the bridge a port is enslaved to now, or null. */
  masterOf(port: string): string | null {
    const m = this.links.get(port)?.master;
    if (m === undefined) return null;
    for (const n of this.links.keys()) if (this.indexOf(n) === m) return n;
    return null;
  }

  /** Each link's ifindex, kept beside it (so a rename keeps it), given on first ask. */
  private ifindexes = new WeakMap<FakeLink, number>();
  private indexOf(name: string): number {
    const l = this.links.get(name)!;
    if (!this.ifindexes.has(l)) this.ifindexes.set(l, this.nextIndex++);
    return this.ifindexes.get(l)!;
  }

  /** The commands that changed something (not reads). */
  mutations(): string[] {
    const reads = [
      /^ip (-j |-o |-4 )*(-d )?(link|addr|route) (show|get)/,
      /^ip -4 route get/,
      /^wg (show|pubkey|genkey)/,
      /^sysctl -n/,
      /^nft list/,
      /^systemctl (is-active|show)/,
      /^ss /,
      /^tc -j /,
      /^sh -c/,
      /^cat /,
    ];
    return this.log.filter((l) => !reads.some((r) => r.test(l)));
  }

  run(
    cmd: string,
    args: string[],
    opts: RunOptions = {},
  ): Promise<CommandResult> {
    const line = [cmd, ...args].join(" ");
    this.log.push(line);
    let r: CommandResult;
    const f = this.failures.findIndex((x) => x.re.test(line));
    try {
      if (f >= 0) {
        r = fail(this.failures[f].stderr, 2);
        this.failures.splice(f, 1);
      } else r = this.exec(cmd, args, opts);
    } catch (e) {
      return Promise.reject(e);
    }
    if (r.code !== 0 && !opts.allowFailure) {
      return Promise.reject(new CommandError(cmd, args, r));
    }
    return Promise.resolve(r);
  }

  private exec(cmd: string, a: string[], opts: RunOptions): CommandResult {
    switch (cmd) {
      case "ip":
        return this.ip(a);
      case "wg":
        return this.wgCmd(a, opts);
      case "sysctl":
        return this.sysctl(a);
      case "nft":
        return this.nft(a, opts);
      case "tc":
        return this.tcCmd(a);
      case "systemctl":
        return this.systemctl(a);
      case "ss": {
        // A WireGuard interface's socket is the kernel's: no users:(...).
        const port = /sport = :(\d+)/.exec(a.join(" "))?.[1];
        const wg = [...this.wg.values()].some((w) => String(w.port) === port);
        return ok(wg ? `UNCONN 0 0 0.0.0.0:${port} 0.0.0.0:*\n` : "");
      }
      case "sh":
        return ok("/usr/bin/x\n"); // command -v: every tool is installed
      case "cat":
        return ok('ID=debian\nVERSION_ID="12"\n');
    }
    throw new Error(`fake host: unexpected command ${cmd} ${a.join(" ")}`);
  }

  /** The link named `name`, or the one with it as an altname, as the kernel resolves a name. */
  private link(name: string): FakeLink | undefined {
    return this.links.get(name) ?? this.links.get(this.realName(name) ?? "");
  }

  /** A name's link's real name (itself, or the link it's an altname of). */
  private realName(name: string): string | undefined {
    if (this.links.has(name)) return name;
    for (const [n, l] of this.links) if (l.altnames?.includes(name)) return n;
    return undefined;
  }

  private ip(a: string[]): CommandResult {
    const s = a.join(" ");
    let m: RegExpMatchArray | null;
    if ((m = s.match(/^-j -d link show dev (\S+)$/))) {
      const l = this.link(m[1]);
      if (!l) return fail(`Device "${m[1]}" does not exist.`);
      const name = this.realName(m[1])!;
      const idx = this.indexOf(name);
      const ports = [...this.links.values()].some((p) =>
        p.master === idx && p.up
      );
      const flags = [
        "BROADCAST",
        "MULTICAST",
        ...(l.up ? ["UP"] : []),
        ...(l.up && (l.kind !== "bridge" || ports) ? ["LOWER_UP"] : []),
      ];
      const operstate = !l.up
        ? "DOWN"
        : l.kind === "bridge"
        ? "DOWN"
        : l.kind === "wireguard"
        ? "UNKNOWN"
        : "UP";
      return ok(JSON.stringify([{
        ifindex: idx,
        ifname: name,
        flags,
        mtu: l.mtu,
        qdisc: "noqueue",
        operstate,
        linkmode: "DEFAULT",
        group: "default",
        link_type: l.kind === "wireguard" ? "none" : "ether",
        ...(l.kind === "wireguard"
          ? {}
          : { address: l.mac, broadcast: "ff:ff:ff:ff:ff:ff" }),
        ...(l.kind ? { linkinfo: { info_kind: l.kind, info_data: {} } } : {}),
        ...(l.altnames?.length ? { altnames: [...l.altnames] } : {}),
        ...(l.alias ? { ifalias: l.alias } : {}),
      }]));
    }
    if ((m = s.match(/^-o link show dev (\S+)$/))) {
      const l = this.link(m[1]);
      if (!l) return fail(`Device "${m[1]}" does not exist.`);
      return ok(
        `5: ${this.realName(m[1])}: <POINTOPOINT,NOARP${
          l.up ? ",UP,LOWER_UP" : ""
        }> mtu ${l.mtu} qdisc noqueue state UNKNOWN\n`,
      );
    }
    if ((m = s.match(/^link show dev (\S+)$/))) {
      return this.link(m[1])
        ? ok(`5: ${m[1]}: <UP>\n`)
        : fail(`Device "${m[1]}" does not exist.`);
    }
    if ((m = s.match(/^-j -4 addr show dev (\S+)$/))) {
      const l = this.link(m[1]);
      if (!l) return fail(`Device "${m[1]}" does not exist.`);
      const addr_info = l.addrs.map((x) => ({
        family: "inet",
        local: x.split("/")[0],
        prefixlen: Number(x.split("/")[1]),
        scope: "global",
        label: m![1],
        valid_life_time: 4294967295,
        preferred_life_time: 4294967295,
      }));
      return ok(
        JSON.stringify([{
          ifindex: 5,
          ifname: m[1],
          flags: l.up ? ["UP"] : [],
          mtu: l.mtu,
          operstate: "DOWN",
          addr_info,
        }]),
      );
    }
    if (s === "-j -4 route show table main") {
      return ok(JSON.stringify(this.routes.map((r) => ({
        dst: r.dst.endsWith("/32") ? r.dst.slice(0, -3) : r.dst,
        ...(r.dst === "default" ? { gateway: "192.168.1.1" } : {}),
        dev: r.dev,
        ...(r.proto === "boot" ? {} : { protocol: r.proto }),
        ...(r.dst === "default" ? {} : { scope: "link" }),
        ...(r.src ? { prefsrc: r.src } : {}),
        flags: [],
      }))));
    }
    if (s === "-4 route get 1.1.1.1") {
      return ok(
        "1.1.1.1 via 192.168.1.1 dev eth0 src 192.168.1.10 uid 0\n    cache\n",
      );
    }
    if ((m = s.match(/^link set dev (\S+) alias (.*)$/))) {
      const l = this.link(m[1]);
      if (!l) return fail(`Cannot find device "${m[1]}"`);
      l.alias = m[2];
      return ok();
    }
    if ((m = s.match(/^link add (\S+) type (bridge|wireguard|ifb)$/))) {
      if (this.link(m[1])) return fail("RTNETLINK answers: File exists", 2);
      this.links.set(m[1], {
        kind: m[2],
        mac: m[2] === "bridge" ? "aa:bb:cc:00:00:01" : "",
        mtu: m[2] === "bridge" ? 1500 : 1420,
        up: false,
        addrs: [],
      });
      if (m[2] === "wireguard") {
        this.wg.set(m[1], { privateKey: "", port: 0, peers: new Map() });
      }
      return ok();
    }
    if ((m = s.match(/^link set dev (\S+) (address|mtu) (\S+)$/))) {
      const l = this.link(m[1]);
      if (!l) return fail(`Cannot find device "${m[1]}"`);
      if (m[2] === "address") l.mac = m[3].toLowerCase();
      else l.mtu = Number(m[3]);
      return ok();
    }
    if ((m = s.match(/^link set dev (\S+) (up|down)$/))) {
      const l = this.link(m[1]);
      if (!l) return fail(`Cannot find device "${m[1]}"`);
      l.up = m[2] === "up";
      // Like the kernel: an IPv4 route through a link that goes down goes.
      if (!l.up) {
        const n = this.realName(m[1]);
        this.routes = this.routes.filter((r) => r.dev !== n);
      }
      return ok();
    }
    if ((m = s.match(/^link set dev (\S+) name (\S+)$/))) {
      const from = this.realName(m[1]), to = m[2];
      const l = from ? this.links.get(from) : undefined;
      if (!l || !from) return fail(`Cannot find device "${m[1]}"`);
      if (l.up) return fail("RTNETLINK answers: Device or resource busy", 2);
      if (this.realName(to)) return fail("RTNETLINK answers: File exists", 2);
      this.indexOf(from);
      this.links.delete(from);
      this.links.set(to, l);
      const w = this.wg.get(from);
      if (w) this.wg.delete(from), this.wg.set(to, w);
      for (const [k, v] of [...this.sysctls]) {
        const pre = `net.ipv4.conf.${from}.`;
        if (k.startsWith(pre)) {
          this.sysctls.delete(k);
          this.sysctls.set(`net.ipv4.conf.${to}.${k.slice(pre.length)}`, v);
        }
      }
      for (const r of this.routes) if (r.dev === from) r.dev = to;
      return ok();
    }
    if ((m = s.match(/^link property (add|del) dev (\S+) altname (\S+)$/))) {
      const l = this.link(m[2]);
      if (!l) return fail(`Cannot find device "${m[2]}"`);
      const alt = l.altnames ?? [];
      if (m[1] === "add") {
        if (this.realName(m[3])) {
          return fail("RTNETLINK answers: File exists", 2);
        }
        l.altnames = [...alt, m[3]];
      } else {
        if (!alt.includes(m[3])) {
          return fail("RTNETLINK answers: No such file or directory", 2);
        }
        l.altnames = alt.filter((x) => x !== m![3]);
      }
      return ok();
    }
    if ((m = s.match(/^link del dev (\S+)$/))) {
      const n = this.realName(m[1]);
      const l = n ? this.links.get(n) : undefined;
      if (!l || !n) return fail(`Cannot find device "${m[1]}"`);
      for (const x of [...l.addrs]) this.dropAddr(n, x);
      this.links.delete(n);
      this.wg.delete(n);
      this.routes = this.routes.filter((r) => r.dev !== n);
      return ok();
    }
    if ((m = s.match(/^addr (replace|del) (\S+) dev (\S+)$/))) {
      const l = this.link(m[3]);
      if (!l) return fail(`Cannot find device "${m[3]}"`);
      if (m[1] === "replace") {
        if (!l.addrs.includes(m[2])) l.addrs.push(m[2]);
        return ok();
      }
      if (!l.addrs.includes(m[2])) {
        return fail("RTNETLINK answers: Cannot assign requested address", 2);
      }
      this.dropAddr(m[3], m[2]);
      return ok();
    }
    if (
      (m = s.match(
        /^route (replace|del) (\S+) dev (\S+)(?: proto (\S+))?(?: src (\S+))?$/,
      ))
    ) {
      const [, op, dst, given, proto, src] = m;
      const dev = this.realName(given);
      if (!dev) return fail(`Cannot find device "${given}"`);
      if (op === "del") {
        const i = this.routes.findIndex((r) =>
          r.dst === dst && r.dev === dev && (!proto || r.proto === proto)
        );
        if (i < 0) return fail("RTNETLINK answers: No such process", 2);
        this.routes.splice(i, 1);
        return ok();
      }
      if (
        src &&
        ![...this.links.values()].some((l) =>
          l.addrs.some((x) => x.split("/")[0] === src)
        )
      ) return fail("Error: Invalid prefsrc address.", 2);
      this.routes = this.routes.filter((r) => r.dst !== dst);
      this.routes.push({ dst, dev, src: src ?? "", proto: proto ?? "boot" });
      return ok();
    }
    throw new Error(`fake host: unexpected ip ${s}`);
  }

  /**
   * Where `dev`'s HTB tree puts an IPv4 packet from `src` to `dst`: the class
   * of the first filter (lowest prio, then as added) whose u32 `ip src|dst`
   * matches all hold, or null (unclassified: HTB's default 0 sends it
   * straight out).
   */
  classify(dev: string, src: string, dst: string): string | null {
    const t = this.link(dev)?.tc;
    if (!t) return null;
    const num = (ip: string) =>
      ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);
    const inNet = (ip: string, cidr: string) => {
      const [net, len] = cidr.split("/");
      const bits = Number(len ?? 32);
      const size = 2 ** (32 - bits);
      return Math.floor(num(ip) / size) === Math.floor(num(net) / size);
    };
    const hits = t.filters.filter((f) => f.startsWith("1: ")).map((f, i) => ({
      f,
      i,
      prio: Number(/prio (\d+)/.exec(f)?.[1] ?? 0),
    })).sort((a, b) => a.prio - b.prio || a.i - b.i);
    for (const { f } of hits) {
      const ms = [...f.matchAll(/match ip (src|dst) (\S+)/g)];
      if (
        ms.every(([, dir, cidr]) => inNet(dir === "src" ? src : dst, cidr))
      ) return /flowid (\S+)/.exec(f)?.[1] ?? null;
    }
    return null;
  }

  /** The leaf qdisc (`<kind> <args>`) under a class, or null. */
  leafOf(dev: string, classid: string): string | null {
    const q = this.link(dev)?.tc?.qdiscs.find((q) =>
      q.startsWith(`${classid} `)
    );
    return q ? q.split(" ").slice(2).join(" ") : null;
  }

  /** The parent class of a nested class (`1:` for a top one). */
  parentOf(dev: string, classid: string): string {
    return this.link(dev)?.tc?.parents?.[classid] ?? "1:";
  }

  /** Refuse a netem duplicate the way newer kernels do (beside other netems). */
  netemNoDuplicate = false;

  /** `tc`: qdiscs, classes and filters on a link, checked the way the kernel refuses them. */
  private tcCmd(a: string[]): CommandResult {
    const s = a.join(" ");
    let m: RegExpMatchArray | null;
    const tcOf = (dev: string): FakeTc | null => {
      const l = this.link(dev);
      if (!l) return null;
      return l.tc ??= { ingress: false, qdiscs: [], classes: [], filters: [] };
    };
    const noDev = (dev: string) => fail(`Cannot find device "${dev}"`, 1);
    if ((m = s.match(/^-j qdisc show dev (\S+)$/))) {
      const l = this.link(m[1]);
      if (!l) return noDev(m[1]);
      // A read leaves the link as it was.
      const t = l.tc ??
        { ingress: false, qdiscs: [], classes: [], filters: [] };
      const [kind, handle] = (t.root ?? "noqueue 0:").split(" ");
      return ok(JSON.stringify([
        { kind, handle, root: true, refcnt: 2, options: {} },
        ...t.qdiscs.map((q) => {
          const [parent, h, k] = q.split(" ");
          return { kind: k, handle: h, parent, options: {} };
        }),
        ...(t.ingress
          ? [{ kind: "ingress", handle: "ffff:", parent: "ffff:fff1" }]
          : []),
      ]));
    }
    if ((m = s.match(/^qdisc add dev (\S+) root handle (\S+) (htb) .*$/))) {
      const t = tcOf(m[1]);
      if (!t) return noDev(m[1]);
      if (t.root) return fail("Error: Exclusivity flag on, cannot modify.", 2);
      t.root = `${m[3]} ${m[2]}`;
      return ok();
    }
    if ((m = s.match(/^qdisc add dev (\S+) handle ffff: ingress$/))) {
      const t = tcOf(m[1]);
      if (!t) return noDev(m[1]);
      if (t.ingress) {
        return fail("Error: Exclusivity flag on, cannot modify.", 2);
      }
      t.ingress = true;
      return ok();
    }
    if (
      (m = s.match(
        /^qdisc add dev (\S+) parent (\S+) handle (\S+) (\S+)( .*)?$/,
      ))
    ) {
      const t = tcOf(m[1]);
      if (!t) return noDev(m[1]);
      if (!t.classes.some((c) => c.startsWith(`${m![2]} `))) {
        return fail("Error: Failed to find specified qdisc.", 2);
      }
      if (Object.values(t.parents ?? {}).includes(m[2])) {
        return fail("Error: Specified class not leaf.", 2);
      }
      if (/ duplicate /.test(`${m[5] ?? ""} `) && this.netemNoDuplicate) {
        return fail(
          "Error: netem: cannot mix duplicating netems with other netems in tree.",
          2,
        );
      }
      t.qdiscs.push(`${m[2]} ${m[3]} ${m[4]}${m[5] ?? ""}`);
      return ok();
    }
    if ((m = s.match(/^qdisc del dev (\S+) (root|ingress)$/))) {
      const t = tcOf(m[1]);
      if (!t) return noDev(m[1]);
      if (m[2] === "root") {
        if (!t.root) {
          return fail("Error: Cannot delete qdisc with handle of zero.", 2);
        }
        t.root = undefined;
        t.qdiscs = [], t.classes = [], t.parents = undefined;
        t.filters = t.filters.filter((f) => f.startsWith("ffff: "));
      } else {
        if (!t.ingress) {
          return fail(
            "Error: Cannot find specified qdisc on specified device.",
            2,
          );
        }
        t.ingress = false;
        t.filters = t.filters.filter((f) => !f.startsWith("ffff: "));
      }
      return ok();
    }
    if (
      (m = s.match(/^class add dev (\S+) parent (\S+) classid (\S+) htb (.*)$/))
    ) {
      const t = tcOf(m[1]);
      if (!t) return noDev(m[1]);
      const [, , parent, id, rest] = m;
      if (t.root !== "htb 1:") {
        return fail("Error: Failed to find qdisc with specified handle.", 2);
      }
      if (
        parent !== "1:" && !t.classes.some((c) => c.startsWith(`${parent} `))
      ) {
        return fail("Error: Specified class not found.", 2);
      }
      if (t.classes.some((c) => c.startsWith(`${id} `))) {
        return fail("RTNETLINK answers: File exists", 2);
      }
      if (parent !== "1:") {
        // Like HTB: a leaf that gets a child becomes an inner class and loses its qdisc.
        t.qdiscs = t.qdiscs.filter((q) => !q.startsWith(`${parent} `));
        (t.parents ??= {})[id] = parent;
      }
      t.classes.push(`${id} ${rest}`);
      return ok();
    }
    if ((m = s.match(/^filter add dev (\S+) parent (1:|ffff:) (.*)$/))) {
      const t = tcOf(m[1]);
      if (!t) return noDev(m[1]);
      if (m[2] === "1:" ? t.root !== "htb 1:" : !t.ingress) {
        return fail("Error: Parent Qdisc doesn't exists.", 2);
      }
      const flow = /flowid (\S+)/.exec(m[3])?.[1];
      if (flow && !t.classes.some((c) => c.startsWith(`${flow} `))) {
        return fail("Error: Specified class not found.", 2);
      }
      const to = /redirect dev (\S+)/.exec(m[3])?.[1];
      if (to && !this.link(to)) return fail(`Cannot find device "${to}"`, 1);
      t.filters.push(`${m[2]} ${m[3]}`);
      return ok();
    }
    throw new Error(`fake host: unexpected tc ${s}`);
  }

  /** Like the kernel: an address that goes takes the routes sourced from it. */
  private dropAddr(dev: string, addr: string): void {
    const l = this.link(dev)!;
    l.addrs = l.addrs.filter((x) => x !== addr);
    const ip = addr.split("/")[0];
    this.routes = this.routes.filter((r) => r.src !== ip);
  }

  private wgCmd(a: string[], opts: RunOptions): CommandResult {
    if (a[0] === "genkey") return ok(fakeKey(`priv-${Math.random()}`) + "\n");
    if (a[0] === "pubkey") return ok(fakePub(opts.stdin ?? "") + "\n");
    const w = this.wg.get(this.realName(a[1] ?? "") ?? a[1]);
    if (a[0] === "show" && !w) {
      return fail(`Unable to access interface: No such device`);
    }
    if (a[0] === "show" && a[2] === "dump") {
      const lines = [
        [
          w!.privateKey || "(none)",
          w!.privateKey ? fakePub(w!.privateKey) : "(none)",
          String(w!.port),
          "off",
        ].join("\t"),
      ];
      for (const [k, p] of w!.peers) {
        lines.push(
          [
            k,
            "(none)",
            p.endpoint || "(none)",
            p.allowedIps.length ? p.allowedIps.join(",") : "(none)",
            String(p.handshake ?? 0),
            "0",
            "0",
            p.keepalive ? String(p.keepalive) : "off",
          ].join("\t"),
        );
      }
      return ok(lines.join("\n") + "\n");
    }
    if (a[0] === "show" && a[2] === "listen-port") return ok(`${w!.port}\n`);
    if (a[0] === "set") {
      if (!w) return fail(`Unable to modify interface: No such device`);
      let i = 2;
      while (i < a.length) {
        const k = a[i++];
        if (k === "listen-port") w.port = Number(a[i++]);
        else if (k === "private-key") {
          // Like Ubuntu's AppArmor profile for wg: keys only from /etc/wireguard.
          const path = a[i++];
          if (!path.includes("/etc/wireguard/")) {
            return fail("fopen: Permission denied");
          }
          w.privateKey = Deno.readTextFileSync(path).trim();
        } else if (k === "peer") {
          const key = a[i++];
          if (a[i] === "remove") {
            i++;
            w.peers.delete(key);
            continue;
          }
          const p = w.peers.get(key) ??
            { endpoint: "", allowedIps: [], keepalive: 0 };
          while (
            i < a.length &&
            ["endpoint", "allowed-ips", "persistent-keepalive"].includes(a[i])
          ) {
            const opt = a[i++], v = a[i++];
            if (opt === "endpoint") p.endpoint = v;
            else if (opt === "allowed-ips") {
              p.allowedIps = v ? v.split(",").sort() : [];
              // An address belongs to one peer: setting it on this one takes it from the others.
              for (const [ok2, op] of w.peers) {
                if (ok2 !== key) {
                  op.allowedIps = op.allowedIps.filter((x) =>
                    !p.allowedIps.includes(x)
                  );
                }
              }
            } else p.keepalive = v === "off" ? 0 : Number(v);
          }
          w.peers.set(key, p);
        } else throw new Error(`fake host: unexpected wg set ${k}`);
      }
      return ok();
    }
    throw new Error(`fake host: unexpected wg ${a.join(" ")}`);
  }

  private sysctl(a: string[]): CommandResult {
    // /proc/sys/net/ipv4/conf/ has the real names only.
    const ifKey = (k: string) => k.match(/^net\.ipv4\.conf\.([^.]+)\./)?.[1];
    const link = (n: string) => this.links.get(n);
    if (a[0] === "-n") {
      const dev = ifKey(a[1]);
      if (dev && !link(dev)) {
        return fail(
          `sysctl: cannot stat /proc/sys/${
            a[1].replaceAll(".", "/")
          }: No such file or directory`,
          255,
        );
      }
      return ok(`${this.sysctls.get(a[1]) ?? "0"}\n`);
    }
    if (a[0] === "-qw") {
      const [k, v] = a[1].split("=");
      const dev = ifKey(k);
      if (dev && !link(dev)) {
        return fail(
          `sysctl: cannot stat /proc/sys/${
            k.replaceAll(".", "/")
          }: No such file or directory`,
          255,
        );
      }
      this.sysctls.set(k, v);
      return ok();
    }
    throw new Error(`fake host: unexpected sysctl ${a.join(" ")}`);
  }

  /** Each table's text as last loaded (what `nft -f` read). */
  tableText = new Map<string, string>();

  private nft(a: string[], opts: RunOptions): CommandResult {
    const check = a[0] === "-c";
    if (check) a = a.slice(1);
    if (a[0] === "-f") {
      const text = a[1] === "-"
        ? opts.stdin ?? ""
        : Deno.readTextFileSync(a[1]);
      if (check) return ok();
      for (const m of text.matchAll(/^table inet (\S+) \{/gm)) {
        this.tables.add(m[1]);
        this.tableText.set(m[1], text);
      }
      return ok();
    }
    if (a[0] === "list" && a[1] === "table") {
      return this.tables.has(a[3])
        ? ok(`table inet ${a[3]} {\n}\n`)
        : fail(`Error: No such file or directory`);
    }
    if (a[0] === "delete" && a[1] === "table") {
      return this.tables.delete(a[3])
        ? ok()
        : fail(`Error: No such file or directory`);
    }
    throw new Error(`fake host: unexpected nft ${a.join(" ")}`);
  }

  private systemctl(a: string[]): CommandResult {
    if (a[0] === "is-active") {
      const out =
        a.slice(1).map((u) => (this.active.has(u) ? "active" : "inactive"))
          .join("\n") + "\n";
      return {
        code: a.slice(1).every((u) => this.active.has(u)) ? 0 : 3,
        stdout: out,
        stderr: "",
      };
    }
    if (a[0] === "restart" || a[0] === "start") this.active.add(a[1]);
    if (a[0] === "disable" && a[1] === "--now") this.active.delete(a[2]);
    if (a[0] === "stop") this.active.delete(a[1]);
    return ok();
  }

  /** Set the host up as `nox-host net up` leaves it for this network.json (keys and peers included). */
  setUpLikeNoxHost(
    spec: {
      bridge: string;
      wg: string;
      mac: string;
      gateway: string;
      edge?: string;
      subnet: string;
      mtu: number;
      local: string[];
      fwTable: string;
      listenPort: number;
      peers: {
        publicKey: string;
        endpoint: string;
        allowedIps: string[];
        keepalive: number;
      }[];
    },
    privateKey: string,
  ): void {
    this.sysctls.set("net.ipv4.ip_forward", "1");
    const edge = spec.edge ?? "";
    this.links.set(spec.bridge, {
      kind: "bridge",
      mac: spec.mac.toLowerCase(),
      mtu: 1500,
      up: true,
      addrs: [`${spec.gateway}/32`, ...(edge ? [`${edge}/32`] : [])],
    });
    this.sysctls.set(`net.ipv4.conf.${spec.bridge}.proxy_arp`, "1");
    this.sysctls.set(`net.ipv4.conf.${spec.bridge}.proxy_arp_pvlan`, "1");
    this.links.set(spec.wg, {
      kind: "wireguard",
      mac: "",
      mtu: spec.mtu,
      up: true,
      addrs: [],
    });
    this.wg.set(spec.wg, {
      privateKey: privateKey.trim(),
      port: spec.listenPort,
      peers: new Map(
        spec.peers.map((
          p,
        ) => [p.publicKey, {
          endpoint: p.endpoint,
          allowedIps: [...p.allowedIps].sort(),
          keepalive: p.keepalive,
        }]),
      ),
    });
    // nox-host: the subnet's route with RTPROT_BOOT, the VMs' /32s with RTPROT_STATIC.
    this.routes.push({
      dst: spec.subnet,
      dev: spec.wg,
      src: edge,
      proto: "boot",
    });
    for (const ip of spec.local) {
      this.routes.push({
        dst: `${ip}/32`,
        dev: spec.bridge,
        src: edge,
        proto: "static",
      });
    }
    this.tables.add(spec.fwTable);
  }
}
