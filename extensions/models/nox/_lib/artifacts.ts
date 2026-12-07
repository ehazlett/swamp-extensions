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

const CH_BASE =
  "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download";

/** cloud-hypervisor releases nox knows how to install. */
export const CLOUD_HYPERVISOR: Record<
  string,
  Record<Arch, { vmm: Artifact; remote: Artifact }>
> = {
  // Checksums are the SHA-256 digests GitHub publishes for each release asset.
  // v55.0 needs a 6.8 or newer host kernel: see CH_MIN_KERNEL.
  "v55.0": {
    x86_64: {
      vmm: {
        url: `${CH_BASE}/v55.0/cloud-hypervisor-static`,
        sha256:
          "ce7133bf535ed5a4e2a63ea1f26025445a5b1241f73ddfb81ff2fbcb2e803a59",
      },
      remote: {
        url: `${CH_BASE}/v55.0/ch-remote-static`,
        sha256:
          "2a77651c6a628a5a0edf9ec07b79a2996104577662489ec670ae65511f17ba69",
      },
    },
    aarch64: {
      vmm: {
        url: `${CH_BASE}/v55.0/cloud-hypervisor-static-aarch64`,
        sha256:
          "446de7552dacc83bc86d1137e7ffa7c2d204cdda4850eac4f2d2666d63c0f697",
      },
      remote: {
        url: `${CH_BASE}/v55.0/ch-remote-static-aarch64`,
        sha256:
          "b637ca7ecba7e1cbe020926a1137504ad59ff7936f005fe593a9d0353e8583fb",
      },
    },
  },
  "v54.0": {
    x86_64: {
      vmm: {
        url: `${CH_BASE}/v54.0/cloud-hypervisor-static`,
        sha256:
          "4f4f98a3d661a40f3e5272627cc895a1b2e525f2f6bedf5f895f9cd21ba5c65b",
      },
      remote: {
        url: `${CH_BASE}/v54.0/ch-remote-static`,
        sha256:
          "acd5be240d5c73373effbe818908fc03e313ec8486237904bff11d93b71b1c83",
      },
    },
    aarch64: {
      vmm: {
        url: `${CH_BASE}/v54.0/cloud-hypervisor-static-aarch64`,
        sha256:
          "e8a6d9786ea678e739f1a386682846e93742dcb9c7b6e3e0c62e3bda6cff0ef3",
      },
      remote: {
        url: `${CH_BASE}/v54.0/ch-remote-static-aarch64`,
        sha256:
          "44521d7415eb45ac3188e1d90ab3b12f689e6548606df779ec87c4fcce297d9e",
      },
    },
  },
  "v52.0": {
    x86_64: {
      vmm: {
        url: `${CH_BASE}/v52.0/cloud-hypervisor-static`,
        sha256:
          "829af01ff075bb96c4f183905134c453a88d68cbabdc6b87df21098842581ee9",
      },
      remote: {
        url: `${CH_BASE}/v52.0/ch-remote-static`,
        sha256:
          "d4e8709ed3ef8ba5c66d98770342a2d7c3c96174cfa9c5ae9e3e55de999869a3",
      },
    },
    aarch64: {
      vmm: {
        url: `${CH_BASE}/v52.0/cloud-hypervisor-static-aarch64`,
        sha256:
          "bf004ddc1a148f47caa87ac49a783b8dbd6bf9bc27abe522ed197df7b982d3b1",
      },
      remote: {
        url: `${CH_BASE}/v52.0/ch-remote-static-aarch64`,
        sha256:
          "94d1dbcae65df9be8e5a2ec6ded9c6f8cbc1b3a0b95f199450146cdb9fb1b5bb",
      },
    },
  },
};

/**
 * cloud-hypervisor version a host runs until it is upgraded (what hosts had
 * before versions were selectable per host). Keep it: hosts without a
 * host.json are on it.
 */
export const DEFAULT_CH_VERSION = "v52.0";

/** Order release tags like "v54.0" / "v51.2" (numeric, not lexical). */
export function compareVersions(a: string, b: string): number {
  const n = (v: string) =>
    v.replace(/^v/, "").split(".").map((x) => Number.parseInt(x, 10) || 0);
  const x = n(a), y = n(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/**
 * Newest cloud-hypervisor nox has pinned. What `host.upgrade` installs is
 * `chComponent(kernel, selected).target`: this, unless the host's kernel is
 * too old for it.
 */
export const LATEST_CH_VERSION = Object.keys(CLOUD_HYPERVISOR).sort(
  compareVersions,
).pop()!;

/**
 * The oldest host kernel ("major.minor") a pinned cloud-hypervisor release
 * supports, for the releases that name one. A release not listed runs on any
 * kernel nox supports. v55.0 dropped support for kernels older than 6.8
 * (cloud-hypervisor #9106).
 */
export const CH_MIN_KERNEL: Record<string, string> = {
  "v55.0": "6.8",
};

/**
 * A pinned release the host's kernel is too old for: the release, the oldest
 * kernel it supports, and the host's kernel release string as given.
 */
export type KernelGate = { version: string; minKernel: string; kernel: string };

/** The leading major.minor of a kernel release string, as integers; null if it has none. */
function kernelVersion(release: string): [number, number] | null {
  const m = /^(\d+)\.(\d+)/.exec(release);
  return m ? [Number.parseInt(m[1], 10), Number.parseInt(m[2], 10)] : null;
}

/**
 * Whether `kernel` (a release string such as "6.8.0-151-generic") can run
 * cloud-hypervisor `version`. Major and minor compare as integers (6.10 is
 * newer than 6.8). A kernel string without a leading major.minor counts as too
 * old for any release that names a minimum.
 */
export function kernelSupports(kernel: string, version: string): boolean {
  const min = CH_MIN_KERNEL[version];
  if (!min) return true;
  const have = kernelVersion(kernel);
  const need = kernelVersion(min)!;
  if (!have) return false;
  return have[0] !== need[0] ? have[0] > need[0] : have[1] >= need[1];
}

/**
 * The cloud-hypervisor decision for a host: the one place that applies the
 * kernel gate, for both host facts and `host.upgrade`.
 *
 * - `latest`: the newest pin this kernel can run.
 * - `target`: what `host.upgrade` selects, the newer of `latest` and
 *   `selected` (never a downgrade).
 * - `updateAvailable`: `target` is newer than `selected`.
 * - `heldBack`: the newest pin, when this kernel is too old for it.
 * - `unsupported`: the selected version, when this kernel is too old for it.
 */
export function chComponent(kernel: string, selected: string): {
  latest: string;
  target: string;
  updateAvailable: boolean;
  heldBack?: KernelGate;
  unsupported?: KernelGate;
} {
  const gate = (version: string): KernelGate => ({
    version,
    minKernel: CH_MIN_KERNEL[version],
    kernel,
  });
  const runnable = Object.keys(CLOUD_HYPERVISOR)
    .filter((v) => kernelSupports(kernel, v))
    .sort(compareVersions);
  // DEFAULT_CH_VERSION names no minimum, so a pin is always runnable.
  const latest = runnable.at(-1) ?? DEFAULT_CH_VERSION;
  const target = compareVersions(latest, selected) >= 0 ? latest : selected;
  return {
    latest,
    target,
    updateAvailable: compareVersions(target, selected) > 0,
    ...(kernelSupports(kernel, LATEST_CH_VERSION)
      ? {}
      : { heldBack: gate(LATEST_CH_VERSION) }),
    ...(kernelSupports(kernel, selected)
      ? {}
      : { unsupported: gate(selected) }),
  };
}

const FW_URL = (tag: string, file: string) =>
  `https://github.com/cloud-hypervisor/edk2/releases/download/${tag}/${file}`;

/** EFI firmware builds (cloud-hypervisor edk2), oldest first; the last is the latest. */
export const FIRMWARE_RELEASES: Record<
  string,
  Record<Arch, Artifact & { file: string }>
> = {
  "ch-97eeb7b09": {
    x86_64: {
      file: "CLOUDHV.fd",
      url: FW_URL("ch-97eeb7b09", "CLOUDHV.fd"),
      sha256:
        "dc2fc8f0e43b96712d9fccc52a3a590769606412b3e1bc911d217addd3bef624",
    },
    aarch64: {
      file: "CLOUDHV_EFI.fd",
      url: FW_URL("ch-97eeb7b09", "CLOUDHV_EFI.fd"),
      sha256:
        "13cf4eddc44f3fac4e223b54bcf958de99539297fee8b61cca2605ab5b5009fb",
    },
  },
};

/** Firmware a host runs until it is upgraded. */
export const DEFAULT_FW_TAG = "ch-97eeb7b09";
/** Newest firmware nox has pinned (insertion order: newest last). */
export const LATEST_FW_TAG = Object.keys(FIRMWARE_RELEASES).pop()!;

/** The default firmware per architecture (kept for callers that predate tags). */
export const FIRMWARE: Record<Arch, Artifact & { file: string }> =
  FIRMWARE_RELEASES[DEFAULT_FW_TAG];

/** The architecture this process runs on; throws if unsupported. */
export function hostArch(): Arch {
  const parsed = Arch.safeParse(Deno.build.arch);
  if (!parsed.success) {
    throw new Error(`unsupported architecture: ${Deno.build.arch}`);
  }
  return parsed.data;
}

/** Install paths for a cloud-hypervisor version. */
export function chPaths(
  version: string,
): { dir: string; vmm: string; remote: string } {
  const dir = `${ARTIFACT_ROOT}/cloud-hypervisor/${version}`;
  return { dir, vmm: `${dir}/cloud-hypervisor`, remote: `${dir}/ch-remote` };
}

/** Install path of firmware build `tag` for `arch`. */
export function firmwarePath(arch: Arch, tag: string = DEFAULT_FW_TAG): string {
  const rel = FIRMWARE_RELEASES[tag];
  if (!rel) {
    throw new Error(
      `unknown firmware ${tag}; known: ${
        Object.keys(FIRMWARE_RELEASES).join(", ")
      }`,
    );
  }
  return `${ARTIFACT_ROOT}/firmware/${tag}/${rel[arch].file}`;
}

/** Versions of a component installed under ARTIFACT_ROOT (directory names). */
export async function installedVersions(
  kind: "cloud-hypervisor" | "firmware",
): Promise<string[]> {
  const out: string[] = [];
  try {
    for await (const e of Deno.readDir(`${ARTIFACT_ROOT}/${kind}`)) {
      if (e.isDirectory) out.push(e.name);
    }
  } catch { /* none yet */ }
  return kind === "cloud-hypervisor" ? out.sort(compareVersions) : out.sort();
}
