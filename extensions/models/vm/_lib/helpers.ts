/**
 * The host helpers vm runs (nox-host, nox-migrate, nox-agent): Go binaries
 * built reproducibly from a pinned commit of nox's source and published as this
 * repository's pinned, checksummed `vm-helpers-<date>` releases, which
 * `host.install` and `host.upgrade` put in place the way they put
 * cloud-hypervisor in place.
 *
 * - nox-host: required. It runs the steps around every VM's cloud-hypervisor
 *   (the systemd supervisor refuses a host without it) and applies NAT
 *   networks.
 * - nox-migrate: live and cold migration, and image moves between hosts.
 * - nox-agent: the in-guest agent new VMs get at first boot (SSH keys, the
 *   console key). VMs boot without it, but keys don't sync.
 *
 * nox-gateway is the gateway package's, and nox-console-agent belongs to nox
 * (an optional web console): neither is vm's.
 *
 * Where they come from is a URL template (`helperSource`): the public release
 * by default, or any mirror: a self-hosted copy, or, where nox is in use, a
 * nox UI (`/api/v1/agent/download/...`). Whatever the source, every download is checked
 * against a SHA-256 before it is put in place: vm's own pins, or the ones a
 * caller supplies for builds of their own (`helperChecksums`). A mismatch is
 * refused, and the host keeps the copy it had.
 *
 * @module
 */
import { z } from "npm:zod@4";
import type { Runner } from "../../_lib/host/exec.ts";
import type { Arch } from "./artifacts.ts";
import { ensureArtifact } from "./install.ts";
import { MIGRATE_BIN } from "./migrate.ts";
import { HOST_BIN } from "../../_lib/host/components.ts";
import { optRoot } from "../../_lib/host/paths.ts";

/** The helpers vm installs, in install order. */
export const HELPERS = ["nox-host", "nox-migrate", "nox-agent"] as const;
/** One of vm's host helpers. */
export type Helper = typeof HELPERS[number];

/** Where each helper goes on a host: under vm's root, under the helper's own name (the binaries keep the names they were built with). */
export const HELPER_PATHS: Record<Helper, string> = {
  "nox-host": HOST_BIN,
  "nox-migrate": MIGRATE_BIN,
  // Kept here rather than imported from consoleagent.ts, which imports this module's neighbours.
  "nox-agent": `${optRoot()}/nox-agent/nox-agent`,
};

/** Each helper's short name, `{kind}` in a template (a nox UI mirror also serves it under `/api/v1/agent/download/<kind>/<arch>`). */
export const HELPER_KINDS: Record<Helper, string> = {
  "nox-host": "host",
  "nox-migrate": "migrate",
  "nox-agent": "guest",
};

/** A release's file name for a helper and architecture, as the build scripts name it. */
export function helperFile(helper: Helper, arch: Arch): string {
  return `${helper}-linux-${arch}`;
}

/**
 * The public release vm installs from unless told otherwise. `{version}` is
 * the release, `{helper}` nox-host / nox-migrate / nox-agent, `{kind}` host /
 * migrate / guest, `{arch}` x86_64 / aarch64.
 */
export const DEFAULT_HELPER_SOURCE =
  "https://git.nytra.io/ehazlett/swamp-extensions/releases/download/vm-helpers-{version}/{helper}-linux-{arch}";

/** Optional, where nox is in use: `nox:<ui url>` stands for this template with the UI's URL in front. */
export const NOX_MIRROR_PATH = "/api/v1/agent/download/{kind}/{arch}";

/** A pinned helper release: the commit of nox's source it was built from and each file's SHA-256. */
export interface HelperRelease {
  /** Commit of nox's source the binaries were built from (the builds are reproducible). */
  noxCommit: string;
  /** Go toolchain they were built with; a mirror's builds match only with the same one. */
  go: string;
  /** SHA-256 (hex) per file, keyed by `helperFile`. */
  sha256: Record<string, string>;
}

/**
 * Helper releases vm knows, oldest first; the last is the latest. Built by
 * scripts/release-vm-helpers.sh from the commit of nox's source named. Builds
 * of that commit elsewhere with the same Go toolchain (nox's own deploy.sh
 * build:host / build:migrate / build:guest included) are byte-identical, so a
 * mirror serving them passes these pins.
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
};

/** The newest pinned helper release (what a new host and `host.upgrade` get). */
export const LATEST_HELPER_VERSION = Object.keys(HELPER_RELEASES).at(-1)!;

const FILE_KEY = /^nox-(host|migrate|agent)-linux-(x86_64|aarch64)$/;

/** Checksums for builds of one's own, keyed like the release files. */
export const HelperChecksumsSchema = z.record(
  z.string().regex(FILE_KEY, "keys are <helper>-linux-<arch>"),
  z.string().regex(/^[a-f0-9]{64}$/, "values are SHA-256 hex digests"),
);
export type HelperChecksums = z.infer<typeof HelperChecksumsSchema>;

/** A release label: what `{version}` becomes in a URL. */
export const HelperVersionSchema = z.string().regex(
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
  "letters, digits, '.', '_' and '-'",
);

/**
 * Vet a source template: an http(s) URL with no whitespace or quotes that
 * names each helper apart (`{helper}` or `{kind}`), so one URL can't stand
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
 * Turn what a caller passed as `helperSource` into a template: `default` (or
 * empty) is the public release, `nox:<ui url>` a nox UI's mirror (optional,
 * where nox is in use), anything else a
 * template as is.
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

/** One helper download: where from, the checksum it must have, and where it goes. */
export interface HelperDownload {
  helper: Helper;
  url: string;
  sha256: string;
  dest: string;
}

/**
 * The downloads that put `version` of every helper on an `arch` host from
 * `template`. A file's checksum is the caller's (`checksums`) when given,
 * vm's pin otherwise; with neither, it refuses, since nothing unverified is
 * ever installed.
 */
export function helperPlan(opts: {
  version: string;
  template: string;
  arch: Arch;
  checksums?: HelperChecksums | null;
  dests?: Partial<Record<Helper, string>>;
}): HelperDownload[] {
  const version = HelperVersionSchema.parse(opts.version);
  const template = checkHelperSource(opts.template);
  const pinned = HELPER_RELEASES[version]?.sha256 ?? {};
  return HELPERS.map((helper) => {
    const file = helperFile(helper, opts.arch);
    const sha256 = opts.checksums?.[file] ?? pinned[file];
    if (!sha256) {
      throw new Error(
        `no checksum for ${file} at helper version ${version}: vm pins ${
          Object.keys(HELPER_RELEASES).join(", ")
        }; for other builds pass helperChecksums`,
      );
    }
    const url = template
      .replaceAll("{version}", version)
      .replaceAll("{helper}", helper)
      .replaceAll("{kind}", HELPER_KINDS[helper])
      .replaceAll("{arch}", opts.arch);
    return {
      helper,
      url,
      sha256,
      dest: opts.dests?.[helper] ?? HELPER_PATHS[helper],
    };
  });
}

/**
 * Put every planned helper in place: a file already carrying its checksum
 * stays; otherwise it is downloaded beside its destination, verified and
 * renamed over it. A mismatch throws before anything replaces the old copy.
 * Returns what changed.
 */
export async function installHelpers(
  runner: Runner,
  plan: HelperDownload[],
  caFile: string | null = null,
): Promise<string[]> {
  const changed: string[] = [];
  for (const d of plan) {
    if (
      await ensureArtifact(
        runner,
        { url: d.url, sha256: d.sha256 },
        d.dest,
        0o755,
        caFile,
      )
    ) changed.push(d.dest);
  }
  return changed;
}

/** Each helper against its expected checksum: pinned, another build, or not there. */
export type HelperState = "pinned" | "other" | "missing";

/** The helper settings a host keeps in host.json. */
export interface HelperSettings {
  /** Release the host keeps. */
  helperVersion: string;
  /** Template chosen for this host; null when none was ever chosen. */
  helperSource: string | null;
  /** Checksums for builds of one's own; null for vm's pins. */
  helperChecksums: HelperChecksums | null;
  /** PEM of a private CA the source's certificate is signed by; null: publicly trusted (or, for a nox UI mirror on a host running nox's console agent, that agent's CA). */
  helperCaCert: string | null;
}

/** What install and upgrade callers may pass about helpers (empty: unchanged). */
export interface HelperArgs {
  helperSource?: string | null;
  helperChecksums?: HelperChecksums | null;
  helperVersion?: string | null;
  helperCaCert?: string | null;
}

/**
 * The helper settings after an install (`upgrade` false) or an upgrade.
 *
 * - `helperSource`: empty keeps the host's; `default` picks the public
 *   release (and drops checksums of one's own unless new ones come with it);
 *   `nox:<ui url>` a nox UI's mirror; anything else is a template. The host keeps what
 *   it is given, so later upgrades use the same source.
 * - `helperChecksums`, `helperCaCert`: replace the host's when given.
 * - `helperVersion`: taken as given. Otherwise install keeps the host's
 *   release and upgrade moves to the newest pin, never back, and never away
 *   from a release of one's own (custom checksums or an unpinned version): the
 *   caller names the next one.
 */
export function chooseHelpers(
  cfg: HelperSettings,
  args: HelperArgs,
  upgrade: boolean,
): HelperSettings {
  const src = (args.helperSource ?? "").trim();
  const helperSource = src === "" ? cfg.helperSource : resolveHelperSource(src);
  const given = args.helperChecksums && Object.keys(args.helperChecksums).length
    ? HelperChecksumsSchema.parse(args.helperChecksums)
    : null;
  const helperChecksums = given ??
    (src === "default" ? null : cfg.helperChecksums);
  const ca = (args.helperCaCert ?? "").trim();
  const helperCaCert = ca
    ? checkCaCert(ca)
    : src === "default"
    ? null
    : cfg.helperCaCert;
  let helperVersion = cfg.helperVersion;
  if (args.helperVersion?.trim()) {
    helperVersion = HelperVersionSchema.parse(args.helperVersion.trim());
  } else if (upgrade && !helperChecksums) {
    const order = Object.keys(HELPER_RELEASES);
    const at = order.indexOf(cfg.helperVersion);
    if (at !== -1 && at < order.length - 1) {
      helperVersion = LATEST_HELPER_VERSION;
    }
  }
  return { helperVersion, helperSource, helperChecksums, helperCaCert };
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

/**
 * Whether install and upgrade leave the helpers alone: only on a host that
 * nox-bootstrap manages (optional nox interop; it keeps them in step with its
 * nox UI), unless a source was chosen for the host.
 */
export function helpersManagedElsewhere(
  s: HelperSettings,
  bootstrapPresent: boolean,
): boolean {
  return bootstrapPresent && s.helperSource === null;
}

/** The origin (scheme://host:port) of a URL or template, or null. */
export function originOf(url: string): string | null {
  const m = /^(https?:\/\/[^/{}]+)/.exec(url.trim());
  return m ? m[1].toLowerCase() : null;
}
