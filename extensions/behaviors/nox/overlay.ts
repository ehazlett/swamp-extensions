/**
 * `@ehazlett/nox/overlay` — a network that spans hosts (one instance per
 * network, named `overlay-<net>`). Holds the network's config and its
 * network-wide leases: a VM keeps its address on any host. Pure data: its
 * methods touch no host, so they run wherever the workflow puts them. The
 * host side is `@ehazlett/nox/overlay-member`.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { allocateIp, inSubnet, macFor, parseCidr } from "./_lib/ipam.ts";
import { checkOverlaySubnet, gatewayOf, OverlayConfigSchema, OverlayName } from "./_lib/overlay.ts";
import { ResourceName } from "./_lib/paths.ts";
import { checkRules, RuleSchema, TAG_RE } from "./_lib/overlayrules.ts";

const GlobalArgsSchema = z.object({
  name: OverlayName.describe("Network name (bridge br-<name>, WireGuard wg-<name>)"),
  domain: OverlayConfigSchema.shape.domain,
  subnet: z.string().describe("IPv4 CIDR for the whole network, e.g. 10.250.0.0/16"),
  port: z.number().int().min(1024).max(65535).default(51820).describe("WireGuard UDP port on every member host"),
  mtu: z.number().int().min(1280).max(1500).default(1420).describe("Guest MTU"),
  internet: z.boolean().default(true).describe("VMs may reach the outside, NAT'd through their host"),
  nameservers: z.array(z.string()).default(["1.1.1.1", "9.9.9.9"]).describe("DNS servers handed to guests when dns is off"),
  dns: z.boolean().default(true).describe("Member hosts answer <vm>.<domain> (and <vm>) on the gateway, forwarding the rest; guests use it"),
  reserved: z.array(z.string()).default([]).describe("Addresses never handed to VMs (e.g. for load balancer VIPs)"),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const NetworkSchema = OverlayConfigSchema.extend({
  gateway: z.string(),
  prefix: z.number(),
  reserved: z.array(z.string()),
  leases: z.number(),
  syncedAt: z.string(),
});

/** A VM's place on the network. Shape matches the VM `nics[]` entry (plus overlay fields). */
export const OverlayLeaseSchema = z.object({
  network: z.string(),
  vm: z.string(),
  /** Worker of the host the VM runs on (routes and WireGuard peers follow it). */
  host: z.string(),
  bridge: z.string(),
  mac: z.string(),
  ip: z.string(),
  prefix: z.number(),
  gateway: z.string(),
  nameservers: z.array(z.string()),
  mtu: z.number(),
  /** Bridge port isolation: VMs only reach each other through the host's router (and its firewall). */
  isolated: z.boolean(),
  tags: z.array(z.string()),
  allocatedAt: z.string(),
});
export type OverlayLease = z.infer<typeof OverlayLeaseSchema>;

/** The network's firewall rules (see _lib/overlayrules.ts). */
export const RulesSchema = z.object({
  rules: z.array(RuleSchema),
  updatedAt: z.string(),
});

type Ctx = {
  globalArgs: GlobalArgs;
  definition: { name: string };
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (spec: string, name: string, data: Record<string, unknown>) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  deleteResource: (name: string) => Promise<void>;
  readModelData: (model: string, spec?: string) => Promise<Array<{ name: string; attributes: Record<string, unknown> }>>;
};

function config(g: GlobalArgs) {
  const cidr = checkOverlaySubnet(g.subnet);
  for (const r of g.reserved) if (!inSubnet(cidr, r)) throw new Error(`reserved ${r} isn't in ${g.subnet}`);
  return { cidr, gateway: gatewayOf(g.subnet) };
}

async function readLeases(ctx: Ctx): Promise<OverlayLease[]> {
  const recs = await ctx.readModelData(ctx.definition.name, "lease");
  return recs.map((r) => r.attributes as OverlayLease).filter((l) => l && typeof l.ip === "string");
}

async function snapshot(ctx: Ctx): Promise<{ name: string }> {
  const g = ctx.globalArgs;
  const { cidr, gateway } = config(g);
  return await ctx.writeResource("network", "network", {
    name: g.name,
    domain: g.domain,
    subnet: g.subnet,
    port: g.port,
    mtu: g.mtu,
    internet: g.internet,
    nameservers: g.nameservers,
    dns: g.dns,
    gateway,
    prefix: cidr.prefix,
    reserved: g.reserved,
    leases: (await readLeases(ctx)).length,
    syncedAt: new Date().toISOString(),
  });
}

const AllocateArgs = z.object({
  vm: ResourceName,
  host: z.string().min(1).describe("Worker of the host the VM will run on"),
  ip: z.string().nullish().describe("Request a specific address (empty = next free)"),
  tags: z.array(z.string().regex(TAG_RE)).default([]).describe("Firewall tags"),
});
const TagArgs = z.object({
  vm: ResourceName,
  tags: z.array(z.string().regex(TAG_RE, "tags are lowercase letters, digits and -")).describe("The VM's tags (replaces them)"),
});
const RulesArgs = z.object({
  rules: z.array(RuleSchema).describe("The network's allow rules (replaces them): {from, to, ports, note?}"),
});
const PlaceArgs = z.object({ vm: ResourceName, host: z.string().min(1) });
const ReleaseArgs = z.object({ vm: ResourceName });

/** Overlay network behavior definition. */
export const behavior = {
  type: "@ehazlett/nox/overlay",
  version: "2026.11.05.3",
  // One entry per version bump; the last must equal `version`.
  upgrades: [
    {
      toVersion: "2026.11.05.1",
      description: "First version",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.2",
      description: "Adds dns (default on): guests resolve <vm>.<domain> through the gateway",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.3",
      description: "Adds tags and allow rules (tag, setRules); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    network: {
      description: "The network's config and lease count",
      schema: NetworkSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    lease: {
      description: "One VM's address, MAC, host and tags (instance name lease-<vm>)",
      schema: OverlayLeaseSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    rules: {
      description: "The network's allow rules (VM-to-VM traffic is denied unless a rule allows it)",
      schema: RulesSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    create: {
      description: "Record (or update) the network's config. Hosts join it with overlay-member.join.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        if (ctx.definition.name !== `overlay-${ctx.globalArgs.name}`) {
          throw new Error(`name the behavior overlay-${ctx.globalArgs.name} (got ${ctx.definition.name})`);
        }
        const h = await snapshot(ctx);
        ctx.logger.info("Overlay {name}: {subnet}, domain {domain}, port {port}", {
          name: ctx.globalArgs.name,
          subnet: ctx.globalArgs.subnet,
          domain: ctx.globalArgs.domain,
          port: ctx.globalArgs.port,
        });
        return { dataHandles: [h] };
      },
    },
    allocate: {
      description: "Allocate (or return) a VM's lease, recording the host it runs on",
      arguments: AllocateArgs,
      execute: async (args: z.infer<typeof AllocateArgs>, ctx: Ctx) => {
        const g = ctx.globalArgs;
        const { cidr, gateway } = config(g);
        const leaseName = `lease-${args.vm}`;
        const existing = (await ctx.readResource(leaseName)) as OverlayLease | null;
        if (existing) {
          if (args.ip && args.ip !== existing.ip) throw new Error(`${args.vm} already holds ${existing.ip} on ${g.name}; release it first`);
          const same = { ...existing, host: args.host, tags: args.tags.length ? args.tags : existing.tags };
          return { dataHandles: [await ctx.writeResource("lease", leaseName, same)] };
        }
        const leases = await readLeases(ctx);
        const used = [gateway, ...g.reserved, ...leases.map((l) => l.ip)];
        let ip: string;
        if (args.ip) {
          if (!inSubnet(cidr, args.ip)) throw new Error(`${args.ip} is not a host address in ${g.subnet}`);
          if (used.includes(args.ip)) throw new Error(`${args.ip} is already in use on ${g.name}`);
          ip = args.ip;
        } else {
          ip = allocateIp(cidr, used);
        }
        const lease: OverlayLease = {
          network: g.name,
          vm: args.vm,
          host: args.host,
          bridge: `br-${g.name}`,
          mac: await macFor(`overlay/${g.name}/${args.vm}`),
          ip,
          prefix: parseCidr(g.subnet).prefix,
          gateway,
          // With DNS on, guests ask the gateway: each member host answers for the domain and forwards the rest.
          nameservers: g.dns ? [gateway] : g.nameservers,
          mtu: g.mtu,
          isolated: true,
          tags: args.tags,
          allocatedAt: new Date().toISOString(),
        };
        ctx.logger.info("Leased {ip} on {net} to {vm} (on {host})", { ip, net: g.name, vm: args.vm, host: args.host });
        return { dataHandles: [await ctx.writeResource("lease", leaseName, lease)] };
      },
    },
    place: {
      description: "Record that a VM now runs on another host (migration); members' apply moves its route",
      arguments: PlaceArgs,
      execute: async (args: z.infer<typeof PlaceArgs>, ctx: Ctx) => {
        const l = (await ctx.readResource(`lease-${args.vm}`)) as OverlayLease | null;
        if (!l) throw new Error(`${args.vm} has no lease on ${ctx.globalArgs.name}`);
        ctx.logger.info("{vm} ({ip}) moves {from} -> {to}", { vm: args.vm, ip: l.ip, from: l.host, to: args.host });
        return { dataHandles: [await ctx.writeResource("lease", `lease-${args.vm}`, { ...l, host: args.host })] };
      },
    },
    tag: {
      description: "Set a VM's firewall tags; members' apply updates the tag sets",
      arguments: TagArgs,
      execute: async (args: z.infer<typeof TagArgs>, ctx: Ctx) => {
        const l = (await ctx.readResource(`lease-${args.vm}`)) as OverlayLease | null;
        if (!l) throw new Error(`${args.vm} has no lease on ${ctx.globalArgs.name}`);
        const tags = [...new Set(args.tags)].sort();
        ctx.logger.info("{vm} tags: {from} -> {to}", { vm: args.vm, from: l.tags.join(",") || "(none)", to: tags.join(",") || "(none)" });
        return { dataHandles: [await ctx.writeResource("lease", `lease-${args.vm}`, { ...l, tags })] };
      },
    },
    setRules: {
      description: "Replace the network's allow rules (checked first); members' apply compiles them into the firewall",
      arguments: RulesArgs,
      execute: async (args: z.infer<typeof RulesArgs>, ctx: Ctx) => {
        const rules = checkRules(args.rules);
        for (const r of rules) ctx.logger.info("allow {from} -> {to} : {ports}", { from: r.from, to: r.to, ports: r.ports });
        if (!rules.length) ctx.logger.info("No rules: VMs on {net} can't reach each other", { net: ctx.globalArgs.name });
        return { dataHandles: [await ctx.writeResource("rules", "rules", { rules, updatedAt: new Date().toISOString() })] };
      },
    },
    release: {
      description: "Release a VM's lease (no-op if none)",
      arguments: ReleaseArgs,
      execute: async (args: z.infer<typeof ReleaseArgs>, ctx: Ctx) => {
        await ctx.deleteResource(`lease-${args.vm}`);
        ctx.logger.info("Released {vm}'s lease on {net}", { vm: args.vm, net: ctx.globalArgs.name });
        return { dataHandles: [await snapshot(ctx)] };
      },
    },
    sync: {
      description: "Refresh the network record (config, lease count)",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => ({ dataHandles: [await snapshot(ctx)] }),
    },
  },
};
