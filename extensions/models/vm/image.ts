/**
 * `@ehazlett/vm/image` — a base disk image on a host, stored as a
 * sparse raw file that volumes are cloned from.
 *
 * An image gets onto a host one of two ways: `pull` downloads it from its
 * URL (a seed host), or it's copied from a host that already has it
 * (`copyExport` on the source, `copyIn` on the target, `copyOut` on the
 * source to every target at once, then `copyFinish` on each target). The
 * copy goes over nox-migrate's offline disk stream (TLS, holes skipped) and
 * is checked against the source's digest of the raw file (`rawSha256`), so
 * every host runs the same bytes.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { canDeleteKeys, forget, type ForgetCtx } from "../_lib/host/forget.ts";
import { adoptMethod, AdoptRecord } from "../_lib/host/adopt.ts";
import {
  denoRunner,
  durableRename,
  pathExists,
  type Runner,
  sleep,
} from "../_lib/host/exec.ts";
import {
  cloneSparse,
  createBlank,
  qemuImgInfo,
  requireUnused,
  usage,
} from "./_lib/disk.ts";
import {
  AbsPath,
  DEFAULT_DATA_DIR,
  layout,
  requireHypervisorHost,
  ResourceName,
} from "../_lib/host/paths.ts";
import { hostArch } from "./_lib/artifacts.ts";
import {
  MIGRATE_BIN,
  ownAddress,
  pickPort,
  sendOutcome,
  streamed,
} from "./_lib/migrate.ts";

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);

/** Largest download pull accepts unless told otherwise (curl --max-filesize). */
export const DEFAULT_MAX_DOWNLOAD_BYTES = 20 * 1024 ** 3;

const GlobalArgsSchema = z.object({
  urls: z.object({
    x86_64: z.string().url().optional(),
    aarch64: z.string().url().optional(),
  }).optional().describe(
    "Source URL per architecture; pull uses the entry for the host it runs on (takes precedence over url)",
  ),
  url: z.string().url().optional().describe(
    "Source image URL (qcow2 or raw), e.g. an Ubuntu cloud image",
  ),
  sha256: Sha256.optional().describe("Expected SHA-256 when using url"),
  sha256s: z.object({
    x86_64: Sha256.optional(),
    aarch64: Sha256.optional(),
  }).optional().describe("Expected SHA-256 per architecture when using urls"),
  osFamily: z.string().default("linux").describe(
    "Free-form OS family label (ubuntu, debian, fedora, ...)",
  ),
  maxDownloadBytes: z.number().int().positive().default(
    DEFAULT_MAX_DOWNLOAD_BYTES,
  ).describe(
    "Refuse a download bigger than this (bytes), so a wrong URL can't fill the host's storage",
  ),
  dataDir: AbsPath.default(DEFAULT_DATA_DIR),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const ImageSchema = z.object({
  name: z.string(),
  path: z.string(),
  sourceUrl: z.string(),
  sourceFormat: z.string(),
  arch: z.string(),
  sha256: z.string().nullable().describe("SHA-256 of the downloaded file"),
  rawSha256: z.string().nullable().default(null).describe(
    "SHA-256 of the raw base file: the image's identity across hosts",
  ),
  copiedFrom: z.string().nullable().default(null).describe(
    "Worker it was copied from (null: pulled from sourceUrl here)",
  ),
  osFamily: z.string(),
  sizeBytes: z.number(),
  allocatedBytes: z.number(),
  pulledAt: z.string(),
  syncedAt: z.string(),
  present: z.boolean(),
});
type ImageData = z.infer<typeof ImageSchema>;

/** What a copy's target needs from the source (copyExport). */
const CopyExportSchema = z.object({
  source: z.string().describe("Worker the image is copied from"),
  path: z.string().describe(
    "The raw file on the source (nox-migrate names the stream by it)",
  ),
  arch: z.string(),
  sizeBytes: z.number(),
  allocatedBytes: z.number(),
  rawSha256: Sha256,
  sourceAddress: z.string().nullable().describe(
    "The source's address on its default route (the target finds its own address toward it)",
  ),
  provenance: z.object({
    sourceUrl: z.string(),
    sourceFormat: z.string(),
    sha256: z.string().nullable(),
    osFamily: z.string(),
    pulledAt: z.string(),
  }),
});
type CopyExport = z.infer<typeof CopyExportSchema>;

const SendTarget = z.object({
  target: z.string().describe("Worker it goes to"),
  address: z.string().describe("host:port of the target's nox-migrate receive"),
  fingerprint: z.string(),
  token: z.string().meta({ sensitive: true }),
});
type SendTarget = z.infer<typeof SendTarget>;

const SendResult = z.object({
  target: z.string(),
  ok: z.boolean(),
  error: z.string().nullable(),
  elapsedMs: z.number().nullable(),
});
type SendResult = z.infer<typeof SendResult>;

/** A copy's record on either end (resource `transfer`). */
const TransferSchema = z.object({
  phase: z.enum([
    "exported",
    "incoming",
    "present",
    "sent",
    "finished",
    "aborted",
  ]),
  run: z.string().nullable().describe("The workflow run that started it"),
  source: z.string().nullable(),
  target: z.string().nullable(),
  export: CopyExportSchema.nullable(),
  address: z.string().nullable().describe(
    "host:port of the target's nox-migrate receive",
  ),
  fingerprint: z.string().nullable(),
  token: z.string().nullable().meta({ sensitive: true }).describe(
    "One-time token for this copy's connection (the receiver exits after it)",
  ),
  results: z.array(SendResult).default([]).describe(
    "copyOut: how each target's send went",
  ),
  at: z.string(),
});
type Transfer = z.infer<typeof TransferSchema>;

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
  signal?: AbortSignal;
  _runner?: Runner;
};

const PullArgs = z.object({
  force: z.boolean().default(false).describe(
    "Re-download even if the image is present and matches",
  ),
});

const CopyExportArgs = z.object({
  worker: z.string().min(1).describe(
    "This host's worker name (the copy's source)",
  ),
});
const CopyInArgs = z.object({
  export: CopyExportSchema.describe("copyExport's record from the source"),
  worker: z.string().min(1).describe(
    "This host's worker name (the copy's target)",
  ),
  run: z.string().default("").describe(
    "The workflow run copying it (copyOut and copyFinish only act on this run's receivers)",
  ),
});
const CopyOutArgs = z.object({
  targets: z.array(SendTarget).describe(
    "Each target's receiver (copyIn), sent to in one run of this method",
  ),
  concurrency: z.number().int().min(1).max(4).default(2).describe(
    "Targets sent to at once",
  ),
});
const CopyFinishArgs = z.object({
  run: z.string().default("").describe(
    "Refuse a receiver another run started (empty: any)",
  ),
});

function imageName(ctx: Ctx): string {
  return ResourceName.parse(ctx.definition.name);
}

function emptyTransfer(phase: Transfer["phase"]): Transfer {
  return {
    phase,
    run: null,
    source: null,
    target: null,
    export: null,
    address: null,
    fingerprint: null,
    token: null,
    results: [],
    at: new Date().toISOString(),
  };
}

/** Where a copy keeps its files on a host, beside the image. */
export function copyPaths(
  dataDir: string,
  name: string,
): { dest: string; incoming: string; dir: string; unit: string } {
  const L = layout(dataDir);
  return {
    dest: L.imagePath(name),
    incoming: `${L.images}/.${name}.incoming`,
    dir: `${L.images}/.${name}.copy`,
    unit: `nox-image-in-${name}`,
  };
}

/** nox-migrate receive for one image: the source's stream (named by its path) lands in `incoming`. */
export function receiveArgv(
  o: {
    port: number;
    tokenFile: string;
    readyFile: string;
    sourcePath: string;
    incoming: string;
  },
): string[] {
  return [
    MIGRATE_BIN,
    "receive",
    "-offline",
    "-listen",
    `0.0.0.0:${o.port}`,
    "-token-file",
    o.tokenFile,
    "-ready-file",
    o.readyFile,
    "-disk",
    `${o.sourcePath}=${o.incoming}`,
  ];
}

/** nox-migrate send of one image to one target's receiver. */
export function sendArgv(
  path: string,
  t: SendTarget,
  tokenFile: string,
): string[] {
  return [
    "send",
    "-offline",
    "-to",
    t.address,
    "-fingerprint",
    t.fingerprint,
    "-token-file",
    tokenFile,
    "-disk",
    path,
  ];
}

/** Can this host's nox-migrate copy an image (offline receive into another path)? From `receive -h`. */
export function canCopyImages(receiveHelp: string): boolean {
  return receiveHelp.includes("SRC=DST") && receiveHelp.includes("-offline");
}

/** Whether `prev` is this exact image, present at `dest`. */
export function hasDigest(
  prev: Partial<ImageData> | null,
  dest: string,
  rawSha256: string,
): boolean {
  return !!prev && prev.present === true && prev.path === dest &&
    prev.rawSha256 === rawSha256;
}

/** Run `fn` over `items`, at most `limit` at a time, keeping their order. */
export async function pooled<T, R>(
  items: T[],
  limit: number,
  fn: (t: T, i: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return out;
}

async function sha256Of(runner: Runner, path: string): Promise<string> {
  return (await runner.run("sha256sum", [path])).stdout.split(/\s+/)[0];
}

async function readImage(ctx: Ctx): Promise<ImageData | null> {
  const r = await ctx.readResource("image");
  // Records from before rawSha256/copiedFrom don't have them.
  return r ? { rawSha256: null, copiedFrom: null, ...r } as ImageData : null;
}

async function writeImage(ctx: Ctx, data: ImageData) {
  return await ctx.writeResource("image", "image", data);
}

async function writeTransfer(ctx: Ctx, t: Transfer) {
  return await ctx.writeResource("transfer", "transfer", t);
}

/** Stop a copy's receiver and remove what it left (best effort). */
async function cleanupIncoming(
  runner: Runner,
  p: ReturnType<typeof copyPaths>,
): Promise<void> {
  await runner.run("systemctl", ["stop", p.unit], { allowFailure: true });
  await runner.run("systemctl", ["reset-failed", p.unit], {
    allowFailure: true,
  });
  await Deno.remove(p.incoming).catch(() => {});
  await Deno.remove(p.dir, { recursive: true }).catch(() => {});
}

/** Image behavior definition. */
export const behavior = {
  type: "@ehazlett/vm/image",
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
      toVersion: "2026.11.04.2",
      description:
        "pull reports the image path under the current dataDir (it kept a stale one after a storage change); arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/nox/image; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.20.1",
      description:
        "Copies between hosts (copyExport/In/Out/Finish/Abort); images record rawSha256; maxDownloadBytes added with a default; existing arguments unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.1",
      description:
        "dataDir defaults to /var/lib/vm (/var/lib/nox on a host install hasn't moved yet; an explicit /var/lib/nox reaches the moved dir through its symlink); nox-migrate is found under /opt/vm (or /opt/nox before the move); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.13.1",
      description:
        "Protect one-time image copy tokens in vm-keys and mark sender arguments sensitive. Existing definitions are unchanged.",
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
    transfer: {
      description: "A copy of the image between hosts, on its source or target",
      schema: TransferSchema,
      vaultName: "vm-keys",
      lifetime: "infinite",
      garbageCollection: 10,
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
    pull: {
      description:
        "Download, verify and convert the image to a sparse raw base file, and record its digest (idempotent)",
      arguments: PullArgs,
      execute: async (args: z.infer<typeof PullArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const g = ctx.globalArgs;
        const name = imageName(ctx);
        const arch = hostArch();
        const url = g.urls?.[arch] ?? g.url;
        if (!url) {
          throw new Error(`no image URL for ${arch}: set urls.${arch} or url`);
        }
        const expectedSha = g.urls?.[arch] ? g.sha256s?.[arch] : g.sha256;
        const L = layout(g.dataDir);
        const dest = L.imagePath(name);
        const prev = await readImage(ctx);

        if (
          !args.force && prev && (await pathExists(dest)) &&
          prev.sourceUrl === url &&
          (expectedSha === undefined || prev.sha256 === expectedSha)
        ) {
          ctx.logger.info("Image {name} already present at {path}", {
            name,
            path: dest,
          });
          const u = await usage(dest);
          // Pulled before images had digests: work it out once.
          const rawSha256 = prev.rawSha256 ?? await sha256Of(runner, dest);
          return {
            dataHandles: [
              // path: the file found here, not the recorded one (the host's storage path may have changed).
              await writeImage(ctx, {
                ...prev,
                ...u,
                rawSha256,
                path: dest,
                present: true,
                syncedAt: new Date().toISOString(),
              }),
            ],
          };
        }

        await Deno.mkdir(L.images, { recursive: true });
        // Two runs can't overlap on this path: it has this behavior's own name, and swamp holds its lock.
        const dl = `${L.images}/.${name}.download`;
        await Deno.remove(dl).catch(() => {});
        try {
          ctx.logger.info("Downloading {url}", { url });
          await runner.run("curl", [
            "-fsSL",
            "--proto",
            "=https,http",
            "--max-filesize",
            String(g.maxDownloadBytes),
            "--retry",
            "3",
            "-o",
            dl,
            url,
          ]);
          const sum = await sha256Of(runner, dl);
          if (expectedSha && sum !== expectedSha) {
            throw new Error(
              `sha256 mismatch for ${url}: expected ${expectedSha}, got ${sum}`,
            );
          }
          const info = await qemuImgInfo(runner, dl);
          if (await pathExists(dest)) {
            await requireUnused(runner, dest, "image");
            await Deno.remove(dest);
          }
          if (info.format === "raw") {
            await cloneSparse(runner, dl, dest);
          } else {
            const tmp = `${dest}.partial`;
            try {
              await runner.run("qemu-img", [
                "convert",
                "-f",
                info.format,
                "-O",
                "raw",
                "-S",
                "4k",
                dl,
                tmp,
              ]);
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
            rawSha256: await sha256Of(runner, dest),
            copiedFrom: null,
            osFamily: g.osFamily,
            ...u,
            pulledAt: now,
            syncedAt: now,
            present: true,
          };
          ctx.logger.info(
            "Image {name}: {size} bytes virtual, {alloc} allocated",
            {
              name,
              size: u.sizeBytes,
              alloc: u.allocatedBytes,
            },
          );
          return { dataHandles: [await writeImage(ctx, data)] };
        } finally {
          await Deno.remove(dl).catch(() => {});
        }
      },
    },
    sync: {
      description:
        "Refresh presence and size of the base file (and its digest, when it has none or its size changed)",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const prev = await readImage(ctx);
        if (!prev) throw new Error("image has not been pulled yet; run `pull`");
        const present = await pathExists(prev.path);
        const u = present
          ? await usage(prev.path)
          : { sizeBytes: 0, allocatedBytes: 0 };
        const stale = present &&
          (!prev.rawSha256 || u.sizeBytes !== prev.sizeBytes);
        const rawSha256 = !present
          ? prev.rawSha256
          : stale
          ? await sha256Of(ctx._runner ?? denoRunner, prev.path)
          : prev.rawSha256;
        return {
          dataHandles: [
            await writeImage(ctx, {
              ...prev,
              ...u,
              rawSha256,
              present,
              syncedAt: new Date().toISOString(),
            }),
          ],
        };
      },
    },
    delete: {
      description:
        "Delete the base file. Volumes are independent copies and are not affected.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const p = copyPaths(ctx.globalArgs.dataDir, imageName(ctx));
        if (await pathExists(p.dest)) {
          await requireUnused(runner, p.dest, "image");
          await Deno.remove(p.dest);
        }
        await cleanupIncoming(runner, p);
        await ctx.deleteResource("image");
        ctx.logger.info("Deleted image {path}", { path: p.dest });
        return { dataHandles: [] };
      },
    },
    forgetTransfer: {
      description:
        "On the serve after image deletion, remove the transfer history and its one-time receiver tokens.",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        ctx: ForgetCtx & Pick<Ctx, "readResource">,
      ) => {
        if (!canDeleteKeys(ctx)) {
          throw new Error(
            "Run forgetTransfer on the serve to remove vault keys",
          );
        }
        if (await ctx.readResource("image")) {
          throw new Error("Delete the image before forgetting its transfers");
        }
        await forget(ctx, behavior.type, "transfer", "token");
        return { dataHandles: [] };
      },
    },
    copyExport: {
      description:
        "Source: record what a copy's targets need (path, size, digest, provenance, this host's address). Read-only but for a digest an older pull didn't record.",
      arguments: CopyExportArgs,
      execute: async (args: z.infer<typeof CopyExportArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const name = imageName(ctx);
        const { dest } = copyPaths(ctx.globalArgs.dataDir, name);
        const prev = await readImage(ctx);
        if (!prev?.present || !(await pathExists(dest))) {
          throw new Error(`image ${name} isn't on this host; pull it first`);
        }
        const handles = [];
        let img = prev;
        if (!img.rawSha256 || img.path !== dest) {
          img = {
            ...img,
            ...(await usage(dest)),
            path: dest,
            rawSha256: await sha256Of(runner, dest),
            syncedAt: new Date().toISOString(),
          };
          handles.push(await writeImage(ctx, img));
        }
        const u = await usage(dest);
        const route =
          (await runner.run("ip", ["-4", "route", "get", "1.1.1.1"], {
            allowFailure: true,
          })).stdout;
        const exp: CopyExport = {
          source: args.worker,
          path: dest,
          arch: img.arch,
          sizeBytes: u.sizeBytes,
          allocatedBytes: u.allocatedBytes,
          rawSha256: img.rawSha256!,
          sourceAddress: /\bsrc (\d+\.\d+\.\d+\.\d+)/.exec(route)?.[1] ?? null,
          provenance: {
            sourceUrl: img.sourceUrl,
            sourceFormat: img.sourceFormat,
            sha256: img.sha256,
            osFamily: img.osFamily,
            pulledAt: img.pulledAt,
          },
        };
        handles.push(
          await writeTransfer(ctx, {
            ...emptyTransfer("exported"),
            source: args.worker,
            export: exp,
          }),
        );
        return { dataHandles: handles };
      },
    },
    copyIn: {
      description:
        "Target: start nox-migrate receive for the image (into a hidden file beside it) and record how the source reaches it; 'present' when this host already has that digest",
      arguments: CopyInArgs,
      execute: async (args: z.infer<typeof CopyInArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const name = imageName(ctx);
        const exp = args.export;
        const p = copyPaths(ctx.globalArgs.dataDir, name);
        const base = {
          ...emptyTransfer("incoming"),
          run: args.run || null,
          source: exp.source,
          target: args.worker,
          export: exp,
        };
        if (exp.source === args.worker) {
          throw new Error(
            `${name} is copied from ${args.worker}; it can't be copied to it too`,
          );
        }
        const arch = hostArch();
        if (exp.arch !== arch) {
          throw new Error(
            `${name} on ${exp.source} is an ${exp.arch} image; this host is ${arch}`,
          );
        }
        if (
          hasDigest(await readImage(ctx), p.dest, exp.rawSha256) &&
          (await pathExists(p.dest))
        ) {
          ctx.logger.info("Image {name} is already here with that digest", {
            name,
          });
          return {
            dataHandles: [
              await writeTransfer(ctx, { ...base, phase: "present" }),
            ],
          };
        }
        const help = await runner.run(MIGRATE_BIN, ["receive", "-h"], {
          allowFailure: true,
        });
        if (!canCopyImages(`${help.stdout}${help.stderr}`)) {
          throw new Error(
            "this host's nox-migrate can't receive an image; upgrade the host's helpers first (host upgrade)",
          );
        }
        await Deno.mkdir(layout(ctx.globalArgs.dataDir).images, {
          recursive: true,
        });
        // An older copy of the image is replaced at the end; refuse now if something holds it.
        if (await pathExists(p.dest)) {
          await requireUnused(runner, p.dest, "image");
        }
        const avail = Number(
          (await runner.run("df", [
            "-B1",
            "--output=avail",
            layout(ctx.globalArgs.dataDir).images,
          ])).stdout.trim().split("\n").pop(),
        );
        const need = exp.allocatedBytes + 1024 ** 3;
        if (avail < need) {
          throw new Error(
            `needs ${
              (need / 1024 ** 3).toFixed(1)
            } GiB free for the image; this host has ${
              (avail / 1024 ** 3).toFixed(1)
            } GiB`,
          );
        }

        await cleanupIncoming(runner, p); // a copy that never finished
        await createBlank(p.incoming, exp.sizeBytes);
        await Deno.mkdir(p.dir, { recursive: true, mode: 0o700 });
        const token = Array.from(
          crypto.getRandomValues(new Uint8Array(32)),
          (b) => b.toString(16).padStart(2, "0"),
        ).join("");
        const tokenFile = `${p.dir}/token`, readyFile = `${p.dir}/ready.json`;
        await Deno.writeTextFile(tokenFile, token + "\n", { mode: 0o600 });
        const port = pickPort(
          (await runner.run("ss", ["-Hltn"], { allowFailure: true })).stdout,
        );
        await runner.run("systemd-run", [
          "--unit",
          p.unit,
          "--collect",
          "-p",
          "RuntimeMaxSec=3600",
          "--",
          ...receiveArgv({
            port,
            tokenFile,
            readyFile,
            sourcePath: exp.path,
            incoming: p.incoming,
          }),
        ]);
        let info: { fingerprint: string; port: string } | null = null;
        for (let i = 0; i < 100 && !info; i++) {
          try {
            info = JSON.parse(await Deno.readTextFile(readyFile));
          } catch {
            await sleep(100, ctx.signal);
          }
        }
        if (!info) {
          await cleanupIncoming(runner, p);
          throw new Error(
            `nox-migrate receive didn't start (see journalctl -u ${p.unit})`,
          );
        }
        const address = `${await ownAddress(
          runner,
          null,
          exp.sourceAddress,
        )}:${info.port}`;
        ctx.logger.info(
          "{name}: waiting for the copy from {src} on {address}",
          { name, src: exp.source, address },
        );
        return {
          dataHandles: [
            await writeTransfer(ctx, {
              ...base,
              address,
              fingerprint: info.fingerprint,
              token,
            }),
          ],
        };
      },
    },
    copyOut: {
      description:
        "Source: send the image to every target's receiver (copyIn), a few at a time; fails when any send failed, after trying them all",
      arguments: CopyOutArgs,
      execute: async (args: z.infer<typeof CopyOutArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const name = imageName(ctx);
        const { dest } = copyPaths(ctx.globalArgs.dataDir, name);
        if (!(await pathExists(dest))) {
          throw new Error(`image ${name} isn't on this host`);
        }
        const prev =
          ((await ctx.readResource("transfer")) as Transfer | null) ??
            emptyTransfer("sent");
        if (!args.targets.length) {
          ctx.logger.info("Every target already has {name}; nothing to send", {
            name,
          });
          return {
            dataHandles: [
              await writeTransfer(ctx, {
                ...prev,
                phase: "sent",
                results: [],
                at: new Date().toISOString(),
              }),
            ],
          };
        }
        const help = await runner.run(MIGRATE_BIN, ["send", "-h"], {
          allowFailure: true,
        });
        if (!`${help.stdout}${help.stderr}`.includes("-offline")) {
          throw new Error(
            "this host's nox-migrate can't send an image; upgrade the host's helpers first (host upgrade)",
          );
        }
        const dir = `${layout(ctx.globalArgs.dataDir).images}/.${name}.out`;
        await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
        let results: SendResult[];
        try {
          results = await pooled(
            args.targets,
            args.concurrency,
            async (t, i) => {
              const tokenFile = `${dir}/token-${i}`;
              await Deno.writeTextFile(tokenFile, t.token + "\n", {
                mode: 0o600,
              });
              ctx.logger.info("Sending {name} to {target} ({address})", {
                name,
                target: t.target,
                address: t.address,
              });
              const argv = sendArgv(dest, t, tokenFile);
              const started = Date.now();
              // Progress goes into the run's log as it happens; tests use the runner.
              const r = ctx._runner
                ? await runner.run(MIGRATE_BIN, argv, {
                  allowFailure: true,
                  signal: ctx.signal,
                })
                : await streamed(ctx, MIGRATE_BIN, argv);
              const out = sendOutcome(r.stdout);
              const ok = r.code === 0 && !!out.done;
              const error = ok ? null : out.error ??
                ((r.stderr || r.stdout).trim().slice(-1500) ||
                  `exit ${r.code}`);
              ctx.logger.info(
                ok
                  ? "Sent {name} to {target}"
                  : "Sending {name} to {target} failed: {error}",
                { name, target: t.target, error },
              );
              return {
                target: t.target,
                ok,
                error,
                elapsedMs: Date.now() - started,
              };
            },
          );
        } finally {
          await Deno.remove(dir, { recursive: true }).catch(() => {});
        }
        const handle = await writeTransfer(ctx, {
          ...prev,
          phase: "sent",
          results,
          at: new Date().toISOString(),
        });
        const failed = results.filter((r) => !r.ok);
        if (failed.length) {
          throw new Error(
            `couldn't send ${name} to ${
              failed.map((f) => `${f.target} (${f.error})`).join("; ")
            }`,
          );
        }
        return { dataHandles: [handle] };
      },
    },
    copyFinish: {
      description:
        "Target: check what arrived against the source's digest, put it in place as the image and record it; a copy that didn't arrive whole is removed",
      arguments: CopyFinishArgs,
      execute: async (args: z.infer<typeof CopyFinishArgs>, ctx: Ctx) => {
        await requireHypervisorHost();
        const runner = ctx._runner ?? denoRunner;
        const name = imageName(ctx);
        const p = copyPaths(ctx.globalArgs.dataDir, name);
        const t = (await ctx.readResource("transfer")) as Transfer | null;
        if (!t || !t.export) {
          throw new Error(
            `no copy of ${name} into this host is waiting to finish`,
          );
        }
        if (args.run && t.run !== args.run) {
          throw new Error(
            `no copy of ${name} into this host started in this run (its receiver didn't start)`,
          );
        }
        const now = new Date().toISOString();
        const done = {
          ...t,
          phase: "finished" as const,
          address: null,
          fingerprint: null,
          token: null,
          at: now,
        };
        if (t.phase === "present") {
          const prev = (await readImage(ctx))!;
          return {
            dataHandles: [
              await writeImage(ctx, { ...prev, syncedAt: now }),
              await writeTransfer(ctx, done),
            ],
          };
        }
        if (t.phase !== "incoming") {
          throw new Error(
            `the copy of ${name} into this host is ${t.phase}, not waiting to finish`,
          );
        }
        const exp = t.export;
        try {
          // The receiver exits once the source says the image is all there; give it a moment.
          for (let i = 0; i < 30; i++) {
            const st = (await runner.run("systemctl", ["is-active", p.unit], {
              allowFailure: true,
            })).stdout.trim();
            if (st !== "active" && st !== "activating") break;
            await sleep(1000, ctx.signal);
          }
          await runner.run("systemctl", ["stop", p.unit], {
            allowFailure: true,
          });
          if (!(await pathExists(p.incoming))) {
            throw new Error(`${p.incoming} is missing`);
          }
          const sum = await sha256Of(runner, p.incoming);
          if (sum !== exp.rawSha256) {
            throw new Error(
              `the copy from ${exp.source} didn't arrive whole (digest ${
                sum.slice(0, 12)
              }…, expected ${exp.rawSha256.slice(0, 12)}…)`,
            );
          }
          if (await pathExists(p.dest)) {
            await requireUnused(runner, p.dest, "image");
            await Deno.remove(p.dest);
          }
          await durableRename(p.incoming, p.dest);
        } catch (e) {
          await cleanupIncoming(runner, p);
          await writeTransfer(ctx, { ...done, phase: "aborted" });
          throw e;
        }
        await cleanupIncoming(runner, p);
        const u = await usage(p.dest);
        const data: ImageData = {
          name,
          path: p.dest,
          ...exp.provenance,
          arch: exp.arch,
          rawSha256: exp.rawSha256,
          copiedFrom: exp.source,
          ...u,
          syncedAt: now,
          present: true,
        };
        ctx.logger.info(
          "Image {name} copied from {src}: {size} bytes virtual, {alloc} allocated",
          { name, src: exp.source, size: u.sizeBytes, alloc: u.allocatedBytes },
        );
        return {
          dataHandles: [
            await writeImage(ctx, data),
            await writeTransfer(ctx, done),
          ],
        };
      },
    },
    copyAbort: {
      description:
        "Target: stop a copy's receiver and remove what it received (the image already here is kept)",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Ctx) => {
        await requireHypervisorHost();
        await cleanupIncoming(
          ctx._runner ?? denoRunner,
          copyPaths(ctx.globalArgs.dataDir, imageName(ctx)),
        );
        const t = ((await ctx.readResource("transfer")) as Transfer | null) ??
          emptyTransfer("aborted");
        return {
          dataHandles: [
            await writeTransfer(ctx, {
              ...t,
              phase: "aborted",
              address: null,
              fingerprint: null,
              token: null,
              at: new Date().toISOString(),
            }),
          ],
        };
      },
    },
  },
};
