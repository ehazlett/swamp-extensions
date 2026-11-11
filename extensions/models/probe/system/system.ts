/**
 * `@ehazlett/probe/system` — sample host CPU, memory, and filesystem usage
 * into the probe sample contract (`ehazlett.probe.sample/v1`).
 *
 * Read-only: the probe never changes the host it observes.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { SampleSchema } from "../../_lib/sample.ts";
import { collectSample, type Host, liveHost } from "./collect.ts";

const FilesystemSchema = z.object({
  path: z.string().startsWith("/").describe(
    "Absolute path; the filesystem containing it is measured",
  ),
  label: z.string().min(1).optional().describe(
    "Optional operator-facing name, carried as a label",
  ),
  expectMount: z.boolean().optional().describe(
    "Require the path to be a mount point; if it is not, raise crit instead of measuring the parent",
  ),
});

const GlobalArgsSchema = z.object({
  filesystems: z.array(FilesystemSchema).min(1).default([{ path: "/" }])
    .describe(
      "Paths to measure. A path absent on a host is reported as unknown, not an error",
    ),
  cpuWindowMs: z.number().int().min(100).max(10_000).default(1000).describe(
    "CPU utilization window in milliseconds (rounded up to whole seconds on macOS)",
  ),
  commandTimeoutMs: z.number().int().min(1000).max(120_000).default(10_000)
    .describe(
      "Upper bound on any single external command, e.g. df on a hung mount",
    ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const SampleArgsSchema = z.object({
  filesystems: z.array(FilesystemSchema).min(1).optional().describe(
    "Overrides the configured paths for this run only",
  ),
});

type SampleArgs = z.infer<typeof SampleArgsSchema>;

/**
 * The data instance name for a target: characters outside `[A-Za-z0-9._-]`
 * become `-`, and a trailing dot (a fully qualified host name) is dropped.
 */
export function instanceName(target: string): string {
  return target.replace(/[^A-Za-z0-9._-]/g, "-").replace(/\.+$/, "");
}

/** The `@ehazlett/probe/system` model. */
export const model = {
  type: "@ehazlett/probe/system",
  version: "2026.11.11.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    sample: {
      description:
        "Latest host sample (ehazlett.probe.sample/v1), one instance per target",
      schema: SampleSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    sample: {
      description:
        "Sample CPU utilization, load, memory, swap, and the configured filesystems",
      arguments: SampleArgsSchema,
      execute: async (
        args: SampleArgs & { _host?: Host },
        context: {
          globalArgs: GlobalArgs;
          logger: {
            info(msg: string, props?: Record<string, unknown>): void;
            warning(msg: string, props?: Record<string, unknown>): void;
          };
          writeResource: (
            specName: string,
            name: string,
            data: Record<string, unknown>,
          ) => Promise<{ name: string }>;
        },
      ): Promise<{ dataHandles: { name: string }[] }> => {
        const g = context.globalArgs;
        const filesystems = args.filesystems ?? g.filesystems;
        context.logger.info(
          "Sampling host: {paths} path(s), {window}ms CPU window",
          {
            paths: filesystems.length,
            window: g.cpuWindowMs,
          },
        );
        const sample = await collectSample(args._host ?? liveHost(), {
          filesystems,
          cpuWindowMs: g.cpuWindowMs,
          commandTimeoutMs: g.commandTimeoutMs,
        });
        for (const err of sample.errors ?? []) {
          context.logger.warning("Partial sample of {target}: {err}", {
            target: sample.target,
            err,
          });
        }
        // Validate before writing: a malformed sample must fail loudly here
        // rather than surface later as a datastore rejection.
        SampleSchema.parse(sample);
        const name = instanceName(sample.target);
        if (name !== sample.target) {
          context.logger.warning(
            "Host name {target} stored as instance {name}; hosts whose names differ only in these characters will collide",
            { target: sample.target, name },
          );
        }
        const handle = await context.writeResource("sample", name, sample);
        context.logger.info("Sampled {target}: {metrics} metrics", {
          target: sample.target,
          metrics: sample.metrics.length,
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
