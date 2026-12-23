/**
 * `@ehazlett/volume/strata` — a durable volume in a Strata console: its
 * own lifecycle, attachable to a VM on any host that is a Strata node (and
 * movable between them). Follows the volume contract in
 * `_lib/volumeprovider.ts`. One behavior per volume, named `vol-<volume>`;
 * its methods only call the console's API, so they run on serve.
 *
 * The console token is a sensitive global argument that each workflow step
 * sets from the providers vault (never stored in the definition).
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod } from "../../_lib/host/adopt.ts";
import { ResourceName } from "../../_lib/host/paths.ts";
import {
  type DurableVolume,
  DurableVolumeSchema,
  type ProviderCapabilities,
  volumeSerial,
} from "./_lib/volumeprovider.ts";
import {
  type Fetch,
  type NodeAttachment,
  type NodeOperation,
  noxLabels,
  StrataConsole,
  StrataError,
  strataName,
  type StrataSnapshot,
  type StrataVolume,
} from "./_lib/strata.ts";

const GIB = 1024 ** 3;
const EXTENTS = [256, 512, 1024, 2048, 4096] as const;
/** Strata's limit on a volume's extents (ADR 0038). */
const MAX_EXTENTS = 262_144;

const GlobalArgsSchema = z.object({
  volume: ResourceName.describe(
    "The volume's name (the behavior is vol-<volume>)",
  ),
  url: z.string().regex(/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/).describe(
    "The Strata console, https://host[:port]",
  ),
  token: z.string().meta({ sensitive: true }).describe(
    "A console API token (admin scope); from the providers vault",
  ),
  caCert: z.string().nullish().describe(
    "PEM of the CA the console's certificate chains to, when it isn't publicly trusted",
  ),
  prefix: ResourceName.default("nox").describe(
    "Starts the console volume's name and is its nox/prefix label (the key nox used), so two installs can share a console",
  ),
  source: z.string().regex(/^src_[A-Za-z0-9]+$/).nullish().describe(
    "Console S3 source (src_…); required by create",
  ),
  class: z.string().regex(/^cls_[A-Za-z0-9]+$/).nullish().describe(
    "Catalogue class for its attachments",
  ),
  extentKib: z.number().int().refine(
    (x) => (EXTENTS as readonly number[]).includes(x),
    "one of 256, 512, 1024, 2048, 4096",
  ).default(1024)
    .describe("Extent size, fixed at create"),
  sizeGb: z.number().int().min(1).nullish().describe(
    "Size in GiB; required by create (unless adopting a clone)",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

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
  /** Tests: the console's HTTP. */
  _fetch?: Fetch;
  /** Tests: how long to wait between polls (ms). */
  _pollMs?: number;
  /** Tests: how long a failed release may stay failed before the delete gives up (s). */
  _releaseRetrySeconds?: number;
  /** Tests: how long a delete waits for its purge before leaving it to sync (s). */
  _purgeWaitSeconds?: number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `f` until it returns a value, or fail after `seconds`. */
async function until<T>(
  ctx: Ctx,
  seconds: number,
  what: string,
  f: () => Promise<T | null>,
): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const v = await f();
    if (v !== null) return v;
    if (Date.now() > deadline) {
      throw new Error(`${what}: still waiting after ${seconds} s`);
    }
    await sleep(ctx._pollMs ?? 2000);
  }
}

const BAD_PHASES = new Set(["failed", "crash_loop", "poisoned", "unverified"]);
const why = (a: NodeAttachment) =>
  [
    ...(a.status.conditions ?? []).filter((c) => c.status !== "True").map((
      c,
    ) =>
      `${c.type}${c.reason ? ` (${c.reason})` : ""}${
        c.message ? `: ${c.message}` : ""
      }`
    ),
    ...(a.status.refusals ?? []).map((r) =>
      `refused: ${r.code}${r.guardrail ? ` (${r.guardrail})` : ""}${
        r.detail ? `: ${r.detail}` : ""
      }`
    ),
  ].join("; ") || a.status.reason || a.status.phase;

/** Wait for the attachment's device to run; its block device path. */
async function deviceOf(
  ctx: Ctx,
  c: StrataConsole,
  instance: string,
  ref: string,
): Promise<string> {
  return await until(ctx, 180, `the device for ${ref}`, async () => {
    const a = await c.attachment(instance, ref);
    if (!a) return null;
    if (BAD_PHASES.has(a.status.phase)) {
      throw new Error(`${ref} is ${a.status.phase}: ${why(a)}`);
    }
    return a.status.phase === "running" && a.status.device?.path
      ? a.status.device.path
      : null;
  });
}

/**
 * Release the volume from its node (drain its journal to S3, publish it
 * INACTIVE), delete the attachment, and purge the volume's data. Refused while
 * a VM still holds the device open.
 */
async function releaseAndPurge(
  ctx: Ctx,
  c: StrataConsole,
  v: StrataVolume,
  waitSeconds = 60,
): Promise<{ instance: string; op: string } | null> {
  const ins = v.instance!;
  const ref = `name:${v.name}`;
  let a = await c.attachment(ins, ref);
  if (a) {
    if (a.status.device?.in_use) {
      throw new Error(
        `${v.name}'s device ${
          a.status.device.path ?? ""
        } is still open on its host (a VM uses it); detach it first`,
      );
    }
    if (a.status.phase !== "released") {
      if (a.spec.state !== "released") {
        a = await c.setAttachmentState(ins, a, "released", {
          release_scrub: "skip",
        });
      }
      ctx.logger.info("Releasing {name} (draining its journal)", {
        name: v.name,
      });
      // A failed release (its device was still held, say) is retried by the node on its next
      // passes: give it a while before giving up.
      let failedSince = 0;
      a = await until(ctx, 1800, `releasing ${v.name}`, async () => {
        const x = await c.attachment(ins, ref);
        if (!x) return null;
        if (x.status.phase !== "failed") failedSince = 0;
        else if (!failedSince) {
          failedSince = Date.now();
          ctx.logger.warning(
            "Releasing {name} failed ({why}); waiting for the node to retry",
            { name: v.name, why: why(x) },
          );
        } else if (
          Date.now() - failedSince > (ctx._releaseRetrySeconds ?? 180) * 1000
        ) {
          throw new Error(`releasing ${v.name} failed: ${why(x)}`);
        }
        return x.status.phase === "released" ? x : null;
      });
    }
    await c.node(ins, "DELETE", `attachments/${a.metadata.id}`, undefined, {
      "If-Match": `"${a.metadata.generation}"`,
      "X-Strata-Console-Confirm": a.metadata.id,
    });
  }
  if (v.node_volume && v.volume_id) {
    // Its snapshots go with it (their records take an hour to go: Strata's commit window).
    const r = await c.raw(
      "POST",
      `/api/v1/instances/${
        encodeURIComponent(ins)
      }/proxy/volumes/${v.node_volume}/purge`,
      { confirm_volume_id: v.volume_id, include_snapshots: true },
      { "X-Strata-Console-Confirm": v.node_volume },
    );
    if (r.status >= 300) {
      throw new StrataError(
        r.status,
        String(r.body.code ?? "error"),
        String(r.body.detail ?? ""),
      );
    }
    const op = String(
      (r.body as { id?: string }).id ??
        r.headers.get("location")?.split("/").pop() ?? "",
    );
    if (!op) {
      throw new Error(
        `the purge of ${v.name} was accepted without an operation id`,
      );
    }
    ctx.logger.info("Purging {name}'s data ({op})", { name: v.name, op });
    const done = await purgeDone(
      c,
      ins,
      op,
      v.name,
      waitSeconds,
      ctx._pollMs ?? 2000,
    );
    return done ? null : { instance: ins, op };
  }
  return null;
}

/** Whether a purge operation has succeeded, waiting up to `seconds`; throws if it failed. */
async function purgeDone(
  c: StrataConsole,
  ins: string,
  op: string,
  name: string,
  seconds: number,
  pollMs: number,
): Promise<boolean> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const o = await c.node<NodeOperation>(ins, "GET", `operations/${op}`);
    if (o.state === "failed" || o.state === "partial") {
      throw new Error(
        `purging ${name} ${o.state}: ${o.reason ?? o.error?.detail ?? ""}`,
      );
    }
    if (o.state === "succeeded") return true;
    if (Date.now() >= deadline) return false;
    await sleep(pollMs);
  }
}

/** What Strata volumes can do, by the volume contract's capabilities (`_lib/volumeprovider.ts`). */
export const STRATA_CAPABILITIES: ProviderCapabilities = {
  moveBetweenHosts: true,
  snapshots: true,
  clone: true,
  liveGrow: true,
};

function client(ctx: Ctx): StrataConsole {
  const g = ctx.globalArgs;
  return new StrataConsole(g.url, g.token, {
    caCert: g.caCert ?? undefined,
    fetch: ctx._fetch,
  });
}

/** The console volume this behavior manages: by its recorded id, else by its labels. */
async function find(
  ctx: Ctx,
  c: StrataConsole,
  prev: DurableVolume | null,
): Promise<StrataVolume | null> {
  if (prev?.providerId) {
    try {
      return (await c.get(prev.providerId)).volume;
    } catch (err) {
      if (!(err instanceof StrataError && err.status === 404)) throw err;
    }
  }
  const g = ctx.globalArgs;
  const hits = await c.findByLabels(noxLabels(g.prefix, g.volume));
  if (hits.length > 1) {
    throw new Error(
      `${hits.length} Strata volumes are labelled nox/volume=${g.volume} (${
        hits.map((h) => h.id).join(", ")
      }); remove the extras`,
    );
  }
  return hits[0] ?? null;
}

/** Placement state → the contract's state, while no VM uses it (phase 3 adds attaching). */
function stateOf(
  v: StrataVolume,
  prev: DurableVolume | null,
): DurableVolume["state"] {
  const p = v.placement?.state ?? (v.instance ? "placed" : "unplaced");
  if (p === "unknown" || p === "gone" || p === "stopped") {
    return prev?.state === "deleting" ? "deleting" : "error";
  }
  return prev?.state === "deleting"
    ? "deleting"
    : prev?.vm
    ? "attached"
    : "available";
}

function record(
  ctx: Ctx,
  v: StrataVolume,
  prev: DurableVolume | null,
  over: Partial<DurableVolume> = {},
): DurableVolume {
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
      snapshots: prev?.details.snapshots ?? [],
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

const write = async (ctx: Ctx, v: DurableVolume) => ({
  dataHandles: [
    await ctx.writeResource(
      "volume",
      "volume",
      v as unknown as Record<string, unknown>,
    ),
  ],
});

const ResizeArgs = z.object({
  sizeGb: z.number().int().min(1).describe(
    "New size in GiB; never smaller than now",
  ),
});
const AttachArgs = z.object({
  host: ResourceName.describe(
    "The host (worker) to make its block device on",
  ),
  instance: z.string().regex(/^ins_[A-Za-z0-9]+$/).describe(
    "That host's Strata instance (ins_…)",
  ),
  vm: ResourceName.nullish().describe(
    "A live migration: the VM it's attached to, moving with it to `host`",
  ),
});
const BindArgs = z.object({ vm: ResourceName.describe("The VM now using it") });
const RenameVmArgs = z.object({
  from: ResourceName.describe("The VM's old name"),
  to: ResourceName.describe("Its new name"),
});
const SnapshotArgs = z.object({
  name: ResourceName.describe("The snapshot's name (unique on the volume)"),
});
const SnapshotRefArgs = z.object({
  snapshot: z.string().regex(/^[0-9a-f]{32}$/).describe(
    "The snapshot's id (32 hex digits)",
  ),
});
const CloneArgs = z.object({
  snapshot: z.string().regex(/^[0-9a-f]{32}$/).describe("The snapshot's id"),
  name: ResourceName.describe("The new volume's name"),
  requireNew: z.boolean().default(false).describe(
    "Refuse, with nothing changed, when the console already has a volume of that name or with its labels (default: a labelled one is kept, and nothing is cloned)",
  ),
});
const CreateArgs = z.object({
  requireNew: z.boolean().default(false).describe(
    "Refuse, with nothing changed, when the volume has a record, or the console already has a volume of its name or with its labels (default: a labelled one is adopted)",
  ),
  providerId: z.string().regex(/^cvl_[A-Za-z0-9]+$/).nullish().describe(
    "Record this console volume (cvl_…, one clone made and labelled for this name) instead of making one; fails when another one has its labels",
  ),
});

/** What a clone made (or, without requireNew, found), for the new volume's create. */
const CloneSchema = z.object({
  name: z.string().describe("The new volume's name"),
  providerId: z.string().describe("Its console volume (cvl_…)"),
  snapshot: z.string().describe("The snapshot asked for"),
  at: z.string(),
});

const describeVolume = (v: StrataVolume) => `Strata volume ${v.name} (${v.id})`;

/**
 * Refuse a volume that must be new when the console has one under its name:
 * any with its labels, or one with exactly the name it would get (a clone
 * whose labelling failed has no labels). `mine` is the one this run made.
 */
async function requireNoVolume(
  c: StrataConsole,
  prefix: string,
  volume: string,
  mine: string | null = null,
): Promise<void> {
  const found = new Map<string, StrataVolume>();
  for (const v of await c.findByLabels(noxLabels(prefix, volume))) {
    found.set(v.id, v);
  }
  const named = await c.findByName(strataName(prefix, volume));
  if (named) found.set(named.id, named);
  if (mine) found.delete(mine);
  if (found.size) {
    throw new Error(
      alreadyThere(volume, [...found.values()].map(describeVolume)),
    );
  }
}

const alreadyThere = (volume: string, what: string[]) =>
  `volume ${volume} already exists: ${
    what.join(", ")
  }. This create asked for a new one (requireNew). Nothing that exists was changed`;

/** Snapshots as the volume's data keeps them. */
function snapList(
  s: StrataSnapshot[],
): { id: string; name: string; state: string; createdAt: string }[] {
  return s.map((x) => ({
    id: x.id,
    name: x.name,
    state: x.state,
    createdAt: new Date(x.created_unix_ms).toISOString(),
  }));
}

/** Strata volume behavior definition. */
export const behavior = {
  type: "@ehazlett/volume/strata",
  version: "2026.12.23.1",
  upgrades: [
    {
      toVersion: "2026.11.08.1",
      description: "First version",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.2",
      description:
        "attach, bind and unbind methods; delete releases and purges a placed volume; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.08.3",
      description:
        "attach moves a volume placed on another host; snapshot, deleteSnapshot and clone; delete hands a long purge to sync; sizeGb may be null",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.09.1",
      description:
        "attach takes vm: a live migration moves an attached volume with its VM; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.09.2",
      description:
        "delete waits up to 3 minutes for the node to retry a failed release, and reports its reason; arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.09.3",
      description:
        "stop method: a stopped VM's volume device is stopped on its host (attach starts it again); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.10.2",
      description:
        "rename: the VM it's attached to has a new name (record only); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/nox/volume/strata; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.23.1",
      description:
        "create and clone take requireNew (default false): refuse a volume that already exists; create takes providerId (record that console volume only); clone records what it made (clone). Existing definitions and data are unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    volume: {
      description:
        "The volume (the contract's shape): its Strata console volume, size, state, host, device and VM",
      schema: DurableVolumeSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    clone: {
      description:
        "The last volume cloned from this one's snapshots, by its console id (volume-clone hands it to the new volume's create)",
      schema: CloneSchema,
      lifetime: "7d",
      garbageCollection: 5,
    },
  },
  methods: {
    adopt: adoptMethod,
    create: {
      description:
        "Create the console volume at sizeGb (no node is involved until its first attach). Adopts one already labelled for this volume (with requireNew: refused).",
      arguments: CreateArgs,
      execute: async (args: z.input<typeof CreateArgs>, ctx: Ctx) => {
        const g = ctx.globalArgs;
        const c = client(ctx);
        const mine = args.providerId ?? null;
        if (args.requireNew) {
          if (await ctx.readResource("volume")) {
            throw new Error(alreadyThere(g.volume, ["its record"]));
          }
          await requireNoVolume(c, g.prefix, g.volume, mine);
        }
        const prev = await prevOf(ctx);
        let v = await find(ctx, c, prev);
        if (mine && v?.id !== mine) {
          throw new Error(
            v
              ? `volume ${g.volume} is ${
                describeVolume(v)
              }, not ${mine}. Nothing was recorded`
              : `the Strata console has no volume ${mine} labelled for ${g.volume}. Nothing was recorded`,
          );
        }
        // One already labelled for it (a rerun, or a clone made for it) is adopted as it is.
        if (!v) {
          if (g.sizeGb == null) {
            throw new Error("sizeGb is required to create a volume");
          }
          if (!g.source) {
            throw new Error("source is required to create a volume");
          }
          const maxGb = Math.floor((g.extentKib * 1024 * MAX_EXTENTS) / GIB);
          if (g.sizeGb > maxGb) {
            throw new Error(
              `${g.sizeGb} GiB is more than ${g.extentKib} KiB extents allow (${maxGb} GiB)`,
            );
          }
        }
        if (v) {
          if (g.sizeGb != null && v.spec.size_bytes !== g.sizeGb * GIB) {
            ctx.logger.warning(
              "{name} exists at {have} bytes (wanted {want}); use resize to grow",
              { name: v.name, have: v.spec.size_bytes, want: g.sizeGb * GIB },
            );
          }
        } else {
          v = await c.create({
            name: strataName(g.prefix, g.volume),
            source: g.source!,
            labels: noxLabels(g.prefix, g.volume),
            sizeBytes: g.sizeGb! * GIB,
            extentKib: g.extentKib,
          });
          ctx.logger.info("Created Strata volume {name} ({id}, {size} GiB)", {
            name: v.name,
            id: v.id,
            size: g.sizeGb,
          });
        }
        return await write(ctx, record(ctx, v, prev));
      },
    },
    resize: {
      description:
        "Grow the volume (never shrinks). An attached volume grows live where its node's kernel can; the filesystem is the guest's to grow.",
      arguments: ResizeArgs,
      execute: async (args: z.infer<typeof ResizeArgs>, ctx: Ctx) => {
        const g = ctx.globalArgs;
        const c = client(ctx);
        const prev = await prevOf(ctx);
        let v = await find(ctx, c, prev);
        if (!v) throw new Error(`volume ${g.volume} has no Strata volume`);
        const want = args.sizeGb * GIB;
        if (want < v.spec.size_bytes) {
          throw new Error(
            `volumes never shrink: ${g.volume} is ${
              v.spec.size_bytes / GIB
            } GiB`,
          );
        }
        const maxGb = Math.floor(
          ((v.spec.extent_kib ?? g.extentKib) * 1024 * MAX_EXTENTS) / GIB,
        );
        if (args.sizeGb > maxGb) {
          throw new Error(
            `${args.sizeGb} GiB is more than its extents allow (${maxGb} GiB)`,
          );
        }
        if (want > v.spec.size_bytes) {
          v = await c.grow(v, want);
          ctx.logger.info("Grew {name} to {size} GiB", {
            name: v.name,
            size: args.sizeGb,
          });
        }
        return await write(ctx, record(ctx, (await c.get(v.id)).volume, prev));
      },
    },
    attach: {
      description:
        "Make the volume a block device on a host (placing it there on its first attach) and record the device. No VM is involved (cloud-hypervisor attachVolume, then bind).",
      arguments: AttachArgs,
      execute: async (args: z.infer<typeof AttachArgs>, ctx: Ctx) => {
        const g = ctx.globalArgs;
        const c = client(ctx);
        const prev = await prevOf(ctx);
        if (prev?.vm && prev.vm !== args.vm) {
          throw new Error(
            `${g.volume} is attached to ${prev.vm}; detach it first`,
          );
        }
        // Moving with its VM keeps it attached to it.
        const keep = prev?.vm && prev.vm === args.vm
          ? { vm: prev.vm, state: "attached" as const }
          : { state: "available" as const };
        let v = await find(ctx, c, prev);
        if (!v) throw new Error(`volume ${g.volume} has no Strata volume`);
        const ref = `name:${v.name}`;
        if (v.instance && v.instance !== args.instance) {
          // On another host: move it (drain its journal there, hand it over, start it here). Its device there must be closed.
          ctx.logger.info("Moving {name} from {from} to {to}", {
            name: v.name,
            from: prev?.host ?? v.instance,
            to: args.host,
          });
          const r = await c.move(v, {
            instance: args.instance,
            name: v.name,
            class: g.class,
          });
          if (!r.ok) {
            throw new Error(
              `moving ${v.name} to ${args.host} failed at ${
                r.steps.find((s) => s.state === "failed")?.key ?? "?"
              }: ${r.code ?? ""} ${r.detail ?? ""}`.trim(),
            );
          }
          const device = r.device ?? await deviceOf(ctx, c, args.instance, ref);
          v = (await c.get(v.id)).volume;
          ctx.logger.info("{name} is {device} on {host}", {
            name: v.name,
            device,
            host: args.host,
          });
          return await write(
            ctx,
            record(ctx, v, prev, { host: args.host, device, ...keep }),
          );
        }
        const existing = v.instance
          ? await c.attachment(v.instance, ref)
          : null;
        if (existing) {
          if (existing.status.phase === "released") {
            throw new Error(
              `${v.name} was released on this host and can't be reattached here`,
            );
          }
          if (existing.spec.state !== "running") {
            await c.setAttachmentState(args.instance, existing, "running");
          }
        } else {
          const r = await c.attach(v, {
            instance: args.instance,
            name: v.name,
            class: g.class,
          });
          if (!r.ok) {
            throw new Error(
              `attaching ${v.name} failed at ${
                r.steps.find((s) => s.state === "failed")?.key ?? "?"
              }: ${r.code ?? ""} ${r.detail ?? ""}`.trim(),
            );
          }
        }
        const device = await deviceOf(ctx, c, args.instance, ref);
        v = (await c.get(v.id)).volume;
        ctx.logger.info("{name} is {device} on {host}", {
          name: v.name,
          device,
          host: args.host,
        });
        return await write(
          ctx,
          record(ctx, v, prev, { host: args.host, device, ...keep }),
        );
      },
    },
    bind: {
      description:
        "Record the VM now using the volume (after cloud-hypervisor attachVolume)",
      arguments: BindArgs,
      execute: async (args: z.infer<typeof BindArgs>, ctx: Ctx) => {
        const prev = await prevOf(ctx);
        if (!prev?.device) {
          throw new Error(
            `${ctx.globalArgs.volume} isn't a device on any host; attach it first`,
          );
        }
        return await write(ctx, {
          ...prev,
          vm: args.vm,
          state: "attached",
          lastError: null,
          syncedAt: new Date().toISOString(),
        });
      },
    },
    renameVm: {
      description:
        "Record that the VM the volume is attached to was renamed (nothing changes on its host). Done already: a no-op.",
      arguments: RenameVmArgs,
      execute: async (args: z.infer<typeof RenameVmArgs>, ctx: Ctx) => {
        const prev = await prevOf(ctx);
        if (prev?.vm === args.to) return { dataHandles: [] };
        if (!prev || prev.vm !== args.from) {
          throw new Error(
            `${ctx.globalArgs.volume} isn't attached to ${args.from}`,
          );
        }
        ctx.logger.info("{name}: attached to {to} (was {from})", {
          name: ctx.globalArgs.volume,
          from: args.from,
          to: args.to,
        });
        return await write(ctx, {
          ...prev,
          vm: args.to,
          syncedAt: new Date().toISOString(),
        });
      },
    },
    unbind: {
      description:
        "Record that no VM uses the volume (after cloud-hypervisor detachVolume). Its device stays on its host, so a reattach there is quick.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const prev = await prevOf(ctx);
        if (!prev) return { dataHandles: [] };
        return await write(ctx, {
          ...prev,
          vm: null,
          state: "available",
          syncedAt: new Date().toISOString(),
        });
      },
    },
    stop: {
      description:
        "Stop the volume's device on its host while its VM is stopped (after cloud-hypervisor unmapVolumes); it stays placed there and attached to the VM. attach starts it again.",
      arguments: z.object({
        waitSeconds: z.number().int().min(0).default(300),
      }),
      execute: async (args: { waitSeconds: number }, ctx: Ctx) => {
        const c = client(ctx);
        const prev = await prevOf(ctx);
        const v = await find(ctx, c, prev);
        if (!v) {
          throw new Error(
            `volume ${ctx.globalArgs.volume} has no Strata volume`,
          );
        }
        const ref = `name:${v.name}`;
        const a = v.instance ? await c.attachment(v.instance, ref) : null;
        if (!a || a.status.phase === "released") {
          return await write(ctx, record(ctx, v, prev, { device: null }));
        }
        if (a.spec.state !== "stopped") {
          await c.setAttachmentState(v.instance!, a, "stopped");
        }
        await until(ctx, args.waitSeconds, `stopping ${v.name}`, async () => {
          const x = await c.attachment(v.instance!, ref);
          if (
            !x || x.status.phase === "stopped" || x.status.phase === "released"
          ) return true;
          if (BAD_PHASES.has(x.status.phase)) {
            throw new Error(`stopping ${v.name}: ${x.status.phase}: ${why(x)}`);
          }
          return null;
        });
        ctx.logger.info("Stopped {name}'s device on {host}", {
          name: v.name,
          host: prev?.host ?? v.instance,
        });
        return await write(ctx, record(ctx, v, prev, { device: null }));
      },
    },
    sync: {
      description:
        "Refresh from the console (placement, size); records the volume as gone if the console no longer has it",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const c = client(ctx);
        const prev = await prevOf(ctx);
        const v = await find(ctx, c, prev);
        const purge = prev?.state === "deleting"
          ? (prev.details.purge as { instance: string; op: string } | undefined)
          : undefined;
        if (purge) {
          // A delete waiting on its purge: finish it once the purge is done.
          if (
            !(await purgeDone(
              c,
              purge.instance,
              purge.op,
              ctx.globalArgs.volume,
              0,
              0,
            ))
          ) return { dataHandles: [] };
          if (v) await c.remove((await c.get(v.id)).volume);
          ctx.logger.info("{name}'s purge finished; deleted it", {
            name: ctx.globalArgs.volume,
          });
          await ctx.deleteResource("volume");
          return { dataHandles: [] };
        }
        if (!v) {
          if (!prev) return { dataHandles: [] };
          return await write(ctx, {
            ...prev,
            state: "error",
            lastError: "the Strata console has no volume for it",
            syncedAt: new Date().toISOString(),
          });
        }
        return await write(
          ctx,
          record(ctx, v, prev, {
            details: {
              ...record(ctx, v, prev).details,
              snapshots: v.instance ? snapList(await c.snapshots(v)) : [],
            },
          }),
        );
      },
    },
    snapshot: {
      description:
        "Take a crash-consistent snapshot (copies no data; the volume must have been attached once). Freezing the guest's filesystem first is up to you.",
      arguments: SnapshotArgs,
      execute: async (args: z.infer<typeof SnapshotArgs>, ctx: Ctx) => {
        const c = client(ctx);
        const prev = await prevOf(ctx);
        const v = await find(ctx, c, prev);
        if (!v) {
          throw new Error(
            `volume ${ctx.globalArgs.volume} has no Strata volume`,
          );
        }
        if (!v.instance) {
          throw new Error(
            `${ctx.globalArgs.volume} has never been attached; a snapshot needs a volume that has`,
          );
        }
        const s = await c.snapshot(v, args.name);
        ctx.logger.info("Snapshot {snap} ({id}) of {name}", {
          snap: s.name,
          id: s.id,
          name: v.name,
        });
        return await write(
          ctx,
          record(ctx, v, prev, {
            details: {
              ...record(ctx, v, prev).details,
              snapshots: snapList(await c.snapshots(v)),
            },
          }),
        );
      },
    },
    deleteSnapshot: {
      description:
        "Delete a snapshot (final; its record goes an hour later). Clones made from it are unaffected.",
      arguments: SnapshotRefArgs,
      execute: async (args: z.infer<typeof SnapshotRefArgs>, ctx: Ctx) => {
        const c = client(ctx);
        const prev = await prevOf(ctx);
        const v = await find(ctx, c, prev);
        if (!v) {
          throw new Error(
            `volume ${ctx.globalArgs.volume} has no Strata volume`,
          );
        }
        await c.deleteSnapshot(v, args.snapshot);
        return await write(
          ctx,
          record(ctx, v, prev, {
            details: {
              ...record(ctx, v, prev).details,
              snapshots: snapList(await c.snapshots(v)),
            },
          }),
        );
      },
    },
    clone: {
      description:
        "Make a new volume from one of this one's snapshots: a console volume labelled for `name` (its own behavior's create adopts it), recorded with its console id. One already labelled for it is kept (with requireNew: refused). No data is copied; the clone doesn't depend on the snapshot afterwards.",
      arguments: CloneArgs,
      execute: async (args: z.input<typeof CloneArgs>, ctx: Ctx) => {
        const g = ctx.globalArgs;
        const c = client(ctx);
        const prev = await prevOf(ctx);
        const v = await find(ctx, c, prev);
        if (!v) throw new Error(`volume ${g.volume} has no Strata volume`);
        const labels = noxLabels(g.prefix, args.name);
        if (args.requireNew) await requireNoVolume(c, g.prefix, args.name);
        const have = args.requireNew ? [] : await c.findByLabels(labels);
        let id: string;
        if (have.length) {
          id = have[0].id;
          ctx.logger.info("{name} already has a Strata volume ({id})", {
            name: args.name,
            id: have[0].id,
          });
        } else {
          const n = await c.clone(
            v,
            args.snapshot,
            strataName(g.prefix, args.name),
            labels,
          );
          id = n.id;
          if (args.requireNew) {
            // This holds its source's lock, not the new name's: another run may have made one meanwhile.
            const others = (await c.findByLabels(labels)).filter((x) =>
              x.id !== n.id
            );
            if (others.length) {
              throw new Error(
                `volume ${args.name} was made by another run while this one cloned it: ${
                  [n, ...others].map(describeVolume).join(" and ")
                } both have its labels. Neither was deleted or recorded by this run, which made ${n.id}; remove the extra one`,
              );
            }
          }
          ctx.logger.info("Cloned {snap} of {from} into {to} ({id})", {
            snap: args.snapshot,
            from: v.name,
            to: n.name,
            id: n.id,
          });
        }
        return {
          dataHandles: [
            await ctx.writeResource("clone", "clone", {
              name: args.name,
              providerId: id,
              snapshot: args.snapshot,
              at: new Date().toISOString(),
            }),
          ],
        };
      },
    },
    delete: {
      description:
        "Delete the volume and its data: a placed one is released from its host (journal drained), its attachment deleted and its data purged first. Refused while a VM uses it.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        const c = client(ctx);
        const prev = await prevOf(ctx);
        if (prev?.vm) {
          throw new Error(
            `${ctx.globalArgs.volume} is attached to ${prev.vm}; detach it first`,
          );
        }
        const v = await find(ctx, c, prev);
        if (v) {
          if (v.instance) {
            await write(ctx, { ...record(ctx, v, prev), state: "deleting" });
            const op = await releaseAndPurge(
              ctx,
              c,
              v,
              ctx._purgeWaitSeconds ?? 60,
            );
            if (op) {
              // A purge with snapshots takes an hour or more: sync finishes the delete once it's done.
              ctx.logger.info(
                "{name}'s purge ({op}) is still running; the volume is deleted once it finishes (sync)",
                { name: v.name, op: op.op },
              );
              return await write(ctx, {
                ...record(ctx, v, prev),
                state: "deleting",
                details: { ...record(ctx, v, prev).details, purge: op },
              });
            }
          }
          await c.remove((await c.get(v.id)).volume);
          ctx.logger.info("Deleted Strata volume {name} ({id})", {
            name: v.name,
            id: v.id,
          });
        }
        await ctx.deleteResource("volume");
        return { dataHandles: [] };
      },
    },
  },
};
