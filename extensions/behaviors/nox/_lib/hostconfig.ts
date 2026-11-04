/**
 * Per-host settings, kept on the host in `<dataDir>/host.json`: where new VM
 * disks and base images go, and which cloud-hypervisor and firmware builds new
 * or re-applied VM configs use. The host behavior writes it (configure,
 * upgrade); VM configs read it. A host without the file runs the defaults.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { DEFAULT_CH_VERSION, DEFAULT_FW_TAG } from "./artifacts.ts";
import { writeFileAtomic } from "./exec.ts";
import { AbsPath, layout } from "./paths.ts";

export const HostConfigSchema = z.object({
  storageDir: AbsPath.describe("Root for new VM disks (<dir>/volumes) and base images (<dir>/images)"),
  cloudHypervisorVersion: z.string(),
  firmwareTag: z.string(),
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
  if (!parsed.success) throw new Error(`${hostConfigPath(dataDir)} is invalid: ${parsed.error.message}`);
  return { ...defaults, ...Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v != null)) };
}

export async function writeHostConfig(dataDir: string, cfg: Omit<HostConfig, "updatedAt">): Promise<HostConfig> {
  const next = { ...cfg, updatedAt: new Date().toISOString() };
  await writeFileAtomic(hostConfigPath(dataDir), JSON.stringify(next, null, 2) + "\n", 0o644);
  return next;
}

/** System locations that must never hold VM storage. */
const FORBIDDEN = ["/", "/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/proc", "/run", "/sbin", "/sys", "/usr", "/tmp"];

/**
 * Normalise and vet a storage path. Exported for tests. Rejects relative
 * paths, `..`, and system directories (and anything inside /proc, /sys, /dev,
 * /run, /boot, /etc, /usr).
 */
export function checkStorageDir(path: string): string {
  const p = path.trim().replace(/\/+$/, "") || "/";
  if (!p.startsWith("/")) throw new Error("storage path must be absolute");
  if (p.split("/").some((s) => s === ".." || s === ".")) throw new Error("storage path must not contain . or ..");
  if (!/^[A-Za-z0-9._\/-]+$/.test(p)) throw new Error("storage path may only use letters, digits, '.', '_', '-' and '/'");
  if (FORBIDDEN.includes(p)) throw new Error(`${p} is a system directory`);
  for (const sys of ["/proc", "/sys", "/dev", "/run", "/boot", "/etc", "/usr"]) {
    if (p.startsWith(sys + "/")) throw new Error(`storage path must not be under ${sys}`);
  }
  return p;
}
