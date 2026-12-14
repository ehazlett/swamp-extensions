/**
 * What the edges need to reach on overlay networks: the gateway's owned rule
 * set on each network (owner `gateway`, set with
 * @ehazlett/network/overlay/network-owned-rules). Worked out from the whole
 * route table and the SSH jump host every time, so a removed route's rule goes
 * with it and the network's other rules are never touched.
 *
 * - A route whose upstream (or httpUpstream) is an attachment on the network,
 *   by address or by `<name>.<domain>`: `edge → vm:<name>` on its port.
 * - The SSH jump host, when on: `edge → vm:<name>` on tcp 22 for each target
 *   on the network.
 *
 * @module
 */
import type { GatewayRoute, SshConfig } from "./gateway.ts";

/** An overlay network rule (@ehazlett/network/overlay's {from, to, ports, note?}). */
export interface NetRule {
  from: string;
  to: string;
  ports: string;
  note?: string;
}

/** The parts of an overlay lease this needs. */
export interface LeaseLike {
  name: string;
  ip: string;
  kind?: string;
}

/** The gateway's owner name in the networks' owned rule sets. */
export const GATEWAY_OWNER = "gateway";

/**
 * host and port of an upstream: http(s)://host[:port][/] or host:port
 * (passthrough). A URL without a port has its scheme's (80, 443). Null when
 * it isn't one of those.
 */
export function upstreamAddress(
  upstream: string,
): { host: string; port: number } | null {
  const u = upstream.trim();
  const url = /^(https?):\/\/\[?([^\]/:\s]+)\]?(?::(\d{1,5}))?\/?$/.exec(u);
  if (url) {
    return {
      host: url[2].toLowerCase(),
      port: url[3] ? Number(url[3]) : url[1] === "https" ? 443 : 80,
    };
  }
  const hp = /^\[?([^\]/:\s]+)\]?:(\d{1,5})$/.exec(u);
  return hp ? { host: hp[1].toLowerCase(), port: Number(hp[2]) } : null;
}

/** The gateway's rules on one network (empty: it needs none there). */
export function gatewayRules(
  net: { name: string; domain: string },
  leases: LeaseLike[],
  routes: GatewayRoute[],
  ssh: SshConfig | null,
): NetRule[] {
  const vms = leases.filter((l) => l.kind !== "edge");
  const domain = net.domain.toLowerCase().replace(/\.$/, "");
  const find = (host: string) =>
    vms.find((l) => l.ip === host || `${l.name}.${domain}` === host);
  const out: NetRule[] = [];
  const add = (r: NetRule) => {
    if (
      !out.some((x) =>
        x.from === r.from && x.to === r.to && x.ports === r.ports
      )
    ) out.push(r);
  };
  for (const r of [...routes].sort((a, b) => a.name.localeCompare(b.name))) {
    for (const u of [r.upstream, r.httpUpstream ?? ""]) {
      const a = u ? upstreamAddress(u) : null;
      const vm = a ? find(a.host) : undefined;
      if (!a || !vm) continue;
      add({
        from: "edge",
        to: `vm:${vm.name}`,
        ports: `tcp ${a.port}`,
        note: `gateway route ${r.name}`,
      });
    }
  }
  if (ssh?.enabled) {
    for (const t of ssh.targets.filter((t) => t.network === net.name)) {
      const vm = find(t.address.toLowerCase());
      if (!vm) continue;
      add({
        from: "edge",
        to: `vm:${vm.name}`,
        ports: "tcp 22",
        note: `gateway SSH jump host: ${t.name}`,
      });
    }
  }
  return out;
}
