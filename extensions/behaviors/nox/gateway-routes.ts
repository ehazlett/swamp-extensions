/**
 * `@ehazlett/nox/gateway-routes` (behavior `gateway-routes`): the route table
 * every edge serves — hostnames and where they go. Pure data, so its methods
 * run on serve; `gateway-apply` pushes it to the edges.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { GATEWAY_VAULT, type GatewayRoute, RouteSchema, SshConfigSchema } from "./_lib/gateway.ts";
import { generateSshKeypair } from "./_lib/sshkey.ts";

const SshSchema = SshConfigSchema.extend({ updatedAt: z.string() });
type Ssh = z.infer<typeof SshSchema>;

const SshHostKeySchema = z.object({
  publicKey: z.string().describe("authorized_keys form; clients' known_hosts"),
  privateKey: z.string().meta({ sensitive: true }).describe("OpenSSH private key; stored in the nox-gateway vault"),
  createdAt: z.string(),
});

const RoutesSchema = z.object({
  routes: z.array(RouteSchema),
  updatedAt: z.string(),
  history: z.array(z.object({ at: z.string(), change: z.string() })).describe("The last 50 changes"),
});
type Routes = z.infer<typeof RoutesSchema>;

type Ctx = {
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (spec: string, name: string, data: Record<string, unknown>) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
};

/** Add or replace a route; refused when another route already has one of its hosts. Exported for tests. */
export function setRoute(table: GatewayRoute[], r: GatewayRoute): GatewayRoute[] {
  for (const o of table) {
    if (o.name === r.name) continue;
    const dup = o.hosts.find((h) => r.hosts.includes(h));
    if (dup) throw new Error(`${dup} is already routed by ${o.name}`);
  }
  return [...table.filter((o) => o.name !== r.name), r].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Rename a route and point it at a new upstream, with its custom hostnames'
 * routes (parent) following: one table change, so edges switch in one reload.
 * Exported for tests.
 */
export function renameRoute(table: GatewayRoute[], from: string, to: string, upstream: string): GatewayRoute[] {
  if (!table.some((r) => r.name === from)) throw new Error(`no route ${from}`);
  if (from !== to && table.some((r) => r.name === to)) throw new Error(`route ${to} exists`);
  return table
    .map((r) => r.name === from ? { ...r, name: to, upstream } : r.parent === from ? { ...r, parent: to, upstream } : r)
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function save(ctx: Ctx, prev: Routes | null, routes: GatewayRoute[], change: string) {
  const at = new Date().toISOString();
  const next = RoutesSchema.parse({ routes, updatedAt: at, history: [...(prev?.history ?? []), { at, change }].slice(-50) });
  ctx.logger.info("{change}; {n} routes", { change, n: routes.length });
  return { dataHandles: [await ctx.writeResource("routes", "routes", next)] };
}

async function load(ctx: Ctx): Promise<Routes | null> {
  const r = RoutesSchema.safeParse(await ctx.readResource("routes"));
  return r.success ? r.data : null;
}

const SetArgs = z.object({ route: RouteSchema });
const SshArgs = SshConfigSchema;
const RemoveArgs = z.object({ name: z.string().min(1) });
const RenameArgs = z.object({
  from: z.string().min(1),
  to: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  upstream: z.string().min(1).describe("Where the route (and its custom hostnames) now go"),
});

export const behavior = {
  type: "@ehazlett/nox/gateway-routes",
  version: "2026.11.06.3",
  upgrades: [
    { toVersion: "2026.11.05.1", description: "First version", upgradeAttributes: (old: Record<string, unknown>) => old },
    { toVersion: "2026.11.06.1", description: "Routes may have a parent (custom hostnames)", upgradeAttributes: (old: Record<string, unknown>) => old },
    { toVersion: "2026.11.06.2", description: "rename method (renaming a load balancer)", upgradeAttributes: (old: Record<string, unknown>) => old },
    { toVersion: "2026.11.06.3", description: "ssh method: the edges' SSH jump host (users, VMs, a shared host key)", upgradeAttributes: (old: Record<string, unknown>) => old },
  ],
  globalArguments: z.object({}),
  resources: {
    routes: {
      description: "The gateway's route table (hostnames → upstreams) and its recent changes",
      schema: RoutesSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    ssh: {
      description: "The edges' SSH jump host: on or off, its port, who may use it (keys) and the VMs it reaches",
      schema: SshSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    sshHostKey: {
      description: "The jump host's key, the same on every edge (so clients see one host); the private half is in the nox-gateway vault",
      schema: SshHostKeySchema,
      vaultName: GATEWAY_VAULT,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    ssh: {
      description: "Set the SSH jump host's users and VMs (and make its host key the first time); gateway-apply pushes it to the edges",
      arguments: SshArgs,
      execute: async (a: z.infer<typeof SshArgs>, ctx: Ctx) => {
        const handles: { name: string }[] = [];
        if (a.enabled && !(await ctx.readResource("sshHostKey"))) {
          const kp = await generateSshKeypair("nox-gateway");
          handles.push(await ctx.writeResource("sshHostKey", "sshHostKey", SshHostKeySchema.parse({ publicKey: kp.publicKey, privateKey: kp.privateKey, createdAt: new Date().toISOString() })));
          ctx.logger.info("Made the jump host's key: {key}", { key: kp.publicKey });
        }
        const prev = SshSchema.safeParse(await ctx.readResource("ssh"));
        const strip = (x: Ssh) => JSON.stringify({ ...x, updatedAt: "" });
        const next = SshSchema.parse({ ...a, updatedAt: new Date().toISOString() });
        if (prev.success && strip(prev.data) === strip(next)) {
          ctx.logger.info("SSH jump host unchanged");
          return { dataHandles: handles };
        }
        ctx.logger.info("SSH jump host {state}: {u} users, {t} VMs", { state: a.enabled ? "on" : "off", u: a.users.length, t: a.targets.length });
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
        return await save(ctx, prev, routes, `${old ? "changed" : "added"} ${a.route.name} (${a.route.hosts.join(", ")} → ${a.route.upstream})`);
      },
    },
    rename: {
      description: "Rename a route and point it (and its custom hostnames' routes) at a new upstream, in one change",
      arguments: RenameArgs,
      execute: async (a: z.infer<typeof RenameArgs>, ctx: Ctx) => {
        const prev = await load(ctx);
        const routes = renameRoute(prev?.routes ?? [], a.from, a.to, a.upstream);
        return await save(ctx, prev, routes, `renamed ${a.from} to ${a.to} (→ ${a.upstream})`);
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
        return await save(ctx, prev, prev.routes.filter((r) => r.name !== a.name), `removed ${a.name}`);
      },
    },
  },
};
