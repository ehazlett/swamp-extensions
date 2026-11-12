/**
 * `@ehazlett/node/inventory` — record what a node is: host name, operating
 * system, distribution, kernel, CPU, memory, and boot time, in one schema
 * (`ehazlett.node.inventory/v1`) shared by Linux and macOS.
 *
 * Read-only: inventory never changes the node it describes.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { instanceName } from "../../_lib/command.ts";
import {
  collectInventory,
  type InventoryHost,
  InventorySchema,
  liveHost,
  reconcile,
} from "./collect.ts";

export { INVENTORY_SCHEMA, InventorySchema } from "./collect.ts";
export type { Inventory } from "./collect.ts";

const GlobalArgsSchema = z.object({
  commandTimeoutMs: z.number().int().min(1000).max(120_000).default(10_000)
    .describe("Upper bound on any single command or file read"),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** The `@ehazlett/node/inventory` model. */
export const model = {
  type: "@ehazlett/node/inventory",
  version: "2026.11.11.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    host: {
      description:
        "Latest inventory (ehazlett.node.inventory/v1), one instance per host name",
      schema: InventorySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    sync: {
      description:
        "Record this node's OS, distribution, kernel, CPU, memory, and boot time",
      arguments: z.object({}),
      execute: async (
        args: { _host?: InventoryHost },
        context: {
          globalArgs: GlobalArgs;
          logger: {
            info(msg: string, props?: Record<string, unknown>): void;
            warning(msg: string, props?: Record<string, unknown>): void;
          };
          readResource?: (
            instanceName: string,
          ) => Promise<Record<string, unknown> | null>;
          writeResource: (
            specName: string,
            name: string,
            data: Record<string, unknown>,
          ) => Promise<{ name: string }>;
        },
      ): Promise<{ dataHandles: { name: string }[] }> => {
        const collected = await collectInventory(args._host ?? liveHost(), {
          commandTimeoutMs: context.globalArgs.commandTimeoutMs,
        });
        const name = instanceName(collected.hostname);
        // The previous record carries forward what has not changed, so
        // changedAt marks real change rather than every run.
        const inv = reconcile(
          await context.readResource?.(name) ?? null,
          collected,
        );
        for (const err of inv.errors ?? []) {
          context.logger.warning("Partial inventory of {host}: {err}", {
            host: inv.hostname,
            err,
          });
        }
        if (name !== inv.hostname) {
          context.logger.warning(
            "Host name {host} stored as instance {name}; hosts whose names differ only in these characters will collide",
            { host: inv.hostname, name },
          );
        }
        const handle = await context.writeResource("host", name, inv);
        context.logger.info(
          "Inventoried {host}: {distro}, kernel {kernel}; {change}",
          {
            host: inv.hostname,
            distro: inv.distroName ?? "unknown distribution",
            kernel: inv.kernelVersion ?? "unknown",
            change: inv.changedAt === inv.collectedAt
              ? "changed"
              : `unchanged since ${inv.changedAt}`,
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
