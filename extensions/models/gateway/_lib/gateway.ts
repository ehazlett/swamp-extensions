/**
 * nox-gateway on a host: paths, the systemd unit, and the config file the
 * gateway behavior's apply writes (host/nox-gateway's Config, as JSON).
 *
 * @module
 */
import { z } from "npm:zod@4";
import type { EdgePort } from "./edgeports.ts";
import { allowOf, type LbAccess, lbOfRoute } from "./access.ts";
import { DNS_NAME, GATEWAY_VAULT } from "../../pki/_lib/pki.ts";
import type { Runner } from "../../_lib/host/exec.ts";

export { GATEWAY_VAULT };

export const GATEWAY_ETC = "/etc/nox/gateway";
export const GATEWAY_CONFIG = `${GATEWAY_ETC}/config.json`;
/** The listen addresses install chose; apply keeps them. */
export const GATEWAY_LISTEN = `${GATEWAY_ETC}/listen.json`;
export const GATEWAY_CERTS = `${GATEWAY_ETC}/certs`;
export const GATEWAY_UPSTREAM_CAS = `${GATEWAY_ETC}/upstream-ca`;
export const GATEWAY_UNIT = "nox-gateway.service";
/** Where install keeps the release source it was given (source, CA), for later installs. */
export const GATEWAY_BINARY_SOURCE = `${GATEWAY_ETC}/binary-source.json`;
/** The SSH jump host's key (the same on every edge). */
export const GATEWAY_SSH_HOST_KEY = `${GATEWAY_ETC}/ssh_host_key`;
export const GATEWAY_USER = "nox-gateway";

const HostPort = z.string().regex(
  /^(\[[0-9a-f:]+\]|[A-Za-z0-9.-]*):\d{1,5}$/,
  "host:port (host may be empty for every address)",
);
const Name = z.string().regex(
  /^[a-z0-9][a-z0-9-]{0,62}$/,
  "lowercase letters, digits and dashes",
);

export const ListenSchema = z.object({
  http: HostPort.nullable().describe(
    "Plain HTTP (redirects, passthrough by Host); null for none",
  ),
  https: HostPort.describe("TLS"),
  status: z.string().regex(
    /^(127\.\d+\.\d+\.\d+|\[::1\]):\d{1,5}$/,
    "a loopback host:port",
  ),
});
export type ListenConfig = z.infer<typeof ListenSchema>;

/** A gateway route, as kept in the gateway-routes data. */
export const RouteSchema = z.object({
  name: Name,
  hosts: z.array(z.string().regex(DNS_NAME)).min(1).max(50),
  kind: z.enum(["http", "passthrough"]),
  upstream: z.string().min(1).describe(
    "http: http(s)://host:port; passthrough: host:port",
  ),
  httpUpstream: HostPort.nullish().describe(
    "passthrough: where plain HTTP for these hosts goes",
  ),
  certificate: Name.nullish().describe(
    "http: the certificate (cert-<name>) to serve",
  ),
  upstreamCA: z.string().nullish().describe(
    "http with an https:// upstream: PEM the upstream's certificate must chain to",
  ),
  upstreamServerName: z.string().nullish().describe(
    "The name to verify the upstream's certificate against",
  ),
  holdSeconds: z.number().int().min(0).max(120).nullish().describe(
    "How long a request waits for a restarting upstream (default 10)",
  ),
  system: z.boolean().default(false).describe(
    "A system route (e.g. a management UI's own, an old ingress) rather than a load balancer's",
  ),
  parent: Name.nullish().describe(
    "A custom hostname's route: the route it was added to (same upstream, its own certificate)",
  ),
}).superRefine((r, ctx) => {
  if (r.kind === "http") {
    if (!/^https?:\/\/[^/\s]+\/?$/.test(r.upstream)) {
      ctx.addIssue({
        code: "custom",
        message: "upstream must be http(s)://host:port",
        path: ["upstream"],
      });
    }
    if (!r.certificate) {
      ctx.addIssue({
        code: "custom",
        message: "an http route needs a certificate",
        path: ["certificate"],
      });
    }
    if (r.httpUpstream) {
      ctx.addIssue({
        code: "custom",
        message: "httpUpstream is for passthrough routes",
        path: ["httpUpstream"],
      });
    }
  } else {
    if (!HostPort.safeParse(r.upstream).success) {
      ctx.addIssue({
        code: "custom",
        message: "upstream must be host:port",
        path: ["upstream"],
      });
    }
    if (r.certificate || r.upstreamCA) {
      ctx.addIssue({
        code: "custom",
        message: "a passthrough route takes no certificate or upstreamCA",
        path: ["certificate"],
      });
    }
  }
});
export type GatewayRoute = z.infer<typeof RouteSchema>;

/** The SSH jump host: who may use it and which VMs it reaches (see host/nox-gateway ssh.go). */
export const SshConfigSchema = z.object({
  enabled: z.boolean(),
  listen: z.string().regex(/^auto$|^(\[[0-9a-f:]+\]|[A-Za-z0-9.-]*):\d{1,5}$/)
    .default("auto").describe(
      "host:port, or auto: :22 when it's free, else :2222",
    ),
  users: z.array(z.object({
    name: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/),
    keys: z.array(z.string().min(1)).describe("authorized_keys lines"),
  })).default([]),
  targets: z.array(z.object({
    name: z.string().min(1),
    network: z.string().min(1),
    address: z.string().min(1).describe("Its IP on the network (port 22)"),
  })).default([]),
});
export type SshConfig = z.infer<typeof SshConfigSchema>;

/** A certificate handed to apply: its chain and key (from the certificate's data). */
export const ApplyCertSchema = z.object({
  name: Name,
  chain: z.string().min(1),
  key: z.string().min(1).meta({ sensitive: true }),
});
export type ApplyCert = z.infer<typeof ApplyCertSchema>;

const Color = z.string().regex(/^#[0-9a-f]{6}$/, "#rrggbb, in lowercase");
const Colors = z.strictObject({
  "surface-0": Color,
  "surface-1": Color,
  "line": Color,
  "fg": Color,
  "fg-dim": Color,
  "fg-faint": Color,
});

/** The colors of the page an edge shows a browser for an error it answers itself. */
export const ThemeSchema = z.strictObject({
  dark: Colors.optional(),
  light: Colors.optional(),
}).refine((t) => t.dark || t.light, "dark, light or both");
export type EdgeTheme = z.infer<typeof ThemeSchema>;

/** What a nox-gateway whose config may have a theme lists among its features. */
export const FEATURE_THEME = "theme";

/**
 * The theme an edge's config may ask for, or why it is left out. The
 * nox-gateway that has to load the config is the running one, which can be
 * older than the binary on disk (an upgrade it refused); `running` is null
 * when none runs, "unknown" when one does and doesn't say what it can do.
 * Never throws: colors must not keep an edge from getting its routes.
 */
export function themeFor(
  given: unknown,
  running: Pick<GatewayStatus, "features"> | "unknown" | null,
): { theme: EdgeTheme | null; leftOut?: string } {
  if (given == null) return { theme: null };
  const t = ThemeSchema.safeParse(given);
  if (!t.success) {
    return { theme: null, leftOut: `it can't be read: ${t.error.message}` };
  }
  if (running === "unknown") {
    return {
      theme: null,
      leftOut: "the running nox-gateway doesn't say whether it knows themes",
    };
  }
  if (running && !running.features?.includes(FEATURE_THEME)) {
    return {
      theme: null,
      leftOut: "the running nox-gateway is too old for one; upgrade it",
    };
  }
  return { theme: t.data };
}

/**
 * The first of these configs that the nox-gateway at `bin` accepts, left at
 * `path`. When it refuses them all, nothing is left there and this throws with
 * what it said about the last one. `refused` hears about the others.
 */
export async function acceptedConfig(
  runner: Runner,
  bin: string,
  path: string,
  configs: string[],
  write: (path: string, text: string) => Promise<void>,
  refused: (why: string) => void,
): Promise<string> {
  let why = "";
  for (const [i, cfg] of configs.entries()) {
    await write(path, cfg);
    const chk = await runner.run(bin, ["check", "--config", path], {
      allowFailure: true,
    });
    if (chk.code === 0) return cfg;
    why = (chk.stderr || chk.stdout).trim();
    if (i < configs.length - 1) refused(why);
  }
  await Deno.remove(path).catch(() => {});
  throw new Error(
    `nox-gateway refused the config (still serving the old one): ${why}`,
  );
}

/** Which certificates a route table uses. */
export function usedCertificates(routes: GatewayRoute[]): string[] {
  return [
    ...new Set(
      routes.flatMap((
        r,
      ) => (r.kind === "http" && r.certificate ? [r.certificate] : [])),
    ),
  ].sort();
}

/**
 * The gateway's config file for these routes. Certificate and upstream CA
 * files are named by certificate and route. Throws when a route's
 * certificate wasn't handed over.
 */
export function renderConfig(
  listen: ListenConfig,
  routes: GatewayRoute[],
  certs: ApplyCert[],
  acmeHttp01: string | null = null,
  ssh: SshConfig | null = null,
  ports: EdgePort[] = [],
  access: LbAccess[] = [],
  theme: EdgeTheme | null = null,
): string {
  const have = new Set(certs.map((c) => c.name));
  for (const n of usedCertificates(routes)) {
    if (!have.has(n)) {
      throw new Error(`certificate ${n} isn't issued (cert-${n} has no data)`);
    }
  }
  const used = new Set(usedCertificates(routes));
  const cfg: Record<string, unknown> = {
    listen: {
      http: listen.http ?? "",
      https: listen.https,
      status: listen.status,
    },
    certificates: [...used].map((n) => ({
      name: n,
      certFile: `${GATEWAY_CERTS}/${n}.crt`,
      keyFile: `${GATEWAY_CERTS}/${n}.key`,
    })),
    routes: [...routes].sort((a, b) => a.name.localeCompare(b.name)).map(
      (r) => {
        const o: Record<string, unknown> = {
          name: r.name,
          hosts: r.hosts,
          kind: r.kind,
          upstream: r.upstream.replace(/\/$/, ""),
        };
        if (r.httpUpstream) o.httpUpstream = r.httpUpstream;
        if (r.kind === "http") o.certificate = r.certificate;
        if (r.upstreamCA) {
          o.upstreamCA = `${GATEWAY_UPSTREAM_CAS}/${r.name}.pem`;
        }
        if (r.upstreamServerName) o.upstreamServerName = r.upstreamServerName;
        if (r.holdSeconds != null) o.holdSeconds = r.holdSeconds;
        const allow = allowOf(access, lbOfRoute(r));
        if (allow) o.allow = allow;
        return o;
      },
    ),
  };
  // Only when set: an edge on an older nox-gateway refuses fields it doesn't know.
  if (acmeHttp01) cfg.acme = { http01: acmeHttp01 };
  if (ports.length) {
    // Published TCP/UDP ports, relayed to load balancers with PROXY v2 (they always parse it from the edges).
    cfg.ports = [...ports].sort((a, b) =>
      a.port - b.port || a.protocol.localeCompare(b.protocol)
    ).map((p) => {
      const allow = allowOf(access, p.lb);
      return {
        name: p.name,
        protocol: p.protocol,
        listen: `:${p.port}`,
        upstream: p.upstream,
        proxyProtocol: true,
        ...(p.idleSeconds ? { idleSeconds: p.idleSeconds } : {}),
        ...(allow ? { allow } : {}),
      };
    });
  }
  if (ssh?.enabled) {
    cfg.ssh = {
      listen: ssh.listen,
      hostKey: GATEWAY_SSH_HOST_KEY,
      users: [...ssh.users].sort((a, b) => a.name.localeCompare(b.name)),
      targets: [...ssh.targets].sort((a, b) =>
        `${a.name}.${a.network}`.localeCompare(`${b.name}.${b.network}`)
      ),
    };
  }
  if (theme) cfg.theme = theme;
  return JSON.stringify(cfg, null, 2) + "\n";
}

/** The hash nox-gateway reports for a config file (sha256 of its bytes, first 16 hex). */
export async function configHash(text: string): Promise<string> {
  const h = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return [...h].map((x) => x.toString(16).padStart(2, "0")).join("").slice(
    0,
    16,
  );
}

/**
 * Whether two unit files run the gateway the same way: they differ only in
 * comments and Description= (labels systemd picks up on daemon-reload), so
 * rewriting one with the other needs no restart.
 */
export function unitRunsSame(a: string, b: string): boolean {
  const runs = (u: string) =>
    u.split("\n").map((l) => l.trim()).filter((l) =>
      l !== "" && !l.startsWith("#") && !l.startsWith(";") &&
      !l.startsWith("Description=")
    ).join("\n");
  return runs(a) === runs(b);
}

/** The systemd unit, running the binary at `bin` (gatewayBin()): an unprivileged user that may bind low ports, nothing else. */
export function renderUnit(bin: string): string {
  return `# Managed by @ehazlett/gateway (gateway install).
[Unit]
Description=nox-gateway (edge, @ehazlett/gateway)
After=network-online.target
Wants=network-online.target

[Service]
# notify: an upgrade hands the sockets to the new binary (SIGUSR2), which
# tells systemd it is the main process now; the old one drains and exits.
Type=notify
NotifyAccess=all
# The serving process pings it; it restarts the edge if that process is gone
# (or hung), whichever process a handoff left serving.
WatchdogSec=30
User=${GATEWAY_USER}
Group=${GATEWAY_USER}
ExecStartPre=${bin} check --config ${GATEWAY_CONFIG}
ExecStart=${bin} run --role edge --config ${GATEWAY_CONFIG}
ExecReload=/bin/kill -HUP $MAINPID
Restart=always
RestartSec=2
TimeoutStopSec=8
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
`;
}

const AllowSchema = z.array(z.string()).optional().describe(
  "The only subnets it lets in; left out: anyone, empty: nobody",
);

/** What `nox-gateway status` prints (the parts recorded). */
export const GatewayStatusSchema = z.object({
  version: z.string(),
  role: z.string(),
  config: z.string(),
  loadedAt: z.string(),
  features: z.array(z.string()).optional().describe(
    "What this nox-gateway can do that an older one refuses in its config (access: allow lists; theme: the error page's colors)",
  ),
  theme: z.record(z.string(), z.record(z.string(), z.string())).optional()
    .describe(
      "The error page's colors, dark and light, as its config has them; left out: its own",
    ),
  reloadError: z.string().optional(),
  restartNeeded: z.boolean(),
  handoff: z.boolean().optional().describe(
    "SIGUSR2 upgrades it in place without a gap (nox-gateway with handoff, under the notify unit)",
  ),
  routes: z.array(z.object({
    name: z.string(),
    kind: z.string(),
    hosts: z.array(z.string()),
    upstream: z.string(),
    active: z.number(),
    total: z.number(),
    lastError: z.string().optional(),
    lastErrorAt: z.string().optional(),
    lastOkAt: z.string().optional().describe(
      "When the upstream last answered; a later success outdates lastError",
    ),
    allow: AllowSchema,
  })),
  certificates: z.array(
    z.object({
      name: z.string(),
      dnsNames: z.array(z.string()).nullable(),
      issuer: z.string(),
      notAfter: z.string(),
    }),
  ),
  ports: z.array(z.object({
    name: z.string(),
    protocol: z.string(),
    listen: z.string(),
    upstream: z.string(),
    active: z.number(),
    total: z.number(),
    bytesIn: z.number(),
    bytesOut: z.number(),
    error: z.string().optional(),
    lastError: z.string().optional(),
    lastErrorAt: z.string().optional(),
    lastOkAt: z.string().optional(),
    allow: AllowSchema,
  })).optional().describe(
    "Published TCP/UDP ports (nox-gateway with listeners)",
  ),
}).passthrough();
export type GatewayStatus = z.infer<typeof GatewayStatusSchema>;

/** How install gets nox-gateway when it has to fetch it. */
export type BinaryRoute = "bootstrap" | "agent" | "release";

/**
 * Where nox-gateway comes from: a source chosen for this edge (now or on an
 * earlier install) means the helper release (or the mirror named); otherwise
 * a host nox manages keeps getting it from its nox UI (nox-bootstrap, else the
 * console agent's), and any other host from the public helper release.
 */
export function binaryRoute(o: {
  sourceChosen: boolean;
  bootstrap: boolean;
  agent: boolean;
}): BinaryRoute {
  if (o.sourceChosen) return "release";
  if (o.bootstrap) return "bootstrap";
  if (o.agent) return "agent";
  return "release";
}

/** What install keeps about the release source (GATEWAY_BINARY_SOURCE). */
export const BinarySourceSchema = z.object({
  source: z.string().nullable(),
  caCert: z.string().nullable(),
});
export type BinarySource = z.infer<typeof BinarySourceSchema>;
