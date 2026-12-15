/**
 * `@ehazlett/network/overlay/member` — one host's part in an overlay network (one
 * instance per network × host, named `overlay-<net>-<worker>`). `join` makes
 * the host's WireGuard key (the private key never leaves the host) and
 * publishes its public key and endpoint; `apply` renders the bridge,
 * WireGuard peers, this host's VM routes and the firewall from the network's
 * leases and every member's data, brings them up itself (`_lib/hostnet.ts`:
 * `ip`, `wg`, `nft`, `sysctl`; nothing else needed), and installs a boot
 * unit; `check` says what apply would change; `leave` tears it all down. See
 * `_lib/net.ts` for the shape.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod } from "./_lib/adopt.ts";
import {
  denoRunner,
  pathExists,
  type Runner,
  writeFileAtomic,
  writeIfChanged,
} from "./_lib/exec.ts";
import {
  BOOT_SCRIPT,
  bridgeOf,
  dnsDir,
  dnsUnitOf,
  ETC_DIR,
  gatewayMac,
  KEY_DIR,
  keyPath,
  memberBehavior,
  type NetConfig,
  netDir,
  NetName,
  networkBehavior,
  oldIfacesOf,
  oldKeyPaths,
  type Peer,
  PRE_WIREGUARD_KEY_DIR,
  qosIfbOf,
  renderDnsmasq,
  renderDnsUnit,
  renderFirewall,
  renderHosts,
  renderNetJson,
  renderUnit,
  RETIRED,
  type RetiredNames,
  STATE_DIR,
  tableOf,
  unitOf,
  wgOf,
} from "./_lib/net.ts";
import { AbsPath, ensurePackages, requireLinuxRoot } from "./_lib/host.ts";
import {
  type Change,
  deleteLinks,
  ensureAltnames,
  HANDSHAKE_FRESH_S,
  handshakeAge,
  isFresh,
  linkName,
  type Move,
  netCheck,
  netDown,
  type NetSpec,
  netUpMoving,
  oldNamesFw,
  parseNetSpec,
  pendingMoves,
  renderBootScript,
  specBefore,
  writeOldNamesFw,
} from "./_lib/hostnet.ts";
import { Systemd, SYSTEMD_UNIT_DIR } from "./_lib/systemd.ts";
import { type Lease, leaseKind } from "./network.ts";
import { compileRules, type OwnedRules, type Rule } from "./_lib/rules.ts";
import {
  compileQos,
  type OwnedProfiles,
  type PathRule,
  type Profile,
} from "./_lib/qos.ts";

const GlobalArgsSchema = z.object({
  network: NetName.describe("The network (its behavior is overlay-<network>)"),
  worker: z.string().min(1).describe("This host's swamp worker name"),
  stateDir: AbsPath.default(STATE_DIR).describe(
    "Where this host keeps its networks' files",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const MemberSchema = z.object({
  network: z.string(),
  worker: z.string(),
  hostname: z.string(),
  publicKey: z.string(),
  /** Underlay address:port other members send WireGuard traffic to. */
  endpoint: z.string(),
  /** Addresses of this host's attachments on the network. */
  vms: z.array(z.string()),
  /** This host's own address on the network (an edge proxying into it), if it has one. */
  edgeAddress: z.string().nullish(),
  peers: z.array(z.object({
    worker: z.string(),
    endpoint: z.string(),
    vms: z.number(),
    /** Seconds since the last WireGuard handshake when the record was written (null: never). */
    handshakeAgeSeconds: z.number().nullable(),
    /** A handshake within HANDSHAKE_FRESH_S when the record was written (records from before 2026.11.08.3 lack it). */
    fresh: z.boolean().optional(),
  })),
  up: z.boolean(),
  /** This host's resolver for the network is running. */
  dns: z.boolean(),
  appliedAt: z.string(),
  /**
   * What applies the network here: "overlay", the member itself (from 2026.11.30.3); "nox-host" (network.json
   * through nox-host) in data from 2026.11.08.2 until then; "scripts" only in data from before.
   */
  appliedBy: z.enum(["overlay", "nox-host", "scripts"]).optional(),
  /** Data from before 2026.11.08.2 only: what `nox-host net check` would still have changed then. */
  hostCheck: z.array(z.string()).optional(),
  /** When up/dns/handshake ages were last read (apply or sync); a handshake happened checkedAt − age. */
  checkedAt: z.string().optional(),
  /**
   * What sync reads on the host, so the host's own check can tell whether this record is out of date
   * (and only then have sync run): the bridge, the WireGuard interface, the DNS unit, and how recent
   * a handshake must be to count as fresh. Records from before 2026.11.14.2 lack it.
   */
  ifaces: z.object({
    bridge: z.string(),
    wg: z.string(),
    dnsUnit: z.string(),
    freshSeconds: z.number(),
  }).optional(),
});
type Member = z.infer<typeof MemberSchema>;

type Ctx = {
  globalArgs: GlobalArgs;
  definition: { name: string };
  logger: {
    info(msg: string, props?: Record<string, unknown>): void;
    warning(msg: string, props?: Record<string, unknown>): void;
  };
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
  queryData: (predicate: string) => Promise<unknown[]>;
  _runner?: Runner;
  /** Tests: a directory the host's fixed paths (/etc, /run) are under, and running as root not required. */
  _root?: string;
  _asRoot?: boolean;
};

/** A fixed host path, under `_root` in tests. */
const at = (ctx: Pick<Ctx, "_root">, p: string) => `${ctx._root ?? ""}${p}`;

/**
 * The global arguments with the state dir in use: a stateDir that is an old
 * default (`/var/lib/nox-overlay`, `/var/lib/rhizome`) means today's default,
 * so the host moves off it like any other old path. Exported for tests.
 */
export function hostArgs(ctx: Pick<Ctx, "globalArgs" | "_root">): GlobalArgs {
  const g = ctx.globalArgs;
  const old = RETIRED.some((r) => sameDir(g.stateDir, at(ctx, r.stateDir)));
  return old ? { ...g, stateDir: at(ctx, STATE_DIR) } : g;
}

const sameDir = (a: string, b: string) =>
  a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/** The old default state dirs on this host (under `_root` in tests). */
const retiredStateDirs = (ctx: Pick<Ctx, "_root">) =>
  RETIRED.map((r) => at(ctx, r.stateDir));

function requireRoot(ctx: Ctx): void {
  if (!ctx._asRoot) requireLinuxRoot();
}

/** The tools the member runs on its host (installed when missing). */
const TOOLS = ["ip", "bridge", "tc", "wg", "nft", "sysctl"];

const MEMBER_TYPE = "@ehazlett/network/overlay/member";

/**
 * A member's methods change this host's interfaces from that member's point of
 * view, so running one on another host would wire it up as the wrong member.
 * join records the hostname; everything after refuses to run elsewhere.
 */
function requireOwnHost(me: Member | null, worker: string): void {
  if (me?.hostname && me.hostname !== Deno.hostname()) {
    throw new Error(
      `overlay member ${worker} lives on ${me.hostname}, but this is ${Deno.hostname()}: the step was placed on the wrong worker`,
    );
  }
}

async function networkConfig(ctx: Ctx): Promise<NetConfig> {
  const net = ctx.globalArgs.network;
  const recs = await ctx.readModelData(networkBehavior(net), "network");
  const a = recs[0]?.attributes as NetConfig | undefined;
  if (!a?.subnet) {
    throw new Error(
      `network ${net} doesn't exist; create it first (@ehazlett/network/overlay/network-create)`,
    );
  }
  return a;
}

async function leasesOf(ctx: Ctx): Promise<Lease[]> {
  const recs = await ctx.readModelData(
    networkBehavior(ctx.globalArgs.network),
    "lease",
  );
  return recs.map((r) => r.attributes as Lease).filter((l) =>
    l && typeof l.ip === "string"
  );
}

async function rulesOf(ctx: Ctx): Promise<Rule[]> {
  const recs = await ctx.readModelData(
    networkBehavior(ctx.globalArgs.network),
    "rules",
  );
  const r = recs[0]?.attributes as { rules?: Rule[] } | undefined;
  return Array.isArray(r?.rules) ? r.rules : [];
}

/** The owned rule sets on the network (network-set-rules: a load balancer's, the gateway's). */
async function ownedRulesOf(ctx: Ctx): Promise<OwnedRules[]> {
  const recs = await ctx.readModelData(
    networkBehavior(ctx.globalArgs.network),
    "ownedRules",
  );
  return recs.map((r) => r.attributes as Partial<OwnedRules>).filter((o) =>
    typeof o?.owner === "string" && Array.isArray(o.rules)
  ) as OwnedRules[];
}

/** The network's own link profiles and path rules (network-set-qos). */
async function profilesOf(
  ctx: Ctx,
): Promise<{ profiles: Profile[]; paths: PathRule[] }> {
  const recs = await ctx.readModelData(
    networkBehavior(ctx.globalArgs.network),
    "qos",
  );
  const r = recs[0]?.attributes as
    | { profiles?: Profile[]; paths?: PathRule[] }
    | undefined;
  return {
    profiles: Array.isArray(r?.profiles) ? r.profiles : [],
    paths: Array.isArray(r?.paths) ? r.paths : [],
  };
}

/** The owned link profile sets on the network (network-set-qos with owner). */
async function ownedProfilesOf(ctx: Ctx): Promise<OwnedProfiles[]> {
  const recs = await ctx.readModelData(
    networkBehavior(ctx.globalArgs.network),
    "ownedQos",
  );
  return recs.map((r) => r.attributes as Partial<OwnedProfiles>).filter((o) =>
    typeof o?.owner === "string" && Array.isArray(o.profiles)
  ) as OwnedProfiles[];
}

async function membersOf(ctx: Ctx): Promise<Member[]> {
  const net = ctx.globalArgs.network;
  const recs = (await ctx.queryData(
    `modelType == "${MEMBER_TYPE}" && name == "member" && attributes.network == "${net}"`,
  )) as { attributes: Member }[];
  return recs.map((r) => r.attributes).filter((m) => m?.publicKey);
}

/** This host's underlay address: the one given, or the source of its default route. */
async function underlayAddress(
  runner: Runner,
  given: string | null | undefined,
): Promise<string> {
  // An endpoint from another network (host:port) works too: its port is that network's, not this one's.
  if (given) return given.replace(/:\d+$/, "");
  const out =
    (await runner.run("ip", ["-4", "route", "get", "1.1.1.1"])).stdout;
  const m = /\bsrc (\d+\.\d+\.\d+\.\d+)/.exec(out);
  if (!m) {
    throw new Error("couldn't work out this host's address; pass address");
  }
  return m[1];
}

/**
 * Another overlay network on this host already listening on `port`, or null.
 * Reads the other networks' network.json under `stateDir` and `oldStateDirs`
 * (or the wg.conf an apply before nox-host left). `oldStateDirs` has no
 * default: a host part-way off the old layouts keeps networks there, so every
 * caller passes them (`retiredStateDirs(ctx)`). Exported for tests.
 */
export async function portTakenBy(
  stateDir: string,
  net: string,
  port: number,
  oldStateDirs: readonly string[],
): Promise<string | null> {
  // A host part-way off the old layouts keeps some networks under an old path.
  for (const root of [...new Set([stateDir, ...oldStateDirs])]) {
    const other = await portTakenIn(root, net, port);
    if (other) return other;
  }
  return null;
}

async function portTakenIn(
  stateDir: string,
  net: string,
  port: number,
): Promise<string | null> {
  try {
    for await (const e of Deno.readDir(stateDir)) {
      if (!e.isDirectory || e.name === net) continue;
      const dir = netDir(stateDir, e.name);
      const json = await Deno.readTextFile(`${dir}/network.json`).catch(() =>
        null
      );
      if (json !== null) {
        try {
          if (
            (JSON.parse(json) as { listenPort?: number }).listenPort === port
          ) return e.name;
        } catch { /* a broken file isn't a listener */ }
        continue;
      }
      const conf = await Deno.readTextFile(`${dir}/wg.conf`).catch(() => "");
      if (new RegExp(`^ListenPort\\s*=\\s*${port}\\s*$`, "m").test(conf)) {
        return e.name;
      }
    }
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  return null;
}

/**
 * Refuse a WireGuard port something else on this host already listens on:
 * another overlay network, or anything else (e.g. another WireGuard tunnel),
 * which would otherwise fail later as "Address already in use".
 */
export async function requireFreePort(
  runner: Runner,
  g: { stateDir: string; network: string; worker: string },
  port: number,
  oldStateDirs: readonly string[],
): Promise<void> {
  const other = await portTakenBy(g.stateDir, g.network, port, oldStateDirs);
  if (other) {
    throw new Error(
      `UDP port ${port} is already in use on ${g.worker} by network ${other}. Pick another port for ${g.network}.`,
    );
  }
  // Our own interface, up on this port, is the listener we'd see: that's fine. A host
  // not moved yet has it under its old name.
  for (const wg of [wgOf(g.network), oldIfacesOf(g.network).wg]) {
    const link = await runner.run("ip", ["-o", "link", "show", "dev", wg], {
      allowFailure: true,
    });
    if (link.code !== 0 || !/[<,]UP[,>]/.test(link.stdout)) continue;
    const ours = (await runner.run("wg", ["show", wg, "listen-port"], {
      allowFailure: true,
    })).stdout.trim();
    if (ours === String(port)) return;
  }
  const ss = await runner.run("ss", ["-Hlunp", `sport = :${port}`], {
    allowFailure: true,
  });
  if (ss.code === 0 && ss.stdout.trim()) {
    // A process shows as users:(("name",pid=…)); a kernel socket (e.g. a WireGuard interface) shows none.
    const proc = /users:\(\("([^"]+)"/.exec(ss.stdout)?.[1];
    const by = proc
      ? `by ${proc}`
      : "by another WireGuard tunnel or kernel socket";
    throw new Error(
      `UDP port ${port} is already in use on ${g.worker} (${by}). Pick another port for ${g.network}.`,
    );
  }
}

export { HANDSHAKE_FRESH_S };

/**
 * The member record's `ifaces`: what the host's check reads to tell whether
 * this record is current. `links` are the names sync found (a host not moved
 * yet has the old ones).
 */
export const ifacesOf = (
  net: string,
  dnsUnit = dnsUnitOf(net),
  links: { bridge: string; wg: string } = {
    bridge: bridgeOf(net),
    wg: wgOf(net),
  },
) => ({
  bridge: links.bridge,
  wg: links.wg,
  dnsUnit,
  freshSeconds: HANDSHAKE_FRESH_S,
});

/**
 * The resolver unit that serves the network here: the current name when it
 * runs, else an old name that still does (a host not applied since its names
 * changed), else null. Exported for tests.
 */
export async function servingDnsUnit(
  runner: Runner,
  net: string,
): Promise<string | null> {
  const units = [dnsUnitOf(net), ...RETIRED.map((r) => r.dnsUnit(net))];
  // One call: systemctl prints a line per unit, in the order given (exit 3 unless all are active).
  const out = (await runner.run("systemctl", ["is-active", ...units], {
    allowFailure: true,
  })).stdout.split("\n");
  return units.find((_, i) => out[i]?.trim() === "active") ?? null;
}

/** A peer record with its `fresh` flag. */
export function withFresh<T extends { handshakeAgeSeconds: number | null }>(
  p: T,
): T & { fresh: boolean } {
  return {
    ...p,
    fresh: isFresh(p.handshakeAgeSeconds),
  };
}

/** How old a member record may get before sync writes it anyway. */
export const SYNC_HEARTBEAT_MS = 10 * 60_000;

/**
 * Should sync write a new version? When up, dns or any peer (its endpoint,
 * attachments, freshness) changed, or the record is older than the heartbeat:
 * every write is a version kept until data gc. Exported for tests.
 */
export function syncWorthWriting(
  prev: Member,
  next: Member,
  now = Date.now(),
): boolean {
  const at = Date.parse(prev.checkedAt ?? "");
  if (!Number.isFinite(at) || now - at >= SYNC_HEARTBEAT_MS) return true;
  if (
    JSON.stringify(prev.ifaces ?? null) !== JSON.stringify(next.ifaces ?? null)
  ) return true;
  const view = (m: Member) =>
    JSON.stringify({
      up: m.up,
      dns: m.dns,
      peers: m.peers.map((p) => [p.worker, p.endpoint, p.vms, p.fresh ?? null]),
    });
  return view(prev) !== view(next);
}

/** `addr:port` with the network's port. Exported for tests. */
export const withPort = (endpoint: string, port: number) =>
  `${endpoint.replace(/:\d+$/, "")}:${port}`;

/** `wg show <if> dump` → handshake age per public key. Exported for tests. */
export function parseWgDump(
  out: string,
  now = Date.now(),
): Map<string, number | null> {
  const ages = new Map<string, number | null>();
  for (const line of out.trim().split("\n").slice(1)) {
    const f = line.split("\t");
    if (f.length < 5) continue;
    ages.set(f[0], handshakeAge(Number(f[4]), now));
  }
  return ages;
}

/** This host's part of the network as the network's data says now: network.json, the firewall and what they're from. */
async function desired(ctx: Ctx, endpointOverride?: string) {
  const g = hostArgs(ctx);
  const me = (await ctx.readResource("member")) as Member | null;
  if (!me && !endpointOverride) {
    throw new Error(
      `${g.worker} hasn't joined ${g.network}; run @ehazlett/network/overlay/network-join`,
    );
  }
  if (!endpointOverride) requireOwnHost(me, g.worker);
  const cfg = await networkConfig(ctx);
  const leases = await leasesOf(ctx);
  const members = (await membersOf(ctx)).filter((m) => m.worker !== g.worker);
  const dir = netDir(g.stateDir, g.network);
  const local = leases.filter((l) =>
    l.host === g.worker && leaseKind(l) === "attachment"
  ).map((l) => l.ip);
  const edgeIp =
    leases.find((l) => l.host === g.worker && leaseKind(l) === "edge")?.ip ??
      null;
  const peers: Peer[] = members.map((m) => ({
    worker: m.worker,
    publicKey: m.publicKey,
    // The port is the network's: a changed port is right here even before the peer re-publishes.
    endpoint: withPort(m.endpoint, cfg.port),
    ips: leases.filter((l) => l.host === m.worker).map((l) => l.ip),
  }));
  const compiled = compileRules(
    await rulesOf(ctx),
    leases,
    cfg.subnet,
    await ownedRulesOf(ctx),
  );
  const firewall = renderFirewall(
    cfg,
    compiled.rules,
    compiled.sets,
    compiled.chains,
  );
  const own = await profilesOf(ctx);
  const qos = compileQos(
    own.profiles,
    leases,
    g.worker,
    qosIfbOf(g.network),
    await ownedProfilesOf(ctx),
    own.paths,
    cfg.subnet,
  );
  const netJson = renderNetJson(
    cfg,
    dir,
    await gatewayMac(g.network),
    local,
    edgeIp,
    peers,
    qos,
  );
  return {
    me,
    cfg,
    leases,
    dir,
    local,
    edgeIp,
    peers,
    compiled,
    firewall,
    netJson,
  };
}

/** network.json as the applier reads it here (its key file under `_root` in tests). */
function hostSpec(ctx: Ctx, netJson: string, from: string): NetSpec {
  const spec = parseNetSpec(netJson, from);
  return { ...spec, keyFile: at(ctx, spec.keyFile) };
}

/** Render this host's files from the network's current state, bring them up, record the result. */
async function apply(
  ctx: Ctx,
  runner: Runner,
  endpointOverride?: string,
): Promise<Member> {
  const g = hostArgs(ctx);
  const {
    me,
    cfg,
    leases,
    dir,
    local,
    edgeIp,
    peers,
    compiled,
    firewall,
    netJson,
  } = await desired(ctx, endpointOverride);
  await requireFreePort(runner, g, cfg.port, retiredStateDirs(ctx));
  const pkgs = await ensurePackages(runner, TOOLS);
  if (pkgs.length) {
    ctx.logger.info("Installed {pkgs}", { pkgs: pkgs.join(" ") });
  }
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  await adoptLegacyKey(ctx, g.network);
  await writeFileAtomic(`${dir}/fw.nft`, firewall, 0o600);
  await writeFileAtomic(`${dir}/network.json`, netJson, 0o600);
  const sd = new Systemd(runner, at(ctx, SYSTEMD_UNIT_DIR));
  const links = await bringUp(ctx, runner, sd, dir, netJson);
  const dns = await applyDns(
    ctx,
    runner,
    sd,
    { ...cfg, dns: cfg.dns ?? true },
    leases,
    links.bridge,
  );
  const movedKey = await retirePreWireguardKey(ctx, g.network);
  if (await retireLegacy(ctx, runner, sd, g.network, dir) || movedKey) {
    ctx.logger.info(
      "{net} on {host}: moved off the old names and paths",
      { net: g.network, host: g.worker },
    );
  }

  const ages = parseWgDump(
    (await runner.run("wg", ["show", links.wg, "dump"], {
      allowFailure: true,
    })).stdout,
  );
  const member: Member = {
    network: g.network,
    worker: g.worker,
    hostname: Deno.hostname(),
    publicKey: me?.publicKey ?? "",
    endpoint: withPort(endpointOverride ?? me!.endpoint, cfg.port),
    vms: local,
    edgeAddress: edgeIp,
    peers: peers.map((p) =>
      withFresh({
        worker: p.worker,
        endpoint: p.endpoint,
        vms: p.ips.length,
        handshakeAgeSeconds: ages.get(p.publicKey) ?? null,
      })
    ),
    up: true,
    dns,
    appliedAt: new Date().toISOString(),
    appliedBy: "overlay",
    checkedAt: new Date().toISOString(),
    ifaces: ifacesOf(g.network, undefined, links),
  };
  ctx.logger.info(
    "{net} on {host}: {vms} local attachment(s), {peers} peer(s), {rules} rule(s){edge}",
    {
      net: g.network,
      host: g.worker,
      edge: edgeIp ? `, edge address ${edgeIp}` : "",
      vms: local.length,
      peers: peers.length,
      rules: [...compiled.rules, ...compiled.chains.flatMap((c) => c.rules)]
        .filter((r) => !r.startsWith("#") && !r.startsWith("jump ")).length,
    },
  );
  return member;
}

/** The files an apply before nox-host wrote (nothing uses them now). */
const SCRIPT_FILES = ["up.sh", "down.sh", "wg.conf"];

/** Make the key dir (and /etc/wireguard, when wireguard-tools didn't), root-only. */
async function ensureKeyDir(ctx: Ctx): Promise<void> {
  for (const d of ["/etc/wireguard", KEY_DIR]) {
    if (await pathExists(at(ctx, d))) continue;
    await Deno.mkdir(at(ctx, d), { recursive: true, mode: 0o700 });
  }
}

/** The network's WireGuard key from an old path, when the new one has none (its public key stays the same). */
async function adoptLegacyKey(ctx: Ctx, net: string): Promise<void> {
  const key = at(ctx, keyPath(net));
  if (await pathExists(key)) return;
  for (const p of oldKeyPaths(net)) {
    const old = at(ctx, p);
    if (!(await pathExists(old))) continue;
    await ensureKeyDir(ctx);
    await writeFileAtomic(key, await Deno.readTextFile(old), 0o600);
    return;
  }
}

/** The key file this host holds for the network now: the current path, or an old one apply hasn't moved yet. */
async function heldKeyFile(ctx: Ctx, net: string): Promise<string> {
  for (const p of [keyPath(net), ...oldKeyPaths(net)]) {
    if (await pathExists(at(ctx, p))) return at(ctx, p);
  }
  return at(ctx, keyPath(net));
}

/**
 * Remove the key from where 2026.11.30.4–.7 kept it, once it is at the new
 * path, and that dir once empty. Says whether there was one.
 */
async function retirePreWireguardKey(ctx: Ctx, net: string): Promise<boolean> {
  const old = at(ctx, `${PRE_WIREGUARD_KEY_DIR}/${net}.key`);
  if (!(await pathExists(old)) || !(await pathExists(at(ctx, keyPath(net))))) {
    return false;
  }
  await Deno.remove(old).catch(() => {});
  await Deno.remove(at(ctx, PRE_WIREGUARD_KEY_DIR)).catch(() => {});
  return true;
}

/** Stop and remove the old resolver units, if this host still has any. */
async function stopLegacyDns(sd: Systemd, net: string): Promise<void> {
  for (const r of RETIRED) {
    const unit = r.dnsUnit(net);
    if (!(await pathExists(`${sd.unitDir}/${unit}`))) continue;
    await sd.systemctl("disable", "--now", unit).catch(() => {});
    if (await sd.removeUnitPath(unit)) await sd.daemonReload();
  }
}

/**
 * Move this host's part of the network off every old set of names, once the
 * new ones run: the old units (the network's has no stop action, so the bridge
 * and WireGuard stay up), the old firewall tables (the new one is loaded), the
 * old files and keys. `inUse`, the network's dir now, is never removed. Says
 * whether there was anything to retire.
 */
async function retireLegacy(
  ctx: Ctx,
  runner: Runner,
  sd: Systemd,
  net: string,
  inUse: string,
): Promise<boolean> {
  let any = false;
  for (const r of RETIRED) {
    if (await retireSet(ctx, runner, sd, net, r, inUse)) any = true;
  }
  return any;
}

async function retireSet(
  ctx: Ctx,
  runner: Runner,
  sd: Systemd,
  net: string,
  r: RetiredNames,
  inUse: string,
): Promise<boolean> {
  let any = false;
  for (const unit of [r.dnsUnit(net), r.unit(net)]) {
    if (!(await pathExists(`${sd.unitDir}/${unit}`))) continue;
    any = true;
    await sd.systemctl("disable", unit).catch(() => {});
    await sd.systemctl("stop", unit).catch(() => {});
    if (await sd.removeUnitPath(unit)) await sd.daemonReload();
  }
  const table = r.table(net);
  if (
    (await runner.run("nft", ["list", "table", "inet", table], {
      allowFailure: true,
    })).code === 0
  ) {
    any = true;
    await runner.run("nft", ["delete", "table", "inet", table], {
      allowFailure: true,
    });
  }
  for (
    const p of [
      netDir(at(ctx, r.stateDir), net),
      at(ctx, r.dnsDir(net)),
      at(ctx, r.keyPath(net)),
    ]
  ) {
    if (sameDir(p, inUse)) continue;
    if (await pathExists(p)) {
      any = true;
      await Deno.remove(p, { recursive: true }).catch(() => {});
    }
  }
  // The old roots go once nothing is left in them.
  for (const d of r.roots) await Deno.remove(at(ctx, d)).catch(() => {});
  return any;
}

/**
 * Bring the network up: the unit runs boot.sh at boot, and apply brings the
 * host in line now, changing only what differs. A host nox-host (or the
 * scripts before it) set up switches here in place: its unit has no stop
 * action, so rewriting it touches nothing, and the applier finds the links,
 * addresses, routes and peers already right; only the firewall is reloaded
 * (an atomic replace). A host whose links still have their old names has
 * them renamed in place first (`netUpMoving`), and every member's links get
 * the old names as altnames, here and at boot.
 */
async function bringUp(
  ctx: Ctx,
  runner: Runner,
  sd: Systemd,
  dir: string,
  netJson: string,
): Promise<{ bridge: string; wg: string }> {
  const net = ctx.globalArgs.network, unit = unitOf(net);
  const host = ctx.globalArgs.worker;
  const spec = parseNetSpec(netJson, `${dir}/network.json`);
  const old = oldIfacesOf(net);
  const live = hostSpec(ctx, netJson, `${dir}/network.json`);
  // boot.sh names the links the host has: while a move is pending (it hasn't
  // moved, or it stayed), the old ones with the firewall for them; else the
  // new ones, with the old as altnames. Written before the move, so a failed
  // apply still leaves the newest spec, and again after it, whatever happened.
  // Returns whether it names the old links (so their firewall must stay).
  const writeBoot = async (moves: Move[]): Promise<boolean> => {
    await writeIfChanged(
      `${dir}/${BOOT_SCRIPT}`,
      moves.length
        ? renderBootScript(await writeOldNamesFw(spec, moves))
        : renderBootScript(spec, old),
      0o700,
    );
    return moves.length > 0;
  };
  const pendingNow = async () => (await pendingMoves(runner, live, old)).moves;
  await writeBoot(await pendingNow());
  if (await sd.writeUnit(unit, renderUnit(net, dir))) await sd.daemonReload();
  await sd.systemctl("enable", unit).catch(() => {});
  // The old names' firewall is only for a host still on them (it stayed).
  const dropOldFw = () => Deno.remove(oldNamesFw(live.fwFile)).catch(() => {});
  let up: Awaited<ReturnType<typeof netUpMoving>>;
  try {
    up = await netUpMoving(runner, live, old);
  } catch (e) {
    // A move can stand though the apply after it failed: boot on what's here.
    // If that can't be told or written, boot.sh is as before: keep the firewall.
    const onOld = await pendingNow().then(writeBoot).catch(() => true);
    if (!onOld) await dropOldFw();
    throw e;
  }
  const { changed, roamed, moved, leftover, links, stayed } = up;
  // The network is up on `links`: boot.sh follows them, with nothing to look
  // up again. A write that fails now is a warning, not a failed apply (the
  // next apply writes it); boot.sh is then as before, so the old names'
  // firewall stays (at worst it is left over until then).
  const linkMoves =
    ([[links.wg, live.wg], [links.bridge, live.bridge]] as Move[])
      .filter(([from, to]) => from !== to);
  const pending = await writeBoot(linkMoves).catch((e) => {
    ctx.logger.warning(
      "{net} on {host}: boot.sh not rewritten for the links it has now: {why}",
      { net, host, why: (e as Error).message },
    );
    return true;
  });
  if (stayed) {
    ctx.logger.warning(
      "{net} on {host}: stays on its old link names: {why}",
      { net, host, why: stayed },
    );
  }
  for (const m of moved) {
    ctx.logger.info("{net} on {host}: renamed {what} in place", {
      net,
      host,
      what: m,
    });
  }
  for (const l of leftover) {
    ctx.logger.warning(
      "{net} on {host}: {link} is still here beside its new name; leave removes it",
      { net, host, link: l },
    );
  }
  const alt = await ensureAltnames(runner, live, old);
  for (const a of alt.added) {
    ctx.logger.info("{net} on {host}: altname {what}", { net, host, what: a });
  }
  for (const r of alt.refused) {
    ctx.logger.warning(
      "{net} on {host}: the host refused altname {what}; a VM that names the old link needs setBridge (network-relink)",
      { net, host, what: r },
    );
  }
  logChanges(ctx, changed.filter((c) => !c.firewall), "changed");
  for (const c of roamed) {
    ctx.logger.warning(
      "{net} on {host}: a peer roamed during apply, WireGuard follows it: {what}",
      { net: net, host: ctx.globalArgs.worker, what: c.what },
    );
  }
  for (const f of SCRIPT_FILES) {
    await Deno.remove(`${dir}/${f}`).catch(() => {});
  }
  if (!pending) await dropOldFw();
  return links;
}

function logChanges(ctx: Ctx, cs: Change[], verb: string): void {
  const g = hostArgs(ctx);
  if (!cs.length) {
    ctx.logger.info(
      "{net} on {host}: links, addresses, routes and peers already as wanted",
      { net: g.network, host: g.worker },
    );
  }
  for (const c of cs) {
    ctx.logger.info("{net} on {host}: {verb} {what}", {
      net: g.network,
      host: g.worker,
      verb,
      what: c.what,
    });
  }
}

/**
 * Run (or stop) this host's resolver for the network. New records are a
 * reload; a config change (e.g. the domain) is a restart. Returns whether it runs.
 */
async function applyDns(
  ctx: Ctx,
  runner: Runner,
  sd: Systemd,
  cfg: NetConfig,
  leases: Lease[],
  /** The bridge the host has now (its old name, on a host that stayed on it). */
  bridge: string,
): Promise<boolean> {
  const unit = dnsUnitOf(cfg.name);
  const dir = dnsDir(cfg.name);
  if (!cfg.dns) {
    await sd.systemctl("disable", "--now", unit).catch(() => {});
    if (await sd.removeUnitPath(unit)) await sd.daemonReload();
    await Deno.remove(at(ctx, dir), { recursive: true }).catch(() => {});
    return false;
  }
  // Every directory on the way must be traversable by dnsmasq's unprivileged user
  // (the keys are under /etc/wireguard, root-only).
  for (const d of [ETC_DIR, `${ETC_DIR}/dns`, dir]) {
    await Deno.mkdir(at(ctx, d), { recursive: true, mode: 0o755 });
    await Deno.chmod(at(ctx, d), 0o755);
  }
  await ensurePackages(runner, ["dnsmasq"]);
  const upstream =
    (await pathExists(at(ctx, "/run/systemd/resolve/resolv.conf")))
      ? "/run/systemd/resolve/resolv.conf"
      : "/etc/resolv.conf";
  const hostsChanged = await writeIfChanged(
    at(ctx, `${dir}/hosts`),
    renderHosts(cfg, leases),
    0o644,
  );
  const confChanged = await writeIfChanged(
    at(ctx, `${dir}/dnsmasq.conf`),
    renderDnsmasq(cfg, dir, upstream, bridge),
    0o644,
  );
  // The old resolver holds port 53 on the gateway: it goes first (a second or two without DNS, once).
  await stopLegacyDns(sd, cfg.name);
  const unitChanged = await sd.writeUnit(unit, renderDnsUnit(cfg.name, dir));
  if (unitChanged) await sd.daemonReload();
  await sd.systemctl("enable", unit).catch(() => {});
  const active =
    (await runner.run("systemctl", ["is-active", unit], { allowFailure: true }))
      .stdout.trim() === "active";
  if (!active || confChanged || unitChanged) {
    await sd.systemctl("restart", unit);
  } else if (hostsChanged) await sd.systemctl("reload", unit);
  return (await runner.run("systemctl", ["is-active", unit], {
    allowFailure: true,
  })).stdout.trim() === "active";
}

const JoinArgs = z.object({
  address: z.string().regex(/^\d{1,3}(\.\d{1,3}){3}(:\d{1,5})?$/).nullish()
    .describe(
      "This host's address other members reach it on (default: the address it joined with before, else the source of its default route); a port, as in another network's endpoint, is ignored",
    ),
  rotate: z.boolean().default(false).describe(
    "Make a new WireGuard key (peers pick it up on their next apply)",
  ),
});

/** Overlay member behavior definition. */
export const behavior = {
  type: MEMBER_TYPE,
  version: "2026.12.15.2",
  upgrades: [
    {
      toVersion: "2026.11.05.1",
      description: "First version (moved from @ehazlett/nox/overlay-member)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.2",
      description:
        "Member data records checkedAt; sync also reports DNS; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.3",
      description:
        "Adds checkPort; refuses a port anything else on the host uses; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.4",
      description:
        "join accepts an address with a port (another network's endpoint) and drops the port; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.06.1",
      description:
        "Edge addresses: apply puts this host's edge lease on its bridge and sources routes from it; member data adds edgeAddress",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.1",
      description:
        "Network names may be any DNS label; interfaces and the firewall table use the network's interface id (the name when short, so existing networks are unchanged)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.2",
      description:
        "apply writes network.json; where nox-host can apply networks and its check finds nothing more to change, the unit runs `nox-host net up` instead of up.sh; member data adds appliedBy and hostCheck; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.1",
      description:
        "join without an address keeps the member's address from before (detects one only on a first join); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.2",
      description:
        "nox-host only: join, apply and leave need it (no up.sh, down.sh or wg.conf; apply removes them and switches a scripts unit to nox-host); appliedBy is always nox-host; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.3",
      description:
        "Peers carry fresh (a handshake within 300 s); sync writes a new version only when up, dns or a peer changed, or every 10 minutes; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/rhizome/member; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.14.1",
      description:
        "Adds forget (drop a member whose host is gone, without touching the host); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.14.2",
      description:
        "Member data names its interfaces (ifaces), so the host's check runs sync only when the record is out of date; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.15.1",
      description:
        "Overlay names: behaviors overlay-<net>-<worker>; on the host nox-overlay-<net>[-dns].service, nft table nox_overlay_<net>, /var/lib/nox-overlay and /etc/nox/overlay (apply moves a host off the old rhizome ones in place; leave removes either); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.30.3",
      description:
        'No nox components needed: join, apply and leave apply the network themselves (ip, wg, nft, sysctl), changing only what differs, so a host nox-host set up switches over in place on apply; the boot unit runs boot.sh; adds check (what apply would change); appliedBy gains "overlay"; arguments unchanged',
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.30.4",
      description:
        "Host names without nox: overlay-<net>[-dns].service, nft table overlay_<id>, /var/lib/overlay and /etc/overlay; /etc/nox is no longer touched. apply moves a host off the nox-overlay and rhizome names in place (same WireGuard key), and a stateDir set to an old default means the new one; leave removes any of them. Run apply on every member after upgrading. Until then, sync reports the old resolver unit as ifaces.dnsUnit; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.30.5",
      description:
        "sync checks its resolver units in one systemctl call; the port check always reads the old state dirs; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.30.7",
      description:
        "Links are named ov-<id> (bridge) and ovw-<id> (WireGuard): apply renames a host's rz-<id>/rzw-<id> in place (VMs stay attached; a failed rename is undone) and keeps the old names as altnames on every member, at boot too; check says when it would rename; sync reads the old names on a host not moved yet and records them in ifaces; leave removes links still under the old names. Run network-relink (nox) to move every member, lease and VM; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.01.1",
      description:
        "The WireGuard key is kept in /etc/wireguard/overlay/<net>.key (was /etc/overlay/wg), the only place AppArmor's wg profile (Ubuntu) lets wg read it: before, boot.sh and the resolver unit failed there. apply moves the key (same key) and removes the old file; check reads it wherever it is now; leave removes either. Run apply on every member; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.01.2",
      description:
        "A host whose kernel refuses altnames (before Linux 5.5) stays on rz-<id>/rzw-<id> under fw.old-names.nft, with a warning, " +
        "and now across a reboot too: boot.sh names the links the host has (the old ones, with that firewall, until it moves), even when apply fails. " +
        "Its VMs keep their old specs (setBridge is refused there); a new VM or one on ov-<id> can't go there until its kernel takes altnames. " +
        "A freshly joined pre-5.5 host is on ov-<id> without the rz-<id> altname, so a VM still naming rz-<id> can't move there before network-relink. " +
        "Run apply on every member before rebooting; a pre-5.5 host that already rebooted under 2026.12.01.1 came up on ov-<id>, " +
        "so run network-relink (nox) to move its VMs. Arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.15.1",
      description:
        "QoS link profiles: apply shapes this host's attachments by the network's profiles (network-set-qos): an HTB+netem tree on the bridge's egress (down) and on an IFB, ovq-<id>, fed from the bridge's ingress (up). The tree is reloaded only when it changed (the IFB's alias holds its hash); boot.sh loads it; check reports it; leave removes the IFB. Needs tc (iproute2) and the sch_htb, sch_netem, ifb, act_mirred and cls_u32 modules. Arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.15.2",
      description:
        "QoS path rules: apply impairs what this host's attachments send by the network's path rules (network-set-qos paths), once, on the IFB ovq-<id>: each sender's class gets a child per matching rule (u32 by source and destination) and a default child for the rest. A tree without path rules is the same as before, so it isn't reloaded. Arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    member: {
      description:
        "This host's public key, endpoint, VMs and peers on the network",
      schema: MemberSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    adopt: adoptMethod,
    join: {
      description:
        "Join this host to the network: make its WireGuard key (kept on the host), publish its public key and endpoint, and bring the network up. Then run apply on every member.",
      arguments: JoinArgs,
      execute: async (args: z.infer<typeof JoinArgs>, ctx: Ctx) => {
        requireRoot(ctx);
        const runner = ctx._runner ?? denoRunner;
        const g = hostArgs(ctx);
        if (ctx.definition.name !== memberBehavior(g.network, g.worker)) {
          throw new Error(
            `name the behavior ${
              memberBehavior(g.network, g.worker)
            } (got ${ctx.definition.name})`,
          );
        }
        const cfg = await networkConfig(ctx);
        await requireFreePort(runner, g, cfg.port, retiredStateDirs(ctx));
        // Before anything is published: the tools that bring the network up must be here.
        const pkgs = await ensurePackages(runner, TOOLS);
        if (pkgs.length) {
          ctx.logger.info("Installed {pkgs}", { pkgs: pkgs.join(" ") });
        }
        const key = at(ctx, keyPath(g.network));
        await adoptLegacyKey(ctx, g.network);
        if (args.rotate || !(await pathExists(key))) {
          await ensureKeyDir(ctx);
          const priv = (await runner.run("wg", ["genkey"])).stdout.trim();
          await writeFileAtomic(key, priv + "\n", 0o600);
          ctx.logger.info("Made a WireGuard key for {net} on {host}", {
            net: g.network,
            host: g.worker,
          });
        }
        const pub = (await runner.run("wg", ["pubkey"], {
          stdin: await Deno.readTextFile(key),
        })).stdout.trim();
        // Publish first so apply (here and on the other members) sees this host.
        const prev = (await ctx.readResource("member")) as Member | null;
        // Joining again without an address (an edge apply does) keeps the address it was given;
        // only a first join works one out.
        const endpoint = `${await underlayAddress(
          runner,
          args.address ?? prev?.endpoint,
        )}:${cfg.port}`;
        await ctx.writeResource("member", "member", {
          ...(prev ??
            {
              vms: [],
              peers: [],
              up: false,
              dns: false,
              appliedAt: new Date().toISOString(),
            }),
          network: g.network,
          worker: g.worker,
          hostname: Deno.hostname(),
          publicKey: pub,
          endpoint,
        });
        const member = await apply(ctx, runner, endpoint);
        member.publicKey = pub;
        ctx.logger.info("{host} joined {net} at {endpoint}", {
          host: g.worker,
          net: g.network,
          endpoint,
        });
        return {
          dataHandles: [await ctx.writeResource("member", "member", member)],
        };
      },
    },
    apply: {
      description:
        "Bring this host's part of the network in line with the network's leases, rules and members: WireGuard peers, routes, firewall, DNS (idempotent; run on every member after any change)",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        requireRoot(ctx);
        const member = await apply(ctx, ctx._runner ?? denoRunner);
        return {
          dataHandles: [await ctx.writeResource("member", "member", member)],
        };
      },
    },
    check: {
      description:
        "Say what apply would change on this host's links, addresses, routes and WireGuard peers, from the network's data now, changing nothing (apply also reloads the firewall, atomically, every time). Before a host's first apply without nox-host, it should report nothing.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        requireRoot(ctx);
        const runner = ctx._runner ?? denoRunner;
        const g = hostArgs(ctx);
        const { dir, firewall, netJson } = await desired(ctx);
        // The key where it is now: a host apply hasn't moved yet keeps it at an old path.
        const spec = {
          ...hostSpec(ctx, netJson, `${dir}/network.json`),
          keyFile: await heldKeyFile(ctx, g.network),
        };
        // A host not moved yet: apply renames its links first; the rest is planned on them.
        const { moves } = await pendingMoves(
          runner,
          spec,
          oldIfacesOf(g.network),
        );
        for (const [from, to] of moves) {
          ctx.logger.info(
            "{net} on {host}: would rename {from} to {to} in place (links briefly down)",
            { net: g.network, host: g.worker, from, to },
          );
        }
        const changes = await netCheck(runner, specBefore(spec, moves));
        logChanges(ctx, changes, "would change:");
        const same = async (p: string, want: string) =>
          (await Deno.readTextFile(p).catch(() => null)) === want;
        if (!(await same(`${dir}/fw.nft`, firewall))) {
          ctx.logger.info("{net} on {host}: the firewall rules would change", {
            net: g.network,
            host: g.worker,
          });
        }
        if (
          !(await same(
            `${at(ctx, SYSTEMD_UNIT_DIR)}/${unitOf(g.network)}`,
            renderUnit(g.network, dir),
          ))
        ) {
          ctx.logger.info(
            "{net} on {host}: its boot unit would be rewritten (to run {script})",
            { net: g.network, host: g.worker, script: BOOT_SCRIPT },
          );
        }
        return { dataHandles: [] };
      },
    },
    checkPort: {
      description:
        "Check that a UDP port is free for this network on this host (changes nothing). network-create runs it on every member before changing a network's port.",
      arguments: z.object({ port: z.number().int().min(1024).max(65535) }),
      execute: async (args: { port: number }, ctx: Ctx) => {
        requireRoot(ctx);
        const g = hostArgs(ctx);
        await requireFreePort(
          ctx._runner ?? denoRunner,
          g,
          args.port,
          retiredStateDirs(ctx),
        );
        ctx.logger.info("UDP {port} is free for {net} on {host}", {
          port: args.port,
          net: g.network,
          host: g.worker,
        });
        return { dataHandles: [] };
      },
    },
    leave: {
      description:
        "Take this host off the network: tear down its bridge, WireGuard and firewall, and forget its key. Run apply on the rest after.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        requireRoot(ctx);
        const runner = ctx._runner ?? denoRunner;
        const g = hostArgs(ctx);
        requireOwnHost(
          (await ctx.readResource("member")) as Member | null,
          g.worker,
        );
        // Its edge address goes with it (network-leave releases the lease); attachments must move first.
        const local = (await leasesOf(ctx)).filter((l) =>
          l.host === g.worker && leaseKind(l) === "attachment"
        );
        if (local.length) {
          throw new Error(
            `${
              local.map((l) => l.name).join(", ")
            } still run here on ${g.network}; move or delete them first`,
          );
        }
        const dir = netDir(g.stateDir, g.network);
        const sd = new Systemd(runner, at(ctx, SYSTEMD_UNIT_DIR));
        await sd.systemctl("disable", "--now", dnsUnitOf(g.network)).catch(
          () => {},
        );
        if (await sd.removeUnitPath(dnsUnitOf(g.network))) {
          await sd.daemonReload();
        }
        await Deno.remove(at(ctx, dnsDir(g.network)), { recursive: true })
          .catch(() => {});
        // It has no stop action (the teardown is netDown, below): stopping it only stops systemd
        // listing it as active once its file is gone.
        await sd.systemctl("disable", "--now", unitOf(g.network)).catch(
          () => {},
        );
        if (await sd.removeUnitPath(unitOf(g.network))) await sd.daemonReload();
        // Takes down the links and table network.json names; when it is missing or won't parse, the
        // names this network's links and table always have, so leave finishes (and can run again).
        // A missing file is expected (a host still on old names, or a second leave): only one that
        // won't parse is worth a warning.
        const down = async (path: string, fwTable: string) => {
          let spec: Pick<NetSpec, "bridge" | "wg" | "fwTable"> = {
            bridge: bridgeOf(g.network),
            wg: wgOf(g.network),
            fwTable,
          };
          try {
            spec = parseNetSpec(await Deno.readTextFile(path), path);
          } catch (e) {
            if (!(e instanceof Deno.errors.NotFound)) {
              ctx.logger.warning(
                "{net}: can't read {path} ({err}); taking down {bridge}, {wg} and table {table}",
                {
                  net: g.network,
                  path,
                  err: e instanceof Error ? e.message : String(e),
                  bridge: spec.bridge,
                  wg: spec.wg,
                  table: spec.fwTable,
                },
              );
            }
          }
          const gone = await netDown(runner, spec);
          if (gone.length) {
            ctx.logger.info("{net}: removed {what}", {
              net: g.network,
              what: gone.join(", "),
            });
          }
        };
        await down(`${dir}/network.json`, tableOf(g.network));
        // Links still under their old names (a host not moved, or one left beside a new link).
        const old = oldIfacesOf(g.network);
        const oldGone = await deleteLinks(runner, [old.wg, old.bridge]);
        if (oldGone.length) {
          ctx.logger.info("{net}: removed {what}", {
            net: g.network,
            what: oldGone.join(", "),
          });
        }
        await Deno.remove(dir, { recursive: true }).catch(() => {});
        await Deno.remove(at(ctx, keyPath(g.network))).catch(() => {});
        await Deno.remove(at(ctx, KEY_DIR)).catch(() => {});
        await Deno.remove(at(ctx, `${PRE_WIREGUARD_KEY_DIR}/${g.network}.key`))
          .catch(() => {});
        await Deno.remove(at(ctx, PRE_WIREGUARD_KEY_DIR)).catch(() => {});
        // A host that never moved off old names: take those down too.
        await stopLegacyDns(sd, g.network);
        for (const r of RETIRED) {
          const old = netDir(at(ctx, r.stateDir), g.network);
          if (!sameDir(old, dir) && await pathExists(`${old}/network.json`)) {
            await down(`${old}/network.json`, r.table(g.network));
          }
        }
        await retireLegacy(ctx, runner, sd, g.network, dir);
        await ctx.deleteResource("member");
        ctx.logger.info("{host} left {net}", {
          host: g.worker,
          net: g.network,
        });
        return { dataHandles: [] };
      },
    },
    forget: {
      description:
        "Drop this member without touching its host (one that's gone or won't come back online): only its record goes, so the rest stop peering with it on their next apply. Run it on serve, not the host. Should the host come back, its old interfaces are still there: join it again, then leave.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const g = ctx.globalArgs;
        if (!(await ctx.readResource("member"))) {
          throw new Error(`${g.worker} isn't a member of ${g.network}`);
        }
        // As with leave: what runs there must move first (its edge address goes with it).
        const local = (await leasesOf(ctx)).filter((l) =>
          l.host === g.worker && leaseKind(l) === "attachment"
        );
        if (local.length) {
          throw new Error(
            `${
              local.map((l) => l.name).join(", ")
            } still run on ${g.worker} on ${g.network}; move or delete them first`,
          );
        }
        await ctx.deleteResource("member");
        ctx.logger.warning(
          "{host} forgotten on {net}; nothing on the host was changed",
          { host: g.worker, net: g.network },
        );
        return { dataHandles: [] };
      },
    },
    sync: {
      description:
        "Refresh this member's status (bridge up, WireGuard handshakes) without changing anything",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        requireRoot(ctx);
        const runner = ctx._runner ?? denoRunner;
        const g = ctx.globalArgs;
        const me = (await ctx.readResource("member")) as Member | null;
        if (!me) throw new Error(`${g.worker} hasn't joined ${g.network}`);
        requireOwnHost(me, g.worker);
        // A host not moved yet has its links under the old names: read those.
        const old = oldIfacesOf(g.network);
        const found = async (now: string, before: string) =>
          (await linkName(runner, now)) === now
            ? now
            : (await linkName(runner, before)) === before
            ? before
            : null;
        const bridge = await found(bridgeOf(g.network), old.bridge);
        const wg = await found(wgOf(g.network), old.wg) ?? wgOf(g.network);
        const up = bridge !== null;
        const ages = parseWgDump(
          (await runner.run("wg", ["show", wg, "dump"], {
            allowFailure: true,
          })).stdout,
        );
        const members = await membersOf(ctx);
        const byWorker = new Map(members.map((m) => [m.worker, m]));
        const peers = me.peers.map((p) =>
          withFresh({
            ...p,
            handshakeAgeSeconds:
              ages.get(byWorker.get(p.worker)?.publicKey ?? "") ?? null,
          })
        );
        // Until its next apply, a host may still run the resolver under an old name.
        const dnsUnit = await servingDnsUnit(runner, g.network);
        const next = {
          ...me,
          up,
          dns: dnsUnit !== null,
          peers,
          checkedAt: new Date().toISOString(),
          ifaces: ifacesOf(g.network, dnsUnit ?? undefined, {
            bridge: bridge ?? bridgeOf(g.network),
            wg,
          }),
        };
        // Handshake ages change every check; what matters is whether each peer is fresh (and up, dns).
        if (!syncWorthWriting(me, next)) return { dataHandles: [] };
        return {
          dataHandles: [await ctx.writeResource("member", "member", next)],
        };
      },
    },
  },
};
