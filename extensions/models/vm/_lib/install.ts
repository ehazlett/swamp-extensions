/**
 * Host provisioning helpers: OS packages via the system package manager and
 * pinned artifacts verified by SHA-256 before they are put in place.
 *
 * @module
 */
import type { Artifact } from "./artifacts.ts";
import {
  commandExists,
  durableRename,
  pathExists,
  type Runner,
} from "../../_lib/host/exec.ts";

/** Debian/Ubuntu package providing each tool vm shells out to. */
export const DEBIAN_PACKAGES: Record<string, string> = {
  ip: "iproute2",
  nft: "nftables",
  cp: "coreutils",
  stat: "coreutils",
  df: "coreutils",
  sha256sum: "coreutils",
  fallocate: "util-linux",
  "qemu-img": "qemu-utils",
  genisoimage: "genisoimage",
  fuser: "psmisc",
  curl: "curl",
  ssh: "openssh-client",
  "ssh-agent": "openssh-client",
  "ssh-add": "openssh-client",
  wg: "wireguard-tools",
  // dnsmasq-base: the binary only (the dnsmasq package also starts a system-wide resolver on :53).
  dnsmasq: "dnsmasq-base",
  bridge: "iproute2",
  systemctl: "systemd",
  journalctl: "systemd",
};

/** Parse /etc/os-release into key/value pairs. */
export function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
  }
  return out;
}

/** True for Debian-family systems (Debian, Ubuntu, ...). */
export function isDebianFamily(osRelease: Record<string, string>): boolean {
  const ids = `${osRelease.ID ?? ""} ${osRelease.ID_LIKE ?? ""}`.split(/\s+/);
  return ids.includes("debian") || ids.includes("ubuntu");
}

/** Packages to install for the given missing tools (deduplicated, sorted). */
export function packagesFor(missingTools: string[]): string[] {
  const unknown = missingTools.filter((t) => !DEBIAN_PACKAGES[t]);
  if (unknown.length) {
    throw new Error(`no known package provides: ${unknown.join(", ")}`);
  }
  return [...new Set(missingTools.map((t) => DEBIAN_PACKAGES[t]))].sort();
}

/**
 * Install packages for any missing `tools`. Returns the packages installed.
 * Only Debian-family hosts are supported; elsewhere it reports what is needed.
 */
export async function ensurePackages(
  runner: Runner,
  tools: string[],
): Promise<string[]> {
  const missing: string[] = [];
  for (const t of tools) if (!(await commandExists(runner, t))) missing.push(t);
  if (missing.length === 0) return [];
  const os = parseOsRelease(
    (await runner.run("cat", ["/etc/os-release"], { allowFailure: true }))
      .stdout,
  );
  const pkgs = packagesFor(missing);
  if (!isDebianFamily(os)) {
    throw new Error(
      `missing tools ${
        missing.join(", ")
      }; automatic install supports Debian/Ubuntu only — install: ${
        pkgs.join(" ")
      }`,
    );
  }
  const env = { DEBIAN_FRONTEND: "noninteractive" };
  await runner.run("apt-get", ["update", "-qq"], { env });
  await runner.run("apt-get", [
    "install",
    "-y",
    "-qq",
    "--no-install-recommends",
    ...pkgs,
  ], { env });
  return pkgs;
}

/** SHA-256 of a file via `sha256sum`. */
export async function fileSha256(
  runner: Runner,
  path: string,
): Promise<string> {
  return (await runner.run("sha256sum", [path])).stdout.split(/\s+/)[0];
}

/**
 * Put `art` at `dest` if it is missing or has the wrong checksum.
 * Downloads to a temp file, verifies, then renames. Returns true when changed.
 * `caFile` trusts a private CA for the download (e.g. a self-hosted mirror's).
 */
export async function ensureArtifact(
  runner: Runner,
  art: Artifact,
  dest: string,
  mode: number,
  caFile: string | null = null,
): Promise<boolean> {
  if (
    (await pathExists(dest)) && (await fileSha256(runner, dest)) === art.sha256
  ) return false;
  await Deno.mkdir(dest.slice(0, dest.lastIndexOf("/")), {
    recursive: true,
    mode: 0o755,
  });
  const tmp = `${dest}.partial`;
  await Deno.remove(tmp).catch(() => {});
  try {
    await runner.run("curl", [
      "-fsSL",
      "--retry",
      "3",
      ...(caFile ? ["--cacert", caFile] : []),
      "-o",
      tmp,
      art.url,
    ]);
    const got = await fileSha256(runner, tmp);
    if (got !== art.sha256) {
      throw new Error(
        `checksum mismatch for ${art.url}: expected ${art.sha256}, got ${got}`,
      );
    }
    await Deno.chmod(tmp, mode);
    await durableRename(tmp, dest);
    return true;
  } finally {
    await Deno.remove(tmp).catch(() => {});
  }
}
