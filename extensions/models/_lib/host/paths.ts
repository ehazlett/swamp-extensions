/**
 * Host filesystem layout and resource-name rules shared by every type.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { denoRunner, type Runner } from "./exec.ts";

/** Default root for all images, volumes, VM runtime dirs and network scripts. */
export const DEFAULT_DATA_DIR = "/var/lib/vm";

/**
 * Where the data root and vm's installed files were before vm's own names.
 * `host install` moves a host off them in place ({@link HostRoots}): each old
 * path is renamed to its new one and stays behind as a symlink to it (or, for
 * a data dir that is a mount point and can't be renamed, the new path becomes
 * a symlink to the old one). Either way, once a host has moved both names
 * reach the same directory.
 */
export const OLD_DATA_DIR = "/var/lib/nox";
/** Root for vm's installed files (cloud-hypervisor, firmware, host helpers). */
export const OPT_DIR = "/opt/vm";
/** {@link OPT_DIR} before vm's own names. */
export const OLD_OPT_DIR = "/opt/nox";

/**
 * How {@link resolveRoot} looks at the host; tests replace `exists`. A check
 * that fails for any reason (no such path, a sandbox that won't stat it)
 * counts as missing.
 */
export const hostRoots = {
  exists(path: string): boolean {
    try {
      Deno.statSync(path);
      return true;
    } catch {
      return false;
    }
  },
};

/**
 * The directory a root that moved from `oldPath` to `newPath` is at on this
 * host: the new one where it exists (a moved or new host), else the old one
 * where that exists (a host not moved yet), else the new one.
 */
export function resolveRoot(newPath: string, oldPath: string): string {
  if (hostRoots.exists(newPath)) return newPath;
  return hostRoots.exists(oldPath) ? oldPath : newPath;
}

/**
 * The data dir a configured one means here: the default means
 * {@link OLD_DATA_DIR} on a host that hasn't moved yet. Anything else,
 * including an explicit `/var/lib/nox` (which reaches the moved dir through
 * its symlink), is taken as given.
 */
export function dataRoot(dir: string): string {
  const d = dir.replace(/\/+$/, "");
  return d === DEFAULT_DATA_DIR
    ? resolveRoot(DEFAULT_DATA_DIR, OLD_DATA_DIR)
    : d;
}

/** vm's installed-files root on this host ({@link OPT_DIR}, or {@link OLD_OPT_DIR} before the move). */
export function optRoot(): string {
  return resolveRoot(OPT_DIR, OLD_OPT_DIR);
}

/**
 * Text with the new roots spelled as the old ones: what a hash of paths is
 * taken over, so a VM's config hash is the same before and after its host
 * moves (and so is a new host's for the same config).
 */
export function oldRootSpelling(text: string): string {
  return text.replaceAll(`${OPT_DIR}/`, `${OLD_OPT_DIR}/`).replaceAll(
    `${DEFAULT_DATA_DIR}/`,
    `${OLD_DATA_DIR}/`,
  );
}

/**
 * Resource names become file names and systemd instance names, so keep them
 * to lowercase DNS-label characters.
 */
export const ResourceName = z.string().regex(
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/,
  "lowercase letters, digits and '-', 1-63 chars, not starting/ending with '-'",
);

/** Absolute host path. */
export const AbsPath = z.string().regex(/^\//, "must be an absolute path");

/** Paths derived from a data dir. */
export interface Layout {
  /** Root data dir. */
  root: string;
  /** Base images dir. */
  images: string;
  /** VM disk volumes dir. */
  volumes: string;
  /** Per-VM runtime dirs. */
  vms: string;
  /** Per-network script dirs. */
  networks: string;
  /** Raw image file for an image name. */
  imagePath(name: string): string;
  /** Volume file for a volume name. */
  volumePath(name: string): string;
  /** Runtime dir for a VM. */
  vmDir(name: string): string;
  /** Script dir for a network. */
  netDir(name: string): string;
}

/** Build the {@link Layout} for `root`. */
export function layout(root: string = DEFAULT_DATA_DIR): Layout {
  const r = dataRoot(root);
  return {
    root: r,
    images: `${r}/images`,
    volumes: `${r}/volumes`,
    vms: `${r}/vms`,
    networks: `${r}/networks`,
    imagePath: (n) => `${r}/images/${n}.raw`,
    volumePath: (n) => `${r}/volumes/${n}.raw`,
    vmDir: (n) => `${r}/vms/${n}`,
    netDir: (n) => `${r}/networks/${n}`,
  };
}

/**
 * Fail fast when a method that mutates hypervisor state is not running on a
 * Linux KVM host — e.g. a `swamp behavior run` executed on the orchestrator
 * instead of a workflow step placed on a worker.
 */
export async function requireHypervisorHost(): Promise<void> {
  if (Deno.build.os !== "linux") {
    throw new Error(
      `this method must run on a Linux KVM host (running on ${Deno.build.os}). ` +
        "Run it from a workflow step placed on a hypervisor worker (target/labels).",
    );
  }
  if (!(await kvmPresent())) {
    throw new Error(
      "/dev/kvm not found: this worker is not a usable hypervisor host",
    );
  }
}

/**
 * True when /dev/kvm is a character device. Checked in a subprocess because
 * the swamp extension sandbox denies Deno direct access to device files.
 */
export async function kvmPresent(
  runner: Runner = denoRunner,
): Promise<boolean> {
  return (await runner.run("test", ["-c", "/dev/kvm"], { allowFailure: true }))
    .code === 0;
}

/**
 * KVM's nested virtualization is on: the loaded kvm_intel or kvm_amd module's `nested` parameter
 * is Y or 1. Only x86_64: cloud-hypervisor's aarch64 nested (a guest EL2) is untested with nox, so
 * an aarch64 host never reports it. Read with cat, like /proc/cpuinfo (the worker may not let the
 * extension read /sys).
 */
export async function nestedKvm(runner: Runner): Promise<boolean> {
  if (Deno.build.arch !== "x86_64") return false;
  for (const mod of ["kvm_intel", "kvm_amd"]) {
    const r = await runner.run(
      "cat",
      [`/sys/module/${mod}/parameters/nested`],
      { allowFailure: true },
    );
    if (r.code === 0 && /^(y|1)$/i.test(r.stdout.trim())) return true;
  }
  return false;
}
