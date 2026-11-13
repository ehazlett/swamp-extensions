/**
 * Running a command as root from an unprivileged swamp worker.
 *
 * A worker should not run as root: a compromised worker then exposes only
 * what was dispatched to it, not the whole host. Commands that change the host
 * are escalated with `sudo -n`, granted per command by a sudoers drop-in, and
 * nothing else is. `-n` never prompts, so a missing rule fails at once with a
 * classified error that names the rule to add, instead of a method blocked
 * until its timeout.
 *
 * Shared by the `@ehazlett/node/*` packages; the swamp packager bundles a copy
 * into each published extension.
 *
 * @module
 */
import type { CommandResult, RunOptions } from "./command.ts";

/** Runs a command without a shell; must reject once `timeoutMs` elapses. */
export type Runner = (
  cmd: string,
  args: string[],
  timeoutMs: number,
  opts?: RunOptions,
) => Promise<CommandResult>;

/** Who the worker runs as. */
export type Identity = {
  /** Numeric user id; 0 is root. */
  uid: number;
  /** Account name, for the sudoers line. */
  user: string;
};

/** The account this process runs as, from `id`. */
export async function identity(
  run: Runner,
  timeoutMs: number,
): Promise<Identity> {
  const [u, n] = await Promise.all([
    run("id", ["-u"], timeoutMs),
    run("id", ["-un"], timeoutMs),
  ]);
  const uid = Number(u.stdout.trim());
  const user = n.stdout.trim();
  if (u.code !== 0 || !Number.isSafeInteger(uid) || uid < 0) {
    throw new Error(`id -u failed: ${u.stderr.trim() || u.stdout.trim()}`);
  }
  if (n.code !== 0 || user === "") {
    throw new Error(`id -un failed: ${n.stderr.trim()}`);
  }
  return { uid, user };
}

/**
 * What sudo prints when it will not run a command without a password. sudo
 * says only that a password is required, identically for an account absent
 * from sudoers, a rule without NOPASSWD, and a rule that does not cover the
 * command. sudo-rs, the default sudo from Ubuntu 25.10, words both cases
 * differently: "I'm afraid I can't do that" for a command no rule covers, and
 * "interactive authentication is required" for a rule without NOPASSWD.
 */
const NEEDS_GRANT =
  /a password is required|a terminal is required|is not allowed to (run|execute)|you must have a tty|not in the sudoers file|may not run sudo|I'm afraid I can't do that|interactive authentication is required/i;

/** Raised when sudo refuses a command for want of a sudoers rule. */
export class PrivilegeError extends Error {
  /** The sudoers line that would permit the binary with any arguments. */
  readonly sudoersLine: string;
  /** The narrower line that permits exactly the command that was refused. */
  readonly exactLine: string;
  /** Whether sudo itself is missing, rather than a rule. */
  readonly noSudo: boolean;
  constructor(
    message: string,
    sudoersLine: string,
    exactLine: string,
    noSudo = false,
  ) {
    super(message);
    this.name = "PrivilegeError";
    this.sudoersLine = sudoersLine;
    this.exactLine = exactLine;
    this.noSudo = noSudo;
  }
}

/** `arg` escaped for a sudoers command line, where `\\ , : =` are special. */
export function sudoersEscape(arg: string): string {
  return arg.replace(/[\\,:=]/g, (c) => `\\${c}`);
}

/**
 * Run `cmd` as root: directly when already root, else through `sudo -n` with
 * `cmd` resolved to an absolute path (sudoers rules name binaries by path).
 * A refusal for want of a rule throws {@link PrivilegeError} naming the line
 * to grant; any other result is returned for the caller to judge.
 *
 * sudo resets the environment, so anything a command needs must be passed as
 * arguments, not variables.
 */
export async function runAsRoot(
  run: Runner,
  who: Identity,
  cmd: string,
  args: string[],
  timeoutMs: number,
  opts: RunOptions = {},
): Promise<CommandResult> {
  const path = cmd.startsWith("/")
    ? cmd
    : await trustedPath(run, cmd, timeoutMs);
  // sudo resets the environment, so variables reach the command only when it
  // runs directly as root.
  if (who.uid === 0) return await run(path, args, timeoutMs, opts);
  const line = `${who.user} ALL=(root) NOPASSWD: ${path}`;
  const exact = `${who.user} ALL=(root) NOPASSWD: ${
    [path, ...args.map(sudoersEscape)].join(" ")
  }`;
  const refused = () =>
    new PrivilegeError(
      `${who.user} may not run ${path} as root without a password. ` +
        `Grant it in a sudoers drop-in (visudo -f /etc/sudoers.d/swamp-worker): ${line} ` +
        `(or, for exactly this command only: ${exact})`,
      line,
      exact,
    );
  let r: CommandResult;
  try {
    if (opts.output === "discard") {
      // With output discarded, sudo's refusal would be lost too, so ask
      // first: `sudo -l <command>` runs nothing and exits non-zero unless
      // the command is permitted without a password.
      const may = await run(
        "sudo",
        ["-n", "-l", "--", path, ...args],
        timeoutMs,
      );
      if (may.code !== 0) {
        if (/tty/i.test(may.stderr)) {
          throw new PrivilegeError(
            `sudo on this host requires a terminal (Defaults requiretty), which a worker never has; exempt ${who.user} with: Defaults:${who.user} !requiretty`,
            line,
            exact,
          );
        }
        throw refused();
      }
    }
    r = await run("sudo", ["-n", "--", path, ...args], timeoutMs, {
      onTimeout: opts.onTimeout,
      output: opts.output,
    });
  } catch (e) {
    if (e instanceof PrivilegeError) throw e;
    if (e instanceof Deno.errors.NotFound) {
      throw new PrivilegeError(
        `${who.user} is not root and sudo is not installed; install sudo and grant: ${line}`,
        line,
        exact,
        true,
      );
    }
    throw e;
  }
  if (r.code !== 0 && NEEDS_GRANT.test(r.stderr)) throw refused();
  return r;
}

/**
 * The directories a privileged binary may come from: sudo's default
 * `secure_path`. The worker's own PATH is not consulted, because it may start
 * with a directory the worker can write to, and a sudoers rule naming a file
 * there would hand the worker root.
 */
export const TRUSTED_DIRS = [
  "/usr/local/sbin",
  "/usr/local/bin",
  "/usr/sbin",
  "/usr/bin",
  "/sbin",
  "/bin",
] as const;

/**
 * The absolute path of system binary `cmd`: the first of {@link TRUSTED_DIRS}
 * holding it as a root-owned file that neither group nor others can write.
 * `cmd` is a fixed name from this code, never user input.
 */
export async function trustedPath(
  run: Runner,
  cmd: string,
  timeoutMs: number,
): Promise<string> {
  if (!/^[A-Za-z0-9._-]+$/.test(cmd)) {
    throw new Error(`not a command name: ${cmd}`);
  }
  const statOf = async (p: string): Promise<string> => {
    const r = await run("stat", ["-L", "-c", "%u %a", "--", p], timeoutMs);
    if (r.code !== 0) {
      throw new Error(
        `cannot check ${p}: stat exited ${r.code}: ${r.stderr.trim()}`,
      );
    }
    return r.stdout;
  };
  for (const dir of TRUSTED_DIRS) {
    const path = `${dir}/${cmd}`;
    let r: CommandResult;
    try {
      // GNU stat; resolution is only needed on Linux, where every macOS
      // binary this package runs is named by absolute path.
      r = await run("stat", ["-L", "-c", "%u %a", "--", path], timeoutMs);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) {
        throw new Error("stat is not installed; cannot locate system binaries");
      }
      throw e;
    }
    if (r.code !== 0) continue;
    // The file, and the directory holding it: a binary in a directory others
    // may write can be replaced by renaming another file over it.
    for (const [what, meta] of [[path, r.stdout], [dir, await statOf(dir)]]) {
      const [uid, mode] = meta.trim().split(" ");
      const bits = parseInt(mode, 8);
      if (uid !== "0" || Number.isNaN(bits) || (bits & 0o022) !== 0) {
        throw new Error(
          `${what} is not root-owned and unwritable by others (owner ${uid}, mode ${mode}); refusing to run ${path} as root`,
        );
      }
    }
    return path;
  }
  throw new Error(`${cmd} is not installed in ${TRUSTED_DIRS.join(", ")}`);
}
