/**
 * Which of a host's overlay memberships have a record out of date: the
 * member record says up, DNS and each peer's handshake fresh or not; the host
 * shows its links, WireGuard handshakes and DNS units now. Compared on those
 * fields only, never on handshake ages or counters that change on every look,
 * so `@ehazlett/network/overlay/watch` lists a network only when its member's
 * sync would record something new.
 *
 * @module
 */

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
