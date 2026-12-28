/**
 * The host binaries built from nox's source and published as this
 * repository's pinned, checksummed `vm-helpers-<date>` releases: vm's helpers
 * (nox-host, nox-migrate, nox-agent) and the gateway package's nox-gateway.
 * Shared by every package that puts one of them on a host, so each checks a
 * download against the same pins.
 *
 * Where they come from is a URL template: the public release by default, or
 * any mirror (a self-hosted copy, or, where nox is in use, a nox UI's
 * `/api/v1/agent/download/<kind>/<arch>`). Every download is checked against a
 * SHA-256 (a pin here, or one the caller supplies for builds of their own)
 * before it is put in place.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { durableRename, pathExists, type Runner } from "./exec.ts";
import type { Arch } from "./components.ts";

/** Every binary a helper release carries. */
export const RELEASE_BINARIES = [
  "nox-host",
  "nox-migrate",
  "nox-agent",
  "nox-gateway",
] as const;
/** One binary of a helper release. */
export type ReleaseBinary = typeof RELEASE_BINARIES[number];

/** Each binary's short name, `{kind}` in a template (a nox UI mirror serves it under `/api/v1/agent/download/<kind>/<arch>`). */
export const RELEASE_KINDS: Record<ReleaseBinary, string> = {
  "nox-host": "host",
  "nox-migrate": "migrate",
  "nox-agent": "guest",
  "nox-gateway": "gateway",
};

/** A release's file name for a binary and architecture, as the build scripts name it. */
export function releaseFile(binary: ReleaseBinary, arch: Arch): string {
  return `${binary}-linux-${arch}`;
}

/**
 * The public release installed from unless told otherwise. `{version}` is the
 * release, `{helper}` the binary (nox-host…), `{kind}` its short name
 * (host / migrate / guest / gateway), `{arch}` x86_64 / aarch64.
 */
export const DEFAULT_HELPER_SOURCE =
  "https://github.com/ehazlett/swamp-extensions/releases/download/vm-helpers-{version}/{helper}-linux-{arch}";

/** Optional, where nox is in use: `nox:<ui url>` stands for this template with the UI's URL in front. */
export const NOX_MIRROR_PATH = "/api/v1/agent/download/{kind}/{arch}";

/** A pinned helper release: the commit of nox's source it was built from and each file's SHA-256. */
export interface HelperRelease {
  /** Commit of nox's source the binaries were built from (the builds are reproducible). */
  noxCommit: string;
  /** Go toolchain they were built with; a mirror's builds match only with the same one. */
  go: string;
  /** SHA-256 (hex) per file, keyed by `releaseFile`. */
  sha256: Record<string, string>;
}

/**
 * Helper releases known here, oldest first; the last is the latest. Built by
 * scripts/release-vm-helpers.sh from the commit of nox's source named. Builds
 * of that commit elsewhere with the same Go toolchain (nox's own deploy.sh
 * build:host / build:migrate / build:guest / build:gateway included) are
 * byte-identical, so a mirror serving them passes these pins.
 */
export const HELPER_RELEASES: Record<string, HelperRelease> = {
  "2026.12.12.1": {
    noxCommit: "471b67974133e950dbfb9309c1d2e1027665fd38",
    go: "go1.27.4",
    sha256: {
      "nox-host-linux-x86_64":
        "72393375c7c55cb2a7d705b004a8bcfe6336732e2b0d1c324f0aec170a055c51",
      "nox-host-linux-aarch64":
        "9a0e114d1b8e52b27d255cc4c408629ed5d941f10eb52d5d3cb267ef7d81ac00",
      "nox-migrate-linux-x86_64":
        "8e8b57dd3b577ffd38d19473135875b3562f844da2a35735d167ff4c6867a43b",
      "nox-migrate-linux-aarch64":
        "fb38f00562294ed1533f0b63e733f85ac15c91f6e4fe9c8b49ef215a4dee048e",
      "nox-agent-linux-x86_64":
        "74138b648f77a2606618af6299affaf53a0cffee8e1db5eb4591baa8736daf52",
      "nox-agent-linux-aarch64":
        "00dda106b1af1361e9bd98d75917662004ec622c2a1a5ad022cf80671b4b678f",
    },
  },
  // The same commit and toolchain as 2026.12.12.1 (vm's helpers are the same
  // bytes), with nox-gateway added.
  "2026.12.12.2": {
    noxCommit: "471b67974133e950dbfb9309c1d2e1027665fd38",
    go: "go1.27.4",
    sha256: {
      "nox-host-linux-x86_64":
        "72393375c7c55cb2a7d705b004a8bcfe6336732e2b0d1c324f0aec170a055c51",
      "nox-host-linux-aarch64":
        "9a0e114d1b8e52b27d255cc4c408629ed5d941f10eb52d5d3cb267ef7d81ac00",
      "nox-migrate-linux-x86_64":
        "8e8b57dd3b577ffd38d19473135875b3562f844da2a35735d167ff4c6867a43b",
      "nox-migrate-linux-aarch64":
        "fb38f00562294ed1533f0b63e733f85ac15c91f6e4fe9c8b49ef215a4dee048e",
      "nox-agent-linux-x86_64":
        "74138b648f77a2606618af6299affaf53a0cffee8e1db5eb4591baa8736daf52",
      "nox-agent-linux-aarch64":
        "00dda106b1af1361e9bd98d75917662004ec622c2a1a5ad022cf80671b4b678f",
      "nox-gateway-linux-x86_64":
        "2e0f1f94b28343b7ec59ba1f7999166bde5f666cfa4456bea461f35aa6623f92",
      "nox-gateway-linux-aarch64":
        "9c4e505d537c3dc334b42d81e23cb624cc1c717acbe31ea2f0e3f079d448ad6c",
    },
  },
  // nox-gateway gains access lists (the feature access); vm's helpers are the
  // same bytes as before.
  "2026.12.27.1": {
    noxCommit: "d72100035d360b54e52fe8d700c91d677446ab82",
    go: "go1.27.4",
    sha256: {
      "nox-agent-linux-aarch64":
        "00dda106b1af1361e9bd98d75917662004ec622c2a1a5ad022cf80671b4b678f",
      "nox-agent-linux-x86_64":
        "74138b648f77a2606618af6299affaf53a0cffee8e1db5eb4591baa8736daf52",
      "nox-gateway-linux-aarch64":
        "ad2127955cc821a300e3be6e4f550dc1217a14a2293a9f67f57b2a5c4f7ed93f",
      "nox-gateway-linux-x86_64":
        "77127457a1fd378118f075f9ca7ab157519f649a3d299246ca919668bb89415a",
      "nox-host-linux-aarch64":
        "9a0e114d1b8e52b27d255cc4c408629ed5d941f10eb52d5d3cb267ef7d81ac00",
      "nox-host-linux-x86_64":
        "72393375c7c55cb2a7d705b004a8bcfe6336732e2b0d1c324f0aec170a055c51",
      "nox-migrate-linux-aarch64":
        "fb38f00562294ed1533f0b63e733f85ac15c91f6e4fe9c8b49ef215a4dee048e",
      "nox-migrate-linux-x86_64":
        "8e8b57dd3b577ffd38d19473135875b3562f844da2a35735d167ff4c6867a43b",
    },
  },
};

/** The newest pinned helper release. */
export const LATEST_HELPER_VERSION = Object.keys(HELPER_RELEASES).at(-1)!;

/** The newest pinned release that carries `binary` (for every architecture), or null. */
export function latestReleaseWith(binary: ReleaseBinary): string | null {
  return Object.keys(HELPER_RELEASES).reverse().find((v) =>
    (["x86_64", "aarch64"] as Arch[]).every((a) =>
      HELPER_RELEASES[v].sha256[releaseFile(binary, a)]
    )
  ) ?? null;
}

/** A release label: what `{version}` becomes in a URL. */
export const HelperVersionSchema = z.string().regex(
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  "letters, digits, '.', '_' and '-'",
);

/** A SHA-256 hex digest. */
export const Sha256Schema = z.string().regex(
  /^[a-f0-9]{64}$/,
  "a SHA-256 hex digest",
);

/**
 * Vet a source template: an http(s) URL with no whitespace or quotes that
 * names each binary apart (`{helper}` or `{kind}`), so one URL can't stand
 * for every file. Returns it trimmed.
 */
export function checkHelperSource(template: string): string {
  const t = template.trim();
  if (!/^https?:\/\/[^\s'"`\\]+$/.test(t)) {
    throw new Error(
      `helperSource must be an http(s) URL template, got ${JSON.stringify(t)}`,
    );
  }
  if (!t.includes("{helper}") && !t.includes("{kind}")) {
    throw new Error(
      "helperSource must name the file with {helper} or {kind} (and usually {arch}, {version})",
    );
  }
  const unknown = [...t.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]).filter(
    (p) => !["version", "helper", "kind", "arch"].includes(p),
  );
  if (unknown.length) {
    throw new Error(
      `helperSource has unknown placeholders: ${
        unknown.map((p) => `{${p}}`).join(", ")
      } (known: {version}, {helper}, {kind}, {arch})`,
    );
  }
  return t;
}

/**
 * Turn what a caller passed as a source into a template: `default` (or
 * empty) is the public release, `nox:<ui url>` a nox UI's mirror (optional,
 * where nox is in use), anything else a template as is.
 */
export function resolveHelperSource(source: string | null | undefined): string {
  const s = (source ?? "").trim();
  if (s === "" || s === "default") return DEFAULT_HELPER_SOURCE;
  if (s.startsWith("nox:")) {
    const ui = s.slice(4).replace(/\/+$/, "");
    return checkHelperSource(`${ui}${NOX_MIRROR_PATH}`);
  }
  return checkHelperSource(s);
}

/** The URL of one binary of a release, from a (vetted) template. */
export function releaseUrl(
  template: string,
  version: string,
  binary: ReleaseBinary,
  arch: Arch,
): string {
  return template
    .replaceAll("{version}", version)
    .replaceAll("{helper}", binary)
    .replaceAll("{kind}", RELEASE_KINDS[binary])
    .replaceAll("{arch}", arch);
}

/** Vet a PEM CA certificate (one or more certificates, nothing else). */
export function checkCaCert(pem: string): string {
  const t = pem.trim();
  if (
    !/^(-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----\s*)+$/
      .test(t)
  ) {
    throw new Error("helperCaCert must be a PEM certificate");
  }
  return t + "\n";
}

/** A file to download and the SHA-256 it must have. */
export interface PinnedDownload {
  url: string;
  sha256: string;
}

/** SHA-256 (hex) of a file on the host. */
export async function fileSha256(
  runner: Runner,
  path: string,
): Promise<string> {
  return (await runner.run("sha256sum", [path])).stdout.split(/\s+/)[0];
}

/**
 * Put a pinned download at `dest`: a file already carrying its checksum
 * stays; otherwise it is downloaded beside `dest`, verified and renamed over
 * it. A mismatch throws before anything replaces the old copy. Returns
 * whether it changed.
 */
export async function ensureArtifact(
  runner: Runner,
  art: PinnedDownload,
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
  // A name of its own: another behavior on this host can fetch the same file at once.
  const tmp = `${dest}.partial-${crypto.randomUUID()}`;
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
