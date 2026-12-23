/**
 * `@ehazlett/vm/disk` — a VM disk stored as a sparse raw file on its
 * host. Created blank or cloned from an image; guest TRIM punches holes in the
 * file. A VM's root disk is one (`<vm>-root`). It replaced `@ehazlett/nox/volume`
 * (the same thing under its old name).
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod, AdoptRecord } from "../_lib/host/adopt.ts";
import { denoRunner, pathExists, type Runner } from "../_lib/host/exec.ts";
import {
  cloneSparse,
  createBlank,
  digHoles,
  gib,
  grow,
  requireUnused,
  usage,
} from "./_lib/disk.ts";
import { notNew, present } from "./_lib/requirenew.ts";
import {
  AbsPath,
  DEFAULT_DATA_DIR,
  layout,
  requireHypervisorHost,
  ResourceName,
} from "../_lib/host/paths.ts";

const GlobalArgsSchema = z.object({
  sizeGb: z.number().int().min(1).nullish().describe(
    "Virtual size in GiB (sparse); required by create",
  ),
  image: AbsPath.nullish().describe(
    'Base image path to clone, usually ${{ data.latest("<image>", "image").attributes.path }}. Omit for a blank disk.',
  ),
  serial: z.string().regex(/^[A-Za-z0-9_-]{1,20}$/).nullish().describe(
    "virtio serial (guest sees /dev/disk/by-id/virtio-<serial>); defaults to the volume name truncated to 20 chars",
  ),
  dataDir: AbsPath.default(DEFAULT_DATA_DIR),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const VolumeSchema = z.object({
  name: z.string(),
  path: z.string(),
  serial: z.string(),
  sizeBytes: z.number(),
  allocatedBytes: z.number(),
  sourceImage: z.string().nullable(),
  present: z.boolean(),
  createdAt: z.string(),
  syncedAt: z.string(),
});
type VolumeData = z.infer<typeof VolumeSchema>;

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
  _runner?: Runner;
};

const CreateArgs = z.object({
  requireNew: z.boolean().default(false).describe(
    "Refuse, with nothing changed, when the disk file already exists (default: it is kept and adopted)",
  ),
});

const ResizeArgs = z.object({
  sizeGb: z.number().int().min(1).describe(
    "New size in GiB; must be >= current size",
  ),
});

function volumeName(ctx: Ctx): string {
  return ResourceName.parse(ctx.definition.name);
}

async function snapshot(
  ctx: Ctx,
  path: string,
  prev: VolumeData | null,
): Promise<VolumeData> {
  const present = await pathExists(path);
  const u = present ? await usage(path) : { sizeBytes: 0, allocatedBytes: 0 };
  const now = new Date().toISOString();
  const name = volumeName(ctx);
  return {
    name,
    path,
    serial: ctx.globalArgs.serial ?? name.slice(0, 20),
    ...u,
    sourceImage: prev?.sourceImage ?? ctx.globalArgs.image ?? null,
    present,
    createdAt: prev?.createdAt ?? now,
    syncedAt: now,
  };
}

/** Local volume behavior definition. */
export const behavior = {
  type: "@ehazlett/vm/disk",
  version: "2026.12.23.1",
  // One entry per version bump; the last must equal `version`.
  upgrades: [
    {
      toVersion: "2026.11.09.1",
      description:
        "First version: @ehazlett/nox/volume under its new name, its arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.10.2",
      description:
        "forget: drop the record of a volume whose file moved away (a VM rename); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/nox/volume/local; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.1",
      description:
        "dataDir defaults to /var/lib/vm (/var/lib/nox on a host install hasn't moved yet; an explicit /var/lib/nox reaches the moved dir through its symlink); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.13.1",
      description:
        "List adopt in the registry with its arguments. Existing definitions are unchanged.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.23.1",
      description:
        "create takes requireNew (default false): refuse a disk file that already exists. Existing definitions are unchanged.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    volume: {
      description: "Disk file location, serial and virtual/allocated size",
      schema: VolumeSchema,
      lifetime: "infinite",
      garbageCollection: 20,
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
    create: {
      description:
        "Create the disk (clone image or blank) at sizeGb. No-op if it already exists (with requireNew: refused).",
      arguments: CreateArgs,
      execute: async (args: z.input<typeof CreateArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const g = ctx.globalArgs;
        const L = layout(g.dataDir);
        const path = L.volumePath(volumeName(ctx));
        if (args.requireNew) {
          const why = notNew(
            `disk ${volumeName(ctx)}`,
            (await present(path)) ? [`its file ${path}`] : [],
          );
          if (why) throw new Error(why);
        }
        // A record whose file is gone says nothing about a new disk.
        const prev = args.requireNew
          ? null
          : (await ctx.readResource("volume")) as VolumeData | null;
        if (g.sizeGb == null) {
          throw new Error("sizeGb is required to create a volume");
        }
        const want = gib(g.sizeGb);

        if (await pathExists(path)) {
          const { sizeBytes } = await usage(path);
          if (sizeBytes !== want) {
            ctx.logger.warning(
              "Volume {path} exists with size {have} (wanted {want}); use `resize` to grow",
              {
                path,
                have: sizeBytes,
                want,
              },
            );
          }
        } else {
          await Deno.mkdir(L.volumes, { recursive: true });
          if (g.image) {
            if (!(await pathExists(g.image))) {
              throw new Error(`base image ${g.image} not found; pull it first`);
            }
            const base = await usage(g.image);
            if (want < base.sizeBytes) {
              throw new Error(
                `sizeGb ${g.sizeGb} is smaller than image ${g.image} (${base.sizeBytes} bytes)`,
              );
            }
            await cloneSparse(runner, g.image, path);
            await grow(path, want);
          } else {
            await createBlank(path, want);
          }
          ctx.logger.info("Created volume {path} ({size} GiB)", {
            path,
            size: g.sizeGb,
          });
        }
        return {
          dataHandles: [
            await ctx.writeResource(
              "volume",
              "volume",
              await snapshot(ctx, path, prev),
            ),
          ],
        };
      },
    },
    resize: {
      description:
        "Grow the disk file (never shrinks). A running VM sees the new size after restart; the guest grows its root fs via cloud-init growpart.",
      arguments: ResizeArgs,
      execute: async (args: z.infer<typeof ResizeArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const path = layout(ctx.globalArgs.dataDir).volumePath(volumeName(ctx));
        if (!(await pathExists(path))) {
          throw new Error(`volume ${path} does not exist`);
        }
        const changed = await grow(path, gib(args.sizeGb));
        ctx.logger.info(
          changed ? "Grew {path} to {size} GiB" : "{path} already {size} GiB",
          {
            path,
            size: args.sizeGb,
          },
        );
        const prev = (await ctx.readResource("volume")) as VolumeData | null;
        return {
          dataHandles: [
            await ctx.writeResource(
              "volume",
              "volume",
              await snapshot(ctx, path, prev),
            ),
          ],
        };
      },
    },
    compact: {
      description:
        "Punch holes for zero-filled blocks (fallocate --dig-holes). Requires the VM to be stopped.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const path = layout(ctx.globalArgs.dataDir).volumePath(volumeName(ctx));
        await requireUnused(ctx._runner ?? denoRunner, path, "volume");
        const before = await usage(path);
        await digHoles(ctx._runner ?? denoRunner, path);
        const after = await usage(path);
        ctx.logger.info(
          "Compacted {path}: {before} -> {after} bytes allocated",
          {
            path,
            before: before.allocatedBytes,
            after: after.allocatedBytes,
          },
        );
        const prev = (await ctx.readResource("volume")) as VolumeData | null;
        return {
          dataHandles: [
            await ctx.writeResource(
              "volume",
              "volume",
              await snapshot(ctx, path, prev),
            ),
          ],
        };
      },
    },
    sync: {
      description: "Refresh presence and size",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const path = layout(ctx.globalArgs.dataDir).volumePath(volumeName(ctx));
        const prev = (await ctx.readResource("volume")) as VolumeData | null;
        return {
          dataHandles: [
            await ctx.writeResource(
              "volume",
              "volume",
              await snapshot(ctx, path, prev),
            ),
          ],
        };
      },
    },
    forget: {
      description:
        "Drop this volume's record, keeping files alone (after a VM rename moved its root disk to the new name's volume). Refused while its file is still here.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const path = layout(ctx.globalArgs.dataDir).volumePath(volumeName(ctx));
        if (await pathExists(path)) {
          throw new Error(
            `${path} is still here; not forgetting it (delete removes the file)`,
          );
        }
        await ctx.deleteResource("volume");
        ctx.logger.info("Forgot volume {name}", { name: volumeName(ctx) });
        return { dataHandles: [] };
      },
    },
    delete: {
      description:
        "Delete the disk file. Refuses while any process (a running VM) has it open.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const path = layout(ctx.globalArgs.dataDir).volumePath(volumeName(ctx));
        if (await pathExists(path)) {
          await requireUnused(ctx._runner ?? denoRunner, path, "volume");
          await Deno.remove(path);
          ctx.logger.info("Deleted volume {path}", { path });
        }
        await ctx.deleteResource("volume");
        return { dataHandles: [] };
      },
    },
  },
};
