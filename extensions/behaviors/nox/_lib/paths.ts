/**
 * Host filesystem layout and resource-name rules shared by every type.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { denoRunner, type Runner } from "./exec.ts";

/** Default root for all images, volumes, VM runtime dirs and network scripts. */
export const DEFAULT_DATA_DIR = "/var/lib/nox";

/** Default cloud-hypervisor EFI firmware location. */
export const DEFAULT_FIRMWARE = "/usr/local/share/cloud-hypervisor/CLOUDHV.fd";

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
  const r = root.replace(/\/+$/, "");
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
    throw new Error("/dev/kvm not found: this worker is not a usable hypervisor host");
  }
}

/**
 * True when /dev/kvm is a character device. Checked in a subprocess because
 * the swamp extension sandbox denies Deno direct access to device files.
 */
export async function kvmPresent(runner: Runner = denoRunner): Promise<boolean> {
  return (await runner.run("test", ["-c", "/dev/kvm"], { allowFailure: true })).code === 0;
}
