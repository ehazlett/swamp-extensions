/**
 * The host helpers (nox-host, nox-migrate, nox-gateway, ...; built from nox's
 * source) as every host-side package finds them. They install under vm's root
 * (/opt/vm; /opt/nox before a host moved), from the pinned helper release
 * (release.ts). On a host nox manages, the nox UI it joined through (the
 * console agent's config) also serves their binaries.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { durableRename, type Runner } from "./exec.ts";
import { hostRoots, OLD_OPT_DIR, optRoot } from "./paths.ts";
import {
  checkCaCert,
  ensureArtifact,
  HELPER_RELEASES,
  latestReleaseWith,
  releaseFile,
  releaseUrl,
  resolveHelperSource,
  Sha256Schema,
} from "./release.ts";

/** CPU architectures the helpers are built for (Deno.build.arch values). */
export const Arch = z.enum(["x86_64", "aarch64"]);
/** Supported CPU architecture. */
export type Arch = z.infer<typeof Arch>;

/** The architecture this process runs on; throws if unsupported. */
export function hostArch(): Arch {
  const parsed = Arch.safeParse(Deno.build.arch);
  if (!parsed.success) {
    throw new Error(`unsupported architecture: ${Deno.build.arch}`);
  }
  return parsed.data;
}

/** The console agent's config dir; its config.json names the nox UI it uses. */
export const AGENT_ETC = "/etc/nox-console-agent";

/**
 * nox-host: applies this host's networks and runs the steps around a VM's
 * cloud-hypervisor (vm's host install puts it here, or nox-bootstrap does).
 * Under vm's root, /opt/vm, or /opt/nox on a host that hasn't moved yet:
 * worked out when this module loads, which stays right after a move, since
 * the old root is then a symlink to the new one.
 */
export const HOST_BIN = `${optRoot()}/nox-host/nox-host`;

/**
 * Where nox-bootstrap puts nox-gateway (on a host vm moved, /opt/nox is a
 * symlink to /opt/vm, so this reaches /opt/vm/nox-gateway too).
 */
export const OLD_GATEWAY_BINARY = `${OLD_OPT_DIR}/nox-gateway/nox-gateway`;

/**
 * Where nox-gateway's binary is on this host: where nox-bootstrap put it when
 * a copy is there (so a unit naming that path stays as it is), else under
 * vm's root (/opt/vm/nox-gateway/nox-gateway, or /opt/nox/… on a host that
 * hasn't moved). Worked out at each call, since fetching it can create it.
 */
export function gatewayBin(): string {
  if (hostRoots.exists(OLD_GATEWAY_BINARY)) return OLD_GATEWAY_BINARY;
  return `${optRoot()}/nox-gateway/nox-gateway`;
}

/**
 * Download a binary to `dest`, over the copy that is there. Behaviors with
 * different locks can fetch the same one on a host at once, so each download
 * has a temporary file of its own, beside `dest` so the rename stays on one
 * filesystem. Returns null, or curl's error when the download fails (the old
 * copy stays then); anything else that goes wrong throws.
 */
export async function downloadBinary(
  runner: Runner,
  url: string,
  caFile: string | null,
  dest: string,
): Promise<string | null> {
  await Deno.mkdir(dest.replace(/\/[^/]+$/, ""), {
    recursive: true,
    mode: 0o755,
  });
  const tmp = `${dest}.download-${crypto.randomUUID()}`;
  try {
    const r = await runner.run("curl", [
      "-fsSL",
      "--retry",
      "3",
      ...(caFile ? ["--cacert", caFile] : []),
      "-o",
      tmp,
      url,
    ], { allowFailure: true });
    if (r.code !== 0) return r.stderr.trim() || `curl exited ${r.code}`;
    await Deno.chmod(tmp, 0o755);
    await durableRename(tmp, dest);
    return null;
  } finally {
    await Deno.remove(tmp).catch(() => {}); // already renamed after a success
  }
}

/**
 * Download nox-gateway from a nox UI (the one the console agent uses) and put
 * it in place. Returns a line for the log; never throws for a UI that doesn't
 * serve it.
 */
export async function fetchGateway(
  runner: Runner,
  url: string,
  caFile: string | null,
): Promise<string> {
  const dest = gatewayBin();
  const error = await downloadBinary(
    runner,
    `${url}/api/v1/agent/download/gateway/${hostArch()}`,
    caFile,
    dest,
  );
  if (error !== null) {
    return `nox-gateway not available from ${url} (${error.slice(0, 120)})`;
  }
  return `${dest} (${hostArch()})`;
}

/** Where a release's nox-gateway comes from (every field optional). */
export interface GatewayRelease {
  /** 'default' or empty (the public helper release), 'nox:<ui url>' (a nox UI's mirror), or a URL template ({version}, {helper}, {kind}, {arch}). */
  source?: string | null;
  /** Release ({version}); empty: the newest pinned release with nox-gateway. */
  version?: string | null;
  /** SHA-256 of a build of one's own; empty: the release's pin. */
  sha256?: string | null;
  /** PEM of a private CA the source's certificate is signed by. */
  caCert?: string | null;
}

/**
 * The download that puts a release's nox-gateway on an `arch` host. Its
 * checksum is the caller's when given, else the release's pin; with neither
 * it refuses, since nothing unverified is installed.
 */
export function gatewayDownload(
  r: GatewayRelease,
  arch: Arch,
): { url: string; sha256: string; version: string } {
  const template = resolveHelperSource(r.source);
  const own = (r.sha256 ?? "").trim();
  const sha = own ? Sha256Schema.parse(own) : null;
  const latest = latestReleaseWith("nox-gateway");
  const version = (r.version ?? "").trim() || latest;
  if (!version) throw new Error("no pinned helper release has nox-gateway");
  const pin = HELPER_RELEASES[version]
    ?.sha256[releaseFile("nox-gateway", arch)];
  const sha256 = sha ?? pin;
  if (!sha256) {
    throw new Error(
      `no checksum for ${
        releaseFile("nox-gateway", arch)
      } at helper version ${version} (pinned with nox-gateway: ${latest}); for other builds pass its sha256`,
    );
  }
  return {
    url: releaseUrl(template, version, "nox-gateway", arch),
    sha256,
    version,
  };
}

/**
 * Put a release's nox-gateway in place (checksum verified; a copy that
 * already matches stays). Returns a line for the log.
 */
export async function installGatewayRelease(
  runner: Runner,
  r: GatewayRelease,
): Promise<string> {
  const arch = hostArch();
  const d = gatewayDownload(r, arch);
  const dest = gatewayBin();
  const pem = (r.caCert ?? "").trim();
  let caFile: string | null = null;
  if (pem) {
    caFile = await Deno.makeTempFile({ suffix: ".crt" });
    await Deno.writeTextFile(caFile, checkCaCert(pem));
  }
  try {
    const changed = await ensureArtifact(
      runner,
      { url: d.url, sha256: d.sha256 },
      dest,
      0o755,
      caFile,
    );
    return changed
      ? `${dest} (${arch}) from ${d.url}`
      : `${dest} already matches ${d.url}`;
  } finally {
    if (caFile) await Deno.remove(caFile).catch(() => {});
  }
}

/** The nox UI URL and CA file the console agent was installed with, if it's here. */
export async function agentSource(): Promise<
  { url: string; caFile: string | null } | null
> {
  try {
    const c = JSON.parse(await Deno.readTextFile(`${AGENT_ETC}/config.json`));
    if (typeof c.url !== "string") return null;
    let caFile: string | null = `${AGENT_ETC}/ca.crt`;
    try {
      await Deno.stat(caFile);
    } catch {
      caFile = null;
    }
    return { url: c.url, caFile };
  } catch {
    return null;
  }
}
