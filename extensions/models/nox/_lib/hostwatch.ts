/**
 * What the host's check notices besides its VMs, so the status steps after it
 * run only for what changed: overlay network memberships whose record no
 * longer matches the host's links (overlayDue), and load balancers whose
 * record no longer matches what their gateway reports (lbsDue).
 *
 * Both compare what the record says with what the host sees now, on the
 * fields that matter (up, DNS, each peer's handshake fresh or not; serving,
 * reload error, version, each backend's health, listener errors), never on
 * counters or ages that change on every look.
 *
 * @module
 */
import type { LbGatewayStatus } from "./guestgateway.ts";

/** An overlay member record, as much of it as the check reads. */
export interface MemberLike {
  network: string;
  worker: string;
  publicKey?: string;
  up?: boolean;
  dns?: boolean;
  peers?: { worker: string; fresh?: boolean }[];
  ifaces?: {
    bridge: string;
    wg: string;
    dnsUnit: string;
    freshSeconds: number;
  };
}

/** What the host sees: its links, each WireGuard peer's last handshake, its DNS units. */
export interface LinkFacts {
  links: Set<string>;
  /** `${wg interface} ${peer public key}` → unix seconds of the last handshake (0: never). */
  handshakes: Map<string, number>;
  activeUnits: Set<string>;
  nowSeconds: number;
}

/** `ip -o link show`: the interface names. */
export function parseLinks(out: string): Set<string> {
  const names = new Set<string>();
  for (const line of out.split("\n")) {
    const m = /^\d+:\s+([^:@\s]+)/.exec(line);
    if (m) names.add(m[1]);
  }
  return names;
}

/** `wg show all dump`: each peer's last handshake, by interface and public key. */
export function parseWgAllDump(out: string): Map<string, number> {
  const hs = new Map<string, number>();
  for (const line of out.split("\n")) {
    const f = line.split("\t");
    // Interface lines have 5 fields, peer lines 9: iface, pubkey, psk, endpoint, allowed-ips, latest-handshake, …
    if (f.length < 9) continue;
    hs.set(`${f[0]} ${f[1]}`, Number(f[5]) || 0);
  }
  return hs;
}

/**
 * This host's memberships whose record is out of date (by network name). A
 * record without `ifaces` (written before members named them) is, once: its
 * next sync adds them.
 */
export function overlayDue(
  worker: string,
  members: MemberLike[],
  f: LinkFacts,
): string[] {
  const keyOf = new Map(
    members.map((m) => [`${m.network} ${m.worker}`, m.publicKey ?? ""]),
  );
  const due: string[] = [];
  for (const m of members) {
    if (m.worker !== worker) continue;
    const i = m.ifaces;
    if (!i) {
      due.push(m.network);
      continue;
    }
    const up = f.links.has(i.bridge);
    const dns = f.activeUnits.has(i.dnsUnit);
    const peers = (m.peers ?? []).map((p) => {
      const t = f.handshakes.get(
        `${i.wg} ${keyOf.get(`${m.network} ${p.worker}`) ?? ""}`,
      ) ?? 0;
      return t > 0 && f.nowSeconds - t <= i.freshSeconds;
    });
    const was = JSON.stringify({
      up: m.up !== false,
      dns: m.dns === true,
      peers: (m.peers ?? []).map((p) => p.fresh ?? null),
    });
    if (was !== JSON.stringify({ up, dns, peers })) due.push(m.network);
  }
  return [...new Set(due)].sort();
}

/** A load balancer's state record, as much of it as the check reads. */
export interface LbStateLike {
  name: string;
  vm: string;
  configHash: string;
  serving: boolean;
  reloadError: string | null;
  gatewayVersion: string | null;
  pools: {
    name: string;
    backends: { address: string; healthy: boolean | null }[];
  }[];
  listeners?: { name: string; error: string | null }[];
}

/** The fields of an LB's state that status refreshes, as `record` derives them from the gateway's report. */
function lbView(rec: LbStateLike, st: LbGatewayStatus | null | "recorded") {
  if (st === "recorded") {
    return {
      serving: rec.serving,
      reloadError: rec.reloadError ?? null,
      version: rec.gatewayVersion ?? null,
      pools: rec.pools.map((p) => p.backends.map((b) => b.healthy ?? null)),
      listeners: (rec.listeners ?? []).map((l) => l.error ?? null),
    };
  }
  return {
    serving: st?.config === rec.configHash,
    reloadError: st?.reloadError ?? null,
    version: st?.version ?? null,
    pools: rec.pools.map((p) => {
      const live = st?.pools.find((x) => x.name === p.name);
      return p.backends.map((b) =>
        live?.backends.find((x) => x.address === b.address)?.healthy ?? null
      );
    }),
    listeners: (rec.listeners ?? []).map((l) =>
      st?.listeners?.find((x) => x.name === l.name)?.error ?? null
    ),
  };
}

/** Does the gateway report something the LB's record doesn't say (health, serving, errors, version)? */
export function lbStatusChanged(
  rec: LbStateLike,
  st: LbGatewayStatus | null,
): boolean {
  return JSON.stringify(lbView(rec, "recorded")) !==
    JSON.stringify(lbView(rec, st));
}
