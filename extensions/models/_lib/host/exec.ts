/**
 * Subprocess execution behind an injectable interface so behavior logic can be
 * unit tested without touching the host.
 *
 * @module
 */

/** Result of a finished subprocess. */
export interface CommandResult {
  /** Process exit code. */
  code: number;
  /** Captured standard output (UTF-8). */
  stdout: string;
  /** Captured standard error (UTF-8). */
  stderr: string;
}

/** Options for a single command invocation. */
export interface RunOptions {
  /** Text piped to the process's stdin. */
  stdin?: string;
  /** Return a non-zero result instead of throwing. */
  allowFailure?: boolean;
  /** Extra environment variables. */
  env?: Record<string, string>;
  /** Cancellation signal. */
  signal?: AbortSignal;
}

/** Runs host commands. Implementations must not use a shell. */
export interface Runner {
  /** Run `cmd` with `args`; throws {@link CommandError} on failure unless `allowFailure`. */
  run(cmd: string, args: string[], opts?: RunOptions): Promise<CommandResult>;
}

/** Thrown when a command exits non-zero (or cannot be spawned). */
export class CommandError extends Error {
  /** Build an error describing the failed command. */
  constructor(
    readonly cmd: string,
    readonly args: string[],
    readonly result: CommandResult,
  ) {
    super(
      `${cmd} ${args.join(" ")} exited ${result.code}: ${
        (result.stderr || result.stdout).trim().slice(0, 2000)
      }`,
    );
    this.name = "CommandError";
  }
}

const decoder = new TextDecoder();

/** {@link Runner} backed by `Deno.Command`. */
export const denoRunner: Runner = {
  async run(cmd, args, opts = {}) {
    let result: CommandResult;
    try {
      // swamp-quality-ignore deno-command: host tools need a subprocess with separate argv, stdin and exit status
      const child = new Deno.Command(cmd, {
        args,
        stdin: opts.stdin !== undefined ? "piped" : "null",
        stdout: "piped",
        stderr: "piped",
        env: opts.env,
        signal: opts.signal,
      }).spawn();
      if (opts.stdin !== undefined) {
        const w = child.stdin.getWriter();
        await w.write(new TextEncoder().encode(opts.stdin));
        await w.close();
      }
      const out = await child.output();
      result = {
        code: out.code,
        stdout: decoder.decode(out.stdout),
        stderr: decoder.decode(out.stderr),
      };
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) {
        result = { code: 127, stdout: "", stderr: `${cmd}: command not found` };
      } else {
        throw err;
      }
    }
    if (result.code !== 0 && !opts.allowFailure) {
      throw new CommandError(cmd, args, result);
    }
    return result;
  },
};

/** Return true when `cmd` resolves on PATH (or is an existing absolute path). */
export async function commandExists(
  runner: Runner,
  cmd: string,
): Promise<boolean> {
  if (cmd.startsWith("/")) return await pathExists(cmd);
  const r = await runner.run("sh", ["-c", 'command -v "$1"', "sh", cmd], {
    allowFailure: true,
  });
  return r.code === 0;
}

/** Return true when `path` exists (follows symlinks). */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    throw err;
  }
}

/** Write `content` to `path` atomically (temp file + rename). */
export async function writeFileAtomic(
  path: string,
  content: string,
  mode = 0o644,
): Promise<void> {
  const tmp = `${path}.tmp-${crypto.randomUUID().slice(0, 8)}`;
  await Deno.writeTextFile(tmp, content, { mode });
  await Deno.chmod(tmp, mode);
  await durableRename(tmp, path);
}

/** Flush a file's data to disk. */
export async function fsyncFile(path: string): Promise<void> {
  const f = await Deno.open(path, { read: true });
  try {
    await f.sync();
  } finally {
    f.close();
  }
}

/** Flush a directory entry (best effort; not every platform allows opening a directory). */
export async function fsyncDir(path: string): Promise<void> {
  try {
    await fsyncFile(path);
  } catch { /* unsupported here */ }
}

/**
 * Flush `tmp`, rename it to `dest` and flush the directory, so a crash leaves
 * either the old file or the complete new one, never an empty one.
 */
export async function durableRename(tmp: string, dest: string): Promise<void> {
  await fsyncFile(tmp);
  await Deno.rename(tmp, dest);
  await fsyncDir(dest.slice(0, dest.lastIndexOf("/")) || "/");
}

/** Write `content` only if it differs from what is on disk. Returns true when changed. */
export async function writeIfChanged(
  path: string,
  content: string,
  mode = 0o644,
): Promise<boolean> {
  try {
    if ((await Deno.readTextFile(path)) === content) return false;
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  await writeFileAtomic(path, content, mode);
  return true;
}

/** Quote a string for safe inclusion in a POSIX shell script. */
export function shQuote(s: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/** Sleep for `ms` milliseconds (abortable). */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error("aborted"));
    }, { once: true });
  });
}
