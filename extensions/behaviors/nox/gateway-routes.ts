/**
 * `@ehazlett/nox/gateway-routes` (behavior `gateway-routes`): the route table
 * every edge serves — hostnames and where they go. Pure data, so its methods
 * run on serve; `gateway-apply` pushes it to the edges.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { type GatewayRoute, RouteSchema } from "./_lib/gateway.ts";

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
const RemoveArgs = z.object({ name: z.string().min(1) });

export const behavior = {
  type: "@ehazlett/nox/gateway-routes",
  version: "2026.11.06.1",
  upgrades: [
    { toVersion: "2026.11.05.1", description: "First version", upgradeAttributes: (old: Record<string, unknown>) => old },
    { toVersion: "2026.11.06.1", description: "Routes may have a parent (custom hostnames)", upgradeAttributes: (old: Record<string, unknown>) => old },
  ],
  globalArguments: z.object({}),
  resources: {
    routes: {
      description: "The gateway's route table (hostnames → upstreams) and its recent changes",
      schema: RoutesSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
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
