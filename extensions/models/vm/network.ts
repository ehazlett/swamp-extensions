/**
 * `@ehazlett/vm/network` — a host Linux bridge with a gateway
 * address and optional NAT, persisted across reboots by a systemd oneshot
 * unit. Also owns IP/MAC leases for VMs attached to it.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod, AdoptRecord } from "../_lib/host/adopt.ts";
import {
  denoRunner,
  pathExists,
  type Runner,
  writeIfChanged,
} from "../_lib/host/exec.ts";
import {
  allocateIp,
  defaultGateway,
  inSubnet,
  ipToInt,
  macFor,
  parseCidr,
} from "./_lib/ipam.ts";
import {
  installNetTemplate,
  NET_DROPIN,
  netUnitName,
  OLD_NET_DROPIN,
  oldNetUnitName,
  renderNetDropIn,
} from "./_lib/netunit.ts";
import {
  bridgeFor,
  DEFAULT_BRIDGE,
  moveNetwork,
  nftTableFor,
  OLD_BRIDGE,
  oldNftTableFor,
} from "./_lib/netmove.ts";
import {
  AbsPath,
  DEFAULT_DATA_DIR,
  layout,
  requireHypervisorHost,
  ResourceName,
} from "../_lib/host/paths.ts";
import { Systemd } from "../_lib/host/systemd.ts";
import { HOST_BIN, requireHost } from "./_lib/migrate.ts";

const IfName = z.string().regex(
  /^[a-zA-Z0-9_-]{1,15}$/,
  "interface names are 1-15 chars [a-zA-Z0-9_-]",
);

const GlobalArgsSchema = z.object({
  bridge: IfName.default(DEFAULT_BRIDGE).describe(
    "Linux bridge name to create (must not already exist unless managed by this network). nox0, the old default, means vm0: ensure renames a host's nox0 in place, keeping nox0 as an altname",
  ),
  subnet: z.string().default("10.210.0.0/24").describe(
    "IPv4 subnet in CIDR form",
  ),
  gateway: z.string().optional().describe(
    "Bridge/gateway address; defaults to the first host address",
  ),
  nat: z.boolean().default(true).describe(
    "Masquerade traffic leaving the subnet",
  ),
  nameservers: z.array(z.string()).default(["1.1.1.1", "9.9.9.9"]).describe(
    "DNS servers handed to guests",
  ),
  dataDir: AbsPath.default(DEFAULT_DATA_DIR),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const NetworkSchema = z.object({
  name: z.string(),
  bridge: z.string(),
  subnet: z.string(),
  prefix: z.number(),
  gateway: z.string(),
  nat: z.boolean(),
  nameservers: z.array(z.string()),
  unit: z.string(),
  active: z.boolean(),
  leases: z.number(),
  syncedAt: z.string(),
});

/** A VM's address on this network. Shape matches the VM `nics[]` entry. */
export const LeaseSchema = z.object({
  network: z.string(),
  vm: z.string(),
  bridge: z.string(),
  mac: z.string(),
  ip: z.string(),
  prefix: z.number(),
  gateway: z.string(),
  nameservers: z.array(z.string()),
  allocatedAt: z.string(),
});
type Lease = z.infer<typeof LeaseSchema>;

type Ctx = {
  globalArgs: GlobalArgs;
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
  _unitDir?: string;
  _hostBin?: string;
};

const AllocateArgs = z.object({
  vm: ResourceName.describe("VM name the lease is for"),
  ip: z.string().nullish().describe(
    "Request a specific address (null/empty = next free)",
  ),
  preferIp: z.string().nullish().describe(
    "Use this address if it's free here, else the next free one (a VM moving in keeps its address when it can)",
  ),
  mac: z.string().regex(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/).nullish().describe(
    "Keep this MAC (a running VM moving in can't change its own)",
  ),
});
const ReleaseArgs = z.object({ vm: ResourceName });
const RenameArgs = z.object({
  vm: ResourceName.describe("The VM's old name"),
  to: ResourceName.describe("Its new name"),
});
const DeleteArgs = z.object({
  force: z.boolean().default(false).describe("Delete even if leases remain"),
});

/** Resolved, validated network config. */
export interface NetConfig {
  name: string;
  bridge: string;
  subnet: string;
  prefix: number;
  gateway: string;
  nat: boolean;
  nameservers: string[];
  dir: string;
  nftTable: string;
  /** Its unit. */
  unit: string;
}

/** Validate globals into a {@link NetConfig}. */
export function resolveConfig(name: string, g: GlobalArgs): NetConfig {
  const cidr = parseCidr(g.subnet);
  const gateway = g.gateway ?? defaultGateway(cidr);
  if (!inSubnet(cidr, gateway)) {
    throw new Error(`gateway ${gateway} is not inside ${g.subnet}`);
  }
  return {
    name,
    bridge: bridgeFor(g.bridge),
    subnet: g.subnet,
    prefix: cidr.prefix,
    gateway,
    nat: g.nat,
    nameservers: g.nameservers,
    dir: layout(g.dataDir).netDir(name),
    nftTable: nftTableFor(name),
    unit: netUnitName(name),
  };
}

type NetworkData = z.infer<typeof NetworkSchema>;

/**
 * The names a network has on this host: its nat.json's bridge and table (an
 * ensured network's, moved or not), else what `bridge` means now; its unit,
 * the old `nox-net@` one while that still has a drop-in and the new one has
 * none.
 */
async function namesHere(
  dir: string,
  name: string,
  bridge: string,
  unitDir?: string,
): Promise<Pick<NetConfig, "bridge" | "nftTable" | "unit">> {
  let j: { bridge?: unknown; nftTable?: unknown } = {};
  try {
    j = JSON.parse(await Deno.readTextFile(`${dir}/nat.json`));
  } catch { /* not ensured here */ }
  const ud = unitDir ?? "/etc/systemd/system";
  const onOld = !(await pathExists(`${ud}/${netUnitName(name)}.d`)) &&
    (await pathExists(`${ud}/${oldNetUnitName(name)}.d`));
  return {
    bridge: typeof j.bridge === "string" ? j.bridge : bridgeFor(bridge),
    nftTable: typeof j.nftTable === "string" ? j.nftTable : nftTableFor(name),
    unit: onOld ? oldNetUnitName(name) : netUnitName(name),
  };
}

/**
 * Config for methods other than `ensure`: what `ensure` last applied (from
 * the network's own data), falling back to the definition's globals.
 */
async function appliedConfig(
  ctx: Ctx,
  required: boolean,
): Promise<NetConfig | null> {
  const name = ResourceName.parse(ctx.definition.name);
  const stored = (await ctx.readResource("network")) as NetworkData | null;
  if (stored) {
    const dir = layout(ctx.globalArgs.dataDir).netDir(name);
    return {
      name,
      ...await namesHere(dir, name, stored.bridge, ctx._unitDir),
      subnet: stored.subnet,
      prefix: stored.prefix,
      gateway: stored.gateway,
      nat: stored.nat,
      nameservers: stored.nameservers,
      dir,
    };
  }
  if (required) {
    throw new Error(
      `network ${name} has not been ensured yet; run \`ensure\` first`,
    );
  }
  return resolveConfig(name, ctx.globalArgs);
}

/**
 * The gateway's MAC: the same on every host with this subnet and gateway, so a
 * VM that live-migrates keeps a valid ARP entry for its gateway.
 */
export function gatewayMac(
  c: Pick<NetConfig, "subnet" | "gateway">,
): Promise<string> {
  return macFor(`nox-gateway/${c.subnet}/${c.gateway}`);
}

/** Render `nat.json`, what `nox-host nat up|down|check` applies. */
export function renderNatJson(c: NetConfig, mac?: string): string {
  return JSON.stringify(
    {
      version: 1,
      name: c.name,
      bridge: c.bridge,
      ...(mac ? { mac } : {}),
      address: `${c.gateway}/${c.prefix}`,
      nat: c.nat,
      nftFile: `${c.dir}/nat.nft`,
      nftTable: c.nftTable,
    },
    null,
    2,
  ) + "\n";
}

/** The nat commands a host's nox-host must offer before a network's unit uses it. */
const HOST_NAT_COMMANDS = ["up", "down", "check"];

/** Render the nftables ruleset (atomic replace of our own table only). */
export function renderNft(
  c: Pick<NetConfig, "nftTable" | "subnet" | "bridge">,
): string {
  return `# Managed by @ehazlett/vm — do not edit.
table ip ${c.nftTable} {}
delete table ip ${c.nftTable}
table ip ${c.nftTable} {
  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
    ip saddr ${c.subnet} ip daddr != ${c.subnet} masquerade
  }
  chain forward {
    type filter hook forward priority filter; policy accept;
    iifname "${c.bridge}" accept
    oifname "${c.bridge}" ct state related,established accept
  }
}
`;
}

/**
 * Move this network off the names it had before vm's own (bridge nox0, table
 * nox_<net>, unit nox-net@<net>) in place, before ensure applies it: see
 * netmove.ts. Returns the config to apply: `c`, or, on a host whose kernel
 * refuses altnames, `c` on the old names (it stays on them).
 */
async function moveOffOldNames(
  ctx: Ctx,
  runner: Runner,
  c: NetConfig,
  hostBin: string,
): Promise<NetConfig> {
  let onDisk: { bridge?: unknown } = {};
  try {
    onDisk = JSON.parse(await Deno.readTextFile(`${c.dir}/nat.json`));
  } catch { /* not ensured here yet */ }
  // Only the old default bridge is renamed; a bridge named otherwise keeps its name.
  const fromBridge = onDisk.bridge === OLD_BRIDGE && c.bridge === DEFAULT_BRIDGE
    ? OLD_BRIDGE
    : c.bridge;
  const from = {
    bridge: fromBridge,
    table: oldNftTableFor(c.name),
    unit: oldNetUnitName(c.name),
  };
  const r = await moveNetwork(runner, {
    name: c.name,
    dir: c.dir,
    from,
    to: { bridge: c.bridge, table: c.nftTable, unit: c.unit },
    nat: c.nat,
    natJson: renderNatJson(c, await gatewayMac(c)),
    nft: renderNft(c),
    hostBin,
  }, ctx._unitDir);
  if (r.conflict) {
    ctx.logger.info("Network {name}: {msg}", { name: c.name, msg: r.conflict });
  }
  if (r.moved.length) {
    ctx.logger.info("Network {name} moved in place: {moved}", {
      name: c.name,
      moved: r.moved.join(", "),
    });
  }
  if (!r.stayed) return c;
  ctx.logger.info("Network {name}: {why}", { name: c.name, why: r.stayed });
  return {
    ...c,
    bridge: from.bridge,
    nftTable: from.table,
    unit: (await pathExists(
        `${ctx._unitDir ?? "/etc/systemd/system"}/${from.unit}.d`,
      ))
      ? from.unit
      : c.unit,
  };
}

function overlaps(a: string, b: string): boolean {
  const A = parseCidrLoose(a), B = parseCidrLoose(b);
  return A.start <= B.end && B.start <= A.end;
}

function parseCidrLoose(s: string): { start: number; end: number } {
  const [addr, p] = s.includes("/") ? s.split("/") : [s, "32"];
  const prefix = Number(p);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const start = (ipToInt(addr) & mask) >>> 0;
  return { start, end: (start | (~mask >>> 0)) >>> 0 };
}

/** Refuse a bridge name or subnet already used by something else on the host. */
async function checkConflicts(runner: Runner, c: NetConfig): Promise<void> {
  // nat.json, or up.sh from before nox-host: this network made the bridge.
  const managed = (await pathExists(`${c.dir}/nat.json`)) ||
    (await pathExists(`${c.dir}/up.sh`));
  const link = await runner.run("ip", ["-j", "link", "show", "dev", c.bridge], {
    allowFailure: true,
  });
  if (link.code === 0 && !managed) {
    throw new Error(
      `interface ${c.bridge} already exists and is not managed by network ${c.name}`,
    );
  }
  const routes = JSON.parse(
    (await runner.run("ip", ["-j", "-4", "route", "show"])).stdout || "[]",
  ) as Array<
    { dst: string; dev?: string }
  >;
  for (const r of routes) {
    if (r.dst === "default" || r.dev === c.bridge) continue;
    if (overlaps(r.dst, c.subnet)) {
      throw new Error(
        `subnet ${c.subnet} overlaps existing route ${r.dst} on ${
          r.dev ?? "?"
        }`,
      );
    }
  }
}

async function readLeases(ctx: Ctx): Promise<Lease[]> {
  const recs = await ctx.readModelData(ctx.definition.name, "lease");
  return recs.map((r) => r.attributes as Lease).filter((l) =>
    l && typeof l.ip === "string"
  );
}

async function snapshot(
  ctx: Ctx,
  c: NetConfig,
  runner: Runner,
): Promise<Record<string, unknown>> {
  const s = await new Systemd(runner, ctx._unitDir).show(c.unit);
  return {
    name: c.name,
    bridge: c.bridge,
    subnet: c.subnet,
    prefix: c.prefix,
    gateway: c.gateway,
    nat: c.nat,
    nameservers: c.nameservers,
    unit: c.unit,
    active: s.activeState === "active",
    leases: (await readLeases(ctx)).length,
    syncedAt: new Date().toISOString(),
  };
}

/** Network behavior definition. */
export const behavior = {
  type: "@ehazlett/vm/network",
  version: "2026.12.13.1",
  // One entry per version bump; the last must equal `version`. Every
  // change so far only added arguments with defaults, so none migrates.
  upgrades: [
    {
      toVersion: "2026.11.04.1",
      description:
        "Changes up to this version only added arguments with defaults; no migration needed",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.1",
      description:
        "allocate takes preferIp and mac (for VMs migrating in); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.2",
      description:
        "The gateway bridge gets the same MAC on every host with the subnet (migrated VMs keep their ARP entry); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.3",
      description:
        "ensure re-runs up.sh in place on a running network instead of restarting its unit (which deleted the bridge and cut VMs off); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.1",
      description:
        "Where nox-host can apply NAT networks (nox-host caps), the unit calls `nox-host nat up|down` with nat.json instead of up.sh/down.sh; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.1",
      description:
        "nox-host only: ensure and delete need it; the unit's drop-in is 10-nox-host.conf (ensure removes the old 10-scripts.conf, up.sh and down.sh); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.10.2",
      description:
        "rename: a VM's lease moves to its new name (same address and MAC); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/nox/network; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.1",
      description:
        "Host-side names without nox: bridge vm0 by default (nox0, the old default, means vm0), nft table vm_<net>, unit vm-net@<net>. ensure moves a network off the old ones in place with its VMs attached (bridge renamed, nox0 kept as an altname; table swapped atomically; unit switched without running nat down), undone if a step fails; a kernel without altnames (before 5.5) keeps the old names. sync and delete find a network on either names. dataDir defaults to /var/lib/vm (/var/lib/nox on a host not moved yet); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.13.1",
      description:
        "List adopt in the registry with its arguments. Existing definitions are unchanged.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    network: {
      description: "Bridge, subnet, gateway and NAT state",
      schema: NetworkSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    lease: {
      description: "IP/MAC lease for one VM (instance name lease-<vm>)",
      schema: LeaseSchema,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    adopt: {
      description:
        "Adopt the old behavior's latest resources during type migration",
      arguments: z.object({
        records: z.array(AdoptRecord).describe(
          "The old behavior's latest resources",
        ),
      }),
      execute: adoptMethod.execute,
    },
    ensure: {
      description:
        "Create/refresh the bridge, gateway address and NAT; enable it at boot (idempotent)",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        let c = resolveConfig(
          ResourceName.parse(ctx.definition.name),
          ctx.globalArgs,
        );
        const host = ctx._hostBin ?? HOST_BIN;
        await requireHost(runner, "nat", HOST_NAT_COMMANDS, host);
        c = await moveOffOldNames(ctx, runner, c, host);
        await checkConflicts(runner, c);
        await Deno.mkdir(c.dir, { recursive: true });
        let changed = false;
        changed = (await writeIfChanged(`${c.dir}/nat.nft`, renderNft(c))) ||
          changed;
        changed = (await writeIfChanged(
          `${c.dir}/nat.json`,
          renderNatJson(c, await gatewayMac(c)),
        )) || changed;
        const sd = new Systemd(runner, ctx._unitDir);
        const unit = c.unit;
        const t = unit === netUnitName(c.name) &&
          await installNetTemplate(runner, ctx._unitDir);
        const d = await sd.writeUnit(
          `${unit}.d/${NET_DROPIN}`,
          renderNetDropIn(c.dir, host),
        );
        // A network from before nox-host: its scripts drop-in and scripts go.
        const old = await sd.removeUnitPath(`${unit}.d/${OLD_NET_DROPIN}`);
        if (t || d || old) await sd.daemonReload();
        for (const f of ["up.sh", "down.sh"]) {
          await Deno.remove(`${c.dir}/${f}`).catch(() => {});
        }
        await sd.systemctl("enable", "--quiet", unit);
        // Never restart a running network's unit: its stop (down) deletes the bridge, which cuts
        // every VM on it off (their taps lose their master). up only adds what's missing, so a
        // changed config (or the unit moving to nox-host) is applied by running it again in place.
        const active =
          (await runner.run("systemctl", ["is-active", "--quiet", unit], {
            allowFailure: true,
          })).code === 0;
        if (!active) await sd.systemctl("start", unit);
        else if (changed || t || d || old) {
          await runner.run(host, ["nat", "up", `${c.dir}/nat.json`]);
        }
        ctx.logger.info("Network {name}: {bridge} {gw}/{prefix} nat={nat}", {
          name: c.name,
          bridge: c.bridge,
          gw: c.gateway,
          prefix: c.prefix,
          nat: c.nat,
        });
        return {
          dataHandles: [
            await ctx.writeResource(
              "network",
              "network",
              await snapshot(ctx, c, runner),
            ),
          ],
        };
      },
    },
    allocate: {
      description:
        "Allocate (or return the existing) IP and MAC lease for a VM",
      arguments: AllocateArgs,
      execute: async (args: z.infer<typeof AllocateArgs>, ctx: Ctx) => {
        const c = (await appliedConfig(ctx, true))!;
        const leaseName = `lease-${args.vm}`;
        const existing = (await ctx.readResource(leaseName)) as Lease | null;
        if (existing) {
          if (args.ip && args.ip !== existing.ip) {
            throw new Error(
              `${args.vm} already holds ${existing.ip} on ${c.name}; release it first`,
            );
          }
          return {
            dataHandles: [
              await ctx.writeResource("lease", leaseName, existing),
            ],
          };
        }
        const cidr = parseCidr(c.subnet);
        const leases = await readLeases(ctx);
        const used = [c.gateway, ...leases.map((l) => l.ip)];
        let ip: string;
        if (args.ip) {
          if (!inSubnet(cidr, args.ip)) {
            throw new Error(`${args.ip} is not a host address in ${c.subnet}`);
          }
          if (used.includes(args.ip)) {
            throw new Error(`${args.ip} is already in use on ${c.name}`);
          }
          ip = args.ip;
        } else if (
          args.preferIp && inSubnet(cidr, args.preferIp) &&
          !used.includes(args.preferIp)
        ) {
          ip = args.preferIp;
        } else {
          ip = allocateIp(cidr, used);
        }
        const lease: Lease = {
          network: c.name,
          vm: args.vm,
          bridge: c.bridge,
          mac: args.mac ?? await macFor(`${c.name}/${args.vm}`),
          ip,
          prefix: c.prefix,
          gateway: c.gateway,
          nameservers: c.nameservers,
          allocatedAt: new Date().toISOString(),
        };
        ctx.logger.info("Leased {ip} ({mac}) on {net} to {vm}", {
          ip,
          mac: lease.mac,
          net: c.name,
          vm: args.vm,
        });
        return {
          dataHandles: [await ctx.writeResource("lease", leaseName, lease)],
        };
      },
    },
    rename: {
      description:
        "A VM was renamed: its lease moves to the new name, keeping its address and MAC. Done already: a no-op.",
      arguments: RenameArgs,
      execute: async (args: z.infer<typeof RenameArgs>, ctx: Ctx) => {
        const l = (await ctx.readResource(`lease-${args.vm}`)) as Lease | null;
        const there = await ctx.readResource(`lease-${args.to}`);
        if (!l) {
          if (there) return { dataHandles: [] };
          throw new Error(`${args.vm} has no lease on ${ctx.definition.name}`);
        }
        if (there) {
          throw new Error(
            `${args.to} already has a lease on ${ctx.definition.name}`,
          );
        }
        const h = await ctx.writeResource("lease", `lease-${args.to}`, {
          ...l,
          vm: args.to,
        });
        await ctx.deleteResource(`lease-${args.vm}`);
        ctx.logger.info("{ip} ({mac}): {from} -> {to}", {
          ip: l.ip,
          mac: l.mac,
          from: args.vm,
          to: args.to,
        });
        return { dataHandles: [h] };
      },
    },
    release: {
      description: "Release a VM's lease (no-op if none)",
      arguments: ReleaseArgs,
      execute: async (args: z.infer<typeof ReleaseArgs>, ctx: Ctx) => {
        await ctx.deleteResource(`lease-${args.vm}`);
        ctx.logger.info("Released lease for {vm}", { vm: args.vm });
        return { dataHandles: [] };
      },
    },
    sync: {
      description: "Refresh bridge/unit state and lease count",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const c = (await appliedConfig(ctx, true))!;
        return {
          dataHandles: [
            await ctx.writeResource(
              "network",
              "network",
              await snapshot(ctx, c, runner),
            ),
          ],
        };
      },
    },
    delete: {
      description:
        "Tear down the bridge and NAT and remove boot persistence. Refuses while leases exist unless force.",
      arguments: DeleteArgs,
      execute: async (args: z.infer<typeof DeleteArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const c = (await appliedConfig(ctx, false))!;
        const leases = await readLeases(ctx);
        if (leases.length && !args.force) {
          throw new Error(
            `network ${c.name} still has leases for: ${
              leases.map((l) => l.vm).join(", ")
            }; delete those VMs or pass force`,
          );
        }
        const sd = new Systemd(runner, ctx._unitDir);
        const unit = c.unit;
        const st = await sd.show(unit);
        if (st.loadState !== "not-found") {
          await sd.systemctl("disable", "--now", "--quiet", unit);
        } else if (await pathExists(`${c.dir}/nat.json`)) {
          await requireHost(
            runner,
            "nat",
            HOST_NAT_COMMANDS,
            ctx._hostBin ?? HOST_BIN,
          );
          await runner.run(ctx._hostBin ?? HOST_BIN, [
            "nat",
            "down",
            `${c.dir}/nat.json`,
          ]);
        }
        if (await sd.removeUnitPath(`${unit}.d`)) await sd.daemonReload();
        await Deno.remove(c.dir, { recursive: true }).catch(() => {});
        for (const l of leases) await ctx.deleteResource(`lease-${l.vm}`);
        await ctx.deleteResource("network");
        ctx.logger.info("Deleted network {name} ({bridge}, {subnet})", {
          name: c.name,
          bridge: c.bridge,
          subnet: c.subnet,
        });
        return { dataHandles: [] };
      },
    },
  },
};
