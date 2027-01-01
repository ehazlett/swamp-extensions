/**
 * Ping a group of hosts into the probe sample contract: whether each answers,
 * its packet loss and its round-trip times.
 *
 * The system's `ping` does the work, because raw ICMP sockets need privileges
 * that swamp extensions don't have. It is started without a shell.
 *
 * @module
 */
import { type CommandResult, CommandTimeout } from "../../_lib/command.ts";
import {
  type Metric,
  type Sample,
  SAMPLE_SCHEMA,
  type Status,
} from "../../_lib/sample.ts";

/** The probe type written into every sample. */
export const PROBE = "@ehazlett/probe/ping";

/** Time a ping gets on top of sending and waiting, for a slow name lookup. */
const LOOKUP_MS = 10_000;

/** What to ping, and how. */
export type PingOptions = {
  /** Name of the group of hosts, the sample's target. */
  target: string;
  /** Hosts to ping. */
  hosts: string[];
  /** Appended to each host for its address. */
  domain?: string;
  /** Packets sent to each host. */
  count: number;
  /** Time between two packets to one host. */
  intervalMs: number;
  /** How long to wait for a reply. */
  replyTimeoutMs: number;
  /** Hosts pinged at once. */
  concurrency: number;
};

/** Everything collection needs from the machine it runs on. */
export type Host = {
  /** `Deno.build.os`: `linux` and `darwin` are supported. */
  os: string;
  /** The current time. */
  now(): Date;
  /** Run a command without a shell, rejecting after `timeoutMs`. */
  run(cmd: string, args: string[], timeoutMs: number): Promise<CommandResult>;
};

/** What one `ping` reported. */
export type PingResult = {
  /** Packets sent. */
  sent: number;
  /** Replies received, duplicates not counted. */
  received: number;
  /** Average and longest round trip in seconds, when any reply was timed. */
  rtt?: { avg: number; max: number };
};

/**
 * Parse the closing statistics of `ping`, which Linux (iputils, BusyBox) and
 * macOS word differently. Undefined when there are none or nothing was sent.
 */
export function parsePing(stdout: string): PingResult | undefined {
  const counts = stdout.match(
    /^(\d+) packets transmitted, (\d+) (?:packets )?received/m,
  );
  if (!counts || Number(counts[1]) === 0) return undefined;
  const result: PingResult = {
    sent: Number(counts[1]),
    received: Number(counts[2]),
  };
  const rtt = stdout.match(
    /^(?:rtt|round-trip) min\/avg\/max\S* = [\d.]+\/([\d.]+)\/([\d.]+)/m,
  );
  if (rtt) {
    result.rtt = { avg: Number(rtt[1]) / 1000, max: Number(rtt[2]) / 1000 };
  }
  return result;
}

/** The arguments of `ping` for one address, on Linux or macOS. */
export function pingArgs(
  os: string,
  address: string,
  o: Pick<PingOptions, "count" | "intervalMs" | "replyTimeoutMs">,
): string[] {
  // -W is in seconds on Linux, where old versions take no fraction, and in
  // milliseconds on macOS.
  const wait = os === "darwin"
    ? o.replyTimeoutMs
    : Math.ceil(o.replyTimeoutMs / 1000);
  const interval = o.intervalMs / 1000;
  return [
    "-n",
    ...["-c", `${o.count}`, "-i", `${interval}`, "-W", `${wait}`],
    address,
  ];
}

type HostOutcome = { metrics: Metric[]; status: Status; error?: string };

async function pingHost(
  name: string,
  o: PingOptions,
  host: Host,
): Promise<HostOutcome> {
  const address = o.domain ? `${name}.${o.domain}` : name;
  const labels = { host: name };
  // Nothing is known about the host itself, so its state is unknown, and the
  // error keeps an alert on its packet loss as it was.
  const unknown = (why: string): HostOutcome => ({
    metrics: [],
    status: { name: "ping.reply", state: "unknown", detail: why, labels },
    error: `${name}: ${why}`,
  });

  let r: CommandResult;
  try {
    r = await host.run(
      "ping",
      pingArgs(host.os, address, o),
      o.count * o.intervalMs + o.replyTimeoutMs + LOOKUP_MS,
    );
  } catch (e) {
    // Without a ping command no host can be measured: that fails the method.
    if (!(e instanceof CommandTimeout)) throw e;
    return unknown(e.message);
  }
  const ping = parsePing(r.stdout);
  if (!ping) {
    return unknown(
      r.stderr.trim().replace(/^ping: /, "") ||
        `ping exited ${r.code} without a result`,
    );
  }
  const detail = `${ping.received} of ${ping.sent} replies from ${address}`;
  if (ping.received === 0) {
    return {
      metrics: [],
      status: { name: "ping.reply", state: "crit", detail, labels },
    };
  }
  const metrics: Metric[] = [{
    name: "ping.packet_loss",
    // Not 1 - received / sent: for 18 of 20 that is just under 0.1.
    value: Math.max(0, ping.sent - ping.received) / ping.sent,
    unit: "1",
    labels,
  }];
  if (ping.rtt) {
    metrics.push(
      { name: "ping.rtt.avg", value: ping.rtt.avg, unit: "s", labels },
      { name: "ping.rtt.max", value: ping.rtt.max, unit: "s", labels },
    );
  }
  return {
    metrics,
    status: { name: "ping.reply", state: "ok", detail, labels },
  };
}

/** Ping every host, at most `concurrency` at once, into one sample. */
export async function collectSample(
  host: Host,
  o: PingOptions,
): Promise<Sample> {
  if (host.os !== "linux" && host.os !== "darwin") {
    throw new Error(`unsupported platform: ${host.os}`);
  }
  const outcomes: HostOutcome[] = new Array(o.hosts.length);
  let next = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(o.concurrency, o.hosts.length) },
      async () => {
        while (next < o.hosts.length) {
          const i = next++;
          outcomes[i] = await pingHost(o.hosts[i], o, host);
        }
      },
    ),
  );
  const errors = outcomes.flatMap((x) => x.error ?? []);
  return {
    schema: SAMPLE_SCHEMA,
    probe: PROBE,
    target: o.target,
    collectedAt: host.now().toISOString(),
    metrics: outcomes.flatMap((x) => x.metrics),
    status: outcomes.map((x) => x.status),
    ...(errors.length ? { errors } : {}),
  };
}
