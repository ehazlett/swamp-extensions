/**
 * `@ehazlett/nox/overlay-member` — one host's part in an overlay network (one
 * instance per network × host, named `overlay-<net>-<worker>`). `join` makes
 * the host's WireGuard key (the private key never leaves the host) and
 * publishes its public key and endpoint; `apply` renders the bridge,
 * WireGuard peers, this host's VM routes and the firewall from the network's
 * leases and every member's data, brings them up, and installs a boot unit;
 * `leave` tears it all down. See `_lib/overlay.ts` for the shape.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { denoRunner, pathExists, type Runner, writeFileAtomic, writeIfChanged } from "./_lib/exec.ts";
import { ensurePackages } from "./_lib/install.ts";
import {
  bridgeOf,
  gatewayMac,
  keyPath,
  type OverlayConfig,
  OverlayName,
  overlayBehavior,
  overlayDir,
  type Peer,
  renderDown,
  renderFirewall,
  renderUnit,
  renderUp,
  renderWgConf,
  unitOf,
  wgOf,
} from "./_lib/overlay.ts";
import { AbsPath, DEFAULT_DATA_DIR, requireHypervisorHost } from "./_lib/paths.ts";
import { Systemd } from "./_lib/systemd.ts";
import type { OverlayLease } from "./overlay.ts";

const GlobalArgsSchema = z.object({
  network: OverlayName.describe("The overlay network (its behavior is overlay-<network>)"),
  worker: z.string().min(1).describe("This host's swamp worker name"),
  dataDir: AbsPath.default(DEFAULT_DATA_DIR),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const MemberSchema = z.object({
  network: z.string(),
  worker: z.string(),
  hostname: z.string(),
  publicKey: z.string(),
  /** Underlay address:port other members send WireGuard traffic to. */
  endpoint: z.string(),
  /** Addresses of this host's VMs on the network. */
  vms: z.array(z.string()),
  peers: z.array(z.object({
    worker: z.string(),
    endpoint: z.string(),
    vms: z.number(),
    /** Seconds since the last WireGuard handshake (null: never). */
    handshakeAgeSeconds: z.number().nullable(),
  })),
  up: z.boolean(),
  appliedAt: z.string(),
});
type Member = z.infer<typeof MemberSchema>;

type Ctx = {
  globalArgs: GlobalArgs;
  definition: { name: string };
  logger: { info(msg: string, props?: Record<string, unknown>): void; warning(msg: string, props?: Record<string, unknown>): void };
  writeResource: (spec: string, name: string, data: Record<string, unknown>) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  deleteResource: (name: string) => Promise<void>;
  readModelData: (model: string, spec?: string) => Promise<Array<{ name: string; attributes: Record<string, unknown> }>>;
  queryData: (predicate: string) => Promise<unknown[]>;
  _runner?: Runner;
};

const MEMBER_TYPE = "@ehazlett/nox/overlay-member";

/**
 * A member's methods change this host's interfaces from that member's point of
 * view, so running one on another host would wire it up as the wrong member.
 * join records the hostname; everything after refuses to run elsewhere.
 */
function requireOwnHost(me: Member | null, worker: string): void {
  if (me?.hostname && me.hostname !== Deno.hostname()) {
    throw new Error(`overlay member ${worker} lives on ${me.hostname}, but this is ${Deno.hostname()}: the step was placed on the wrong worker`);
  }
}

async function networkConfig(ctx: Ctx): Promise<OverlayConfig> {
  const net = ctx.globalArgs.network;
  const recs = await ctx.readModelData(overlayBehavior(net), "network");
  const a = recs[0]?.attributes as OverlayConfig | undefined;
  if (!a?.subnet) throw new Error(`overlay ${net} doesn't exist; create it first (overlay-create)`);
  return a;
}

async function leasesOf(ctx: Ctx): Promise<OverlayLease[]> {
  const recs = await ctx.readModelData(overlayBehavior(ctx.globalArgs.network), "lease");
  return recs.map((r) => r.attributes as OverlayLease).filter((l) => l && typeof l.ip === "string");
}

async function membersOf(ctx: Ctx): Promise<Member[]> {
  const net = ctx.globalArgs.network;
  const recs = (await ctx.queryData(
    `modelType == "${MEMBER_TYPE}" && name == "member" && attributes.network == "${net}"`,
  )) as { attributes: Member }[];
  return recs.map((r) => r.attributes).filter((m) => m?.publicKey);
}

/** This host's underlay address: the one given, or the source of its default route. */
async function underlayAddress(runner: Runner, given: string | null | undefined): Promise<string> {
  if (given) return given;
  const out = (await runner.run("ip", ["-4", "route", "get", "1.1.1.1"])).stdout;
  const m = /\bsrc (\d+\.\d+\.\d+\.\d+)/.exec(out);
  if (!m) throw new Error("couldn't work out this host's address; pass address");
  return m[1];
}

/** `wg show <if> dump` → handshake age per public key. Exported for tests. */
export function parseWgDump(out: string, now = Date.now()): Map<string, number | null> {
  const ages = new Map<string, number | null>();
  for (const line of out.trim().split("\n").slice(1)) {
    const f = line.split("\t");
    if (f.length < 5) continue;
    const t = Number(f[4]);
    ages.set(f[0], t > 0 ? Math.max(0, Math.round(now / 1000 - t)) : null);
  }
  return ages;
}

/** Render this host's files from the network's current state, bring them up, record the result. */
async function apply(ctx: Ctx, runner: Runner, endpointOverride?: string): Promise<Member> {
  const g = ctx.globalArgs;
  const me = (await ctx.readResource("member")) as Member | null;
  if (!me && !endpointOverride) throw new Error(`${g.worker} hasn't joined ${g.network}; run overlay-join`);
  if (!endpointOverride) requireOwnHost(me, g.worker);
  const cfg = await networkConfig(ctx);
  const leases = await leasesOf(ctx);
  const members = (await membersOf(ctx)).filter((m) => m.worker !== g.worker);
  const dir = overlayDir(g.dataDir, g.network);
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });

  const local = leases.filter((l) => l.host === g.worker).map((l) => l.ip);
  const peers: Peer[] = members.map((m) => ({
    worker: m.worker,
    publicKey: m.publicKey,
    endpoint: m.endpoint,
    ips: leases.filter((l) => l.host === m.worker).map((l) => l.ip),
  }));
  await writeFileAtomic(`${dir}/wg.conf`, renderWgConf(cfg.port, peers), 0o600);
  await writeFileAtomic(`${dir}/fw.nft`, renderFirewall(cfg), 0o600);
  await writeFileAtomic(`${dir}/up.sh`, renderUp(cfg, dir, await gatewayMac(g.network), local), 0o755);
  await writeFileAtomic(`${dir}/down.sh`, renderDown(cfg), 0o755);
  const sd = new Systemd(runner);
  if (await sd.writeUnit(unitOf(g.network), renderUnit(g.network, dir))) await sd.daemonReload();
  await sd.systemctl("enable", unitOf(g.network)).catch(() => {});
  await runner.run(`${dir}/up.sh`, []);

  const ages = parseWgDump((await runner.run("wg", ["show", wgOf(g.network), "dump"], { allowFailure: true })).stdout);
  const member: Member = {
    network: g.network,
    worker: g.worker,
    hostname: Deno.hostname(),
    publicKey: me?.publicKey ?? "",
    endpoint: endpointOverride ?? me!.endpoint,
    vms: local,
    peers: peers.map((p) => ({ worker: p.worker, endpoint: p.endpoint, vms: p.ips.length, handshakeAgeSeconds: ages.get(p.publicKey) ?? null })),
    up: true,
    appliedAt: new Date().toISOString(),
  };
  ctx.logger.info("{net} on {host}: {vms} local VM(s), {peers} peer(s)", {
    net: g.network,
    host: g.worker,
    vms: local.length,
    peers: peers.length,
  });
  return member;
}

const JoinArgs = z.object({
  address: z.string().regex(/^\d{1,3}(\.\d{1,3}){3}$/).nullish()
    .describe("This host's address other members reach it on (default: the source of its default route)"),
  rotate: z.boolean().default(false).describe("Make a new WireGuard key (peers pick it up on their next apply)"),
});

/** Overlay member behavior definition. */
export const behavior = {
  type: MEMBER_TYPE,
  version: "2026.11.05.1",
  upgrades: [
    {
      toVersion: "2026.11.05.1",
      description: "First version",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    member: {
      description: "This host's public key, endpoint, VMs and peers on the network",
      schema: MemberSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    join: {
      description:
        "Join this host to the network: make its WireGuard key (kept on the host), publish its public key and endpoint, and bring the network up. Then run apply on every member.",
      arguments: JoinArgs,
      execute: async (args: z.infer<typeof JoinArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const g = ctx.globalArgs;
        if (ctx.definition.name !== `overlay-${g.network}-${g.worker}`) {
          throw new Error(`name the behavior overlay-${g.network}-${g.worker} (got ${ctx.definition.name})`);
        }
        const cfg = await networkConfig(ctx);
        const pkgs = await ensurePackages(runner, ["wg", "bridge", "nft"]);
        if (pkgs.length) ctx.logger.info("Installed {pkgs}", { pkgs: pkgs.join(" ") });
        const key = keyPath(g.network);
        if (args.rotate || !(await pathExists(key))) {
          await Deno.mkdir("/etc/nox/wg", { recursive: true, mode: 0o700 });
          const priv = (await runner.run("wg", ["genkey"])).stdout.trim();
          await writeFileAtomic(key, priv + "\n", 0o600);
          ctx.logger.info("Made a WireGuard key for {net} on {host}", { net: g.network, host: g.worker });
        }
        const pub = (await runner.run("wg", ["pubkey"], { stdin: await Deno.readTextFile(key) })).stdout.trim();
        const endpoint = `${await underlayAddress(runner, args.address)}:${cfg.port}`;
        // Publish first so apply (here and on the other members) sees this host.
        const prev = (await ctx.readResource("member")) as Member | null;
        await ctx.writeResource("member", "member", {
          ...(prev ?? { vms: [], peers: [], up: false, appliedAt: new Date().toISOString() }),
          network: g.network,
          worker: g.worker,
          hostname: Deno.hostname(),
          publicKey: pub,
          endpoint,
        });
        const member = await apply(ctx, runner, endpoint);
        member.publicKey = pub;
        ctx.logger.info("{host} joined {net} at {endpoint}", { host: g.worker, net: g.network, endpoint });
        return { dataHandles: [await ctx.writeResource("member", "member", member)] };
      },
    },
    apply: {
      description:
        "Bring this host's part of the network in line with the network's leases and members: WireGuard peers, VM routes, firewall (idempotent; run on every member after any change)",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const member = await apply(ctx, ctx._runner ?? denoRunner);
        return { dataHandles: [await ctx.writeResource("member", "member", member)] };
      },
    },
    leave: {
      description: "Take this host off the network: tear down its bridge, WireGuard and firewall, and forget its key. Run apply on the rest after.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const g = ctx.globalArgs;
        requireOwnHost((await ctx.readResource("member")) as Member | null, g.worker);
        const local = (await leasesOf(ctx)).filter((l) => l.host === g.worker);
        if (local.length) throw new Error(`${local.map((l) => l.vm).join(", ")} still run here on ${g.network}; move or delete them first`);
        const dir = overlayDir(g.dataDir, g.network);
        const sd = new Systemd(runner);
        await sd.systemctl("disable", unitOf(g.network)).catch(() => {});
        if (await sd.removeUnitPath(unitOf(g.network))) await sd.daemonReload();
        const cfg = await networkConfig(ctx).catch(() => null);
        if (cfg) await writeIfChanged(`${dir}/down.sh`, renderDown(cfg), 0o755);
        if (await pathExists(`${dir}/down.sh`)) await runner.run(`${dir}/down.sh`, [], { allowFailure: true });
        await Deno.remove(dir, { recursive: true }).catch(() => {});
        await Deno.remove(keyPath(g.network)).catch(() => {});
        await ctx.deleteResource("member");
        ctx.logger.info("{host} left {net}", { host: g.worker, net: g.network });
        return { dataHandles: [] };
      },
    },
    sync: {
      description: "Refresh this member's status (bridge up, WireGuard handshakes) without changing anything",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const g = ctx.globalArgs;
        const me = (await ctx.readResource("member")) as Member | null;
        if (!me) throw new Error(`${g.worker} hasn't joined ${g.network}`);
        requireOwnHost(me, g.worker);
        const up = (await runner.run("ip", ["link", "show", "dev", bridgeOf(g.network)], { allowFailure: true })).code === 0;
        const ages = parseWgDump((await runner.run("wg", ["show", wgOf(g.network), "dump"], { allowFailure: true })).stdout);
        const members = await membersOf(ctx);
        const byWorker = new Map(members.map((m) => [m.worker, m]));
        const peers = me.peers.map((p) => ({ ...p, handshakeAgeSeconds: ages.get(byWorker.get(p.worker)?.publicKey ?? "") ?? null }));
        return { dataHandles: [await ctx.writeResource("member", "member", { ...me, up, peers })] };
      },
    },
  },
};
