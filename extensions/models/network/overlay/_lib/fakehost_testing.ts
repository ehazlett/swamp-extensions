/**
 * Tests only: a {@link Runner} that keeps a Linux host's network state (links,
 * addresses, routes, sysctls, WireGuard, nft tables, systemd units) and
 * answers `ip -j`, `wg show … dump` and `sysctl -n` in the shapes iproute2,
 * wireguard-tools and procps print (checked against iproute2 6.1): host routes
 * without `/32`, no `protocol` for proto boot, the source as `prefsrc`, a
 * bridge with no ports UP but `operstate` DOWN, `(none)` and `off` in dumps.
 * Like the kernel, deleting an address flushes the routes sourced from it,
 * and deleting a link its addresses and routes. Any command it doesn't know
 * (nox-host included) fails the test.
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
  mac: string;
  mtu: number;
  up: boolean;
  addrs: string[];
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
    this.log.push([cmd, ...args].join(" "));
    let r: CommandResult;
    try {
      r = this.exec(cmd, args, opts);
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
        return this.nft(a);
      case "systemctl":
        return this.systemctl(a);
      case "ss":
        return ok();
      case "sh":
        return ok("/usr/bin/x\n"); // command -v: every tool is installed
      case "cat":
        return ok('ID=debian\nVERSION_ID="12"\n');
    }
    throw new Error(`fake host: unexpected command ${cmd} ${a.join(" ")}`);
  }

  private link(name: string): FakeLink | undefined {
    return this.links.get(name);
  }

  private ip(a: string[]): CommandResult {
    const s = a.join(" ");
    let m: RegExpMatchArray | null;
    if ((m = s.match(/^-j -d link show dev (\S+)$/))) {
      const l = this.link(m[1]);
      if (!l) return fail(`Device "${m[1]}" does not exist.`);
      const ports = false; // nothing is enslaved in the fake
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
        ifindex: 5,
        ifname: m[1],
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
      }]));
    }
    if ((m = s.match(/^-o link show dev (\S+)$/))) {
      const l = this.link(m[1]);
      if (!l) return fail(`Device "${m[1]}" does not exist.`);
      return ok(
        `5: ${m[1]}: <POINTOPOINT,NOARP${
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
    if ((m = s.match(/^link add (\S+) type (bridge|wireguard)$/))) {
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
    if ((m = s.match(/^link set dev (\S+) up$/))) {
      const l = this.link(m[1]);
      if (!l) return fail(`Cannot find device "${m[1]}"`);
      l.up = true;
      return ok();
    }
    if ((m = s.match(/^link del dev (\S+)$/))) {
      const l = this.link(m[1]);
      if (!l) return fail(`Cannot find device "${m[1]}"`);
      for (const x of [...l.addrs]) this.dropAddr(m[1], x);
      this.links.delete(m[1]);
      this.wg.delete(m[1]);
      this.routes = this.routes.filter((r) => r.dev !== m![1]);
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
      const [, op, dst, dev, proto, src] = m;
      if (!this.link(dev)) return fail(`Cannot find device "${dev}"`);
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
    const w = this.wg.get(a[1]);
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
          w.privateKey = Deno.readTextFileSync(a[i++]).trim();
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
    const ifKey = (k: string) => k.match(/^net\.ipv4\.conf\.([^.]+)\./)?.[1];
    if (a[0] === "-n") {
      const dev = ifKey(a[1]);
      if (dev && !this.link(dev)) {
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
      if (dev && !this.link(dev)) {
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

  private nft(a: string[]): CommandResult {
    if (a[0] === "-f") {
      const text = Deno.readTextFileSync(a[1]);
      for (const m of text.matchAll(/^table inet (\S+) \{/gm)) {
        this.tables.add(m[1]);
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
