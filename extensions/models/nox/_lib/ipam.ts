/**
 * Stateless IPv4 address management and deterministic device naming.
 * The set of used addresses is supplied by the caller (from lease data).
 *
 * @module
 */

/** A parsed IPv4 CIDR. */
export interface Cidr {
  /** Network address as an unsigned 32-bit integer. */
  network: number;
  /** Prefix length. */
  prefix: number;
  /** Broadcast address as an unsigned 32-bit integer. */
  broadcast: number;
}

/** Convert dotted-quad to integer. Throws on malformed input. */
export function ipToInt(ip: string): number {
  const parts = ip.split(".");
  if (parts.length !== 4) throw new Error(`invalid IPv4 address: ${ip}`);
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) {
      throw new Error(`invalid IPv4 address: ${ip}`);
    }
    n = n * 256 + Number(p);
  }
  return n >>> 0;
}

/** Convert integer to dotted-quad. */
export function intToIp(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

/** Parse `a.b.c.d/p`; the address must be the network address. */
export function parseCidr(cidr: string): Cidr {
  const [addr, p] = cidr.split("/");
  const prefix = Number(p);
  if (!Number.isInteger(prefix) || prefix < 8 || prefix > 30) {
    throw new Error(`invalid prefix in ${cidr} (supported: /8 - /30)`);
  }
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const ip = ipToInt(addr);
  const network = (ip & mask) >>> 0;
  if (network !== ip) {
    throw new Error(
      `${cidr} is not a network address (did you mean ${
        intToIp(network)
      }/${prefix}?)`,
    );
  }
  return { network, prefix, broadcast: (network | (~mask >>> 0)) >>> 0 };
}

/** True when `ip` is a usable host address inside `cidr`. */
export function inSubnet(cidr: Cidr, ip: string): boolean {
  const n = ipToInt(ip);
  return n > cidr.network && n < cidr.broadcast;
}

/** Conventional gateway: first host address. */
export function defaultGateway(cidr: Cidr): string {
  return intToIp(cidr.network + 1);
}

/** Return the lowest free host address, skipping `used`. Throws when exhausted. */
export function allocateIp(cidr: Cidr, used: Iterable<string>): string {
  const taken = new Set<number>();
  for (const u of used) taken.add(ipToInt(u));
  for (let n = cidr.network + 1; n < cidr.broadcast; n++) {
    if (!taken.has(n)) return intToIp(n);
  }
  throw new Error(
    `subnet ${intToIp(cidr.network)}/${cidr.prefix} has no free addresses`,
  );
}

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(s),
  );
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Deterministic locally-administered unicast MAC derived from `seed`. */
export async function macFor(seed: string): Promise<string> {
  const h = await sha256Hex(`mac:${seed}`);
  const bytes = [
    "02",
    h.slice(0, 2),
    h.slice(2, 4),
    h.slice(4, 6),
    h.slice(6, 8),
    h.slice(8, 10),
  ];
  return bytes.join(":");
}

/** Deterministic TAP name (`noxt` + 8 hex + nic index), always <= 15 chars. */
export async function tapName(vm: string, index: number): Promise<string> {
  if (index < 0 || index > 99) {
    throw new Error(`nic index out of range: ${index}`);
  }
  return `noxt${(await sha256Hex(`tap:${vm}`)).slice(0, 8)}${index}`;
}
