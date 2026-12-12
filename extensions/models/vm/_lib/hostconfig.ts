/**
 * Per-host settings, kept on the host in `<dataDir>/host.json`: where new VM
 * disks and base images go, and which cloud-hypervisor and firmware builds new
 * or re-applied VM configs use, and which helper release (nox-host,
 * nox-migrate, nox-agent) from which source the host keeps. The host behavior
 * writes it (configure, install, upgrade); VM configs read it. A host without
 * the file runs the defaults.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { DEFAULT_CH_VERSION, DEFAULT_FW_TAG } from "./artifacts.ts";
import {
  HelperChecksumsSchema,
  HelperVersionSchema,
  LATEST_HELPER_VERSION,
} from "./helpers.ts";
import { writeFileAtomic } from "../../_lib/host/exec.ts";
import { AbsPath, layout } from "../../_lib/host/paths.ts";

/** Allowed oversubscription ratios (CPU, memory). */
export const RATIO_LIMITS = {
  cpu: { min: 0.5, max: 16 },
  memory: { min: 0.5, max: 4 },
} as const;

export const OvercommitSchema = z.object({
  cpu: z.number().min(RATIO_LIMITS.cpu.min).max(RATIO_LIMITS.cpu.max)
    .describe(
      "vCPUs VMs may be given per physical core (1.5 = 12 vCPUs on 8 cores)",
    ),
  memory: z.number().min(RATIO_LIMITS.memory.min).max(RATIO_LIMITS.memory.max)
    .describe(
      "Guest memory VMs may be given per byte of host memory (below 1 keeps headroom for the host)",
    ),
});
export type Overcommit = z.infer<typeof OvercommitSchema>;

export const HostConfigSchema = z.object({
  storageDir: AbsPath.describe(
    "Root for new VM disks (<dir>/volumes) and base images (<dir>/images)",
  ),
  cloudHypervisorVersion: z.string(),
  firmwareTag: z.string(),
  helperVersion: HelperVersionSchema.describe(
    "Helper release (nox-host, nox-migrate, nox-agent) the host keeps",
  ),
  helperSource: z.string().nullable().describe(
    "URL template the helpers come from (null: the public release)",
  ),
  helperChecksums: HelperChecksumsSchema.nullable().describe(
    "Checksums for helper builds of one's own (null: vm's pins)",
  ),
  helperCaCert: z.string().nullable().describe(
    "PEM of the private CA the helper source's certificate is signed by (null: none)",
  ),
  overcommit: OvercommitSchema.describe(
    "Oversubscription ratios: how much VMs may be given relative to the hardware",
  ),
  updatedAt: z.string().nullable(),
});
export type HostConfig = z.infer<typeof HostConfigSchema>;

export function hostConfigPath(dataDir: string): string {
  return `${layout(dataDir).root}/host.json`;
}

/** The host's settings, or the defaults when it has none. */
export async function readHostConfig(dataDir: string): Promise<HostConfig> {
  const defaults: HostConfig = {
    storageDir: layout(dataDir).root,
    cloudHypervisorVersion: DEFAULT_CH_VERSION,
    firmwareTag: DEFAULT_FW_TAG,
    helperVersion: LATEST_HELPER_VERSION,
    helperSource: null,
    helperChecksums: null,
    helperCaCert: null,
    overcommit: { cpu: 1, memory: 1 },
    updatedAt: null,
  };
  let text: string;
  try {
    text = await Deno.readTextFile(hostConfigPath(dataDir));
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return defaults;
    throw err;
  }
  const parsed = HostConfigSchema.partial().safeParse(JSON.parse(text));
  if (!parsed.success) {
    throw new Error(
      `${hostConfigPath(dataDir)} is invalid: ${parsed.error.message}`,
    );
  }
  const merged = {
    ...defaults,
    ...Object.fromEntries(
      Object.entries(parsed.data).filter(([, v]) => v != null),
    ),
  };
  return {
    ...merged,
    overcommit: { ...defaults.overcommit, ...(parsed.data.overcommit ?? {}) },
  };
}

export async function writeHostConfig(
  dataDir: string,
  cfg: Omit<HostConfig, "updatedAt">,
): Promise<HostConfig> {
  const next = { ...cfg, updatedAt: new Date().toISOString() };
  await writeFileAtomic(
    hostConfigPath(dataDir),
    JSON.stringify(next, null, 2) + "\n",
    0o644,
  );
  return next;
}

/** System locations that must never hold VM storage. */
const FORBIDDEN = [
  "/",
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/lib",
  "/lib64",
  "/proc",
  "/run",
  "/sbin",
  "/sys",
  "/usr",
  "/tmp",
];

/**
 * Normalise and vet a storage path. Exported for tests. Rejects relative
 * paths, `..`, and system directories (and anything inside /proc, /sys, /dev,
 * /run, /boot, /etc, /usr).
 */
export function checkStorageDir(path: string): string {
  const p = path.trim().replace(/\/+$/, "") || "/";
  if (!p.startsWith("/")) throw new Error("storage path must be absolute");
  if (p.split("/").some((s) => s === ".." || s === ".")) {
    throw new Error("storage path must not contain . or ..");
  }
  if (!/^[A-Za-z0-9._\/-]+$/.test(p)) {
    throw new Error(
      "storage path may only use letters, digits, '.', '_', '-' and '/'",
    );
  }
  if (FORBIDDEN.includes(p)) throw new Error(`${p} is a system directory`);
  for (
    const sys of ["/proc", "/sys", "/dev", "/run", "/boot", "/etc", "/usr"]
  ) {
    if (p.startsWith(sys + "/")) {
      throw new Error(
        `storage path must not be under ${sys}`,
      );
    }
  }
  return p;
}

/** Round a ratio to 2 decimals and check it's allowed. Exported for tests. */
export function checkRatio(kind: keyof typeof RATIO_LIMITS, v: number): number {
  const r = Math.round(v * 100) / 100;
  const { min, max } = RATIO_LIMITS[kind];
  if (!Number.isFinite(r) || r < min || r > max) {
    throw new Error(
      `${kind} ratio must be between ${min} and ${max} (got ${v})`,
    );
  }
  return r;
}

/** What VMs may be given on a host: the hardware times the ratios. */
export function effectiveCapacity(
  cpus: number,
  memoryBytes: number,
  o: Overcommit,
): { vcpus: number; memoryMb: number } {
  return {
    vcpus: Math.floor(cpus * o.cpu),
    memoryMb: Math.floor((memoryBytes / 1048576) * o.memory),
  };
}
