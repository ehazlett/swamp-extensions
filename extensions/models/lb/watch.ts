/**
 * `@ehazlett/lb/watch` — one instance per VM host (named `lb-watch-<worker>`).
 * `check` runs on the host's worker: for each load balancer whose VM runs
 * there, it asks the VM's nox-gateway (through nox-agent) for its status and
 * records the LBs whose state record no longer matches it (`due`), so a fleet
 * check runs `status` only for those. It changes nothing.
 *
 * Which VMs run here comes from vm's data: the newer (by `syncedAt`) of the
 * VM's own record and the host's check of it (`host-<worker>`'s
 * `vm-<name>`), the same rule the host's check uses.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { gatewayStatus } from "./_lib/guestgateway.ts";
import { type LbStateLike, lbStatusChanged } from "./_lib/watch.ts";

/** The type whose state records check compares with the gateways. */
const LB_TYPE = "@ehazlett/lb/balancer";

const GlobalArgsSchema = z.object({
  worker: z.string().min(1).describe(
    "This host's swamp worker name (as its VMs' records name it)",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** What check found. */
export const DueSchema = z.object({
  worker: z.string(),
  balancers: z.array(z.string()).describe(
    "Load balancers whose VM runs here and whose record no longer matches what their gateway reports (a fleet check runs their status)",
  ),
  checkedAt: z.string(),
});

type Rec = { name: string; attributes: Record<string, unknown> };
type Ctx = {
  globalArgs: GlobalArgs;
  definition: { name: string };
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readModelData: (model: string, spec?: string) => Promise<Rec[]>;
  queryData: (predicate: string) => Promise<unknown[]>;
  /** Tests: the gateway's status by vsock socket. */
  _gatewayStatus?: typeof gatewayStatus;
  _now?: () => number;
};

/** The parts of a VM record check reads. */
type VmLike = {
  worker?: string;
  state?: string;
  vsockSocket?: string | null;
  syncedAt?: string;
};

/** The newer (by syncedAt) of two VM records. */
function newer(a: VmLike | undefined, b: VmLike | undefined) {
  if (!a || !b) return a ?? b;
  return (a.syncedAt ?? "") >= (b.syncedAt ?? "") ? a : b;
}

/** Load balancers whose VM runs here and whose gateway reports something their record doesn't say. */
export async function dueHere(ctx: Ctx): Promise<string[]> {
  const worker = ctx.globalArgs.worker;
  const status = ctx._gatewayStatus ?? gatewayStatus;
  const recs = (await ctx.queryData(
    `modelType == "${LB_TYPE}" && name == "state"`,
  ).catch(() => [])) as { attributes?: Record<string, unknown> }[];
  const lbs = recs.map((r) => r.attributes as unknown as LbStateLike)
    .filter((l) => l && typeof l.name === "string" && typeof l.vm === "string");
  if (!lbs.length) return [];
  const checked = new Map(
    (await ctx.readModelData(`host-${worker}`, "vmstatus").catch(() => []))
      .map((r) => [r.name, r.attributes as VmLike]),
  );
  const due: string[] = [];
  for (const lb of lbs) {
    const own = (await ctx.readModelData(lb.vm, "vm").catch(() => []))[0]
      ?.attributes as VmLike | undefined;
    const vm = newer(checked.get(`vm-${lb.vm}`), own);
    if (
      !vm || vm.worker !== worker || vm.state !== "running" || !vm.vsockSocket
    ) continue;
    if (lbStatusChanged(lb, await status(vm.vsockSocket))) due.push(lb.name);
  }
  return due.sort();
}

/** The `@ehazlett/lb/watch` behavior. */
export const behavior = {
  type: "@ehazlett/lb/watch",
  version: "2026.12.12.1",
  upgrades: [
    {
      toVersion: "2026.12.12.1",
      description:
        "First version: which load balancers on a host are out of date (was @ehazlett/vm/host's lbsDue)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    due: {
      description:
        "The load balancers on this host whose record is out of date, as check last found",
      schema: DueSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    check: {
      description:
        "On the host: ask each load balancer VM here for its gateway's status and record the LBs whose state record no longer matches it (due). Changes nothing; check-hosts runs it each minute and runs status only for those.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const balancers = await dueHere(ctx);
        ctx.logger.info(
          "Host {worker}: {n} load balancer status(es) to refresh",
          { worker: ctx.globalArgs.worker, n: balancers.length },
        );
        return {
          dataHandles: [
            await ctx.writeResource("due", "due", {
              worker: ctx.globalArgs.worker,
              balancers,
              checkedAt: new Date(ctx._now?.() ?? Date.now()).toISOString(),
            }),
          ],
        };
      },
    },
  },
};
