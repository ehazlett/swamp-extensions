/**
 * `@ehazlett/probe/ping` — ping a group of hosts and record which answer,
 * their packet loss and round-trip times, as a probe sample
 * (`ehazlett.probe.sample/v1`) that `@ehazlett/alert/rules` can alert on.
 *
 * Read-only: it sends ICMP echo requests and changes nothing.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { instanceName, runCommand } from "../../_lib/command.ts";
import { SampleSchema } from "../../_lib/sample.ts";
import { collectSample, type Host } from "./collect.ts";

// No leading dash, so that ping can never read a host as an option.
const Name = z.string().max(253).regex(/^[A-Za-z0-9][A-Za-z0-9.-]*$/, {
  message: "a host name or IPv4 address",
});

const GlobalArgsSchema = z.object({
  target: z.string().min(1).max(200).describe(
    "Name of this group of hosts; the sample's target",
  ),
  hosts: z.array(Name).min(1)
    .refine((h) => new Set(h).size === h.length, {
      message: "a host is listed twice",
    })
    .describe("Host names or IPv4 addresses to ping"),
  domain: Name.optional().describe(
    "Appended to every host for its address, e.g. example.com",
  ),
  count: z.number().int().min(1).max(100).default(10).describe(
    "Packets sent to each host; one of 10 is 10% packet loss",
  ),
  intervalMs: z.number().int().min(200).max(10_000).default(200).describe(
    "Time between two packets to one host; less than 200 needs root",
  ),
  replyTimeoutMs: z.number().int().min(1000).max(30_000).default(2000)
    .describe("How long to wait for a reply; whole seconds on Linux"),
  concurrency: z.number().int().min(1).max(64).default(16).describe(
    "Hosts pinged at once",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const liveHost: Host = {
  os: Deno.build.os,
  now: () => new Date(),
  run: (cmd, args, timeoutMs) => runCommand(cmd, args, timeoutMs),
};

/** The `@ehazlett/probe/ping` model. */
export const model = {
  type: "@ehazlett/probe/ping",
  version: "2027.01.01.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    sample: {
      description:
        "Latest ping sample (ehazlett.probe.sample/v1), one instance per group of hosts",
      schema: SampleSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    sample: {
      description:
        "Ping every host from the machine this runs on: who answers, packet loss, round-trip time",
      arguments: z.object({}),
      execute: async (
        args: { _host?: Host },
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
        context.logger.info("Pinging {hosts} host(s), {count} packet(s) each", {
          hosts: g.hosts.length,
          count: g.count,
        });
        const sample = await collectSample(args._host ?? liveHost, g);
        // Validate before writing: a malformed sample must fail here, not
        // later as a datastore rejection.
        SampleSchema.parse(sample);
        for (const s of sample.status ?? []) {
          if (s.state === "ok") continue;
          context.logger.warning("{host} is {state}: {detail}", {
            host: s.labels?.host,
            state: s.state,
            detail: s.detail,
          });
        }
        const handle = await context.writeResource(
          "sample",
          instanceName(g.target),
          sample,
        );
        context.logger.info("{up} of {hosts} host(s) answer", {
          up: sample.status?.filter((s) => s.state === "ok").length,
          hosts: g.hosts.length,
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
