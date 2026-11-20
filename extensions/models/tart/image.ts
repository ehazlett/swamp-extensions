/**
 * `@ehazlett/tart/image` — the OCI images Tart has cached on one Mac. One
 * behavior per Mac's cache: `pull` fetches an image ahead of the VMs that
 * clone it, `delete` removes one, and `prune` frees room by removing those
 * not kept, optionally only those unused for a while.
 *
 * Tart lists a pulled image twice, by tag and by digest; both are one copy on
 * disk, so they are one image here. Deleting a cached image never touches a
 * VM cloned from it (clones are copies): a later `create` pulls it again.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { unset } from "./_lib/args.ts";
import { liveHost, type TartHost } from "./_lib/host.ts";
import {
  type CachedImage,
  names,
  primaryName,
  readImages,
} from "./_lib/oci.ts";
import { Tart } from "./_lib/tart.ts";

/** Schema identifier of an image cache record. */
export const IMAGES_SCHEMA = "ehazlett.tart.images/v1" as const;

const AbsPath = z.string().regex(/^\/[^\0]*$/, "an absolute path");

/** An OCI reference: by tag or by digest, never read as an option. */
export const ImageRef = z.string().regex(
  /^[A-Za-z0-9][A-Za-z0-9._\-/:]*(@sha256:[0-9a-f]{64})?$/,
  "an OCI reference such as ghcr.io/cirruslabs/macos-tahoe-base:latest",
);

/** One Mac's image cache. */
export const GlobalArgsSchema = z.object({
  worker: unset(z.string()).describe(
    "swamp worker name of the Mac; recorded for workflows to target",
  ),
  tartPath: AbsPath.default("/opt/homebrew/bin/tart"),
  tartHome: unset(AbsPath).describe(
    "Tart's data directory (TART_HOME); must exist",
  ),
  commandTimeoutMs: z.number().int().min(1000).max(300_000).default(30_000),
  pullTimeoutMs: z.number().int().min(60_000).max(43_200_000).default(
    10_800_000,
  ).describe("Upper bound on a pull, which may be tens of GB"),
});

/** One Mac's image cache, parsed. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** One cached image: its tags and digest are one copy on disk. */
const ImageSchema = z.object({
  repository: z.string(),
  digest: z.string().nullable().describe("sha256:…, when Tart lists it"),
  tags: z.array(z.string()),
  names: z.array(z.string()).describe("Every name Tart lists it under"),
  sizeGb: z.number().nullable(),
  accessed: z.string().nullable().describe("When Tart last used it"),
});

export { primaryName, splitRef } from "./_lib/oci.ts";

/** The cache as last read or changed. */
export const ImagesSchema = z.object({
  schema: z.literal(IMAGES_SCHEMA),
  hostname: z.string(),
  worker: z.string().nullable(),
  tartHome: z.string().nullable(),
  images: z.array(ImageSchema),
  totalGb: z.number().describe("All cached images together"),
  action: z.enum(["sync", "pull", "delete", "prune"]),
  removed: z.array(z.string()).describe(
    "Images this run deleted, or for a prune without confirm, would delete",
  ),
  dryRun: z.boolean().describe("A prune that only said what it would delete"),
  changed: z.boolean(),
  at: z.string().datetime(),
});

/** One cache record. */
export type ImagesRecord = z.infer<typeof ImagesSchema>;

type Logger = {
  info(msg: string, props?: Record<string, unknown>): void;
  warning(msg: string, props?: Record<string, unknown>): void;
};

type Context = {
  globalArgs: GlobalArgs;
  definition: { name: string };
  logger: Logger;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};

type Seam = { _host?: TartHost };

type Session = { g: GlobalArgs; host: TartHost; tart: Tart; home: string };

async function open(ctx: Context, host: TartHost): Promise<Session> {
  const g = ctx.globalArgs;
  if (host.os !== "darwin" || host.arch !== "aarch64") {
    throw new Error(
      `Tart runs on Apple silicon Macs; this worker is ${host.os}/${host.arch}`,
    );
  }
  if ((await host.kind(g.tartPath)) !== "file") {
    throw new Error(
      `tart is not installed at ${g.tartPath}; install it (brew install openai/tools/tart) or set tartPath`,
    );
  }
  if (g.tartHome !== undefined && (await host.kind(g.tartHome)) !== "dir") {
    throw new Error(
      `TART_HOME ${g.tartHome} does not exist (is its volume mounted?); create it first`,
    );
  }
  return {
    g,
    host,
    tart: new Tart(host.run, {
      path: g.tartPath,
      home: g.tartHome ?? null,
      timeoutMs: g.commandTimeoutMs,
    }),
    home: g.tartHome ?? `${host.home}/.tart`,
  };
}

async function record(
  s: Session,
  ctx: Context,
  action: ImagesRecord["action"],
  removed: string[],
  changed: boolean,
  dryRun = false,
) {
  const images = await readImages(s.host, s.tart, s.home);
  const data = ImagesSchema.parse({
    schema: IMAGES_SCHEMA,
    hostname: s.host.hostname(),
    worker: s.g.worker ?? null,
    tartHome: s.g.tartHome ?? null,
    images,
    totalGb: images.reduce((n, i) => n + (i.sizeGb ?? 0), 0),
    action,
    removed,
    dryRun,
    changed,
    at: s.host.now().toISOString(),
  });
  return { dataHandles: [await ctx.writeResource("images", "images", data)] };
}

async function pull(ctx: Context, host: TartHost, image: string) {
  const s = await open(ctx, host);
  if ((await readImages(s.host, s.tart, s.home)).some((i) => names(i, image))) {
    ctx.logger.info("{image} is already cached; nothing to do", { image });
    return await record(s, ctx, "pull", [], false);
  }
  ctx.logger.info("Pulling {image}", { image });
  await s.tart.pull(image, s.g.pullTimeoutMs);
  return await record(s, ctx, "pull", [], true);
}

/** Delete one image under every name it has. */
async function deleteImage(s: Session, img: CachedImage): Promise<void> {
  // Deleting a tag deletes the copy on disk and the digest's entry with it;
  // anything Tart still lists under one of its names goes too.
  await s.tart.delete(primaryName(img));
  for (const left of await readImages(s.host, s.tart, s.home)) {
    if (left.names.some((n) => img.names.includes(n))) {
      await s.tart.delete(primaryName(left));
    }
  }
}

const Confirm = z.boolean().default(false);

async function remove(
  ctx: Context,
  host: TartHost,
  image: string,
  confirm: boolean,
) {
  if (!confirm) {
    throw new Error(
      `delete removes ${image} from the cache; pass confirm: true to delete it`,
    );
  }
  const s = await open(ctx, host);
  const img = (await readImages(s.host, s.tart, s.home)).find((i) =>
    names(i, image)
  );
  if (!img) {
    ctx.logger.info("{image} is not cached; nothing to delete", { image });
    return await record(s, ctx, "delete", [], false);
  }
  await deleteImage(s, img);
  ctx.logger.info("Deleted {image} ({gb} GB)", {
    image: primaryName(img),
    gb: img.sizeGb,
  });
  return await record(s, ctx, "delete", [primaryName(img)], true);
}

const PruneArgs = z.object({
  keep: z.array(ImageRef).default([]).describe(
    "Images to keep, by tag or digest: those VMs will be created from again",
  ),
  olderThanDays: z.number().int().min(0).max(3650).optional().describe(
    "Only remove images Tart has not used for this many days",
  ),
  confirm: Confirm.describe(
    "Without it, prune only records what it would delete",
  ),
});
type PruneArgsT = z.infer<typeof PruneArgs> & Seam;

/** The images a prune removes. */
export function pruneCandidates(
  images: CachedImage[],
  keep: string[],
  olderThanDays: number | undefined,
  now: Date,
): CachedImage[] {
  const cutoff = olderThanDays === undefined
    ? null
    : now.getTime() - olderThanDays * 86_400_000;
  return images.filter((i) => {
    if (keep.some((k) => names(i, k))) return false;
    if (cutoff === null) return true;
    // An image Tart gives no access time for is kept: its age is unknown.
    return i.accessed !== null && Date.parse(i.accessed) < cutoff;
  });
}

async function prune(ctx: Context, host: TartHost, a: PruneArgsT) {
  const s = await open(ctx, host);
  const doomed = pruneCandidates(
    await readImages(s.host, s.tart, s.home),
    a.keep,
    a.olderThanDays,
    s.host.now(),
  );
  const list = doomed.map(primaryName);
  const gb = doomed.reduce((n, i) => n + (i.sizeGb ?? 0), 0);
  if (!a.confirm) {
    ctx.logger.info(
      "prune would delete {count} images ({gb} GB): {images}; pass confirm: true to delete them",
      { count: list.length, gb, images: list.join(", ") || "none" },
    );
    return await record(s, ctx, "prune", list, false, true);
  }
  for (const img of doomed) await deleteImage(s, img);
  ctx.logger.info("Deleted {count} images ({gb} GB)", {
    count: list.length,
    gb,
  });
  return await record(s, ctx, "prune", list, list.length > 0);
}

/** The `@ehazlett/tart/image` behavior. */
export const model = {
  type: "@ehazlett/tart/image",
  version: "2026.11.20.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    images: {
      description:
        "The Mac's cached OCI images after the last method (ehazlett.tart.images/v1)",
      schema: ImagesSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    sync: {
      description: "Record the cached images without changing anything",
      arguments: z.object({}),
      execute: async (a: Seam, ctx: Context) => {
        const s = await open(ctx, a._host ?? liveHost());
        return await record(s, ctx, "sync", [], false);
      },
    },
    pull: {
      description:
        "Pull an image into the cache ahead of creating VMs from it; nothing to do if cached",
      arguments: z.object({ image: ImageRef }),
      execute: (a: { image: string } & Seam, ctx: Context) =>
        pull(ctx, a._host ?? liveHost(), a.image),
    },
    delete: {
      description:
        "Delete one cached image, by tag or digest (requires confirm: true); VMs cloned from it are untouched",
      arguments: z.object({ image: ImageRef, confirm: Confirm }),
      execute: (
        a: { image: string; confirm: boolean } & Seam,
        ctx: Context,
      ) => remove(ctx, a._host ?? liveHost(), a.image, a.confirm),
    },
    prune: {
      description:
        "Delete cached images not in keep, optionally only those unused for olderThanDays; without confirm, only records what it would delete",
      arguments: PruneArgs,
      execute: (a: PruneArgsT, ctx: Context) =>
        prune(ctx, a._host ?? liveHost(), a),
    },
  },
};
