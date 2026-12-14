/**
 * `@ehazlett/network/overlay` — a network that spans hosts (one instance per
 * network, named `overlay-<net>`). Holds the network's config, its
 * network-wide leases (an attachment, e.g. a VM, keeps its address on any
 * host), tags and allow rules. Pure data: its methods touch no host, so they
 * run wherever the workflow puts them. The host side is
 * `@ehazlett/network/overlay/member`.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod } from "./_lib/adopt.ts";
import { allocateIp, inSubnet, parseCidr } from "./_lib/ipam.ts";
import {
  bridgeOf,
  checkSubnet,
  gatewayOf,
  leaseMac,
  NetConfigSchema,
  NetName,
  networkBehavior,
} from "./_lib/net.ts";
import { ResourceName } from "./_lib/host.ts";
import { checkRules, OWNER_RE, RuleSchema, TAG_RE } from "./_lib/rules.ts";

const GlobalArgsSchema = z.object({
  name: NetName.describe(
    "Network name (a DNS label; interfaces ov-<id>, ovw-<id>, where the id is the name when it's 11 letters and digits or fewer)",
  ),
  domain: NetConfigSchema.shape.domain,
  subnet: z.string().describe(
    "IPv4 CIDR for the whole network, e.g. 10.250.0.0/16",
  ),
  port: z.number().int().min(1024).max(65535).default(51820).describe(
    "WireGuard UDP port on every member host",
  ),
  mtu: z.number().int().min(1280).max(1500).default(1420).describe(
    "MTU for attachments (WireGuard adds up to 80 bytes)",
  ),
  internet: z.boolean().default(true).describe(
    "Attachments may reach the outside, NAT'd through their host",
  ),
  nameservers: z.array(z.string()).default(["1.1.1.1", "9.9.9.9"]).describe(
    "DNS servers handed to guests when dns is off",
  ),
  dns: z.boolean().default(true).describe(
    "Member hosts answer <name>.<domain> (and <name>) on the gateway, forwarding the rest; leases get the gateway as nameserver",
  ),
  reserved: z.array(z.string()).default([]).describe(
    "Addresses never leased (e.g. for load balancer VIPs)",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const NetworkSchema = NetConfigSchema.extend({
  gateway: z.string(),
  prefix: z.number(),
  reserved: z.array(z.string()),
  leases: z.number(),
  syncedAt: z.string(),
});

/**
 * An attachment's place on the network (e.g. a VM's NIC). Its fields are what
 * a NIC needs: bridge, mac, ip/prefix, gateway, nameservers, mtu, isolated.
 */
export const LeaseSchema = z.object({
  network: z.string(),
  /** What's attached (e.g. a VM name); also its DNS name. */
  name: z.string(),
  /** Worker of the host it runs on (routes and WireGuard peers follow it). */
  host: z.string(),
  bridge: z.string(),
  mac: z.string(),
  ip: z.string(),
  prefix: z.number(),
  gateway: z.string(),
  nameservers: z.array(z.string()),
  mtu: z.number(),
  /** Bridge port isolation: attachments only reach each other through the host's router (and its firewall). */
  isolated: z.boolean(),
  tags: z.array(z.string()),
  allocatedAt: z.string(),
  /**
   * attachment: something on the network (a VM). edge: a member host's own
   * address, so a host that proxies into the network (a gateway edge) gets
   * replies back; it sits on the host's bridge, other members route it to the
   * host, and only the `edge` rule source matches it. Missing on older leases: attachment.
   */
  kind: z.enum(["attachment", "edge"]).default("attachment"),
});
export type Lease = z.infer<typeof LeaseSchema>;

/** A lease's kind (older leases have none: attachments). */
export const leaseKind = (
  l: { kind?: string },
) => (l.kind === "edge" ? "edge" : "attachment");

/** The network's firewall rules (see _lib/rules.ts). */
export const RulesSchema = z.object({
  rules: z.array(RuleSchema),
  updatedAt: z.string(),
});

/** One owner's rule set (instance owned-<owner>; see _lib/rules.ts). */
export const OwnedRulesSchema = z.object({
  owner: z.string().regex(OWNER_RE),
  rules: z.array(RuleSchema),
  updatedAt: z.string(),
});
type OwnedRulesRec = z.infer<typeof OwnedRulesSchema>;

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
  queryData: (predicate: string) => Promise<unknown[]>;
};

/** The network's owned rule sets. */
async function readOwned(ctx: Ctx): Promise<OwnedRulesRec[]> {
  const recs = await ctx.readModelData(ctx.definition.name, "ownedRules");
  return recs.flatMap((r) => {
    const o = OwnedRulesSchema.safeParse(r.attributes);
    return o.success ? [o.data] : [];
  });
}

function config(g: GlobalArgs) {
  const cidr = checkSubnet(g.subnet);
  for (const r of g.reserved) {
    if (!inSubnet(cidr, r)) {
      throw new Error(`reserved ${r} isn't in ${g.subnet}`);
    }
  }
  return { cidr, gateway: gatewayOf(g.subnet) };
}

async function readLeases(ctx: Ctx): Promise<Lease[]> {
  const recs = await ctx.readModelData(ctx.definition.name, "lease");
  return recs.map((r) => r.attributes as Lease).filter((l) =>
    l && typeof l.ip === "string"
  );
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

/**
 * A changed subnet (a resize, e.g. /16 to /20) must keep the gateway, and every
 * lease must stay inside it: attachments keep their addresses. Exported for tests.
 */
export async function checkResize(ctx: Ctx): Promise<void> {
  const g = ctx.globalArgs;
  const prev = (await ctx.readResource("network")) as {
    subnet?: string;
    gateway?: string;
  } | null;
  if (!prev?.subnet || prev.subnet === g.subnet) return;
  const { cidr, gateway } = config(g);
  if (prev.gateway && gateway !== prev.gateway) {
    throw new Error(
      `${g.subnet} would move ${g.name}'s gateway from ${prev.gateway} to ${gateway}; a resize keeps the network's start address`,
    );
  }
  const outside = (await readLeases(ctx)).filter((l) => !inSubnet(cidr, l.ip));
  if (outside.length) {
    throw new Error(
      `${outside.map((l) => `${l.name} (${l.ip})`).join(", ")} ${
        outside.length > 1 ? "are" : "is"
      } outside ${g.subnet}; re-address ${
        outside.length > 1 ? "them" : "it"
      } first`,
    );
  }
  ctx.logger.info("overlay network {name}: resizing {from} to {to}", {
    name: g.name,
    from: prev.subnet,
    to: g.subnet,
  });
}

const AllocateArgs = z.object({
  name: ResourceName.describe(
    "What's attached, e.g. a VM name (also its DNS name)",
  ),
  host: z.string().min(1).describe("Worker of the host it will run on"),
  ip: z.string().nullish().describe(
    "Request a specific address (empty = next free)",
  ),
  tags: z.array(z.string().regex(TAG_RE)).default([]).describe("Firewall tags"),
  kind: z.enum(["attachment", "edge"]).default("attachment").describe(
    "edge: the host's own address on the network (name edge-<worker>)",
  ),
});
const TagArgs = z.object({
  name: ResourceName,
  tags: z.array(
    z.string().regex(TAG_RE, "tags are lowercase letters, digits and -"),
  ).describe("The attachment's tags (replaces them)"),
});
const RulesArgs = z.object({
  rules: z.array(RuleSchema).describe(
    "The network's allow rules (replaces them): {from, to, ports, note?}",
  ),
});
const OwnedRulesArgs = z.object({
  owner: z.string().regex(
    OWNER_RE,
    "lowercase letters, digits and dashes (lb-<name>, gateway)",
  ).describe("Whose set: lb-<name>, gateway"),
  rules: z.array(RuleSchema).describe(
    "The owner's allow rules (replaces its set; empty removes it): {from, to, ports, note?}",
  ),
});
const PlaceArgs = z.object({ name: ResourceName, host: z.string().min(1) });
const ReleaseArgs = z.object({ name: ResourceName });
const RenameArgs = z.object({
  name: ResourceName.describe("The attachment's old name"),
  to: ResourceName.describe("Its new name"),
});

/** Overlay network behavior definition. */
export const behavior = {
  type: "@ehazlett/network/overlay",
  version: "2026.12.14.1",
  // One entry per version bump; the last must equal `version`.
  upgrades: [
    {
      toVersion: "2026.11.05.1",
      description: "First version (moved from @ehazlett/nox/overlay)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.05.2",
      description: "Adds delete; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.06.1",
      description:
        "Leases have a kind (attachment or edge); allocate takes kind; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.1",
      description:
        "Network names may be any DNS label (dashes, up to 63); longer names get interfaces named by a hash; existing networks keep theirs",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.1",
      description:
        "create may change the subnet (a resize) when the gateway stays and every lease fits; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.10.1",
      description:
        "rename: an attachment's lease moves to its new name (same address and MAC) and rules naming vm:<old> follow; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/rhizome/network; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.15.1",
      description:
        "Overlay names: the network's behavior is overlay-<net> (was rhizome-<net>); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.30.4",
      description:
        "Lease MACs come from a named seed (MAC_SEED); every MAC is unchanged. Released with the member's host names without nox; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.30.7",
      description:
        "The network's links are named ov-<id>/ovw-<id> (were rz-<id>/rzw-<id>): new leases name ov-<id>; relink moves every lease to it, and allocate returns an existing lease with it; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.1",
      description:
        "Owned rule sets: setOwnedRules keeps one owner's rules (a load balancer's, the gateway's) apart from the network's own (ownedRules resource, owned-<owner>); rename and delete cover them; arguments and data otherwise unchanged",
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
      description:
        "One attachment's address, MAC, host and tags (instance name lease-<name>)",
      schema: LeaseSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    rules: {
      description:
        "The network's allow rules (traffic between attachments is denied unless a rule allows it)",
      schema: RulesSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    ownedRules: {
      description:
        "One owner's allow rules (instance owned-<owner>: a load balancer's lb-<name>, the gateway's), kept apart from the network's own and compiled into a chain of their own",
      schema: OwnedRulesSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    adopt: adoptMethod,
    create: {
      description:
        "Record (or update) the network's config. Hosts join it with member.join.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        if (ctx.definition.name !== networkBehavior(ctx.globalArgs.name)) {
          throw new Error(
            `name the behavior ${
              networkBehavior(ctx.globalArgs.name)
            } (got ${ctx.definition.name})`,
          );
        }
        await checkResize(ctx);
        const h = await snapshot(ctx);
        ctx.logger.info(
          "overlay network {name}: {subnet}, domain {domain}, port {port}",
          {
            name: ctx.globalArgs.name,
            subnet: ctx.globalArgs.subnet,
            domain: ctx.globalArgs.domain,
            port: ctx.globalArgs.port,
          },
        );
        return { dataHandles: [h] };
      },
    },
    allocate: {
      description:
        "Allocate (or return) an attachment's lease (e.g. a VM's), recording the host it runs on",
      arguments: AllocateArgs,
      execute: async (args: z.infer<typeof AllocateArgs>, ctx: Ctx) => {
        const g = ctx.globalArgs;
        const { cidr, gateway } = config(g);
        const leaseName = `lease-${args.name}`;
        if (
          args.kind === "edge" &&
          (args.name !== `edge-${args.host}` || args.tags.length)
        ) {
          throw new Error(
            `an edge lease is named edge-<worker> (edge-${args.host}) and has no tags`,
          );
        }
        const existing = (await ctx.readResource(leaseName)) as Lease | null;
        if (existing) {
          if (leaseKind(existing) !== args.kind) {
            throw new Error(
              `${args.name} on ${g.name} is a${
                args.kind === "edge" ? "n attachment" : "n edge"
              } lease already`,
            );
          }
          if (args.ip && args.ip !== existing.ip) {
            throw new Error(
              `${args.name} already holds ${existing.ip} on ${g.name}; release it first`,
            );
          }
          const same = {
            ...existing,
            // A lease from before the links' rename names the old bridge: it takes today's.
            bridge: bridgeOf(g.name),
            host: args.host,
            tags: args.tags.length ? args.tags : existing.tags,
          };
          return {
            dataHandles: [await ctx.writeResource("lease", leaseName, same)],
          };
        }
        const leases = await readLeases(ctx);
        const used = [gateway, ...g.reserved, ...leases.map((l) => l.ip)];
        let ip: string;
        if (args.ip) {
          if (!inSubnet(cidr, args.ip)) {
            throw new Error(`${args.ip} is not a host address in ${g.subnet}`);
          }
          if (used.includes(args.ip)) {
            throw new Error(`${args.ip} is already in use on ${g.name}`);
          }
          ip = args.ip;
        } else {
          ip = allocateIp(cidr, used);
        }
        const lease: Lease = {
          network: g.name,
          name: args.name,
          host: args.host,
          bridge: bridgeOf(g.name),
          mac: await leaseMac(g.name, args.name),
          ip,
          prefix: parseCidr(g.subnet).prefix,
          gateway,
          // With DNS on, guests ask the gateway: each member host answers for the domain and forwards the rest.
          nameservers: g.dns ? [gateway] : g.nameservers,
          mtu: g.mtu,
          isolated: true,
          tags: args.tags,
          allocatedAt: new Date().toISOString(),
          kind: args.kind,
        };
        ctx.logger.info("Leased {ip} on {net} to {name} (on {host})", {
          ip,
          net: g.name,
          name: args.name,
          host: args.host,
        });
        return {
          dataHandles: [await ctx.writeResource("lease", leaseName, lease)],
        };
      },
    },
    place: {
      description:
        "Record that an attachment now runs on another host (migration); members' apply moves its route",
      arguments: PlaceArgs,
      execute: async (args: z.infer<typeof PlaceArgs>, ctx: Ctx) => {
        const l = (await ctx.readResource(`lease-${args.name}`)) as
          | Lease
          | null;
        if (!l) {
          throw new Error(
            `${args.name} has no lease on ${ctx.globalArgs.name}`,
          );
        }
        ctx.logger.info("{name} ({ip}) moves {from} -> {to}", {
          name: args.name,
          ip: l.ip,
          from: l.host,
          to: args.host,
        });
        return {
          dataHandles: [
            await ctx.writeResource("lease", `lease-${args.name}`, {
              ...l,
              host: args.host,
            }),
          ],
        };
      },
    },
    tag: {
      description:
        "Set an attachment's firewall tags; members' apply updates the tag sets",
      arguments: TagArgs,
      execute: async (args: z.infer<typeof TagArgs>, ctx: Ctx) => {
        const l = (await ctx.readResource(`lease-${args.name}`)) as
          | Lease
          | null;
        if (!l) {
          throw new Error(
            `${args.name} has no lease on ${ctx.globalArgs.name}`,
          );
        }
        const tags = [...new Set(args.tags)].sort();
        ctx.logger.info("{name} tags: {from} -> {to}", {
          name: args.name,
          from: l.tags.join(",") || "(none)",
          to: tags.join(",") || "(none)",
        });
        return {
          dataHandles: [
            await ctx.writeResource("lease", `lease-${args.name}`, {
              ...l,
              tags,
            }),
          ],
        };
      },
    },
    setRules: {
      description:
        "Replace the network's allow rules (checked first); members' apply compiles them into the firewall",
      arguments: RulesArgs,
      execute: async (args: z.infer<typeof RulesArgs>, ctx: Ctx) => {
        const rules = checkRules(args.rules);
        for (const r of rules) {
          ctx.logger.info("allow {from} -> {to} : {ports}", {
            from: r.from,
            to: r.to,
            ports: r.ports,
          });
        }
        if (!rules.length) {
          ctx.logger.info(
            "No rules: nothing on {net} can reach anything else on it",
            { net: ctx.globalArgs.name },
          );
        }
        return {
          dataHandles: [
            await ctx.writeResource("rules", "rules", {
              rules,
              updatedAt: new Date().toISOString(),
            }),
          ],
        };
      },
    },
    setOwnedRules: {
      description:
        "Replace one owner's rule set (checked first), leaving the network's own rules and every other owner's alone; empty removes it. Members' apply compiles each set into a chain of its own",
      arguments: OwnedRulesArgs,
      execute: async (args: z.infer<typeof OwnedRulesArgs>, ctx: Ctx) => {
        const net = ctx.globalArgs.name, inst = `owned-${args.owner}`;
        const rules = checkRules(args.rules);
        if (!rules.length) {
          await ctx.deleteResource(inst).catch(() => {});
          ctx.logger.info("{owner} has no rules on {net} now", {
            owner: args.owner,
            net,
          });
          return { dataHandles: [] };
        }
        for (const r of rules) {
          ctx.logger.info("{owner}: allow {from} -> {to} : {ports}", {
            owner: args.owner,
            from: r.from,
            to: r.to,
            ports: r.ports,
          });
        }
        return {
          dataHandles: [
            await ctx.writeResource("ownedRules", inst, {
              owner: args.owner,
              rules,
              updatedAt: new Date().toISOString(),
            }),
          ],
        };
      },
    },
    rename: {
      description:
        "An attachment (a VM) was renamed: its lease moves to the new name, keeping its address and MAC, and rules naming vm:<old> name vm:<new>. Members' apply updates DNS. Done already: a no-op.",
      arguments: RenameArgs,
      execute: async (args: z.infer<typeof RenameArgs>, ctx: Ctx) => {
        const net = ctx.globalArgs.name;
        const l = (await ctx.readResource(`lease-${args.name}`)) as
          | Lease
          | null;
        const there = (await ctx.readResource(`lease-${args.to}`)) as
          | Lease
          | null;
        const handles = [];
        if (l) {
          if (leaseKind(l) !== "attachment") {
            throw new Error(
              `${args.name} on ${net} is an edge lease; edges aren't renamed`,
            );
          }
          if (there) {
            throw new Error(`${args.to} already has a lease on ${net}`);
          }
          handles.push(
            await ctx.writeResource("lease", `lease-${args.to}`, {
              ...l,
              name: args.to,
            }),
          );
          await ctx.deleteResource(`lease-${args.name}`);
          ctx.logger.info("{ip} on {net}: {from} -> {to}", {
            ip: l.ip,
            net,
            from: args.name,
            to: args.to,
          });
        } else if (!there) {
          throw new Error(`${args.name} has no lease on ${net}`);
        }
        const r = RulesSchema.safeParse(await ctx.readResource("rules"));
        if (r.success) {
          const [from, to] = [`vm:${args.name}`, `vm:${args.to}`];
          const n = r.data.rules.filter((x) =>
            x.from === from || x.to === from
          ).length;
          if (n) {
            const rules = r.data.rules.map((x) => ({
              ...x,
              from: x.from === from ? to : x.from,
              to: x.to === from ? to : x.to,
            }));
            handles.push(
              await ctx.writeResource("rules", "rules", {
                rules,
                updatedAt: new Date().toISOString(),
              }),
            );
            ctx.logger.info("{n} rule(s) on {net} name {to} now", {
              n,
              net,
              to,
            });
          }
        }
        for (const o of await readOwned(ctx)) {
          const [from, to] = [`vm:${args.name}`, `vm:${args.to}`];
          if (!o.rules.some((x) => x.from === from || x.to === from)) continue;
          handles.push(
            await ctx.writeResource("ownedRules", `owned-${o.owner}`, {
              owner: o.owner,
              rules: o.rules.map((x) => ({
                ...x,
                from: x.from === from ? to : x.from,
                to: x.to === from ? to : x.to,
              })),
              updatedAt: new Date().toISOString(),
            }),
          );
          ctx.logger.info("{owner}'s rules on {net} name {to} now", {
            owner: o.owner,
            net,
            to,
          });
        }
        handles.push(await snapshot(ctx));
        return { dataHandles: handles };
      },
    },
    relink: {
      description:
        "The network's links were renamed (rz-<id> to ov-<id>): every lease naming another bridge names bridgeOf(network) now. Done already: a no-op. Run once the members applied (network-relink).",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const net = ctx.globalArgs.name, bridge = bridgeOf(net);
        const handles = [];
        for (const l of await readLeases(ctx)) {
          if (l.bridge === bridge) continue;
          handles.push(
            await ctx.writeResource("lease", `lease-${l.name}`, {
              ...l,
              bridge,
            }),
          );
          ctx.logger.info("{name} on {net}: bridge {from} -> {to}", {
            name: l.name,
            net,
            from: l.bridge,
            to: bridge,
          });
        }
        if (!handles.length) {
          ctx.logger.info("every lease on {net} names {bridge} already", {
            net,
            bridge,
          });
        }
        return { dataHandles: handles };
      },
    },
    release: {
      description: "Release an attachment's lease (no-op if none)",
      arguments: ReleaseArgs,
      execute: async (args: z.infer<typeof ReleaseArgs>, ctx: Ctx) => {
        await ctx.deleteResource(`lease-${args.name}`);
        ctx.logger.info("Released {name}'s lease on {net}", {
          name: args.name,
          net: ctx.globalArgs.name,
        });
        return { dataHandles: [await snapshot(ctx)] };
      },
    },
    delete: {
      description:
        "Forget the network (its config, rules and owned rule sets). Refused while anything is attached or any host is still a member (network-delete takes them off first).",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const net = ctx.globalArgs.name;
        const leases = (await readLeases(ctx)).filter((l) =>
          leaseKind(l) === "attachment"
        );
        if (leases.length) {
          throw new Error(
            `${
              leases.map((l) => l.name).join(", ")
            } still attached to ${net}; delete or move them first`,
          );
        }
        const members = (await ctx.queryData(
          `modelType == "@ehazlett/network/overlay/member" && name == "member" && attributes.network == "${net}"`,
        )) as { attributes?: { worker?: string } }[];
        if (members.length) {
          throw new Error(
            `${
              members.map((m) => m.attributes?.worker ?? "?").join(", ")
            } still joined to ${net}; take them off first (@ehazlett/network/overlay/network-leave)`,
          );
        }
        for (const o of await readOwned(ctx)) {
          await ctx.deleteResource(`owned-${o.owner}`);
        }
        await ctx.deleteResource("rules");
        await ctx.deleteResource("network");
        ctx.logger.info("Deleted network {net}", { net });
        return { dataHandles: [] };
      },
    },
    sync: {
      description: "Refresh the network record (config, lease count)",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => ({
        dataHandles: [await snapshot(ctx)],
      }),
    },
  },
};
