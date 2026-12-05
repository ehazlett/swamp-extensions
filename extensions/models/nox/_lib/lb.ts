/**
 * Load balancers: the spec a user writes (pools picked by tag or VM, routes by
 * host and path, TCP and UDP listeners) and its compilation, against an overlay
 * network's leases, into nox-gateway's lb config (host/nox-gateway LBConfig,
 * as JSON), and the published ports the edges relay to it.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { agentRequest } from "./noxagent.ts";

/** LB names become VM names (lb-<name>) and edge route names. */
export const LbName = z.string().regex(
  /^[a-z][a-z0-9-]{0,29}$/,
  "1-30 lowercase letters, digits and dashes, starting with a letter",
);
const Name = z.string().regex(
  /^[a-z0-9][a-z0-9-]{0,62}$/,
  "lowercase letters, digits and dashes",
);
const Selector = z.string().regex(
  /^(tag:)?[a-z0-9][a-z0-9-]{0,30}$|^vm:[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/,
  "a tag (web), tag:web or vm:<name>",
);
const HOST =
  /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export const CheckSchema = z.object({
  kind: z.enum(["http", "tcp"]).nullish().describe(
    "http: GET path; tcp: connect to the backend's port; empty: http when path is set, else no check",
  ),
  path: z.string().regex(/^\/\S*$/).nullish().describe(
    "HTTP path to GET; empty: no health check",
  ),
  intervalSeconds: z.number().int().min(1).max(300).default(5),
  timeoutSeconds: z.number().int().min(1).max(300).default(2),
  rise: z.number().int().min(1).max(10).default(2),
  fall: z.number().int().min(1).max(10).default(3),
});

export const PoolSpecSchema = z.object({
  name: Name,
  select: Selector.describe(
    "Which attachments on the network are backends: a tag or vm:<name>",
  ),
  port: z.number().int().min(1).max(65535),
  check: CheckSchema.default({
    path: null,
    intervalSeconds: 5,
    timeoutSeconds: 2,
    rise: 2,
    fall: 3,
  }),
});
export type PoolSpec = z.infer<typeof PoolSpecSchema>;

/** The edges' published port pool (TCP and UDP). */
export const PUBLIC_PORTS = { min: 28000, max: 32678 };

export const ListenerSpecSchema = z.object({
  name: Name,
  protocol: z.enum(["tcp", "udp"]),
  port: z.number().int().min(1).max(65535).describe(
    "The port on the LB (VMs on the network reach it at lb-<name>:<port>)",
  ),
  pool: Name,
  publish: z.boolean().default(false).describe(
    "Also reachable through the edges, on publicPort",
  ),
  publicPort: z.number().int().min(PUBLIC_PORTS.min).max(PUBLIC_PORTS.max)
    .nullish().describe(
      "The edges' port for it (nox-ui picks one and keeps it)",
    ),
  proxyProtocol: z.boolean().default(false).describe(
    "Send backends a PROXY v2 header with the client's address (they must parse it)",
  ),
  idleSeconds: z.number().int().min(1).max(86400).nullish().describe(
    "udp: a flow ends after this long without a datagram (default 30)",
  ),
});
export type ListenerSpec = z.infer<typeof ListenerSpecSchema>;

export const RouteSpecSchema = z.object({
  name: Name,
  path: z.string().regex(/^\/\S*$/, "a path starting with /"),
  pool: Name,
  hosts: z.array(z.string().regex(HOST)).max(50).default([]).describe(
    "Only these hosts (empty: any)",
  ),
});

export const LbSpecSchema = z.object({
  name: LbName,
  network: z.string().regex(/^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/),
  /** The LB's VM (lb-<name>). */
  vm: z.string(),
  /** Hostnames the edge routes to it (the edge route is named lb-<name>). */
  hostnames: z.array(z.string().regex(HOST)).max(50),
  pools: z.array(PoolSpecSchema).min(1).max(20),
  routes: z.array(RouteSpecSchema).max(50).describe(
    "HTTP routes; empty: no HTTP (TCP and UDP listeners only)",
  ),
  listeners: z.array(ListenerSpecSchema).max(16).default([]),
}).superRefine((s, ctx) => {
  const pools = new Set<string>();
  for (const p of s.pools) {
    if (pools.has(p.name)) {
      ctx.addIssue({
        code: "custom",
        message: `pool ${p.name} is listed twice`,
        path: ["pools"],
      });
    }
    pools.add(p.name);
  }
  const routes = new Set<string>();
  for (const r of s.routes) {
    if (routes.has(r.name)) {
      ctx.addIssue({
        code: "custom",
        message: `route ${r.name} is listed twice`,
        path: ["routes"],
      });
    }
    routes.add(r.name);
    if (!pools.has(r.pool)) {
      ctx.addIssue({
        code: "custom",
        message: `route ${r.name}: no pool ${r.pool}`,
        path: ["routes"],
      });
    }
  }
  if (s.vm !== `lb-${s.name}`) {
    ctx.addIssue({
      code: "custom",
      message: `the VM is lb-${s.name}`,
      path: ["vm"],
    });
  }
  if (!s.routes.length && !s.listeners.length) {
    ctx.addIssue({
      code: "custom",
      message: "an HTTP route or a TCP/UDP listener",
      path: ["routes"],
    });
  }
  if (!s.routes.length && s.hostnames.length) {
    ctx.addIssue({
      code: "custom",
      message: "hostnames need an HTTP route",
      path: ["hostnames"],
    });
  }
  const names = new Set<string>(),
    ports = new Set<string>(),
    pub = new Set<number>();
  for (const l of s.listeners) {
    if (names.has(l.name)) {
      ctx.addIssue({
        code: "custom",
        message: `listener ${l.name} is listed twice`,
        path: ["listeners"],
      });
    }
    names.add(l.name);
    const key = `${l.protocol} ${l.port}`;
    if (
      (l.protocol === "tcp" &&
        (l.port === LB_PORT || l.port === LB_STATUS_PORT)) || ports.has(key)
    ) {
      ctx.addIssue({
        code: "custom",
        message: `listener ${l.name}: ${key} is taken`,
        path: ["listeners"],
      });
    }
    ports.add(key);
    if (!pools.has(l.pool)) {
      ctx.addIssue({
        code: "custom",
        message: `listener ${l.name}: no pool ${l.pool}`,
        path: ["listeners"],
      });
    }
    if (l.publish && l.publicPort == null) {
      ctx.addIssue({
        code: "custom",
        message: `listener ${l.name}: published, so it needs a publicPort`,
        path: ["listeners"],
      });
    }
    if (l.publicPort != null) {
      if (pub.has(l.publicPort)) {
        ctx.addIssue({
          code: "custom",
          message:
            `listener ${l.name}: public port ${l.publicPort} is used twice`,
          path: ["listeners"],
        });
      }
      pub.add(l.publicPort);
    }
    if (l.protocol === "tcp" && l.idleSeconds != null) {
      ctx.addIssue({
        code: "custom",
        message: `listener ${l.name}: idleSeconds is for udp`,
        path: ["listeners"],
      });
    }
  }
});
export type LbSpec = z.infer<typeof LbSpecSchema>;

/** The port the LB listens on inside its VM (the edge forwards plain HTTP here). */
export const LB_PORT = 80;
export const LB_STATUS_PORT = 7491;
export const LB_STATUS = `127.0.0.1:${LB_STATUS_PORT}`;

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
  const live = leases.filter((l) =>
    typeof l.ip === "string" && l.name !== spec.vm
  );
  const pools = spec.pools.map((p) => ({
    name: p.name,
    backends: live.filter((l) => selects(p.select, l)).sort((a, b) =>
      a.name.localeCompare(b.name)
    ).map((l) => ({ vm: l.name, address: `${l.ip}:${p.port}` })),
  }));
  const cfg = {
    listen: { http: `:${LB_PORT}`, status: LB_STATUS },
    trustedProxies: leases.filter((l) => l.kind === "edge").map((l) => l.ip)
      .sort(),
    pools: spec.pools.map((p, i) => ({
      name: p.name,
      backends: pools[i].backends.map((b) => b.address),
      check: {
        ...(p.check.kind === "tcp" ? { kind: "tcp" } : {}),
        path: p.check.kind === "tcp" ? "" : p.check.path ?? "",
        intervalSeconds: p.check.intervalSeconds,
        timeoutSeconds: p.check.timeoutSeconds,
        rise: p.check.rise,
        fall: p.check.fall,
      },
    })),
    routes: spec.routes.map((r) => ({
      name: r.name,
      ...(r.hosts.length ? { hosts: r.hosts } : {}),
      path: r.path,
      pool: r.pool,
    })),
    // Only when there are some: an LB on an older nox-gateway refuses fields it doesn't know.
    ...(spec.listeners.length
      ? {
        listeners: spec.listeners.map((l) => ({
          name: l.name,
          protocol: l.protocol,
          listen: `:${l.port}`,
          pool: l.pool,
          ...(l.proxyProtocol ? { proxyProtocol: true } : {}),
          ...(l.protocol === "udp" && l.idleSeconds
            ? { idleSeconds: l.idleSeconds }
            : {}),
        })),
      }
      : {}),
  };
  return { config: JSON.stringify(cfg, null, 2) + "\n", pools };
}

/**
 * The edges' published ports for an LB at `address`: one per published
 * listener, named <protocol>-<publicPort> (stable when the LB is renamed),
 * relayed to the listener with PROXY v2.
 */
export function publishedPorts(
  spec: Pick<LbSpec, "name" | "listeners">,
  address: string,
): EdgePort[] {
  return spec.listeners.filter((l) => l.publish && l.publicPort != null).map((
    l,
  ) => ({
    name: `${l.protocol}-${l.publicPort}`,
    lb: spec.name,
    listener: l.name,
    protocol: l.protocol,
    port: l.publicPort!,
    upstream: `${address}:${l.port}`,
    ...(l.protocol === "udp" && l.idleSeconds
      ? { idleSeconds: l.idleSeconds }
      : {}),
  })).sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol));
}

export const EdgePortSchema = z.object({
  name: z.string().regex(/^(tcp|udp)-\d{5}$/),
  lb: LbName,
  listener: Name,
  protocol: z.enum(["tcp", "udp"]),
  port: z.number().int().min(PUBLIC_PORTS.min).max(PUBLIC_PORTS.max),
  upstream: z.string().regex(/^[0-9.]+:\d{1,5}$/),
  idleSeconds: z.number().int().min(1).max(86400).nullish(),
});
export type EdgePort = z.infer<typeof EdgePortSchema>;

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
  listeners: z.array(z.object({
    name: z.string(),
    protocol: z.string(),
    listen: z.string(),
    pool: z.string(),
    active: z.number(),
    total: z.number(),
    bytesIn: z.number(),
    bytesOut: z.number(),
    error: z.string().optional(),
  })).optional(),
}).passthrough();
export type LbGatewayStatus = z.infer<typeof LbGatewayStatusSchema>;

/** The LB VM's nox-gateway status over its nox-agent (null: no answer, or one this can't read). */
export async function gatewayStatus(
  socket: string,
): Promise<LbGatewayStatus | null> {
  const r = await agentRequest(
    socket,
    { op: "gateway", kind: "status" },
    10_000,
  ).catch(() => null);
  if (!r?.ok || !r.output) return null;
  try {
    const s = LbGatewayStatusSchema.safeParse(JSON.parse(r.output));
    return s.success ? s.data : null;
  } catch {
    return null;
  }
}

// ---- Metrics history: nox-gateway's `metrics` command (GET /metrics on the status port)

/** One client in a bucket's rankings. */
const MetricsClientSchema = z.object({
  address: z.string(),
  requests: z.number().describe("Requests (connections or flows on TCP/UDP)"),
  bytes: z.number().describe("Body bytes both ways"),
}).passthrough();

const MetricsClientsSchema = z.object({
  exact: z.boolean().describe(
    "The rankings are exact (not Space-Saving estimates)",
  ),
  byRequests: z.array(MetricsClientSchema),
  byBytes: z.array(MetricsClientSchema),
}).passthrough();

export const MetricsHttpBucketSchema = z.object({
  t: z.string().describe("The bucket's start (RFC 3339, on a step boundary)"),
  requests: z.number(),
  bytesIn: z.number().describe("Request bodies read for backends"),
  bytesOut: z.number().describe("Response bodies"),
  status: z.object({
    "1xx": z.number(),
    "2xx": z.number(),
    "3xx": z.number(),
    "4xx": z.number(),
    "5xx": z.number(),
  }).passthrough(),
  lb: z.object({ "404": z.number(), "502": z.number(), "503": z.number() })
    .passthrough().describe(
      "Responses the LB made itself (also counted in status)",
    ),
  canceled: z.number().describe("Clients that left before any response"),
  latency: z.object({
    sumMs: z.number(),
    maxMs: z.number(),
    boundsMs: z.array(z.number()),
    counts: z.array(z.number()).describe("One per bound, then the overflow"),
  }).passthrough(),
  clients: MetricsClientsSchema,
}).passthrough();

export const MetricsListenerBucketSchema = z.object({
  t: z.string(),
  connections: z.number().describe(
    "TCP connections, UDP flows, and attempts no backend took",
  ),
  failed: z.number().describe("Those no backend took"),
  bytesIn: z.number(),
  bytesOut: z.number(),
  clients: MetricsClientsSchema,
}).passthrough();

export const MetricsHttpSeriesSchema = z.object({
  route: z.string().describe(
    "The route (unrouted: the LB's own 404s; _other: past the series cap)",
  ),
  pool: z.string(),
  configured: z.boolean(),
  buckets: z.array(MetricsHttpBucketSchema),
}).passthrough();

export const MetricsListenerSeriesSchema = z.object({
  name: z.string(),
  protocol: z.string(),
  pool: z.string(),
  configured: z.boolean(),
  buckets: z.array(MetricsListenerBucketSchema),
}).passthrough();

/** The document `nox-gateway metrics` writes (format 1). Buckets with no traffic are left out. */
export const LbMetricsDocSchema = z.object({
  version: z.literal(1),
  now: z.string(),
  since: z.string(),
  stepSeconds: z.number(),
  retentionMinutes: z.number(),
  topN: z.number(),
  http: z.array(MetricsHttpSeriesSchema).default([]),
  listeners: z.array(MetricsListenerSeriesSchema).default([]),
}).passthrough();
export type LbMetricsDoc = z.infer<typeof LbMetricsDocSchema>;

/** The command that prints the LB's history (it finds the status port in the default LB config). */
export function metricsArgv(
  q: { since?: string | null; step: number; top: number },
): string[] {
  return [
    "/usr/local/bin/nox-gateway",
    "metrics",
    "--step",
    String(q.step),
    "--top",
    String(q.top),
    ...(q.since ? ["--since", q.since] : []),
  ];
}

/** Read `nox-gateway metrics`'s stdout; throws when it isn't a format-1 document. */
export function parseMetrics(stdout: Uint8Array | string): LbMetricsDoc {
  const text = typeof stdout === "string"
    ? stdout
    : new TextDecoder().decode(stdout);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(
      `the gateway's metrics aren't JSON (${
        text.trim() ? `${text.trim().slice(0, 80)}…` : "empty"
      })`,
    );
  }
  const v = (raw as { version?: unknown } | null)?.version;
  if (v !== 1) {
    throw new Error(
      `unknown metrics format ${
        JSON.stringify(v ?? null)
      } (this reads format 1)`,
    );
  }
  const r = LbMetricsDocSchema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new Error(
      `the gateway's metrics aren't in the expected form (${
        i.path.join(".") || "document"
      }: ${i.message})`,
    );
  }
  return r.data;
}

/** One line saying why `nox-gateway metrics` failed in the LB VM. */
export function metricsError(
  exit: {
    code: number;
    signal?: string | null;
    timedOut?: boolean;
    error?: string | null;
  },
  stderr: string,
): string {
  const lines = stderr.split("\n").map((l) => l.trim()).filter(Boolean);
  if (exit.timedOut) return "nox-gateway metrics timed out in the LB VM";
  const usage = lines.find((l) => l.startsWith("usage:"));
  if (exit.code === 2 && usage && !usage.includes("metrics")) {
    return "nox-gateway in the LB is too old for metrics; run @ehazlett/nox/lb-apply with refresh";
  }
  const said = lines.filter((l) => l.startsWith("nox-gateway: ")).at(-1);
  if (said) {
    return `nox-gateway metrics failed: ${said.slice("nox-gateway: ".length)}`;
  }
  if (exit.error) {
    return `nox-gateway metrics failed in the LB VM: ${exit.error}`;
  }
  if (exit.signal) return `nox-gateway metrics was killed (${exit.signal})`;
  return `nox-gateway metrics exited ${exit.code}${
    lines.length ? `: ${lines.at(-1)}` : " without saying why"
  }`;
}
