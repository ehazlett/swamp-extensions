/**
 * `@ehazlett/network/overlay/watch` — one instance per host (named
 * `overlay-watch-<worker>`). `check` runs on the host's worker: it reads the
 * host's links, WireGuard handshakes and DNS units once, compares them with
 * every member record of this host, and records the networks whose record is
 * out of date (`due`), so a fleet check runs the member's `sync` only for
 * those. It changes nothing on the host.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { denoRunner, type Runner } from "./_lib/exec.ts";
import {
  type MemberLike,
  overlayDue,
  parseLinks,
  parseWgAllDump,
} from "./_lib/watch.ts";

/** The member type whose records check compares with the host. */
const MEMBER_TYPE = "@ehazlett/network/overlay/member";

const GlobalArgsSchema = z.object({
  worker: z.string().min(1).describe(
    "This host's swamp worker name (as its member records name it)",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** What check found. */
export const DueSchema = z.object({
  worker: z.string(),
  networks: z.array(z.string()).describe(
    "Overlay networks whose member record for this host is out of date (a fleet check runs that member's sync)",
  ),
  checkedAt: z.string(),
});

type Ctx = {
  globalArgs: GlobalArgs;
  definition: { name: string };
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  queryData: (predicate: string) => Promise<unknown[]>;
  _runner?: Runner;
  _now?: () => number;
};

/** This host's memberships whose record is out of date, by network name. */
export async function dueHere(ctx: Ctx): Promise<string[]> {
  const worker = ctx.globalArgs.worker;
  const runner = ctx._runner ?? denoRunner;
  const recs = (await ctx.queryData(
    `modelType == "${MEMBER_TYPE}" && name == "member"`,
  ).catch(() => [])) as { attributes?: Record<string, unknown> }[];
  const members = recs.map((r) => r.attributes as unknown as MemberLike)
    .filter((m) =>
      m && typeof m.network === "string" && typeof m.worker === "string"
    );
  const mine = members.filter((m) => m.worker === worker);
  if (!mine.length) return [];
  const units = [
    ...new Set(mine.flatMap((m) => (m.ifaces ? [m.ifaces.dnsUnit] : []))),
  ];
  const active = new Set<string>();
  if (units.length) {
    const out = (await runner.run("systemctl", ["is-active", ...units], {
      allowFailure: true,
    })).stdout.split("\n");
    units.forEach((u, i) => out[i]?.trim() === "active" && active.add(u));
  }
  return overlayDue(worker, members, {
    links: parseLinks(
      (await runner.run("ip", ["-o", "link", "show"], { allowFailure: true }))
        .stdout,
    ),
    handshakes: parseWgAllDump(
      (await runner.run("wg", ["show", "all", "dump"], { allowFailure: true }))
        .stdout,
    ),
    activeUnits: active,
    nowSeconds: Math.floor((ctx._now?.() ?? Date.now()) / 1000),
  });
}

/** The `@ehazlett/network/overlay/watch` behavior. */
export const behavior = {
  type: "@ehazlett/network/overlay/watch",
  version: "2026.12.12.1",
  upgrades: [
    {
      toVersion: "2026.12.12.1",
      description:
        "First version: which of a host's overlay memberships are out of date (was @ehazlett/vm/host's overlayDue)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    due: {
      description:
        "The overlay networks whose member record for this host is out of date, as check last found",
      schema: DueSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    check: {
      description:
        "On the host: compare its links, WireGuard handshakes and DNS units with its member records and record the networks whose record is out of date (due). Changes nothing on the host; check-hosts runs it each minute and syncs only those members.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const networks = await dueHere(ctx);
        ctx.logger.info(
          "Host {worker}: {n} overlay member status(es) to refresh",
          { worker: ctx.globalArgs.worker, n: networks.length },
        );
        return {
          dataHandles: [
            await ctx.writeResource("due", "due", {
              worker: ctx.globalArgs.worker,
              networks,
              checkedAt: new Date(ctx._now?.() ?? Date.now()).toISOString(),
            }),
          ],
        };
      },
    },
  },
};
