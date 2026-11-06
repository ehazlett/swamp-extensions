/**
 * Load balancers: the spec a user writes (pools picked by tag or VM, routes by
 * host and path) and its compilation, against a rhizome network's leases, into
 * nox-gateway's lb config (host/nox-gateway LBConfig, as JSON).
 *
 * @module
 */
import { z } from "npm:zod@4";

/** LB names become VM names (lb-<name>) and edge route names. */
export const LbName = z.string().regex(/^[a-z][a-z0-9-]{0,29}$/, "1-30 lowercase letters, digits and dashes, starting with a letter");
const Name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "lowercase letters, digits and dashes");
const Selector = z.string().regex(/^(tag:)?[a-z0-9][a-z0-9-]{0,30}$|^vm:[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/, "a tag (web), tag:web or vm:<name>");
const HOST = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export const CheckSchema = z.object({
  path: z.string().regex(/^\/\S*$/).nullish().describe("HTTP path to GET; empty: no health check"),
  intervalSeconds: z.number().int().min(1).max(300).default(5),
  timeoutSeconds: z.number().int().min(1).max(300).default(2),
  rise: z.number().int().min(1).max(10).default(2),
  fall: z.number().int().min(1).max(10).default(3),
});

export const PoolSpecSchema = z.object({
  name: Name,
  select: Selector.describe("Which attachments on the network are backends: a tag or vm:<name>"),
  port: z.number().int().min(1).max(65535),
  check: CheckSchema.default({ path: null, intervalSeconds: 5, timeoutSeconds: 2, rise: 2, fall: 3 }),
});
export type PoolSpec = z.infer<typeof PoolSpecSchema>;

export const RouteSpecSchema = z.object({
  name: Name,
  path: z.string().regex(/^\/\S*$/, "a path starting with /"),
  pool: Name,
  hosts: z.array(z.string().regex(HOST)).max(50).default([]).describe("Only these hosts (empty: any)"),
});

export const LbSpecSchema = z.object({
  name: LbName,
  network: z.string().regex(/^[a-z][a-z0-9]{0,10}$/),
  /** The LB's VM (lb-<name>). */
  vm: z.string(),
  /** Hostnames the edge routes to it (the edge route is named lb-<name>). */
  hostnames: z.array(z.string().regex(HOST)).max(50),
  pools: z.array(PoolSpecSchema).min(1).max(20),
  routes: z.array(RouteSpecSchema).min(1).max(50),
}).superRefine((s, ctx) => {
  const pools = new Set<string>();
  for (const p of s.pools) {
    if (pools.has(p.name)) ctx.addIssue({ code: "custom", message: `pool ${p.name} is listed twice`, path: ["pools"] });
    pools.add(p.name);
  }
  const routes = new Set<string>();
  for (const r of s.routes) {
    if (routes.has(r.name)) ctx.addIssue({ code: "custom", message: `route ${r.name} is listed twice`, path: ["routes"] });
    routes.add(r.name);
    if (!pools.has(r.pool)) ctx.addIssue({ code: "custom", message: `route ${r.name}: no pool ${r.pool}`, path: ["routes"] });
  }
  if (s.vm !== `lb-${s.name}`) ctx.addIssue({ code: "custom", message: `the VM is lb-${s.name}`, path: ["vm"] });
});
export type LbSpec = z.infer<typeof LbSpecSchema>;

/** The port the LB listens on inside its VM (the edge forwards plain HTTP here). */
export const LB_PORT = 80;
export const LB_STATUS = "127.0.0.1:7491";

export interface LeaseLike {
  name: string;
  ip: string;
  tags?: string[];
  kind?: string;
}

/** Does a pool selector pick this attachment? Edge leases (hosts' own addresses) never are backends. */
export function selects(select: string, l: LeaseLike): boolean {
  if (l.kind === "edge") return false;
  if (select.startsWith("vm:")) return l.name === select.slice(3);
  return (l.tags ?? []).includes(select.replace(/^tag:/, ""));
}

export interface Compiled {
  /** nox-gateway's lb config (stable key order, so the same inputs give the same file). */
  config: string;
  /** Per pool: the backends picked, by attachment. */
  pools: { name: string; backends: { vm: string; address: string }[] }[];
}

/**
 * Compile a spec against the network's leases: each pool's backends are the
 * attachments its selector picks (the LB's own VM never is one), on the pool's
 * port; the network's edge addresses are the trusted proxies.
 */
export function compile(spec: LbSpec, leases: LeaseLike[]): Compiled {
  const live = leases.filter((l) => typeof l.ip === "string" && l.name !== spec.vm);
  const pools = spec.pools.map((p) => ({
    name: p.name,
    backends: live.filter((l) => selects(p.select, l)).sort((a, b) => a.name.localeCompare(b.name)).map((l) => ({ vm: l.name, address: `${l.ip}:${p.port}` })),
  }));
  const cfg = {
    listen: { http: `:${LB_PORT}`, status: LB_STATUS },
    trustedProxies: leases.filter((l) => l.kind === "edge").map((l) => l.ip).sort(),
    pools: spec.pools.map((p, i) => ({
      name: p.name,
      backends: pools[i].backends.map((b) => b.address),
      check: {
        path: p.check.path ?? "",
        intervalSeconds: p.check.intervalSeconds,
        timeoutSeconds: p.check.timeoutSeconds,
        rise: p.check.rise,
        fall: p.check.fall,
      },
    })),
    routes: spec.routes.map((r) => ({ name: r.name, ...(r.hosts.length ? { hosts: r.hosts } : {}), path: r.path, pool: r.pool })),
  };
  return { config: JSON.stringify(cfg, null, 2) + "\n", pools };
}

/** What `nox-gateway status` says in an LB VM (the parts recorded). */
export const LbGatewayStatusSchema = z.object({
  version: z.string(),
  role: z.string(),
  config: z.string(),
  loadedAt: z.string(),
  reloadError: z.string().optional(),
  pools: z.array(z.object({
    name: z.string(),
    total: z.number(),
    backends: z.array(z.object({
      address: z.string(),
      healthy: z.boolean(),
      active: z.number(),
      total: z.number(),
      lastError: z.string().optional(),
      lastErrorAt: z.string().optional(),
      checkedAt: z.string().optional(),
    })),
  })),
}).passthrough();
export type LbGatewayStatus = z.infer<typeof LbGatewayStatusSchema>;
