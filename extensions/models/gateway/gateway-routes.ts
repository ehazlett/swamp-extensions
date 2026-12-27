/**
 * `@ehazlett/gateway/routes` (behavior `gateway-routes`): the route table
 * every edge serves — hostnames and where they go — and the published TCP/UDP
 * ports, each relayed to a load balancer's listener, and the colors of their
 * error page. Pure data, so its methods
 * run on serve; `gateway-apply` pushes it to the edges.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod } from "../_lib/host/adopt.ts";
import {
  GATEWAY_VAULT,
  type GatewayRoute,
  RouteSchema,
  SshConfigSchema,
  ThemeSchema,
} from "./_lib/gateway.ts";
import { generateSshKeypair } from "../_lib/host/sshkey.ts";
import { GATEWAY_OWNER, gatewayRules, type LeaseLike } from "./_lib/reach.ts";
import {
  type EdgePort,
  EdgePortSchema,
  LbName,
  ListenerSpecSchema,
  publishedPorts,
} from "./_lib/edgeports.ts";
import {
  AccessRulesSchema,
  initAccess,
  type LbAccess,
  LbAccessSchema,
  published,
  settleAccess,
} from "./_lib/access.ts";

const PortsSchema = z.object({
  ports: z.array(EdgePortSchema),
  updatedAt: z.string(),
});

const AccessSchema = z.object({
  lbs: z.array(LbAccessSchema),
  updatedAt: z.string(),
});

const EdgeThemeSchema = z.object({
  theme: ThemeSchema.nullable().describe("null: nox-gateway's own colors"),
  updatedAt: z.string(),
});

/**
 * The port table with one LB's published ports replaced (and, for a rename,
 * the old name's dropped). Refused when another LB has one of its ports.
 * Exported for tests.
 */
export function setPorts(
  table: EdgePort[],
  lb: string,
  mine: EdgePort[],
  from = "",
): EdgePort[] {
  const rest = table.filter((p) => p.lb !== lb && p.lb !== from);
  for (const p of mine) {
    const o = rest.find((x) => x.port === p.port);
    if (o) {
      throw new Error(
        `port ${p.port} is already published by load balancer ${o.lb} (${o.listener})`,
      );
    }
  }
  return [...rest, ...mine].sort((a, b) =>
    a.port - b.port || a.protocol.localeCompare(b.protocol)
  );
}

const SshSchema = SshConfigSchema.extend({ updatedAt: z.string() });
type Ssh = z.infer<typeof SshSchema>;

const SshHostKeySchema = z.object({
  publicKey: z.string().describe("authorized_keys form; clients' known_hosts"),
  privateKey: z.string().meta({ sensitive: true }).describe(
    "OpenSSH private key; stored in the gateway vault",
  ),
  createdAt: z.string(),
});

const RoutesSchema = z.object({
  routes: z.array(RouteSchema),
  updatedAt: z.string(),
  history: z.array(z.object({ at: z.string(), change: z.string() })).describe(
    "The last 50 changes",
  ),
});
type Routes = z.infer<typeof RoutesSchema>;

type Ctx = {
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  readModelData?: (
    model: string,
    spec?: string,
  ) => Promise<Array<{ name: string; attributes: Record<string, unknown> }>>;
};

const NetRuleSchema = z.object({
  from: z.string(),
  to: z.string(),
  ports: z.string(),
  note: z.string().optional(),
});

/** The gateway's owned rule set (owner gateway) on each overlay network, for network-set-rules. */
const ReachSchema = z.object({
  owner: z.literal(GATEWAY_OWNER),
  networks: z.array(z.object({
    network: z.string(),
    rules: z.array(NetRuleSchema).describe("Empty: none needed there"),
  })),
  computedAt: z.string(),
});

const ReachArgs = z.object({
  networks: z.array(z.string().min(1)).describe(
    "The overlay networks to work it out for (every one: a network the gateway no longer needs gets an empty set)",
  ),
});

/** Add or replace a route; refused when another route already has one of its hosts. Exported for tests. */
export function setRoute(
  table: GatewayRoute[],
  r: GatewayRoute,
): GatewayRoute[] {
  for (const o of table) {
    if (o.name === r.name) continue;
    const dup = o.hosts.find((h) => r.hosts.includes(h));
    if (dup) throw new Error(`${dup} is already routed by ${o.name}`);
  }
  return [...table.filter((o) => o.name !== r.name), r].sort((a, b) =>
    a.name.localeCompare(b.name)
  );
}

/**
 * Rename a route and point it at a new upstream, with its custom hostnames'
 * routes (parent) following: one table change, so edges switch in one reload.
 * Exported for tests.
 */
export function renameRoute(
  table: GatewayRoute[],
  from: string,
  to: string,
  upstream: string,
): GatewayRoute[] {
  if (!table.some((r) => r.name === from)) throw new Error(`no route ${from}`);
  if (from !== to && table.some((r) => r.name === to)) {
    throw new Error(`route ${to} exists`);
  }
  return table
    .map((r) =>
      r.name === from
        ? { ...r, name: to, upstream }
        : r.parent === from
        ? { ...r, parent: to, upstream }
        : r
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function save(
  ctx: Ctx,
  prev: Routes | null,
  routes: GatewayRoute[],
  change: string,
) {
  const at = new Date().toISOString();
  const next = RoutesSchema.parse({
    routes,
    updatedAt: at,
    history: [...(prev?.history ?? []), { at, change }].slice(-50),
  });
  ctx.logger.info("{change}; {n} routes", { change, n: routes.length });
  return { dataHandles: [await ctx.writeResource("routes", "routes", next)] };
}

async function load(ctx: Ctx): Promise<Routes | null> {
  const r = RoutesSchema.safeParse(await ctx.readResource("routes"));
  return r.success ? r.data : null;
}

/**
 * The access table; none yet is an empty one. One that can't be read is an
 * error: taken for empty, the next write would drop every list and open the
 * load balancers they are for.
 */
async function loadAccess(ctx: Ctx): Promise<LbAccess[]> {
  const rec = await ctx.readResource("access");
  if (!rec) return [];
  const r = AccessSchema.safeParse(rec);
  if (!r.success) {
    throw new Error(
      `the stored access rules can't be read, so they are left as they are: ${r.error.message}`,
    );
  }
  return r.data.lbs;
}

/** Store the table when it differs from what is there. */
async function saveAccess(ctx: Ctx, prev: LbAccess[], next: LbAccess[]) {
  if (JSON.stringify(prev) === JSON.stringify(next)) return [];
  return [
    await ctx.writeResource(
      "access",
      "access",
      AccessSchema.parse({ lbs: next, updatedAt: new Date().toISOString() }),
    ),
  ];
}

const AccessArgs = z.object({
  lb: LbName,
  rules: AccessRulesSchema.nullish().describe(
    "Who may reach it: [{subnet, note}]; empty: nobody. Left out: a copy of from's, else what it has, else 0.0.0.0/0",
  ),
  from: z.string().default("").describe(
    "A rename: the load balancer whose rules it takes, when rules is left out",
  ),
});
const AccessInitArgs = z.object({ lbs: z.array(LbName) });
const AccessRemoveArgs = z.object({ lb: LbName });

const SetArgs = z.object({ route: RouteSchema });
const PortsArgs = z.object({
  lb: LbName,
  address: z.string().describe(
    "The LB VM's address on its network (empty when it publishes nothing)",
  ),
  listeners: z.array(ListenerSpecSchema).default([]).describe(
    "Its listeners (the published ones get edge ports)",
  ),
  from: z.string().default("").describe(
    "A rename: the old name, whose ports move to lb",
  ),
});
const ThemeArgs = z.object({
  theme: ThemeSchema.nullish().describe(
    "{dark, light}, one or both, each surface-0, surface-1, line, fg, fg-dim and fg-faint as #rrggbb; null or left out: nox-gateway's own colors",
  ),
});
const SshArgs = SshConfigSchema;
const RemoveArgs = z.object({ name: z.string().min(1) });
const RenameArgs = z.object({
  from: z.string().min(1),
  to: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  upstream: z.string().min(1).describe(
    "Where the route (and its custom hostnames) now go",
  ),
});

/** The `@ehazlett/gateway/routes` behavior: the route table every edge serves. */
export const behavior = {
  type: "@ehazlett/gateway/routes",
  version: "2026.12.27.2",
  upgrades: [
    {
      toVersion: "2026.11.05.1",
      description: "First version",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.06.1",
      description: "Routes may have a parent (custom hostnames)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.06.2",
      description: "rename method (renaming a load balancer)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.06.3",
      description:
        "ssh method: the edges' SSH jump host (users, VMs, a shared host key)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.1",
      description:
        "ports method and resource: published TCP/UDP ports relayed to load balancers",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.1",
      description:
        "The public port pool is 28000-32678 (was 28000-29999); arguments and data otherwise unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/nox/gateway-routes; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.1",
      description:
        "reach method and resource: the gateway's owned rule set on each overlay network (edge → each route's upstream, edge → SSH targets), which gateway-apply sets; arguments and data otherwise unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.26.1",
      description:
        "access, accessInit and accessRemove methods and access resource: who may reach each load balancer through the edges (IPv4 subnets); one without an entry is public, as before; arguments and data otherwise unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.27.2",
      description:
        "theme method and theme resource: the colors of the page the edges show a browser for an error they answer themselves; without it they have nox-gateway's own; arguments and data otherwise unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: z.object({}),
  resources: {
    routes: {
      description:
        "The gateway's route table (hostnames → upstreams) and its recent changes",
      schema: RoutesSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    ssh: {
      description:
        "The edges' SSH jump host: on or off, its port, who may use it (keys) and the VMs it reaches",
      schema: SshSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    ports: {
      description:
        "Published TCP/UDP ports on every edge (28000-32678), each relayed to a load balancer's listener",
      schema: PortsSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    access: {
      description:
        "Who may reach each load balancer through the edges: the IPv4 subnets let in, for its hostnames, custom hostnames and published ports. No entry: anyone; an entry with no rules: nobody",
      schema: AccessSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    theme: {
      description:
        "The colors of the page the edges show a browser for an error they answer themselves, dark and light; null, or nothing stored: nox-gateway's own",
      schema: EdgeThemeSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    sshHostKey: {
      description:
        "The jump host's key, the same on every edge (so clients see one host); the private half is in the gateway vault",
      schema: SshHostKeySchema,
      vaultName: GATEWAY_VAULT,
      lifetime: "infinite",
      garbageCollection: 5,
    },
    reach: {
      description:
        "What the edges must reach on each overlay network: the gateway's owned rule set there (owner gateway), as reach last worked it out",
      schema: ReachSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    adopt: adoptMethod,
    ports: {
      description:
        "Set one load balancer's published TCP/UDP ports (replacing its old ones); gateway-apply pushes them to the edges",
      arguments: PortsArgs,
      execute: async (a: z.infer<typeof PortsArgs>, ctx: Ctx) => {
        const prev = PortsSchema.safeParse(await ctx.readResource("ports"));
        const table = prev.success ? prev.data.ports : [];
        const mine = publishedPorts(
          { name: a.lb, listeners: a.listeners },
          a.address,
        );
        if (mine.length && !/^[0-9.]+$/.test(a.address)) {
          throw new Error(`${a.lb} publishes ports but has no address yet`);
        }
        const next = setPorts(table, a.lb, mine, a.from);
        if (JSON.stringify(next) === JSON.stringify(table)) {
          ctx.logger.info("{lb}'s published ports are unchanged", { lb: a.lb });
          return { dataHandles: [] };
        }
        ctx.logger.info("{lb} publishes {list}; {n} ports on the edges", {
          lb: a.lb,
          list: mine.map((p) =>
            `${p.protocol} ${p.port} → ${p.upstream}`
          ).join(", ") || "nothing",
          n: next.length,
        });
        return {
          dataHandles: [
            await ctx.writeResource(
              "ports",
              "ports",
              PortsSchema.parse({
                ports: next,
                updatedAt: new Date().toISOString(),
              }),
            ),
          ],
        };
      },
    },
    access: {
      description:
        "Settle who may reach one load balancer through the edges: the given rules (an empty list: nobody), or without them a copy of from's, else what it has, else 0.0.0.0/0; gateway-apply pushes them to the edges",
      arguments: AccessArgs,
      execute: async (a: z.infer<typeof AccessArgs>, ctx: Ctx) => {
        const prev = await loadAccess(ctx);
        const next = settleAccess(prev, a.lb, a.rules ?? null, a.from);
        ctx.logger.info("{lb} lets in {who}", {
          lb: a.lb,
          who: next.find((e) => e.lb === a.lb)!.rules.map((r) => r.subnet)
            .join(", ") || "nobody",
        });
        return { dataHandles: await saveAccess(ctx, prev, next) };
      },
    },
    accessInit: {
      description:
        "Store 0.0.0.0/0 for the load balancers that have no entry (they are public already); existing entries, empty ones too, are left as they are. No edge's config changes",
      arguments: AccessInitArgs,
      execute: async (a: z.infer<typeof AccessInitArgs>, ctx: Ctx) => {
        const prev = await loadAccess(ctx);
        const next = initAccess(prev, a.lbs);
        ctx.logger.info("{n} load balancers had no access entry", {
          n: next.length - prev.length,
        });
        return { dataHandles: await saveAccess(ctx, prev, next) };
      },
    },
    accessRemove: {
      description:
        "Forget a deleted load balancer's access rules. Kept while the edges' route or port table still has anything of it: without its entry, what is left would be open to anyone",
      arguments: AccessRemoveArgs,
      execute: async (a: z.infer<typeof AccessRemoveArgs>, ctx: Ctx) => {
        const prev = await loadAccess(ctx);
        const routes = await ctx.readResource("routes");
        const ports = await ctx.readResource("ports");
        // Parsed, not guessed: a table that can't be read may still publish it.
        if (
          published(
            a.lb,
            routes ? RoutesSchema.parse(routes).routes : [],
            ports ? PortsSchema.parse(ports).ports : [],
          )
        ) {
          ctx.logger.info(
            "{lb} is still in the edges' tables; its access rules stay",
            { lb: a.lb },
          );
          return { dataHandles: [] };
        }
        const next = prev.filter((e) => e.lb !== a.lb);
        return { dataHandles: await saveAccess(ctx, prev, next) };
      },
    },
    theme: {
      description:
        "Set the colors of the edges' error page (null: nox-gateway's own); gateway-apply pushes them to the edges",
      arguments: ThemeArgs,
      execute: async (a: z.infer<typeof ThemeArgs>, ctx: Ctx) => {
        const theme = a.theme ?? null;
        const prev = EdgeThemeSchema.safeParse(await ctx.readResource("theme"));
        // Parsed both times, so the keys are in one order.
        if (
          prev.success &&
          JSON.stringify(prev.data.theme) === JSON.stringify(theme)
        ) {
          ctx.logger.info("The edges' theme is unchanged");
          return { dataHandles: [] };
        }
        ctx.logger.info("The edges' error page has {what}", {
          what: theme
            ? `a theme (${Object.keys(theme).join(", ")})`
            : "nox-gateway's own colors",
        });
        return {
          dataHandles: [
            await ctx.writeResource(
              "theme",
              "theme",
              EdgeThemeSchema.parse({
                theme,
                updatedAt: new Date().toISOString(),
              }),
            ),
          ],
        };
      },
    },
    ssh: {
      description:
        "Set the SSH jump host's users and VMs (and make its host key the first time); gateway-apply pushes it to the edges",
      arguments: SshArgs,
      execute: async (a: z.infer<typeof SshArgs>, ctx: Ctx) => {
        const handles: { name: string }[] = [];
        if (a.enabled && !(await ctx.readResource("sshHostKey"))) {
          const kp = await generateSshKeypair("nox-gateway");
          handles.push(
            await ctx.writeResource(
              "sshHostKey",
              "sshHostKey",
              SshHostKeySchema.parse({
                publicKey: kp.publicKey,
                privateKey: kp.privateKey,
                createdAt: new Date().toISOString(),
              }),
            ),
          );
          ctx.logger.info("Made the jump host's key: {key}", {
            key: kp.publicKey,
          });
        }
        const prev = SshSchema.safeParse(await ctx.readResource("ssh"));
        const strip = (x: Ssh) => JSON.stringify({ ...x, updatedAt: "" });
        const next = SshSchema.parse({
          ...a,
          updatedAt: new Date().toISOString(),
        });
        if (prev.success && strip(prev.data) === strip(next)) {
          ctx.logger.info("SSH jump host unchanged");
          return { dataHandles: handles };
        }
        ctx.logger.info("SSH jump host {state}: {u} users, {t} VMs", {
          state: a.enabled ? "on" : "off",
          u: a.users.length,
          t: a.targets.length,
        });
        handles.push(await ctx.writeResource("ssh", "ssh", next));
        return { dataHandles: handles };
      },
    },
    set: {
      description: "Add a route or replace the one with the same name",
      arguments: SetArgs,
      execute: async (a: z.infer<typeof SetArgs>, ctx: Ctx) => {
        const prev = await load(ctx);
        const old = prev?.routes.find((r) => r.name === a.route.name);
        if (old && JSON.stringify(old) === JSON.stringify(a.route)) {
          ctx.logger.info("Route {name} is unchanged", { name: a.route.name });
          return { dataHandles: [] };
        }
        const routes = setRoute(prev?.routes ?? [], a.route);
        return await save(
          ctx,
          prev,
          routes,
          `${old ? "changed" : "added"} ${a.route.name} (${
            a.route.hosts.join(", ")
          } → ${a.route.upstream})`,
        );
      },
    },
    rename: {
      description:
        "Rename a route and point it (and its custom hostnames' routes) at a new upstream, in one change",
      arguments: RenameArgs,
      execute: async (a: z.infer<typeof RenameArgs>, ctx: Ctx) => {
        const prev = await load(ctx);
        const routes = renameRoute(
          prev?.routes ?? [],
          a.from,
          a.to,
          a.upstream,
        );
        return await save(
          ctx,
          prev,
          routes,
          `renamed ${a.from} to ${a.to} (→ ${a.upstream})`,
        );
      },
    },
    reach: {
      description:
        "Work out, for each overlay network, the rules the edges need there (edge → each route's upstream on that network, on its port; edge → each SSH jump host target on tcp 22) from the whole route table and SSH settings, and record them; gateway-apply sets each as the network's owned rule set gateway, so a removed route's rule goes and the network's other rules aren't touched",
      arguments: ReachArgs,
      execute: async (a: z.infer<typeof ReachArgs>, ctx: Ctx) => {
        if (!ctx.readModelData) throw new Error("no data access");
        const routes = (await load(ctx))?.routes ?? [];
        const sshRec = SshSchema.safeParse(await ctx.readResource("ssh"));
        const ssh = sshRec.success ? sshRec.data : null;
        const networks = [];
        for (const name of [...new Set(a.networks)].sort()) {
          const cfg = (await ctx.readModelData(`overlay-${name}`, "network"))[0]
            ?.attributes as { name?: string; domain?: string } | undefined;
          const leases = (await ctx.readModelData(`overlay-${name}`, "lease"))
            .map((r) => r.attributes as unknown as LeaseLike)
            .filter((l) => typeof l?.ip === "string");
          const rules = cfg
            ? gatewayRules(
              { name, domain: cfg.domain ?? "" },
              leases,
              routes,
              ssh,
            )
            : [];
          ctx.logger.info("{net}: the edges need {n} rule(s)", {
            net: name,
            n: rules.length,
          });
          networks.push({ network: name, rules });
        }
        return {
          dataHandles: [
            await ctx.writeResource(
              "reach",
              "reach",
              ReachSchema.parse({
                owner: GATEWAY_OWNER,
                networks,
                computedAt: new Date().toISOString(),
              }),
            ),
          ],
        };
      },
    },
    remove: {
      description: "Remove a route",
      arguments: RemoveArgs,
      execute: async (a: z.infer<typeof RemoveArgs>, ctx: Ctx) => {
        const prev = await load(ctx);
        if (!prev?.routes.some((r) => r.name === a.name)) {
          ctx.logger.info("No route {name}", { name: a.name });
          return { dataHandles: [] };
        }
        return await save(
          ctx,
          prev,
          prev.routes.filter((r) => r.name !== a.name),
          `removed ${a.name}`,
        );
      },
    },
  },
};
