/**
 * Sparse raw-file disk operations: create, clone, grow, punch holes, inspect.
 *
 * @module
 */
import type { Runner } from "../../_lib/host/exec.ts";
import { durableRename, fsyncDir, pathExists } from "../../_lib/host/exec.ts";

/** Size information for a sparse file. */
export interface FileUsage {
  /** Apparent (virtual) size in bytes. */
  sizeBytes: number;
  /** Bytes actually allocated on disk. */
  allocatedBytes: number;
}

/** GiB → bytes. */
export const gib = (n: number): number => n * 1024 ** 3;

/** Inspect apparent and allocated size. */
export async function usage(path: string): Promise<FileUsage> {
  const st = await Deno.stat(path);
  return {
    sizeBytes: st.size,
    allocatedBytes: (st.blocks ?? 0) * 512,
  };
}

/** Create a new sparse file of `bytes`. Fails if it already exists. */
export async function createBlank(path: string, bytes: number): Promise<void> {
  const f = await Deno.open(path, {
    write: true,
    createNew: true,
    mode: 0o600,
  });
  try {
    await f.truncate(bytes);
    await f.sync();
  } finally {
    f.close();
  }
  await fsyncDir(path.slice(0, path.lastIndexOf("/")) || "/");
}

/**
 * Copy `src` to `dst` keeping holes, using a reflink when the filesystem
 * supports it (XFS/btrfs). Writes to a temp file and renames.
 */
export async function cloneSparse(
  runner: Runner,
  src: string,
  dst: string,
): Promise<void> {
  if (await pathExists(dst)) throw new Error(`${dst} already exists`);
  const tmp = `${dst}.partial`;
  await Deno.remove(tmp).catch(() => {});
  try {
    await runner.run("cp", ["--sparse=always", "--reflink=auto", src, tmp]);
    await Deno.chmod(tmp, 0o600);
    await durableRename(tmp, dst);
  } catch (e) {
    await Deno.remove(tmp).catch(() => {}); // a failed copy (a full disk) mustn't keep its space
    throw e;
  }
}

/** Grow `path` to `bytes` (sparse). Refuses to shrink. Returns true if changed. */
export async function grow(path: string, bytes: number): Promise<boolean> {
  const { sizeBytes } = await usage(path);
  if (bytes < sizeBytes) {
    throw new Error(
      `refusing to shrink ${path} from ${sizeBytes} to ${bytes} bytes`,
    );
  }
  if (bytes === sizeBytes) return false;
  await Deno.truncate(path, bytes);
  return true;
}

/** Deallocate zero-filled ranges (`fallocate --dig-holes`). */
export async function digHoles(runner: Runner, path: string): Promise<void> {
  await runner.run("fallocate", ["--dig-holes", path]);
}

/**
 * Throw if any process has `path` open (e.g. a running VM). Uses `fuser` in a
 * subprocess because the swamp extension sandbox restricts direct /proc access.
 */
export async function requireUnused(
  runner: Runner,
  path: string,
  what: string,
): Promise<void> {
  if (Deno.build.os !== "linux") return;
  const r = await runner.run("fuser", [path], { allowFailure: true });
  // fuser exits 0 when at least one process uses the file; PIDs go to stdout.
  if (r.code === 0) {
    const pids = r.stdout.trim().split(/\s+/).filter(Boolean).join(", ");
    throw new Error(
      `${what} ${path} is in use by pid(s) ${pids}; stop the VM first`,
    );
  }
}

/** Probe an image with `qemu-img info`. */
export async function qemuImgInfo(
  runner: Runner,
  path: string,
): Promise<{ format: string; virtualSize: number }> {
  const r = await runner.run("qemu-img", ["info", "--output=json", path]);
  const j = JSON.parse(r.stdout) as { format: string; "virtual-size": number };
  return { format: j.format, virtualSize: j["virtual-size"] };
}
