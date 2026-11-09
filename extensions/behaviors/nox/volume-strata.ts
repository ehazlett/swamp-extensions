/**
 * `@ehazlett/nox/volume/strata` — a durable volume in a Strata console: its
 * own lifecycle, attachable to a VM on any host that is a Strata node (and
 * movable between them). Follows the volume contract in
 * `_lib/volumeprovider.ts`. One behavior per volume, named `vol-<volume>`;
 * its methods only call the console's API, so they run on serve.
 *
 * The console token is a step argument read from the nox-providers vault by
 * the workflows (never stored in the definition).
 *
 * @module
 */
import { z } from "npm:zod@4";
import { ResourceName } from "./_lib/paths.ts";
import { type DurableVolume, DurableVolumeSchema, type ProviderCapabilities, volumeSerial } from "./_lib/volumeprovider.ts";
import { type Fetch, noxLabels, StrataConsole, StrataError, strataName, type StrataVolume } from "./_lib/strata.ts";

const GIB = 1024 ** 3;
const EXTENTS = [256, 512, 1024, 2048, 4096] as const;
/** Strata's limit on a volume's extents (ADR 0038). */
const MAX_EXTENTS = 262_144;

const GlobalArgsSchema = z.object({
  volume: ResourceName.describe("The volume's name in nox"),
  url: z.string().regex(/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/).describe("The Strata console, https://host[:port]"),
  token: z.string().meta({ sensitive: true }).describe("A console API token (admin scope); from the nox-providers vault"),
  caCert: z.string().nullish().describe("PEM of the CA the console's certificate chains to, when it isn't publicly trusted"),
  prefix: ResourceName.default("nox").describe("Starts the console volume's name and is its nox/prefix label, so two nox installs can share a console"),
  source: z.string().regex(/^src_[A-Za-z0-9]+$/).nullish().describe("Console S3 source (src_…); required by create"),
  class: z.string().regex(/^cls_[A-Za-z0-9]+$/).nullish().describe("Catalogue class for its attachments"),
  extentKib: z.number().int().refine((x) => (EXTENTS as readonly number[]).includes(x), "one of 256, 512, 1024, 2048, 4096").default(1024)
    .describe("Extent size, fixed at create"),
  sizeGb: z.number().int().min(1).optional().describe("Size in GiB; required by create"),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

type Ctx = {
  globalArgs: GlobalArgs;
  definition: { name: string };
  logger: {
    info(msg: string, props?: Record<string, unknown>): void;
    warning(msg: string, props?: Record<string, unknown>): void;
  };
  writeResource: (spec: string, name: string, data: Record<string, unknown>) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  deleteResource: (name: string) => Promise<void>;
  /** Tests: the console's HTTP. */
  _fetch?: Fetch;
};

export const STRATA_CAPABILITIES: ProviderCapabilities = { moveBetweenHosts: true, snapshots: true, clone: true, liveGrow: true };

function client(ctx: Ctx): StrataConsole {
  const g = ctx.globalArgs;
  return new StrataConsole(g.url, g.token, { caCert: g.caCert ?? undefined, fetch: ctx._fetch });
}

/** The console volume this behavior manages: by its recorded id, else by its labels. */
async function find(ctx: Ctx, c: StrataConsole, prev: DurableVolume | null): Promise<StrataVolume | null> {
  if (prev?.providerId) {
    try {
      return (await c.get(prev.providerId)).volume;
    } catch (err) {
      if (!(err instanceof StrataError && err.status === 404)) throw err;
    }
  }
  const g = ctx.globalArgs;
  const hits = await c.findByLabels(noxLabels(g.prefix, g.volume));
  if (hits.length > 1) throw new Error(`${hits.length} Strata volumes are labelled nox/volume=${g.volume} (${hits.map((h) => h.id).join(", ")}); remove the extras`);
  return hits[0] ?? null;
}

/** Placement state → the contract's state, while no VM uses it (phase 3 adds attaching). */
function stateOf(v: StrataVolume, prev: DurableVolume | null): DurableVolume["state"] {
  const p = v.placement?.state ?? (v.instance ? "placed" : "unplaced");
  if (p === "unknown" || p === "gone" || p === "stopped") return prev?.state === "deleting" ? "deleting" : "error";
  return prev?.state === "deleting" ? "deleting" : prev?.vm ? "attached" : "available";
}

function record(ctx: Ctx, v: StrataVolume, prev: DurableVolume | null, over: Partial<DurableVolume> = {}): DurableVolume {
  const g = ctx.globalArgs;
  const now = new Date().toISOString();
  const placement = v.placement?.state ?? (v.instance ? "placed" : "unplaced");
  return {
    name: g.volume,
    provider: "strata",
    providerId: v.id,
    sizeBytes: v.spec.size_bytes,
    state: stateOf(v, prev),
    host: prev?.host ?? null,
    device: prev?.device ?? null,
    vm: prev?.vm ?? null,
    serial: volumeSerial(g.volume),
    capabilities: STRATA_CAPABILITIES,
    details: {
      strataName: v.name,
      source: v.source,
      class: g.class ?? null,
      extentKib: v.spec.extent_kib ?? g.extentKib,
      instance: v.instance,
      placement,
      generation: v.generation,
      volumeId: v.volume_id,
    },
    lastError: null,
    createdAt: prev?.createdAt ?? now,
    syncedAt: now,
    ...over,
  };
}

async function prevOf(ctx: Ctx): Promise<DurableVolume | null> {
  const r = await ctx.readResource("volume");
  const p = DurableVolumeSchema.safeParse(r);
  return p.success ? p.data : null;
}

const write = async (ctx: Ctx, v: DurableVolume) => ({ dataHandles: [await ctx.writeResource("volume", "volume", v as unknown as Record<string, unknown>)] });

const ResizeArgs = z.object({ sizeGb: z.number().int().min(1).describe("New size in GiB; never smaller than now") });

/** Strata volume behavior definition. */
export const behavior = {
  type: "@ehazlett/nox/volume/strata",
  version: "2026.11.08.1",
  upgrades: [
    {
      toVersion: "2026.11.08.1",
      description: "First version",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    volume: {
      description: "The volume (the contract's shape): its Strata console volume, size, state, host, device and VM",
      schema: DurableVolumeSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    create: {
      description: "Create the console volume at sizeGb (no node is involved until its first attach). Adopts one already labelled for this volume.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const g = ctx.globalArgs;
        if (g.sizeGb === undefined) throw new Error("sizeGb is required to create a volume");
        if (!g.source) throw new Error("source is required to create a volume");
        const maxGb = Math.floor((g.extentKib * 1024 * MAX_EXTENTS) / GIB);
        if (g.sizeGb > maxGb) throw new Error(`${g.sizeGb} GiB is more than ${g.extentKib} KiB extents allow (${maxGb} GiB)`);
        const c = client(ctx);
        const prev = await prevOf(ctx);
        let v = await find(ctx, c, prev);
        if (v) {
          if (v.spec.size_bytes !== g.sizeGb * GIB) {
            ctx.logger.warning("{name} exists at {have} bytes (wanted {want}); use resize to grow", { name: v.name, have: v.spec.size_bytes, want: g.sizeGb * GIB });
          }
        } else {
          v = await c.create({ name: strataName(g.prefix, g.volume), source: g.source, labels: noxLabels(g.prefix, g.volume), sizeBytes: g.sizeGb * GIB, extentKib: g.extentKib });
          ctx.logger.info("Created Strata volume {name} ({id}, {size} GiB)", { name: v.name, id: v.id, size: g.sizeGb });
        }
        return await write(ctx, record(ctx, v, prev));
      },
    },
    resize: {
      description: "Grow the volume (never shrinks). An attached volume grows live where its node's kernel can; the filesystem is the guest's to grow.",
      arguments: ResizeArgs,
      execute: async (args: z.infer<typeof ResizeArgs>, ctx: Ctx) => {
        const g = ctx.globalArgs;
        const c = client(ctx);
        const prev = await prevOf(ctx);
        let v = await find(ctx, c, prev);
        if (!v) throw new Error(`volume ${g.volume} has no Strata volume`);
        const want = args.sizeGb * GIB;
        if (want < v.spec.size_bytes) throw new Error(`volumes never shrink: ${g.volume} is ${v.spec.size_bytes / GIB} GiB`);
        const maxGb = Math.floor(((v.spec.extent_kib ?? g.extentKib) * 1024 * MAX_EXTENTS) / GIB);
        if (args.sizeGb > maxGb) throw new Error(`${args.sizeGb} GiB is more than its extents allow (${maxGb} GiB)`);
        if (want > v.spec.size_bytes) {
          v = await c.grow(v, want);
          ctx.logger.info("Grew {name} to {size} GiB", { name: v.name, size: args.sizeGb });
        }
        return await write(ctx, record(ctx, (await c.get(v.id)).volume, prev));
      },
    },
    sync: {
      description: "Refresh from the console (placement, size); records the volume as gone if the console no longer has it",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const c = client(ctx);
        const prev = await prevOf(ctx);
        const v = await find(ctx, c, prev);
        if (!v) {
          if (!prev) return { dataHandles: [] };
          return await write(ctx, { ...prev, state: "error", lastError: "the Strata console has no volume for it", syncedAt: new Date().toISOString() });
        }
        return await write(ctx, record(ctx, v, prev));
      },
    },
    delete: {
      description: "Delete the console volume. Refused while a VM uses it; a volume a node holds is refused until purging lands (phase 3)",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const c = client(ctx);
        const prev = await prevOf(ctx);
        if (prev?.vm) throw new Error(`${ctx.globalArgs.volume} is attached to ${prev.vm}; detach it first`);
        const v = await find(ctx, c, prev);
        if (v) {
          const placed = (v.placement?.state ?? (v.instance ? "placed" : "unplaced")) !== "unplaced";
          if (placed) throw new Error(`${v.name} is placed on ${v.placement?.instance_name ?? v.instance}; deleting a placed volume (detach, purge its data) isn't supported yet`);
          await c.remove(v);
          ctx.logger.info("Deleted Strata volume {name} ({id})", { name: v.name, id: v.id });
        }
        await ctx.deleteResource("volume");
        return { dataHandles: [] };
      },
    },
  },
};
