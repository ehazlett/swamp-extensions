/**
 * `@ehazlett/vm/image` — a base disk image on a host, stored as a
 * sparse raw file that volumes are cloned from.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod } from "./_lib/adopt.ts";
import { denoRunner, durableRename, pathExists, type Runner } from "./_lib/exec.ts";
import { cloneSparse, qemuImgInfo, requireUnused, usage } from "./_lib/disk.ts";
import { AbsPath, DEFAULT_DATA_DIR, layout, requireHypervisorHost, ResourceName } from "./_lib/paths.ts";
import { hostArch } from "./_lib/artifacts.ts";

const GlobalArgsSchema = z.object({
  urls: z.object({ x86_64: z.string().url().optional(), aarch64: z.string().url().optional() }).optional().describe(
    "Source URL per architecture; pull uses the entry for the host it runs on (takes precedence over url)",
  ),
  url: z.string().url().optional().describe("Source image URL (qcow2 or raw), e.g. an Ubuntu cloud image"),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Expected SHA-256 when using url"),
  sha256s: z.object({
    x86_64: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    aarch64: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }).optional().describe("Expected SHA-256 per architecture when using urls"),
  osFamily: z.string().default("linux").describe("Free-form OS family label (ubuntu, debian, fedora, ...)"),
  dataDir: AbsPath.default(DEFAULT_DATA_DIR),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const ImageSchema = z.object({
  name: z.string(),
  path: z.string(),
  sourceUrl: z.string(),
  sourceFormat: z.string(),
  arch: z.string(),
  sha256: z.string().nullable(),
  osFamily: z.string(),
  sizeBytes: z.number(),
  allocatedBytes: z.number(),
  pulledAt: z.string(),
  syncedAt: z.string(),
  present: z.boolean(),
});
type ImageData = z.infer<typeof ImageSchema>;

type Ctx = {
  globalArgs: GlobalArgs;
  definition: { name: string };
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (spec: string, name: string, data: Record<string, unknown>) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  deleteResource: (name: string) => Promise<void>;
  _runner?: Runner;
};

const PullArgs = z.object({
  force: z.boolean().default(false).describe("Re-download even if the image is present and matches"),
});

function imageName(ctx: Ctx): string {
  return ResourceName.parse(ctx.definition.name);
}

/** Image behavior definition. */
export const behavior = {
  type: "@ehazlett/vm/image",
  version: "2026.11.12.1",
  // One entry per version bump; the last must equal `version`. Every
  // change so far only added arguments with defaults, so none migrates.
  upgrades: [
    {
      toVersion: "2026.11.04.1",
      description: "Changes up to this version only added arguments with defaults; no migration needed",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.04.2",
      description: "pull reports the image path under the current dataDir (it kept a stale one after a storage change); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description: "Renamed from @ehazlett/nox/image; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    image: {
      description: "Base image location, provenance and size",
      schema: ImageSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    adopt: adoptMethod,
    pull: {
      description: "Download, verify and convert the image to a sparse raw base file (idempotent)",
      arguments: PullArgs,
      execute: async (args: z.infer<typeof PullArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const g = ctx.globalArgs;
        const name = imageName(ctx);
        const arch = hostArch();
        const url = g.urls?.[arch] ?? g.url;
        if (!url) throw new Error(`no image URL for ${arch}: set urls.${arch} or url`);
        const expectedSha = g.urls?.[arch] ? g.sha256s?.[arch] : g.sha256;
        const L = layout(g.dataDir);
        const dest = L.imagePath(name);
        const prev = (await ctx.readResource("image")) as ImageData | null;

        if (
          !args.force && prev && (await pathExists(dest)) && prev.sourceUrl === url &&
          (expectedSha === undefined || prev.sha256 === expectedSha)
        ) {
          ctx.logger.info("Image {name} already present at {path}", { name, path: dest });
          const u = await usage(dest);
          return {
            dataHandles: [
              // path: the file found here, not the recorded one (the host's storage path may have changed).
              await ctx.writeResource("image", "image", { ...prev, ...u, path: dest, present: true, syncedAt: new Date().toISOString() }),
            ],
          };
        }

        await Deno.mkdir(L.images, { recursive: true });
        const dl = `${L.images}/.${name}.download`;
        await Deno.remove(dl).catch(() => {});
        try {
          ctx.logger.info("Downloading {url}", { url });
          await runner.run("curl", ["-fsSL", "--retry", "3", "-o", dl, url]);
          const sum = (await runner.run("sha256sum", [dl])).stdout.split(/\s+/)[0];
          if (expectedSha && sum !== expectedSha) {
            throw new Error(`sha256 mismatch for ${url}: expected ${expectedSha}, got ${sum}`);
          }
          const info = await qemuImgInfo(runner, dl);
          if (await pathExists(dest)) {
            await requireUnused(ctx._runner ?? denoRunner, dest, "image");
            await Deno.remove(dest);
          }
          if (info.format === "raw") {
            await cloneSparse(runner, dl, dest);
          } else {
            const tmp = `${dest}.partial`;
            try {
              await runner.run("qemu-img", ["convert", "-f", info.format, "-O", "raw", "-S", "4k", dl, tmp]);
              await durableRename(tmp, dest);
            } catch (e) {
              await Deno.remove(tmp).catch(() => {}); // a failed convert (a full disk) mustn't keep its space
              throw e;
            }
          }
          const u = await usage(dest);
          const now = new Date().toISOString();
          const data: ImageData = {
            name,
            path: dest,
            sourceUrl: url,
            sourceFormat: info.format,
            arch,
            sha256: sum,
            osFamily: g.osFamily,
            ...u,
            pulledAt: now,
            syncedAt: now,
            present: true,
          };
          ctx.logger.info("Image {name}: {size} bytes virtual, {alloc} allocated", {
            name,
            size: u.sizeBytes,
            alloc: u.allocatedBytes,
          });
          return { dataHandles: [await ctx.writeResource("image", "image", data)] };
        } finally {
          await Deno.remove(dl).catch(() => {});
        }
      },
    },
    sync: {
      description: "Refresh presence and size of the base file",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const prev = (await ctx.readResource("image")) as ImageData | null;
        if (!prev) throw new Error("image has not been pulled yet; run `pull`");
        const present = await pathExists(prev.path);
        const u = present ? await usage(prev.path) : { sizeBytes: 0, allocatedBytes: 0 };
        return {
          dataHandles: [
            await ctx.writeResource("image", "image", { ...prev, ...u, present, syncedAt: new Date().toISOString() }),
          ],
        };
      },
    },
    delete: {
      description: "Delete the base file. Volumes are independent copies and are not affected.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const path = layout(ctx.globalArgs.dataDir).imagePath(imageName(ctx));
        if (await pathExists(path)) {
          await requireUnused(ctx._runner ?? denoRunner, path, "image");
          await Deno.remove(path);
        }
        await ctx.deleteResource("image");
        ctx.logger.info("Deleted image {path}", { path });
        return { dataHandles: [] };
      },
    },
  },
};
