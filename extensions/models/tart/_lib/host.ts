/**
 * Everything the tart behaviors need from the Mac they run on, behind one
 * interface so tests can stand in for it.
 *
 * @module
 */
import { commandLocale, runCommand } from "../../_lib/command.ts";
import type { Runner } from "./tart.ts";

/** The machine a behavior runs on. */
export type TartHost = {
  os: string;
  arch: string;
  /** The worker user's home directory. */
  home: string;
  hostname(): string;
  run: Runner;
  /** The worker user's uid. */
  uid(): Promise<number>;
  /** `path` with its symbolic links resolved; null if it is missing. */
  realPath(path: string): Promise<string | null>;
  /** Whether `path` is a directory, a file, or missing. */
  kind(path: string): Promise<"dir" | "file" | null>;
  mkdir(path: string): Promise<void>;
  writeFile(path: string, text: string): Promise<void>;
  /** Remove a file; nothing to do if it is missing. */
  remove(path: string): Promise<void>;
  /** The last `bytes` of a file; empty if it is missing. */
  tail(path: string, bytes: number): Promise<string>;
  now(): Date;
  sleep(ms: number): Promise<void>;
};

const missing = (e: unknown) => e instanceof Deno.errors.NotFound;

/** The real machine this process runs on. */
export function liveHost(): TartHost {
  const locale = commandLocale();
  const run: Runner = (cmd, args, t, opts) =>
    runCommand(cmd, args, t, locale, opts);
  return {
    os: Deno.build.os,
    arch: Deno.build.arch,
    home: Deno.env.get("HOME") ?? "",
    hostname: () => Deno.hostname(),
    run,
    uid: async () => {
      const r = await run("id", ["-u"], 10_000);
      const uid = Number(r.stdout.trim());
      if (r.code !== 0 || !Number.isSafeInteger(uid) || uid < 0) {
        throw new Error(`id -u failed: ${r.stderr.trim()}`);
      }
      return uid;
    },
    realPath: async (path) => {
      try {
        return await Deno.realPath(path);
      } catch (e) {
        if (missing(e)) return null;
        throw e;
      }
    },
    kind: async (path) => {
      try {
        const s = await Deno.stat(path);
        return s.isDirectory ? "dir" : "file";
      } catch (e) {
        if (missing(e)) return null;
        throw e;
      }
    },
    mkdir: (path) => Deno.mkdir(path, { recursive: true, mode: 0o755 }),
    writeFile: async (path, text) => {
      // Written beside and renamed over, so launchd never reads half a plist.
      const tmp = `${path}.tmp`;
      await Deno.writeTextFile(tmp, text, { mode: 0o644 });
      await Deno.rename(tmp, path);
    },
    remove: async (path) => {
      try {
        await Deno.remove(path);
      } catch (e) {
        if (!missing(e)) throw e;
      }
    },
    tail: async (path, bytes) => {
      let f: Deno.FsFile;
      try {
        f = await Deno.open(path);
      } catch (e) {
        if (missing(e)) return "";
        throw e;
      }
      try {
        const size = (await f.stat()).size;
        const start = Math.max(0, size - bytes);
        await f.seek(start, Deno.SeekMode.Start);
        const buf = new Uint8Array(size - start);
        let off = 0;
        while (off < buf.length) {
          const n = await f.read(buf.subarray(off));
          if (n === null) break;
          off += n;
        }
        return new TextDecoder().decode(buf.subarray(0, off));
      } finally {
        f.close();
      }
    },
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}
