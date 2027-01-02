/**
 * Any swamp release by name, for `update`: an exact version, or `stable`,
 * the newest one. Nobody looks up a URL, size or digest. swamp's artifact
 * store keeps a `.sha256` beside each archive, which names the build too;
 * the archive is then read once, here, checked against it, and the binary in
 * it measured. The worker's machine downloads the same archive and checks it
 * against all of these before it uses it.
 */
import { createHash } from "node:crypto";
import { type HubRelease, hubRelease } from "../serve/hub.ts";
import { builds } from "../serve/state.ts";

/** The machines swamp is built for that can be workers here. */
export const platforms = [
  "linux-x86_64",
  "linux-aarch64",
  "darwin-aarch64",
] as const;
/** One of {@link platforms}. */
export type Platform = typeof platforms[number];

/** A machine's platform by `uname -s` and `uname -m`, if swamp has one. */
export function platformOf(os: string, arch: string): Platform | undefined {
  const name = os.toLowerCase() + "-" + (arch === "arm64" ? "aarch64" : arch);
  return platforms.find((p) => p === name);
}

/** The platform a release's archive is for: x86-64 Linux unless it says. */
export const releasePlatform = (r: Pick<HubRelease, "url">): Platform =>
  platforms.find((p) => r.url.endsWith("-binary-" + p + ".tar.gz")) ??
    "linux-x86_64";

/** Where swamp's artifact store has a release for a platform. */
export const archiveUrl = (version: string, platform: Platform): string =>
  "https://artifacts.swamp-club.com/swamp/" + version + "/binary/" +
  platform.replace("-", "/") + "/swamp-" + version + "-binary-" + platform +
  ".tar.gz";

/** A release that exists, and its archive's digest. */
export interface FoundRelease {
  version: string;
  archive: string;
  platform: Platform;
}

/** How releases are looked up; tests give their own. */
export interface ReleaseSource {
  /** `stable`, or an exact version. */
  find(
    name: string,
    timeoutMs: number,
    platform: Platform,
  ): Promise<FoundRelease>;
  pin(found: FoundRelease, timeoutMs: number): Promise<HubRelease>;
}

/** A release that cannot be used, and why. */
export class ReleaseError extends Error {}

const line =
  /^([a-f0-9]{64}) [ *]swamp-([0-9]{8}\.[0-9]{6}\.[0-9]+-sha\.[0-9a-f]{8})-binary-([a-z]+-[a-z0-9_]+)\.tar\.gz\n?$/;

/** swamp's artifact store, over `fetch`. */
export function artifactStore(get: typeof fetch = fetch): ReleaseSource {
  const open = async (url: string, timeoutMs: number) => {
    const response = await get(url, {
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))),
    }).catch(() => null);
    if (!response) {
      throw new ReleaseError("swamp's artifact store cannot be reached");
    }
    if (response.status === 404) {
      await response.body?.cancel();
      throw new ReleaseError("there is no such swamp release");
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new ReleaseError(
        "swamp's artifact store answered " + response.status,
      );
    }
    return response;
  };
  return {
    async find(name, timeoutMs, platform) {
      const known = knownBuild(name, platform);
      if (known) {
        return { version: known.version, archive: known.archive, platform };
      }
      const response = await open(
        archiveUrl(name, platform) + ".sha256",
        Math.min(timeoutMs, 30000),
      );
      const m = line.exec(await response.text());
      if (!m || m[3] !== platform || (name !== "stable" && m[2] !== name)) {
        throw new ReleaseError("the release's checksum file is not understood");
      }
      return { version: m[2], archive: m[1], platform };
    },
    async pin(found, timeoutMs) {
      const url = archiveUrl(found.version, found.platform);
      const known = knownBuild(found.version, found.platform);
      if (known) return hubRelease.parse({ ...known, url });
      const response = await open(url, timeoutMs);
      const sum = createHash("sha256");
      let archiveSize = 0;
      const counted = response.body!.pipeThrough(
        new TransformStream<
          Uint8Array<ArrayBuffer>,
          Uint8Array<ArrayBuffer>
        >({
          transform(chunk, out) {
            sum.update(chunk);
            archiveSize += chunk.length;
            out.enqueue(chunk);
          },
        }),
      );
      let binary: { size: number; sha256: string };
      try {
        binary = await binaryIn(
          counted.pipeThrough(new DecompressionStream("gzip")),
        );
      } catch (error) {
        if (error instanceof ReleaseError) throw error;
        throw new ReleaseError("the release's download did not finish");
      }
      if (sum.digest("hex") !== found.archive) {
        throw new ReleaseError("the release's archive is not its checksum's");
      }
      return hubRelease.parse({
        version: found.version,
        url,
        archiveSize,
        archive: found.archive,
        binarySize: binary.size,
        binary: binary.sha256,
      });
    },
  };
}

/** The pinned builds are x86-64 Linux ones. */
const knownBuild = (version: string, platform: Platform) =>
  platform === "linux-x86_64"
    ? builds.find((b) => b.version === version)
    : undefined;

/** Size and digest of `swamp`, the first file of a tar stream; reads it all. */
async function binaryIn(tar: ReadableStream<Uint8Array>) {
  const header = new Uint8Array(512);
  let have = 0;
  let size = -1;
  let left = 0;
  const sum = createHash("sha256");
  for await (let chunk of tar) {
    if (have < 512) {
      const part = chunk.subarray(0, 512 - have);
      header.set(part, have);
      have += part.length;
      chunk = chunk.subarray(part.length);
      if (have < 512) continue;
      const field = (from: number, to: number) =>
        new TextDecoder().decode(header.subarray(from, to)).replace(
          /[\0 ]+$/,
          "",
        );
      const octal = field(124, 136);
      if (
        field(0, 100) !== "swamp" || !/^[0-7]+$/.test(octal) ||
        !["", "0"].includes(field(156, 157))
      ) throw new ReleaseError("the release's archive does not hold swamp");
      left = size = parseInt(octal, 8);
    }
    const part = chunk.subarray(0, left);
    sum.update(part);
    left -= part.length;
  }
  if (size <= 0 || left > 0) {
    throw new ReleaseError("the release's archive is cut short");
  }
  return { size, sha256: sum.digest("hex") };
}

/** Whether swamp version `a` was built before `b`: both start with a date. */
export const olderThan = (a: string, b: string): boolean =>
  a.slice(0, 15) < b.slice(0, 15);
