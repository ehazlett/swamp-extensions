/**
 * Pinned, checksummed host artifacts (cloud-hypervisor and its firmware) and
 * their install locations. nox installs into its own prefix so it never
 * replaces binaries or firmware another tool put in /usr/local.
 *
 * @module
 */
import { z } from "npm:zod@4";

/** CPU architectures nox supports (Deno.build.arch values). */
export const Arch = z.enum(["x86_64", "aarch64"]);
/** Supported CPU architecture. */
export type Arch = z.infer<typeof Arch>;

/** Root for nox-installed artifacts. */
export const ARTIFACT_ROOT = "/opt/nox";

/** A downloadable file with its expected SHA-256. */
export interface Artifact {
  /** Download URL. */
  url: string;
  /** Expected SHA-256 (hex). */
  sha256: string;
}

const CH_BASE = "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download";

/** cloud-hypervisor releases nox knows how to install. */
export const CLOUD_HYPERVISOR: Record<string, Record<Arch, { vmm: Artifact; remote: Artifact }>> = {
  "v52.0": {
    x86_64: {
      vmm: {
        url: `${CH_BASE}/v52.0/cloud-hypervisor-static`,
        sha256: "829af01ff075bb96c4f183905134c453a88d68cbabdc6b87df21098842581ee9",
      },
      remote: {
        url: `${CH_BASE}/v52.0/ch-remote-static`,
        sha256: "d4e8709ed3ef8ba5c66d98770342a2d7c3c96174cfa9c5ae9e3e55de999869a3",
      },
    },
    aarch64: {
      vmm: {
        url: `${CH_BASE}/v52.0/cloud-hypervisor-static-aarch64`,
        sha256: "bf004ddc1a148f47caa87ac49a783b8dbd6bf9bc27abe522ed197df7b982d3b1",
      },
      remote: {
        url: `${CH_BASE}/v52.0/ch-remote-static-aarch64`,
        sha256: "94d1dbcae65df9be8e5a2ec6ded9c6f8cbc1b3a0b95f199450146cdb9fb1b5bb",
      },
    },
  },
};

/** Default cloud-hypervisor version. */
export const DEFAULT_CH_VERSION = "v52.0";

const FW_TAG = "ch-97eeb7b09";
const FW_BASE = `https://github.com/cloud-hypervisor/edk2/releases/download/${FW_TAG}`;

/** EFI firmware per architecture (cloud-hypervisor edk2 build). */
export const FIRMWARE: Record<Arch, Artifact & { file: string }> = {
  x86_64: {
    file: "CLOUDHV.fd",
    url: `${FW_BASE}/CLOUDHV.fd`,
    sha256: "dc2fc8f0e43b96712d9fccc52a3a590769606412b3e1bc911d217addd3bef624",
  },
  aarch64: {
    file: "CLOUDHV_EFI.fd",
    url: `${FW_BASE}/CLOUDHV_EFI.fd`,
    sha256: "13cf4eddc44f3fac4e223b54bcf958de99539297fee8b61cca2605ab5b5009fb",
  },
};

/** The architecture this process runs on; throws if unsupported. */
export function hostArch(): Arch {
  const parsed = Arch.safeParse(Deno.build.arch);
  if (!parsed.success) throw new Error(`unsupported architecture: ${Deno.build.arch}`);
  return parsed.data;
}

/** Install paths for a cloud-hypervisor version. */
export function chPaths(version: string): { dir: string; vmm: string; remote: string } {
  const dir = `${ARTIFACT_ROOT}/cloud-hypervisor/${version}`;
  return { dir, vmm: `${dir}/cloud-hypervisor`, remote: `${dir}/ch-remote` };
}

/** Install path of the pinned firmware for `arch`. */
export function firmwarePath(arch: Arch): string {
  return `${ARTIFACT_ROOT}/firmware/${FW_TAG}/${FIRMWARE[arch].file}`;
}
