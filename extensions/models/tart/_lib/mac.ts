/**
 * Facts about the Mac Tart runs on: its hardware and macOS release, and the
 * volume Tart keeps its VMs on.
 *
 * @module
 */
import type { TartHost } from "./host.ts";

/** The volume a path is on, as `df -k` and `mount` report it. */
export type Volume = {
  mountPoint: string;
  device: string;
  /** File system type, e.g. `apfs`. */
  fsType: string | null;
  totalBytes: number;
  freeBytes: number;
};

/**
 * Parse `df -k <path>`: one header, then the path's volume. The mount point is
 * the last field and may contain spaces; it starts at the first `/` after the
 * capacity column (`NN%`).
 */
export function parseDf(text: string): Omit<Volume, "fsType"> {
  const line = text.trim().split("\n").slice(1).find((l) => l.trim() !== "");
  if (!line) throw new Error(`df printed no volume: ${text.trim()}`);
  // macOS: Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on
  const m =
    /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(?:\d+\s+\d+\s+\d+%\s+)?(\/.*)$/
      .exec(line);
  if (!m) throw new Error(`could not read df output: ${line}`);
  return {
    device: m[1],
    totalBytes: Number(m[2]) * 1024,
    freeBytes: Number(m[4]) * 1024,
    mountPoint: m[5],
  };
}

/**
 * The file system type of `mountPoint` from `mount` output, whose lines read
 * `/dev/disk3s1 on /Volumes/External (apfs, local, journaled)`.
 */
export function fsTypeOf(mountText: string, mountPoint: string): string | null {
  for (const line of mountText.split("\n")) {
    const m = /^\S+ on (.+) \(([^,)]+)/.exec(line);
    if (m && m[1] === mountPoint) return m[2].trim();
  }
  return null;
}

/** The volume `path` is on. */
export async function volumeOf(
  host: TartHost,
  path: string,
  timeoutMs: number,
): Promise<Volume> {
  const df = await host.run("/bin/df", ["-k", path], timeoutMs);
  if (df.code !== 0) {
    throw new Error(`df -k ${path} exited ${df.code}: ${df.stderr.trim()}`);
  }
  const v = parseDf(df.stdout);
  const mount = await host.run("/sbin/mount", [], timeoutMs);
  return {
    ...v,
    fsType: mount.code === 0 ? fsTypeOf(mount.stdout, v.mountPoint) : null,
  };
}

/** The Mac's hardware and release. */
export type MacFacts = {
  macosVersion: string | null;
  cpuBrand: string | null;
  cpus: number | null;
  memoryBytes: number | null;
};

/** Read the Mac's hardware and release; a fact that cannot be read is null. */
export async function macFacts(
  host: TartHost,
  timeoutMs: number,
): Promise<MacFacts> {
  const sysctl = async (key: string) => {
    const r = await host.run("/usr/sbin/sysctl", ["-n", key], timeoutMs);
    return r.code === 0 ? r.stdout.trim() || null : null;
  };
  const num = (s: string | null) => {
    const n = Number(s);
    return s !== null && Number.isSafeInteger(n) ? n : null;
  };
  const sw = await host.run("/usr/bin/sw_vers", ["-productVersion"], timeoutMs);
  return {
    macosVersion: sw.code === 0 ? sw.stdout.trim() || null : null,
    cpuBrand: await sysctl("machdep.cpu.brand_string"),
    cpus: num(await sysctl("hw.ncpu")),
    memoryBytes: num(await sysctl("hw.memsize")),
  };
}
