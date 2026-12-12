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
 * nox-gateway is the gateway package's (it ships in the same release, see
 * `_lib/host/release.ts`), and nox-console-agent belongs to nox (an optional
 * web console): neither is vm's.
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
import {
  checkCaCert,
  checkHelperSource,
  DEFAULT_HELPER_SOURCE,
  HELPER_RELEASES,
  type HelperRelease,
  HelperVersionSchema,
  LATEST_HELPER_VERSION,
  NOX_MIRROR_PATH,
  RELEASE_KINDS,
  releaseFile,
  releaseUrl,
  resolveHelperSource,
} from "../../_lib/host/release.ts";

// The release (its pins, source templates and checks) is shared with the
// gateway package, whose nox-gateway ships in the same release.
export {
  checkCaCert,
  checkHelperSource,
  DEFAULT_HELPER_SOURCE,
  HELPER_RELEASES,
  type HelperRelease,
  HelperVersionSchema,
  LATEST_HELPER_VERSION,
  NOX_MIRROR_PATH,
  resolveHelperSource,
};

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
  "nox-host": RELEASE_KINDS["nox-host"],
  "nox-migrate": RELEASE_KINDS["nox-migrate"],
  "nox-agent": RELEASE_KINDS["nox-agent"],
};

/** A release's file name for a helper and architecture, as the build scripts name it. */
export function helperFile(helper: Helper, arch: Arch): string {
  return releaseFile(helper, arch);
}

const FILE_KEY = /^nox-(host|migrate|agent)-linux-(x86_64|aarch64)$/;

/** Checksums for builds of one's own, keyed like the release files. */
export const HelperChecksumsSchema = z.record(
  z.string().regex(FILE_KEY, "keys are <helper>-linux-<arch>"),
  z.string().regex(/^[a-f0-9]{64}$/, "values are SHA-256 hex digests"),
);
export type HelperChecksums = z.infer<typeof HelperChecksumsSchema>;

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
    const url = releaseUrl(template, version, helper, opts.arch);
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
