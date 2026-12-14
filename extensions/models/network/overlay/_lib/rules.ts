/**
 * overlay firewall rules: allow-only, stateful, no order. A rule says traffic
 * from one set of VMs to another is allowed on some ports; anything no rule
 * allows is dropped (see the network's `to_vm` chain). Rules are written with
 * tags, so they survive VMs being re-created:
 *
 *   { from: "web", to: "db", ports: "tcp 5432" }
 *   { from: "cluster", to: "cluster", ports: "all" }
 *   { from: "any", to: "web", ports: "tcp 80,443" }
 *
 * `from` / `to`: a tag (`web` or `tag:web`), `vm:<name>`, or `any` (any VM on
 * the network). `from` may also be `edge`: the member hosts' edge addresses
 * (gateway edges proxying into the network); nothing else matches them. `ports`: `all`, `icmp`, or `tcp|udp` with a list of ports or
 * ranges (`tcp 80,443`, `udp 53`, `tcp 8000-8100`).
 *
 * Besides the network's own list (which people set with network-rules), an
 * extension that needs rules for something it manages keeps its own set under
 * an owner name (a load balancer's `lb-<name>`, the gateway's `gateway`):
 * network-owned-rules replaces one owner's set and nothing else, so no one
 * edits another's rules. Each set compiles into its own chain (`own_<owner>`),
 * jumped to from `to_vm`; rules only allow, so where they live doesn't change
 * what they do.
 *
 * @module
 */
import { z } from "npm:zod@4";

export const TAG_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
/** An owned rule set's owner: `lb-<name>`, `gateway`. */
export const OWNER_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const RuleSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  ports: z.string().min(1),
  /** Optional note shown with the rule. */
  note: z.string().max(200).optional(),
});
export type Rule = z.infer<typeof RuleSchema>;

export type Endpoint = { kind: "any" } | { kind: "edge" } | {
  kind: "tag";
  tag: string;
} | { kind: "vm"; vm: string };
export type Ports = { kind: "all" } | { kind: "icmp" } | {
  kind: "l4";
  proto: "tcp" | "udp";
  ports: string[];
};

export function parseEndpoint(s: string): Endpoint {
  const v = s.trim().toLowerCase();
  if (v === "any") return { kind: "any" };
  if (v === "edge") return { kind: "edge" };
  if (v.startsWith("vm:")) {
    const vm = v.slice(3);
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(vm)) {
      throw new Error(`bad VM name in "${s}"`);
    }
    return { kind: "vm", vm };
  }
  const tag = v.startsWith("tag:") ? v.slice(4) : v;
  if (!TAG_RE.test(tag)) {
    throw new Error(`"${s}" isn't a tag, vm:<name>, any or edge`);
  }
  return { kind: "tag", tag };
}

export function parsePorts(s: string): Ports {
  const v = s.trim().toLowerCase();
  if (v === "all") return { kind: "all" };
  if (v === "icmp") return { kind: "icmp" };
  const m = /^(tcp|udp)\s+(.+)$/.exec(v);
  if (!m) {
    throw new Error(
      `ports "${s}": use all, icmp, or tcp/udp with ports (tcp 80,443)`,
    );
  }
  const ports = m[2].split(",").map((p) => p.trim()).filter(Boolean);
  if (!ports.length) throw new Error(`ports "${s}": no ports`);
  for (const p of ports) {
    const r = /^(\d+)(?:-(\d+))?$/.exec(p);
    const lo = r ? Number(r[1]) : NaN, hi = r?.[2] ? Number(r[2]) : lo;
    if (!r || lo < 1 || hi > 65535 || hi < lo) {
      throw new Error(`ports "${s}": bad port or range "${p}"`);
    }
  }
  return { kind: "l4", proto: m[1] as "tcp" | "udp", ports };
}

/** Check every rule; returns them normalised (trimmed, lower-case). Throws with the rule number on a bad one. */
export function checkRules(rules: Rule[]): Rule[] {
  return rules.map((r, i) => {
    try {
      parseEndpoint(r.from);
      if (parseEndpoint(r.to).kind === "edge") {
        throw new Error(
          `"edge" is a source only: edges reach into the network, nothing reaches them`,
        );
      }
      parsePorts(r.ports);
    } catch (err) {
      throw new Error(`rule ${i + 1}: ${(err as Error).message}`);
    }
    return {
      ...r,
      from: r.from.trim().toLowerCase(),
      to: r.to.trim().toLowerCase(),
      ports: r.ports.trim().toLowerCase().replace(/\s+/g, " "),
    };
  });
}

/** nft set name for a tag. */
export const tagSet = (tag: string) => `tag_${tag.replaceAll("-", "_")}`;
/** nft set of the member hosts' edge addresses. */
export const EDGE_SET = "edge_addrs";

/** nft chain for an owner's rule set. */
export const ownerChain = (owner: string) =>
  `own_${owner.replaceAll("-", "_")}`;

/** One owner's rule set. */
export interface OwnedRules {
  owner: string;
  rules: Rule[];
}

export interface Compiled {
  /** `set` declarations for the table. */
  sets: string[];
  /** Lines for the `to_vm` chain, ahead of its final drop (the network's own rules, then a jump to each owner's chain). */
  rules: string[];
  /** Each owner's chain (sorted by owner) and its lines. */
  chains: { name: string; owner: string; rules: string[] }[];
}

/**
 * Compile rules against the network's leases: each tag a rule names becomes a
 * set of the addresses of attachments carrying it; `vm:` a single address (a rule for
 * a VM that has no lease is left out); `any` the whole subnet.
 */
export function compileRules(
  rules: Rule[],
  leases: { name: string; ip: string; tags?: string[]; kind?: string }[],
  subnet: string,
  owned: OwnedRules[] = [],
): Compiled {
  const tags = new Set<string>();
  let edge = false;
  const addr = (e: Endpoint): string | null => {
    if (e.kind === "any") return subnet;
    if (e.kind === "edge") {
      edge = true;
      return `@${EDGE_SET}`;
    }
    if (e.kind === "tag") {
      tags.add(e.tag);
      return `@${tagSet(e.tag)}`;
    }
    return leases.find((l) => l.name === e.vm && l.kind !== "edge")?.ip ?? null;
  };
  const lines = (list: Rule[]) =>
    list.map((r) => {
      const from = addr(parseEndpoint(r.from)), to = addr(parseEndpoint(r.to));
      const label = `${r.from} -> ${r.to} : ${r.ports}`.replace(/"/g, "");
      if (!from || !to) return `# skipped (no such attachment): ${label}`;
      const p = parsePorts(r.ports);
      const match = p.kind === "all"
        ? ""
        : p.kind === "icmp"
        ? " meta l4proto icmp"
        : ` ${p.proto} dport { ${p.ports.join(", ")} }`;
      return `ip saddr ${from} ip daddr ${to}${match} accept comment "${label}"`;
    });
  const out = lines(rules);
  const chains = owned.filter((o) => o.rules.length && OWNER_RE.test(o.owner))
    .sort((a, b) => a.owner.localeCompare(b.owner))
    .map((o) => ({
      name: ownerChain(o.owner),
      owner: o.owner,
      rules: lines(o.rules),
    }));
  for (const c of chains) out.push(`jump ${c.name}`);
  const sets = [...tags].sort().map((t) => {
    const ips = leases.filter((l) => l.tags?.includes(t)).map((l) => l.ip)
      .sort();
    return `set ${tagSet(t)} {\n    type ipv4_addr\n${
      ips.length ? `    elements = { ${ips.join(", ")} }\n` : ""
    }  }`;
  });
  if (edge) {
    const ips = leases.filter((l) => l.kind === "edge").map((l) => l.ip).sort();
    sets.push(
      `set ${EDGE_SET} {\n    type ipv4_addr\n${
        ips.length ? `    elements = { ${ips.join(", ")} }\n` : ""
      }  }`,
    );
  }
  return { sets, rules: out, chains };
}
