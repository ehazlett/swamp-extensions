/**
 * `@ehazlett/lb/balancer` (behavior `loadbalancer-<name>`): a load balancer, a
 * small VM (`lb-<name>`) on an overlay network running `nox-gateway --role lb`.
 * The edge ends TLS for its hostnames and forwards plain HTTP to it; it routes
 * by host and path to pools of the network's attachments (picked by tag or
 * VM) and health-checks them. TCP and UDP listeners send connections and
 * flows to a pool; published ones are also relayed from the edges' ports.
 *
 * `set` records the spec (pure data). `apply` runs on the VM's host: it
 * compiles the spec against the network's leases (so a VM tagged into a pool
 * joins it), sends nox-gateway and the config to the guest over vsock
 * (nox-agent), and records what the LB reports. `status` and `metrics` only
 * read: `metrics` runs `nox-gateway metrics` in the VM through nox-agent's exec
 * and records the gateway's last 24 h of per-minute history (`lb-metrics`).
 * `rules` works out the LB's own rules (edge → LB, any → its listeners, LB →
 * its pools), which lb-create and lb-update set as the network's owned rule
 * set lb-<name>; it too only reads and writes data.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod } from "../_lib/host/adopt.ts";
import {
  denoRunner,
  pathExists,
  type Runner,
  sleep,
} from "../_lib/host/exec.ts";
import {
  agentSource,
  fetchGateway,
  gatewayBin,
  installGatewayRelease,
} from "../_lib/host/components.ts";
import { DEFAULT_DATA_DIR } from "../_lib/host/paths.ts";
import { readHostConfig } from "../vm/_lib/hostconfig.ts";
import { agentExec, agentRequest } from "../_lib/host/noxagent.ts";
import { configHash } from "../gateway/_lib/gateway.ts";
import {
  compile,
  gatewayStatus,
  type LbGatewayStatus,
  LbMetricsDocSchema,
  lbRules,
  type LbSpec,
  LbSpecSchema,
  type LeaseLike,
  metricsArgv,
  metricsError,
  parseMetrics,
} from "./_lib/lb.ts";

const StateSchema = z.object({
  name: z.string(),
  network: z.string(),
  vm: z.string(),
  worker: z.string().describe("The host the LB VM ran on at the last apply"),
  config: z.string().describe(
    "The lb config last sent (nox-gateway LBConfig JSON)",
  ),
  configHash: z.string(),
  pools: z.array(z.object({
    name: z.string(),
    backends: z.array(z.object({
      vm: z.string(),
      address: z.string(),
      healthy: z.boolean().nullable().describe("null: not reported yet"),
      total: z.number(),
      lastError: z.string().nullable(),
    })),
  })),
  listeners: z.array(z.object({
    name: z.string(),
    protocol: z.string(),
    active: z.number().describe("Open connections, or UDP flows"),
    total: z.number(),
    bytesIn: z.number(),
    bytesOut: z.number(),
    error: z.string().nullable().describe("Why it isn't listening"),
  })).default([]),
  gatewayVersion: z.string().nullable(),
  /** The LB is serving this state's config. */
  serving: z.boolean(),
  reloadError: z.string().nullable(),
  appliedAt: z.string(),
  checkedAt: z.string(),
});
type State = z.infer<typeof StateSchema>;

/** The LB's history as nox-gateway reported it: who and when it was read, then the gateway's document. */
const MetricsSchema = z.object({
  name: z.string(),
  network: z.string(),
  vm: z.string(),
  worker: z.string().describe("The host the LB VM ran on when it was read"),
  readAt: z.string(),
  query: z.object({
    since: z.string().nullable().describe("null: the whole 24 h"),
    step: z.number().describe("Minutes per bucket"),
    top: z.number().describe("Clients per ranking"),
  }),
  format: z.literal(1).describe(
    "The gateway document's format (its version field)",
  ),
}).extend(LbMetricsDocSchema.omit({ version: true }).shape).passthrough();
type Metrics = z.infer<typeof MetricsSchema>;

const NetRuleSchema = z.object({
  from: z.string(),
  to: z.string(),
  ports: z.string(),
  note: z.string().optional(),
});

/** The LB's own rules, its owned rule set on the network (owner lb-<name>). */
const RulesSchema = z.object({
  name: z.string(),
  network: z.string(),
  owner: z.string().describe("The owned rule set's owner: lb-<name>"),
  rules: z.array(NetRuleSchema),
  computedAt: z.string(),
});

type Ctx = {
  definition: { name: string };
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  deleteResource: (name: string) => Promise<void>;
  readModelData: (
    model: string,
    spec?: string,
  ) => Promise<Array<{ name: string; attributes: Record<string, unknown> }>>;
  _runner?: Runner;
  /** nox-agent's transport (tests point it at a fake agent). */
  _agent?: { request: typeof agentRequest; exec: typeof agentExec };
};

async function spec(ctx: Ctx): Promise<LbSpec> {
  const r = LbSpecSchema.safeParse(await ctx.readResource("spec"));
  if (!r.success) {
    throw new Error(
      `${ctx.definition.name} has no spec; create it with @ehazlett/lb/lb-create`,
    );
  }
  return r.data;
}

async function leases(ctx: Ctx, net: string): Promise<LeaseLike[]> {
  const recs = await ctx.readModelData(`overlay-${net}`, "lease");
  return recs.map((r) => r.attributes as unknown as LeaseLike).filter((l) =>
    l && typeof l.ip === "string"
  );
}

/** Wait for nox-agent in the guest (a new VM is still booting). */
async function awaitAgent(socket: string, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < end) {
    try {
      const r = await agentRequest(socket, { op: "hello" }, 5_000);
      if (r.ok) {
        if (!r.caps?.includes("gateway")) {
          throw new Error(
            `nox-agent ${r.version} in the guest can't run a load balancer; it needs a newer build (upgrade the host's helpers, then recreate the LB)`,
          );
        }
        return;
      }
      last = r.error ?? "";
    } catch (err) {
      if ((err as Error).message.includes("can't run a load balancer")) {
        throw err;
      }
      last = (err as Error).message;
    }
    await sleep(3_000);
  }
  throw new Error(
    `nox-agent in the LB VM didn't answer in ${
      Math.round(timeoutMs / 1000)
    } s (${last})`,
  );
}

async function send(
  socket: string,
  kind: "binary" | "config",
  body: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const sha = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", body)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  const r = await agentRequest(
    socket,
    { op: "gateway", kind, size: body.length, sha256: sha },
    120_000,
    body,
  );
  if (!r.ok) {
    throw new Error(`${kind}: ${r.error}${r.output ? `: ${r.output}` : ""}`);
  }
  return r.output ?? "";
}

/** nox-gateway on this host: its version, and the file that version was read from, open. */
interface HostGateway {
  version: string;
  /** Whoever gets it closes it. */
  file: Deno.FsFile;
}

/** How often a nox-gateway replaced while its version is read is tried again. */
const GATEWAY_TRIES = 5;

/**
 * Open nox-gateway and read its version. Another behavior on this host can
 * replace the binary at any moment (always by renaming a new file over it), so
 * the version counts only when the path still is the open file afterwards. An
 * open file keeps its content and its inode, so what is read from it later is
 * what gave that version.
 */
async function openGateway(runner: Runner): Promise<HostGateway> {
  for (let i = 0; i < GATEWAY_TRIES; i++) {
    const path = gatewayBin();
    const file = await Deno.open(path, { read: true });
    let same = false;
    try {
      const version = (await runner.run(path, ["version"])).stdout.trim();
      const opened = await file.stat();
      const now = await Deno.stat(path);
      same = opened.dev === now.dev && opened.ino === now.ino;
      if (same) return { version, file };
    } finally {
      if (!same) file.close();
    }
  }
  throw new Error(
    `nox-gateway on this host keeps being replaced while its version is read (${GATEWAY_TRIES} tries); try again when the other updates are done`,
  );
}

/** All of an open file that nothing has read from yet. */
async function readOpen(file: Deno.FsFile): Promise<Uint8Array<ArrayBuffer>> {
  const body = new Uint8Array((await file.stat()).size);
  for (let off = 0; off < body.length;) {
    const n = await file.read(body.subarray(off));
    if (n === null) {
      throw new Error("nox-gateway got shorter while it was read");
    }
    off += n;
  }
  return body;
}

/**
 * nox-gateway on this host, fetched when missing or asked: on a host running
 * nox's console agent from its nox UI, otherwise from the pinned helper
 * release, through the source (and CA) the vm host keeps for its helpers.
 */
async function hostGateway(
  ctx: Ctx,
  runner: Runner,
  refresh: boolean,
): Promise<HostGateway> {
  if (refresh || !(await pathExists(gatewayBin()))) {
    const src = await agentSource();
    if (src) {
      ctx.logger.info("{line}", {
        line: await fetchGateway(runner, src.url, src.caFile),
      });
      if (!(await pathExists(gatewayBin()))) {
        throw new Error("the nox UI doesn't serve nox-gateway (update it)");
      }
    } else {
      const host = await readHostConfig(DEFAULT_DATA_DIR);
      ctx.logger.info("{line}", {
        line: await installGatewayRelease(runner, {
          source: host.helperSource,
          caCert: host.helperCaCert,
        }),
      });
    }
  }
  return await openGateway(runner);
}

function record(
  s: LbSpec,
  worker: string,
  config: string,
  hash: string,
  pools: ReturnType<typeof compile>["pools"],
  st: LbGatewayStatus | null,
  appliedAt: string,
): State {
  return StateSchema.parse({
    name: s.name,
    network: s.network,
    vm: s.vm,
    worker,
    config,
    configHash: hash,
    pools: pools.map((p) => {
      const live = st?.pools.find((x) => x.name === p.name);
      return {
        name: p.name,
        backends: p.backends.map((b) => {
          const l = live?.backends.find((x) => x.address === b.address);
          return {
            vm: b.vm,
            address: b.address,
            healthy: l ? l.healthy : null,
            total: l?.total ?? 0,
            lastError: l?.lastError ?? null,
          };
        }),
      };
    }),
    listeners: s.listeners.map((l) => {
      const live = st?.listeners?.find((x) => x.name === l.name);
      return {
        name: l.name,
        protocol: l.protocol,
        active: live?.active ?? 0,
        total: live?.total ?? 0,
        bytesIn: live?.bytesIn ?? 0,
        bytesOut: live?.bytesOut ?? 0,
        error: live?.error ?? null,
      };
    }),
    gatewayVersion: st?.version ?? null,
    serving: st?.config === hash,
    reloadError: st?.reloadError ?? null,
    appliedAt,
    checkedAt: new Date().toISOString(),
  });
}

const SetArgs = z.object({
  spec: LbSpecSchema,
  requireNew: z.boolean().default(false).describe(
    "Refuse, with nothing changed, when the load balancer already has a spec (default: it is replaced)",
  ),
});
const VmArgs = z.object({
  vsockSocket: z.string().min(1).describe(
    "The LB VM's vsock socket on its host (the VM's data)",
  ),
  worker: z.string().min(1).describe("The host the LB VM runs on"),
});
const MetricsArgs = VmArgs.extend({
  step: z.union([z.literal(1), z.literal(5), z.literal(15), z.literal(60)])
    .default(5)
    .describe(
      "Minutes per bucket: 1, 5, 15 or 60 (a whole day at 1 can be very large)",
    ),
  top: z.number().int().min(1).max(10).default(10).describe(
    "Clients per ranking in each bucket",
  ),
  since: z.string().refine(
    (s) => s === "" || !Number.isNaN(Date.parse(s)),
    "an RFC 3339 time",
  ).default("").describe("RFC 3339 start; empty: 24 h ago"),
  maxMegabytes: z.number().int().min(1).max(1024).default(64).describe(
    "Refuse a history larger than this many MiB",
  ),
});
/** The guest kills nox-gateway metrics after this long (its own HTTP timeout is 60 s). */
const METRICS_TIMEOUT_SECONDS = 90;
/** The host gives up 30 s after that: time for the exit frame, and the guest may have gone away. */
const METRICS_DEADLINE_MS = 120_000;

const ApplyArgs = VmArgs.extend({
  refresh: z.boolean().default(false).describe(
    "Fetch nox-gateway again (from the nox UI the host's console agent uses) and send it, even if the LB runs the same version",
  ),
  bootSeconds: z.number().int().min(5).max(600).default(240).describe(
    "How long to wait for a new VM's nox-agent",
  ),
});

/** The `@ehazlett/lb/balancer` behavior: one load balancer and its VM. */
export const behavior = {
  type: "@ehazlett/lb/balancer",
  version: "2026.12.23.1",
  upgrades: [
    {
      toVersion: "2026.11.06.1",
      description: "First version",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.1",
      description:
        "The spec takes TCP/UDP listeners and tcp health checks, and may have no HTTP routes; state records listeners' traffic",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.2",
      description:
        "The spec's network may be any DNS-label network name (dashes, up to 63); arguments unchanged",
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
        "Renamed from @ehazlett/nox/load-balancer; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.15.1",
      description:
        "Adds the metrics method and resource (the gateway's 24h history); delete also forgets metrics; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.1",
      description:
        "Adds the rules method and resource (the LB's own rules, which lb-create and lb-update set as the network's owned rule set lb-<name>); delete also forgets rules; arguments and data otherwise unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.23.1",
      description:
        "set takes requireNew (default false): refuse a load balancer that already has a spec; delete fails when it can't remove the spec. Arguments and data otherwise unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: z.object({}),
  resources: {
    spec: {
      description:
        "What the load balancer does: network, hostnames, pools and routes",
      schema: LbSpecSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    state: {
      description:
        "The config last sent to the LB VM and what it reports (backends' health)",
      schema: StateSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    metrics: {
      description:
        "The LB's last 24h of per-minute traffic history as nox-gateway reported it",
      schema: MetricsSchema,
      lifetime: "infinite",
      // Refreshed whenever the LB page opens, and a record can be several MB.
      garbageCollection: 5,
    },
    rules: {
      description:
        "The LB's own rules (its owned rule set lb-<name> on the network), as the rules method last worked them out",
      schema: RulesSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    adopt: adoptMethod,
    set: {
      description:
        "Record the load balancer's spec (checked); apply sends it to the LB VM",
      arguments: SetArgs,
      execute: async (a: { spec: LbSpec; requireNew?: boolean }, ctx: Ctx) => {
        if (ctx.definition.name !== `loadbalancer-${a.spec.name}`) {
          throw new Error(
            `name the behavior loadbalancer-${a.spec.name} (got ${ctx.definition.name})`,
          );
        }
        const had = await ctx.readResource("spec");
        if (a.requireNew && had) {
          throw new Error(
            `load balancer ${a.spec.name} already exists: its record. This create asked for a new one (requireNew). Nothing that exists was changed`,
          );
        }
        const prev = LbSpecSchema.safeParse(had);
        if (prev.success && prev.data.network !== a.spec.network) {
          throw new Error(
            `${a.spec.name} is on ${prev.data.network}; a load balancer can't move networks (delete it and create another)`,
          );
        }
        ctx.logger.info(
          "{name} on {net}: {pools} pool(s), {routes} route(s), hosts {hosts}",
          {
            name: a.spec.name,
            net: a.spec.network,
            pools: a.spec.pools.length,
            routes: a.spec.routes.length,
            hosts: a.spec.hostnames.join(", ") || "(none)",
          },
        );
        return {
          dataHandles: [await ctx.writeResource("spec", "spec", a.spec)],
        };
      },
    },
    rules: {
      description:
        "Work out the LB's own rules from its spec (edge → LB on HTTP when it has routes, any → each listener's port, LB → each pool's backends on its port) and record them; lb-create and lb-update set them as the network's owned rule set lb-<name> (network-set-rules), leaving the network's other rules alone",
      arguments: z.object({}),
      execute: async (_a: Record<string, never>, ctx: Ctx) => {
        const s = await spec(ctx);
        const rules = lbRules(s.name, s);
        ctx.logger.info("{name} on {net}: {n} rule(s) of its own", {
          name: s.name,
          net: s.network,
          n: rules.length,
        });
        return {
          dataHandles: [
            await ctx.writeResource("rules", "rules", {
              name: s.name,
              network: s.network,
              owner: `lb-${s.name}`,
              rules,
              computedAt: new Date().toISOString(),
            }),
          ],
        };
      },
    },
    apply: {
      description:
        "On the LB VM's host: compile the spec against the network's leases, send nox-gateway (when it differs) and the config to the VM over nox-agent, and record the backends' health",
      arguments: ApplyArgs,
      execute: async (a: z.infer<typeof ApplyArgs>, ctx: Ctx) => {
        const runner = ctx._runner ?? denoRunner;
        const s = await spec(ctx);
        const c = compile(s, await leases(ctx, s.network));
        const hash = await configHash(c.config);
        await awaitAgent(a.vsockSocket, a.bootSeconds * 1000);
        const attempt = async (refresh: boolean) => {
          const { version: want, file } = await hostGateway(
            ctx,
            runner,
            refresh,
          );
          try {
            const before = await gatewayStatus(a.vsockSocket);
            if (refresh || before?.version !== want) {
              ctx.logger.info(
                "Sending nox-gateway {v} to {vm} (it runs {old})",
                { v: want, vm: s.vm, old: before?.version ?? "none" },
              );
              await send(a.vsockSocket, "binary", await readOpen(file));
            }
          } finally {
            file.close();
          }
          const out = await send(
            a.vsockSocket,
            "config",
            new TextEncoder().encode(c.config),
          ).catch((err: Error) => err.message);
          let st: LbGatewayStatus | null = null;
          for (let i = 0; i < 25; i++) {
            st = await gatewayStatus(a.vsockSocket);
            if (st?.config === hash) break;
            await sleep(200);
          }
          return { st, why: st?.reloadError ?? out ?? "no status" };
        };
        let { st, why } = await attempt(a.refresh);
        if (st?.config !== hash && !a.refresh && s.listeners.length) {
          // TCP/UDP listeners need a newer nox-gateway than this host may have kept.
          ctx.logger.info(
            "{vm} refused the config ({why}); fetching nox-gateway again and trying again",
            { vm: s.vm, why },
          );
          ({ st, why } = await attempt(true));
        }
        if (st?.config !== hash) {
          throw new Error(`the LB isn't serving the new config (${why})`);
        }
        for (const p of c.pools) {
          ctx.logger.info("pool {pool}: {n} backend(s) {list}", {
            pool: p.name,
            n: p.backends.length,
            list: p.backends.map((b) => `${b.vm} ${b.address}`).join(", ") ||
              "(none: nothing on the network matches)",
          });
        }
        const state = record(
          s,
          a.worker,
          c.config,
          hash,
          c.pools,
          st,
          new Date().toISOString(),
        );
        return {
          dataHandles: [await ctx.writeResource("state", "state", state)],
        };
      },
    },
    status: {
      description:
        "On the LB VM's host: read the LB's status (backends' health and traffic) without changing anything",
      arguments: VmArgs,
      execute: async (a: z.infer<typeof VmArgs>, ctx: Ctx) => {
        const s = await spec(ctx);
        const prev = StateSchema.safeParse(await ctx.readResource("state"));
        if (!prev.success) throw new Error(`${s.name} hasn't been applied yet`);
        const st = await gatewayStatus(a.vsockSocket);
        const pools = prev.data.pools.map((p) => ({
          name: p.name,
          backends: p.backends.map((b) => ({ vm: b.vm, address: b.address })),
        }));
        const state = record(
          s,
          a.worker,
          prev.data.config,
          prev.data.configHash,
          pools,
          st,
          prev.data.appliedAt,
        );
        return {
          dataHandles: [await ctx.writeResource("state", "state", state)],
        };
      },
    },
    metrics: {
      description:
        "On the LB VM's host: read nox-gateway's last 24 h of traffic history (requests, status codes, latency and top clients per bucket) through nox-agent, and record it",
      arguments: MetricsArgs,
      execute: async (a: z.infer<typeof MetricsArgs>, ctx: Ctx) => {
        const agent = ctx._agent ?? { request: agentRequest, exec: agentExec };
        const s = await spec(ctx);
        const hello = await agent.request(a.vsockSocket, { op: "hello" }, 5_000)
          .catch((err: Error) => {
            throw new Error(
              `nox-agent in ${s.vm} isn't answering: ${err.message}`,
            );
          });
        if (!hello.ok) {
          throw new Error(
            `nox-agent in ${s.vm} isn't answering: ${
              hello.error ?? "it refused hello"
            }`,
          );
        }
        if (!hello.caps?.includes("exec")) {
          throw new Error(
            `nox-agent ${
              hello.version ?? "(unknown version)"
            } in ${s.vm} can't run commands (no exec); upgrade the host's helpers`,
          );
        }
        const query = { since: a.since || null, step: a.step, top: a.top };
        const run = await agent.exec(a.vsockSocket, metricsArgv(query), {
          timeoutSeconds: METRICS_TIMEOUT_SECONDS,
          deadlineMs: METRICS_DEADLINE_MS,
          maxStdout: a.maxMegabytes * 1024 * 1024,
        });
        if (run.code !== 0 || run.timedOut) {
          throw new Error(metricsError(run, run.stderr));
        }
        const doc = parseMetrics(run.stdout);
        const { version, ...rest } = doc;
        const m: Metrics = MetricsSchema.parse({
          name: s.name,
          network: s.network,
          vm: s.vm,
          worker: a.worker,
          readAt: new Date().toISOString(),
          query,
          format: version,
          ...rest,
        });
        const buckets = (xs: { buckets: unknown[] }[]) =>
          xs.reduce((n, x) => n + x.buckets.length, 0);
        ctx.logger.info(
          "{vm}: {http} HTTP series ({hb} buckets), {l4} listener series ({lbk} buckets) since {since}, {step} min steps, {kb} KiB",
          {
            vm: s.vm,
            http: m.http.length,
            hb: buckets(m.http),
            l4: m.listeners.length,
            lbk: buckets(m.listeners),
            since: m.since,
            step: m.stepSeconds / 60,
            kb: Math.round(run.stdout.length / 1024),
          },
        );
        // Last: anything that failed above leaves the previous record as it was.
        return {
          dataHandles: [await ctx.writeResource("metrics", "metrics", m)],
        };
      },
    },
    delete: {
      description:
        "Forget the load balancer's spec, state, metrics and rules (lb-delete removes its VM, edge route and network rules first)",
      arguments: z.object({}),
      execute: async (_a: Record<string, never>, ctx: Ctx) => {
        await ctx.deleteResource("rules").catch(() => {});
        await ctx.deleteResource("metrics").catch(() => {});
        await ctx.deleteResource("state").catch(() => {});
        // A spec left behind would keep the name taken: failing to remove it fails the delete.
        if (await ctx.readResource("spec")) await ctx.deleteResource("spec");
        ctx.logger.info("Forgot {name}", { name: ctx.definition.name });
        return { dataHandles: [] };
      },
    },
  },
};
