/**
 * `@ehazlett/probe/tls` — check TLS endpoints' certificates and record days
 * until expiry and whether each verifies, as probe samples
 * (`ehazlett.probe.sample/v1`) that `@ehazlett/alert/rules` can alert on.
 *
 * Read-only: it opens a TLS connection to each endpoint and changes nothing.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { SampleSchema } from "../../_lib/sample.ts";
import { collectTarget, mapLimit, type Target, targetName } from "./collect.ts";
import { type Connector, liveConnector } from "./connect.ts";

const HostName = z.string().regex(
  /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*\.?$/,
  { message: "a DNS name" },
);

const TargetSchema = z.object({
  host: HostName.describe(
    "DNS name of the endpoint; also the SNI and the name the certificate must carry",
  ),
  port: z.number().int().min(1).max(65_535).default(443).describe("TCP port"),
  servername: HostName.optional().describe(
    "SNI and expected certificate name, when they differ from host",
  ),
  connect: z.string().regex(
    /^([A-Za-z0-9][A-Za-z0-9.-]*|[0-9A-Fa-f]*:[0-9A-Fa-f:.]+)$/,
    { message: "a host name, IPv4 address or IPv6 address (no brackets)" },
  ).optional().describe(
    "Address to connect to instead of resolving host, e.g. one backend behind a load balancer",
  ),
  name: z.string().min(1).max(200).optional().describe(
    "Target name for the sample; defaults to the server name, plus :port when not 443",
  ),
});

const GlobalArgsSchema = z.object({
  targets: z.array(TargetSchema).min(1).describe("Endpoints to check"),
  timeoutMs: z.number().int().min(1000).max(60_000).default(10_000).describe(
    "Upper bound per endpoint on the name lookup, connect and TLS handshake together",
  ),
  concurrency: z.number().int().min(1).max(16).default(4).describe(
    "Endpoints checked at once",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/**
 * The data instance name for a target: characters outside `[A-Za-z0-9._-]`
 * become `-`, and a trailing dot is dropped.
 */
export function instanceName(target: string): string {
  return target.replace(/[^A-Za-z0-9._-]/g, "-").replace(/\.+$/, "");
}

/** The `@ehazlett/probe/tls` model. */
export const model = {
  type: "@ehazlett/probe/tls",
  version: "2026.12.22.1",
  upgrades: [{
    toVersion: "2026.12.22.1",
    description: "Certificates are read in process; arguments are unchanged",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }],
  globalArguments: GlobalArgsSchema,
  resources: {
    sample: {
      description:
        "Latest certificate sample (ehazlett.probe.sample/v1), one instance per endpoint",
      schema: SampleSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    sample: {
      description:
        "Check every configured endpoint's certificate: days until expiry, chain and name verification",
      arguments: z.object({}),
      execute: async (
        args: { _connect?: Connector; _now?: Date },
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
        const targets = g.targets as Target[];
        // Two targets stored under one instance would overwrite each other.
        const seen = new Map<string, string>();
        for (const t of targets) {
          const name = instanceName(targetName(t));
          const prev = seen.get(name);
          if (prev !== undefined) {
            throw new Error(
              `Targets ${prev} and ${
                targetName(t)
              } would both be stored as ${name}; give one a distinct name`,
            );
          }
          seen.set(name, targetName(t));
        }
        context.logger.info("Checking {count} TLS endpoint(s)", {
          count: targets.length,
        });
        const now = args._now ?? new Date();
        const samples = await mapLimit(
          targets,
          g.concurrency,
          (t) =>
            collectTarget(t, args._connect ?? liveConnector, {
              timeoutMs: g.timeoutMs,
              now,
            }),
        );
        const handles = [];
        for (const sample of samples) {
          // Validate before writing: a malformed sample must fail here, not
          // later as a datastore rejection.
          SampleSchema.parse(sample);
          for (const err of sample.errors ?? []) {
            context.logger.warning("{target}: {err}", {
              target: sample.target,
              err,
            });
          }
          const days = sample.metrics.find((m) =>
            m.name === "tls.cert.days_left"
          )?.value;
          const verify = sample.status?.find((s) =>
            s.name === "tls.cert.verify"
          );
          if (days !== undefined) {
            context.logger.info(
              "{target}: {days} day(s) left, verify {state}",
              { target: sample.target, days, state: verify?.state },
            );
          }
          handles.push(
            await context.writeResource(
              "sample",
              instanceName(sample.target),
              sample,
            ),
          );
        }
        context.logger.info("Wrote {count} TLS sample(s)", {
          count: handles.length,
        });
        return { dataHandles: handles };
      },
    },
  },
};
