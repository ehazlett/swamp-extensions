/**
 * overlay networks: names, config and the host-side rendering (bridge,
 * WireGuard, routes, firewall, DNS) shared by `@ehazlett/network/overlay` and
 * `@ehazlett/network/overlay/member`. Pure apart from `gatewayMac`'s hashing.
 *
 * Shape: every member host has a bridge `ov-<id>` ({@link ifaceId}) carrying the network's gateway address (/32)
 * and the same MAC, answers ARP for the whole subnet (proxy ARP, pvlan) while
 * VM ports are isolated, routes its own VMs as /32s on the bridge and the rest
 * of the subnet into `ovw-<id>`, whose peers' allowed-ips are the VMs each
 * peer hosts. Traffic to an attachment (e.g. a VM) is dropped unless a rule allows it.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  defaultGateway,
  inSubnet,
  ipToInt,
  macFor,
  parseCidr,
} from "./ipam.ts";
import type { QosSpec } from "./qos.ts";

/**
 * Network names are DNS labels: 1-63 lowercase letters, digits and dashes,
 * starting with a letter and not ending with a dash. A name can't be another
 * network's followed by a dash (prism and prism-web), because a member's
 * behavior is overlay-<network>-<worker> and those would collide; whatever
 * creates networks checks that.
 */
export const NetName = z.string().regex(
  /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/,
  "network names are 1-63 lowercase letters, digits and dashes, starting with a letter and not ending with a dash",
);

/** Names that fit Linux's 15-character interface names as they are (`ovw-` + 11). */
const SHORT_NAME = /^[a-z][a-z0-9]{0,10}$/;

/**
 * The id a network's interfaces and firewall table are named by: the name
 * itself when it fits (every network from before longer names), else `x-` and
 * seven characters of a hash of the name. The dash means a hashed id never
 * equals a short name. Exported for tests.
 */
export function ifaceId(net: string): string {
  if (SHORT_NAME.test(net)) return net;
  // FNV-1a (64-bit) of the name, in base 36.
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(net)) {
    h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
  }
  return `x-${h.toString(36).padStart(7, "0").slice(-7)}`;
}

export const NetConfigSchema = z.object({
  name: NetName,
  domain: z.string().regex(
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/,
    "a DNS domain like lab.internal",
  )
    .describe("Attachments resolve as <name>.<domain>"),
  subnet: z.string().describe(
    "IPv4 CIDR for the whole network, e.g. 10.250.0.0/16",
  ),
  port: z.number().int().min(1024).max(65535).describe(
    "WireGuard UDP port on every member host",
  ),
  mtu: z.number().int().min(1280).max(1500).describe(
    "Guest MTU (WireGuard adds up to 80 bytes)",
  ),
  internet: z.boolean().describe(
    "VMs may reach the outside (NAT through their host)",
  ),
  nameservers: z.array(z.string()).describe(
    "DNS servers handed to guests when dns is off",
  ),
  dns: z.boolean().describe(
    "Each member host answers <vm>.<domain> (and <vm>) on the gateway; guests use it",
  ),
});
export type NetConfig = z.infer<typeof NetConfigSchema>;

/** Validate a config's subnet (/8–/28) and return the parsed CIDR. Exported for tests. */
export function checkSubnet(subnet: string) {
  const c = parseCidr(subnet);
  if (c.prefix > 28) {
    throw new Error(`${subnet}: use /28 or larger for a network`);
  }
  if (ipToInt(subnet.split("/")[0]) !== c.network) {
    throw new Error(`${subnet} isn't a network address`);
  }
  return c;
}

export const bridgeOf = (net: string) => `ov-${ifaceId(net)}`;
export const wgOf = (net: string) => `ovw-${ifaceId(net)}`;
/** The IFB device an attachment's sent traffic is shaped on (`_lib/qos.ts`). */
export const qosIfbOf = (net: string) => `ovq-${ifaceId(net)}`;
export const tableOf = (net: string) =>
  `overlay_${ifaceId(net).replace(/-/g, "_")}`;
export const unitOf = (net: string) => `overlay-${net}.service`;
export const dnsUnitOf = (net: string) => `overlay-${net}-dns.service`;
/** The network's behavior name (one per network). */
export const networkBehavior = (net: string) => `overlay-${net}`;
/** A member's behavior name (one per network × host). */
export const memberBehavior = (net: string, worker: string) =>
  `overlay-${net}-${worker}`;

/** Where a host keeps its networks' files (network.json, firewall), by default; root-only. */
export const STATE_DIR = "/var/lib/overlay";
/** Config readable by the resolver (dns/) and the WireGuard keys (wg/, root-only). */
export const ETC_DIR = "/etc/overlay";

/** A set of names and paths hosts used before: apply moves a host off it in place, leave removes it. */
export interface RetiredNames {
  /** Which names these were, for logs. */
  label: string;
  table: (net: string) => string;
  unit: (net: string) => string;
  dnsUnit: (net: string) => string;
  /** The default state dir then (a member's stateDir set to it means today's default). */
  stateDir: string;
  dnsDir: (net: string) => string;
  keyPath: (net: string) => string;
  /** Directories removed once nothing is left in them, deepest first. */
  roots: string[];
}

const oldTable = (prefix: string) => (net: string) =>
  `${prefix}_${ifaceId(net).replace(/-/g, "_")}`;

/**
 * The links' names before 2026.11.30.7 (the same ids): apply renames a host's
 * links off them in place and keeps them as altnames, for VM specs and routes
 * that still name them; leave deletes links still named so.
 */
export const OLD_IFACES = {
  bridge: (net: string) => `rz-${ifaceId(net)}`,
  wg: (net: string) => `rzw-${ifaceId(net)}`,
};

/** A network's old link names (see {@link OLD_IFACES}). */
export const oldIfacesOf = (net: string) => ({
  bridge: OLD_IFACES.bridge(net),
  wg: OLD_IFACES.wg(net),
});

/**
 * The names and paths hosts used before, newest first: `nox-overlay` (from
 * 2026.11.15.1 until 2026.11.30.4) and `rhizome` (before 2026.11.15). Hosts
 * kept the `rz-`/`rzw-` link names through both; those changed later, on
 * their own ({@link OLD_IFACES}). `/etc/nox` is nox's: only the overlay's
 * directories under it go.
 */
export const RETIRED: readonly RetiredNames[] = [
  {
    label: "nox-overlay",
    table: oldTable("nox_overlay"),
    unit: (net) => `nox-overlay-${net}.service`,
    dnsUnit: (net) => `nox-overlay-${net}-dns.service`,
    stateDir: "/var/lib/nox-overlay",
    dnsDir: (net) => `/etc/nox/overlay/dns/${net}`,
    keyPath: (net) => `/etc/nox/overlay/wg/${net}.key`,
    roots: [
      "/etc/nox/overlay/wg",
      "/etc/nox/overlay/dns",
      "/etc/nox/overlay",
      "/var/lib/nox-overlay",
    ],
  },
  {
    label: "rhizome",
    table: oldTable("rhizome"),
    unit: (net) => `rhizome-${net}.service`,
    dnsUnit: (net) => `rhizome-${net}-dns.service`,
    stateDir: "/var/lib/rhizome",
    dnsDir: (net) => `/etc/rhizome/dns/${net}`,
    keyPath: (net) => `/etc/rhizome/wg/${net}.key`,
    roots: [
      "/etc/rhizome/wg",
      "/etc/rhizome/dns",
      "/etc/rhizome",
      "/var/lib/rhizome",
    ],
  },
];

/** Where a member host keeps the network's files (network.json, firewall, DNS); root-only. */
export function netDir(stateDir: string, net: string): string {
  return `${stateDir.replace(/\/+$/, "")}/${net}`;
}
/**
 * The resolver's files (config, records): nothing secret, and readable by the
 * unprivileged user dnsmasq drops to (the network's dir is root-only: it holds
 * the WireGuard config).
 */
export const dnsDir = (net: string) => `${ETC_DIR}/dns/${net}`;
/**
 * Where the WireGuard private keys live (root-only; they never leave the
 * host). Under /etc/wireguard because distro AppArmor profiles for `wg` let it
 * read keys only there (Ubuntu's allows `/etc/wireguard/**`): a key anywhere
 * else makes `wg set … private-key` fail with "fopen: Permission denied".
 */
export const KEY_DIR = "/etc/wireguard/overlay";
/** WireGuard private key. */
export const keyPath = (net: string) => `${KEY_DIR}/${net}.key`;
/** Where 2026.11.30.4 through 2026.11.30.7 kept the key; apply moves it to {@link keyPath}. */
export const PRE_WIREGUARD_KEY_DIR = `${ETC_DIR}/wg`;
/** Every place a host may still hold the network's key from before, newest first. */
export const oldKeyPaths = (net: string): string[] => [
  `${PRE_WIREGUARD_KEY_DIR}/${net}.key`,
  ...RETIRED.map((r) => r.keyPath(net)),
];

/** The gateway: the subnet's first address, the same on every host. */
export function gatewayOf(subnet: string): string {
  return defaultGateway(parseCidr(subnet));
}

/**
 * The namespace every MAC's hash seed starts with. An opaque value: changing it
 * changes every gateway's and lease's MAC, so it never changes (a test pins it).
 */
export const MAC_SEED = "rhizome";

/** The gateway's MAC, the same on every host so a migrated guest's ARP entry stays valid. */
export async function gatewayMac(net: string): Promise<string> {
  return await macFor(`${MAC_SEED}/${net}/gateway`);
}

/** An attachment's MAC, fixed by its network and name. */
export async function leaseMac(net: string, name: string): Promise<string> {
  return await macFor(`${MAC_SEED}/${net}/${name}`);
}

export function inNetwork(subnet: string, ip: string): boolean {
  return inSubnet(parseCidr(subnet), ip);
}

/** A peer as one member sees another. */
export interface Peer {
  worker: string;
  publicKey: string;
  endpoint: string;
  /** The VM addresses that peer hosts (become its allowed-ips as /32s). */
  ips: string[];
}

/**
 * The firewall: traffic toward the network's VMs is dropped unless it's a
 * reply (rules from tags come later, ahead of the drop); VMs reach the
 * outside only when `internet` is on, NAT'd through this host. The host's own
 * traffic to its VMs (SSH, DNS replies) isn't forwarded, so it isn't affected.
 */
export function renderFirewall(
  cfg: NetConfig,
  rules: string[] = [],
  sets: string[] = [],
  chains: { name: string; owner: string; rules: string[] }[] = [],
): string {
  const t = tableOf(cfg.name), br = bridgeOf(cfg.name);
  return `# Managed by @ehazlett/network/overlay — do not edit.
table inet ${t}
delete table inet ${t}
table inet ${t} {
${sets.map((x) => `  ${x}\n`).join("")}${
    chains.map((c) =>
      `  # rules owned by ${c.owner}\n  chain ${c.name} {\n${
        c.rules.map((r) => `    ${r}\n`).join("")
      }  }\n`
    ).join("")
  }  chain forward {
    type filter hook forward priority filter; policy accept;
    oifname "${br}" ip daddr ${cfg.subnet} ct state established,related accept
    oifname "${br}" ip daddr ${cfg.subnet} jump to_vm
    iifname "${br}" ip daddr != ${cfg.subnet} ct state new ${
    cfg.internet ? "accept" : 'counter drop comment "internet off"'
  }
  }
  chain to_vm {
${rules.map((r) => `    ${r}`).join("\n")}${
    rules.length ? "\n" : ""
  }    counter drop comment "default deny"
  }
  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
${
    cfg.internet
      ? `    ip saddr ${cfg.subnet} ip daddr != ${cfg.subnet} masquerade\n`
      : ""
  }  }
}
`;
}

/**
 * network.json: what the member applies (`_lib/hostnet.ts`). The private
 * key stays in its file.
 */
export function renderNetJson(
  cfg: NetConfig,
  dir: string,
  gwMac: string,
  localIps: string[],
  edgeIp: string | null,
  peers: Peer[],
  qos: QosSpec | null = null,
): string {
  return JSON.stringify(
    {
      version: 1,
      name: cfg.name,
      bridge: bridgeOf(cfg.name),
      wg: wgOf(cfg.name),
      mac: gwMac,
      gateway: gatewayOf(cfg.subnet),
      subnet: cfg.subnet,
      mtu: cfg.mtu,
      ...(edgeIp ? { edge: edgeIp } : {}),
      local: [...localIps].sort(),
      fwFile: `${dir}/fw.nft`,
      fwTable: tableOf(cfg.name),
      keyFile: keyPath(cfg.name),
      listenPort: cfg.port,
      peers: [...peers].sort((a, b) => a.worker.localeCompare(b.worker)).map((
        p,
      ) => ({
        name: p.worker,
        publicKey: p.publicKey,
        endpoint: p.endpoint,
        allowedIps: [...p.ips].sort().map((ip) => `${ip}/32`),
        keepalive: 25,
      })),
      ...(qos ? { qos } : {}),
    },
    null,
    2,
  ) + "\n";
}

/** The script the network's unit runs at boot, beside network.json (see `renderBootScript`). */
export const BOOT_SCRIPT = "boot.sh";

/**
 * systemd unit that brings the network up at boot (before VMs start) with the
 * script apply writes. It has no stop action: changing or stopping it never
 * takes the network down (leave does).
 */
export function renderUnit(net: string, dir: string): string {
  return `# Managed by @ehazlett/network/overlay — do not edit.
[Unit]
Description=overlay network ${net}
After=network-online.target
Wants=network-online.target
Before=multi-user.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh ${dir}/${BOOT_SCRIPT}

[Install]
WantedBy=multi-user.target
`;
}

/** The records a member's resolver serves: `<ip> <name>.<domain> <name>` per lease, plus the gateway. */
export function renderHosts(
  cfg: NetConfig,
  leases: { name: string; ip: string }[],
): string {
  const lines = [
    `# Managed by @ehazlett/network/overlay — do not edit. ${cfg.name} (${cfg.domain})`,
    `${gatewayOf(cfg.subnet)} gateway.${cfg.domain}`,
  ];
  for (const l of [...leases].sort((a, b) => a.name.localeCompare(b.name))) {
    lines.push(`${l.ip} ${l.name}.${cfg.domain} ${l.name}`);
  }
  return lines.join("\n") + "\n";
}

/**
 * dnsmasq for one network on one host: DNS only (no DHCP), bound to the
 * gateway on the network's bridge, authoritative for the domain from the
 * hosts file, everything else forwarded to the host's upstream resolvers.
 */
export function renderDnsmasq(
  cfg: NetConfig,
  dir: string,
  upstream: string,
  /** The bridge the host has (its old name on a host that stayed on it). */
  br: string = bridgeOf(cfg.name),
): string {
  return `# Managed by @ehazlett/network/overlay — do not edit. DNS for network ${cfg.name}.
interface=${br}
bind-interfaces
listen-address=${gatewayOf(cfg.subnet)}
except-interface=lo
port=53
no-dhcp-interface=${br}
no-hosts
addn-hosts=${dir}/hosts
domain=${cfg.domain}
local=/${cfg.domain}/
resolv-file=${upstream}
cache-size=1000
user=nobody
group=nogroup
log-facility=-
`;
}

/** systemd unit for the network's resolver on this host (needs the bridge, so it follows the network's unit). */
export function renderDnsUnit(net: string, dir: string): string {
  return `# Managed by @ehazlett/network/overlay — do not edit.
[Unit]
Description=overlay network ${net} DNS
After=${unitOf(net)}
Requires=${unitOf(net)}
PartOf=${unitOf(net)}

[Service]
ExecStart=/usr/sbin/dnsmasq --keep-in-foreground --pid-file= --conf-file=${dir}/dnsmasq.conf
ExecReload=/bin/kill -HUP $MAINPID
Restart=on-failure
RestartSec=2

[Install]
WantedBy=multi-user.target
`;
}
