/**
 * rhizome networks: names, config and the host-side rendering (bridge,
 * WireGuard, routes, firewall, DNS) shared by `@ehazlett/rhizome/network` and
 * `@ehazlett/rhizome/member`. Pure apart from `gatewayMac`'s hashing.
 *
 * Shape: every member host has a bridge `rz-<net>` carrying the network's gateway address (/32)
 * and the same MAC, answers ARP for the whole subnet (proxy ARP, pvlan) while
 * VM ports are isolated, routes its own VMs as /32s on the bridge and the rest
 * of the subnet into `rzw-<net>`, whose peers' allowed-ips are the VMs each
 * peer hosts. Traffic to an attachment (e.g. a VM) is dropped unless a rule allows it.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { defaultGateway, inSubnet, ipToInt, macFor, parseCidr } from "./ipam.ts";

/**
 * Network names are DNS labels: 1-63 lowercase letters, digits and dashes,
 * starting with a letter and not ending with a dash. A name can't be another
 * network's followed by a dash (prism and prism-web), because a member's
 * behavior is rhizome-<network>-<worker> and those would collide; nox checks
 * that when a network is created.
 */
export const NetName = z.string().regex(
  /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/,
  "network names are 1-63 lowercase letters, digits and dashes, starting with a letter and not ending with a dash",
);

/** Names that fit Linux's 15-character interface names as they are (`rzw-` + 11). */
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
  for (const b of new TextEncoder().encode(net)) h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
  return `x-${h.toString(36).padStart(7, "0").slice(-7)}`;
}

export const NetConfigSchema = z.object({
  name: NetName,
  domain: z.string().regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/, "a DNS domain like lab.internal")
    .describe("Attachments resolve as <name>.<domain>"),
  subnet: z.string().describe("IPv4 CIDR for the whole network, e.g. 10.250.0.0/16"),
  port: z.number().int().min(1024).max(65535).describe("WireGuard UDP port on every member host"),
  mtu: z.number().int().min(1280).max(1500).describe("Guest MTU (WireGuard adds up to 80 bytes)"),
  internet: z.boolean().describe("VMs may reach the outside (NAT through their host)"),
  nameservers: z.array(z.string()).describe("DNS servers handed to guests when dns is off"),
  dns: z.boolean().describe("Each member host answers <vm>.<domain> (and <vm>) on the gateway; guests use it"),
});
export type NetConfig = z.infer<typeof NetConfigSchema>;

/** Validate a config's subnet (/8–/28) and return the parsed CIDR. Exported for tests. */
export function checkSubnet(subnet: string) {
  const c = parseCidr(subnet);
  if (c.prefix > 28) throw new Error(`${subnet}: use /28 or larger for a network`);
  if (ipToInt(subnet.split("/")[0]) !== c.network) throw new Error(`${subnet} isn't a network address`);
  return c;
}

export const bridgeOf = (net: string) => `rz-${ifaceId(net)}`;
export const wgOf = (net: string) => `rzw-${ifaceId(net)}`;
export const tableOf = (net: string) => `rhizome_${ifaceId(net).replace(/-/g, "_")}`;
export const unitOf = (net: string) => `rhizome-${net}.service`;
export const dnsUnitOf = (net: string) => `rhizome-${net}-dns.service`;
/** The network's behavior name (one per network). */
export const networkBehavior = (net: string) => `rhizome-${net}`;
/** A member's behavior name (one per network × host). */
export const memberBehavior = (net: string, worker: string) => `rhizome-${net}-${worker}`;

/** Where a member host keeps the network's files (scripts, WireGuard config, firewall); root-only. */
export function netDir(stateDir: string, net: string): string {
  return `${stateDir.replace(/\/+$/, "")}/${net}`;
}
/**
 * The resolver's files (config, records): nothing secret, and readable by the
 * unprivileged user dnsmasq drops to (the network's dir is root-only: it holds
 * the WireGuard config).
 */
export const dnsDir = (net: string) => `/etc/rhizome/dns/${net}`;
/** WireGuard private key (never leaves the host). */
export const keyPath = (net: string) => `/etc/rhizome/wg/${net}.key`;

/** The gateway: the subnet's first address, the same on every host. */
export function gatewayOf(subnet: string): string {
  return defaultGateway(parseCidr(subnet));
}

/** The gateway's MAC, the same on every host so a migrated guest's ARP entry stays valid. */
export async function gatewayMac(net: string): Promise<string> {
  return await macFor(`rhizome/${net}/gateway`);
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
 * WireGuard config without the private key (the up script adds it from the key
 * file in a root-only temp file and applies the whole thing with `wg syncconf`,
 * which keeps live sessions). Starts inside the [Interface] section.
 */
export function renderWgConf(port: number, peers: Peer[]): string {
  const lines = [`ListenPort = ${port}`, ""];
  for (const p of [...peers].sort((a, b) => a.worker.localeCompare(b.worker))) {
    lines.push(`# ${p.worker}`, "[Peer]", `PublicKey = ${p.publicKey}`, `Endpoint = ${p.endpoint}`);
    if (p.ips.length) lines.push(`AllowedIPs = ${[...p.ips].sort().map((ip) => `${ip}/32`).join(", ")}`);
    lines.push("PersistentKeepalive = 25", "");
  }
  return lines.join("\n");
}

/**
 * The firewall: traffic toward the network's VMs is dropped unless it's a
 * reply (rules from tags come later, ahead of the drop); VMs reach the
 * outside only when `internet` is on, NAT'd through this host. The host's own
 * traffic to its VMs (SSH, DNS replies) isn't forwarded, so it isn't affected.
 */
export function renderFirewall(cfg: NetConfig, rules: string[] = [], sets: string[] = []): string {
  const t = tableOf(cfg.name), br = bridgeOf(cfg.name);
  return `# Managed by @ehazlett/rhizome — do not edit.
table inet ${t}
delete table inet ${t}
table inet ${t} {
${sets.map((x) => `  ${x}\n`).join("")}  chain forward {
    type filter hook forward priority filter; policy accept;
    oifname "${br}" ip daddr ${cfg.subnet} ct state established,related accept
    oifname "${br}" ip daddr ${cfg.subnet} jump to_vm
    iifname "${br}" ip daddr != ${cfg.subnet} ct state new ${cfg.internet ? "accept" : 'counter drop comment "internet off"'}
  }
  chain to_vm {
${rules.map((r) => `    ${r}`).join("\n")}${rules.length ? "\n" : ""}    counter drop comment "default deny"
  }
  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
${cfg.internet ? `    ip saddr ${cfg.subnet} ip daddr != ${cfg.subnet} masquerade\n` : ""}  }
}
`;
}

/** The up script: idempotent, run by `apply` and by the boot unit. */
export function renderUp(cfg: NetConfig, dir: string, gwMac: string, localIps: string[], edgeIp: string | null = null): string {
  const br = bridgeOf(cfg.name), wg = wgOf(cfg.name), gw = gatewayOf(cfg.subnet);
  const keep = localIps.map((ip) => `${ip}/32`).join(" ");
  // With an edge address, this host's own connections into the network come from it, so replies find their way back here.
  const src = edgeIp ? ` src ${edgeIp}` : "";
  return `#!/bin/sh
# Managed by @ehazlett/rhizome — do not edit. Network ${cfg.name}.
set -eu
# Firewall first: default-deny is in place before the bridge exists, so no VM can attach without it.
nft -f ${dir}/fw.nft
sysctl -qw net.ipv4.ip_forward=1
ip link show dev ${br} >/dev/null 2>&1 || ip link add name ${br} type bridge
ip link set dev ${br} address ${gwMac}
ip addr replace ${gw}/32 dev ${br}
# This host's edge address, if it has one (other members route it here); drop any other.
edge="${edgeIp ?? ""}"
for a in $(ip -4 -o addr show dev ${br} | awk '{print $4}'); do
  case "$a" in ${gw}/32) ;; "$edge/32") ;; *) ip addr del "$a" dev ${br} ;; esac
done
[ -z "$edge" ] || ip addr replace "$edge/32" dev ${br}
sysctl -qw net.ipv4.conf.${br}.proxy_arp=1 net.ipv4.conf.${br}.proxy_arp_pvlan=1
ip link set dev ${br} up
ip link show dev ${wg} >/dev/null 2>&1 || ip link add dev ${wg} type wireguard
# Under /etc/wireguard: distros with an AppArmor profile for wg (e.g. Ubuntu 26.04) only let it read there.
install -d -m 0700 /etc/wireguard
conf=$(mktemp /etc/wireguard/.rhizome-${cfg.name}.XXXXXX)
trap 'rm -f "$conf"' EXIT
{ printf '[Interface]\nPrivateKey = %s\n' "$(cat ${keyPath(cfg.name)})"; cat ${dir}/wg.conf; } > "$conf"
wg syncconf ${wg} "$conf"
ip link set dev ${wg} mtu ${cfg.mtu} up
ip route replace ${cfg.subnet} dev ${wg}${src}
# This host's VMs: /32s on the bridge (more specific than the subnet route into WireGuard).
keep="${keep}"
for r in $(ip -4 route show dev ${br} proto static | awk '{print $1}'); do
  case " $keep " in *" $r "*) ;; *) ip route del "$r" dev ${br} proto static ;; esac
done
for r in $keep; do ip route replace "$r" dev ${br} proto static${src}; done
`;
}

/**
 * network.json: what `nox-host net up|down|check` applies, the same as the up
 * script (the peers as data instead of wg.conf; the private key stays in its
 * file).
 */
export function renderNetJson(cfg: NetConfig, dir: string, gwMac: string, localIps: string[], edgeIp: string | null, peers: Peer[]): string {
  return JSON.stringify({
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
    peers: [...peers].sort((a, b) => a.worker.localeCompare(b.worker)).map((p) => ({
      name: p.worker,
      publicKey: p.publicKey,
      endpoint: p.endpoint,
      allowedIps: [...p.ips].sort().map((ip) => `${ip}/32`),
      keepalive: 25,
    })),
  }, null, 2) + "\n";
}

/** The down script (leave): remove everything the up script made. */
export function renderDown(cfg: NetConfig): string {
  return `#!/bin/sh
# Managed by @ehazlett/rhizome — do not edit.
nft delete table inet ${tableOf(cfg.name)} 2>/dev/null || true
ip link del dev ${wgOf(cfg.name)} 2>/dev/null || true
ip link del dev ${bridgeOf(cfg.name)} 2>/dev/null || true
`;
}

/**
 * systemd unit that brings the network up at boot (before VMs start): with
 * nox-host when `hostBin` is given, else the up script.
 */
export function renderUnit(net: string, dir: string, hostBin?: string | null): string {
  return `# Managed by @ehazlett/rhizome — do not edit.
[Unit]
Description=rhizome network ${net}
After=network-online.target
Wants=network-online.target
Before=multi-user.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${hostBin ? `${hostBin} net up ${dir}/network.json` : `${dir}/up.sh`}

[Install]
WantedBy=multi-user.target
`;
}

/** The records a member's resolver serves: `<ip> <name>.<domain> <name>` per lease, plus the gateway. */
export function renderHosts(cfg: NetConfig, leases: { name: string; ip: string }[]): string {
  const lines = [`# Managed by @ehazlett/rhizome — do not edit. ${cfg.name} (${cfg.domain})`, `${gatewayOf(cfg.subnet)} gateway.${cfg.domain}`];
  for (const l of [...leases].sort((a, b) => a.name.localeCompare(b.name))) lines.push(`${l.ip} ${l.name}.${cfg.domain} ${l.name}`);
  return lines.join("\n") + "\n";
}

/**
 * dnsmasq for one network on one host: DNS only (no DHCP), bound to the
 * gateway on the network's bridge, authoritative for the domain from the
 * hosts file, everything else forwarded to the host's upstream resolvers.
 */
export function renderDnsmasq(cfg: NetConfig, dir: string, upstream: string): string {
  const br = bridgeOf(cfg.name);
  return `# Managed by @ehazlett/rhizome — do not edit. DNS for network ${cfg.name}.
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
  return `# Managed by @ehazlett/rhizome — do not edit.
[Unit]
Description=rhizome network ${net} DNS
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
