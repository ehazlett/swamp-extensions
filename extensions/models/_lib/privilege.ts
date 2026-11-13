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
  /**
   * The cap-gate capability that would permit the operation, when the caller
   * has one. Granting it is the preferred remedy; the sudoers lines remain
   * the alternative for hosts without cap-gate.
   */
  readonly capability?: string;
  constructor(
    message: string,
    sudoersLine: string,
    exactLine: string,
    noSudo = false,
    capability?: string,
  ) {
    super(message);
    this.name = "PrivilegeError";
    this.sudoersLine = sudoersLine;
    this.exactLine = exactLine;
    this.noSudo = noSudo;
    this.capability = capability;
  }
}

/** What to grant to clear a {@link PrivilegeError}, in one line. */
export function privilegeRemedy(e: PrivilegeError): string {
  if (e.capability !== undefined) {
    return `not granted: capability ${e.capability} in ${CAP_GATE_POLICY} ` +
      `(or, without cap-gate, sudoers ${e.sudoersLine})`;
  }
  return e.noSudo
    ? `sudo is not installed; install it and grant ${e.sudoersLine} (or exactly: ${e.exactLine})`
    : `no sudoers rule: grant ${e.sudoersLine} (or exactly: ${e.exactLine})`;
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

// ---------------------------------------------------------------- cap-gate

/**
 * cap-gate: a root-owned helper that runs named, argument-checked commands
 * ("capabilities") from a root-owned policy. A worker granted only this one
 * program in sudoers can do exactly what the policy names, with arguments the
 * policy constrains, instead of holding a rule for a whole binary.
 */
export const CAP_GATE = "/usr/local/libexec/cap-gate";
/** Where cap-gate reads its policy; named in remedies only. */
export const CAP_GATE_POLICY = "/etc/cap-gate/policy.json";

/** cap-gate's refusals (sysexits): bad argument, not granted, bad policy. */
const CAP_GATE_USAGE = 64;
const CAP_GATE_NOPERM = 77;
const CAP_GATE_CONFIG = 78;

/** A capability to run: its name and arguments, each one value or several. */
export type Capability = {
  name: string;
  args?: Record<string, string | string[]>;
};

/** The legacy form of the same operation, for hosts without the capability. */
export type Fallback = { cmd: string; args: string[] };

/** `name=value` arguments for cap-gate, in a stable order. */
export function capabilityArgv(cap: Capability): string[] {
  const out = [cap.name];
  for (const key of Object.keys(cap.args ?? {}).sort()) {
    const v = cap.args![key];
    for (const one of Array.isArray(v) ? v : [v]) out.push(`${key}=${one}`);
  }
  return out;
}

/**
 * Whether cap-gate is installed, and trustworthy enough to sudo: root-owned and
 * unwritable by others, as are its directories. A cap-gate the worker could
 * replace behind a sudoers rule would be root for the worker, so that is an
 * error, not an absence.
 */
async function capGateInstalled(
  run: Runner,
  timeoutMs: number,
): Promise<boolean> {
  const dir = CAP_GATE.slice(0, CAP_GATE.lastIndexOf("/"));
  for (const path of [CAP_GATE, dir]) {
    let r: CommandResult;
    try {
      r = await run("stat", ["-L", "-c", "%u %a", "--", path], timeoutMs);
    } catch (e) {
      // No GNU stat (macOS): cap-gate is not looked for there yet.
      if (e instanceof Deno.errors.NotFound) return false;
      throw e;
    }
    if (r.code !== 0) return false;
    const [uid, mode] = r.stdout.trim().split(" ");
    const bits = parseInt(mode, 8);
    if (uid !== "0" || Number.isNaN(bits) || (bits & 0o022) !== 0) {
      throw new Error(
        `${path} is not root-owned and unwritable by others (owner ${uid}, mode ${mode}); refusing to run ${CAP_GATE} as root`,
      );
    }
  }
  return true;
}

/** The capabilities granted to this account, or null when cap-gate is unusable. */
async function grantedCapabilities(
  run: Runner,
  timeoutMs: number,
): Promise<Set<string> | null> {
  if (!await capGateInstalled(run, timeoutMs)) return null;
  let r: CommandResult;
  try {
    r = await run("sudo", ["-n", "--", CAP_GATE, "--list"], timeoutMs);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
  // Installed but not yet in sudoers: the host is mid-migration.
  if (r.code !== 0 && NEEDS_GRANT.test(r.stderr)) return null;
  if (r.code !== 0) {
    throw new Error(
      `${CAP_GATE} --list exited ${r.code}: ${
        r.stderr.trim() || r.stdout.trim()
      }`,
    );
  }
  let listed: unknown;
  try {
    listed = JSON.parse(r.stdout);
  } catch {
    throw new Error(`${CAP_GATE} --list printed something other than JSON`);
  }
  const caps = (listed as { capabilities?: { name?: unknown }[] })
    ?.capabilities;
  if (!Array.isArray(caps)) {
    throw new Error(`${CAP_GATE} --list has no capabilities array`);
  }
  return new Set(
    caps.map((c) => c?.name).filter((n): n is string => typeof n === "string"),
  );
}

/**
 * Run a privileged operation as the capability `cap` when this host grants it
 * through cap-gate, and otherwise as `fallback` through {@link runAsRoot}, so a
 * host with a hand-written sudoers rule keeps working while the fleet moves to
 * cap-gate. Root runs `fallback` directly: it needs no helper.
 *
 * A refusal throws {@link PrivilegeError} carrying the capability, so the
 * remedy offered is the narrow grant rather than a rule for the whole binary.
 *
 * The command's environment comes from the capability's definition in the
 * policy; `opts.env` reaches only a command run directly as root.
 */
export async function runCapability(
  run: Runner,
  who: Identity,
  cap: Capability,
  fallback: Fallback,
  timeoutMs: number,
  opts: RunOptions = {},
): Promise<CommandResult> {
  if (who.uid === 0) {
    return await runAsRoot(
      run,
      who,
      fallback.cmd,
      fallback.args,
      timeoutMs,
      opts,
    );
  }
  const granted = await grantedCapabilities(run, timeoutMs);
  if (granted?.has(cap.name)) {
    const argv = capabilityArgv(cap);
    const r = await run("sudo", ["-n", "--", CAP_GATE, ...argv], timeoutMs, {
      onTimeout: opts.onTimeout,
      output: opts.output,
    });
    const fromCapGate = /^cap-gate: /m.test(r.stderr);
    // With output discarded, cap-gate's message is lost, but the list above
    // just granted this capability; no package manager exits 77.
    if (
      r.code === CAP_GATE_NOPERM && (fromCapGate || opts.output === "discard")
    ) {
      throw capabilityRefused(who, cap, fallback, "was revoked while running");
    }
    if (
      fromCapGate && (r.code === CAP_GATE_USAGE || r.code === CAP_GATE_CONFIG)
    ) {
      throw new Error(
        `${CAP_GATE} refused ${cap.name}: ${r.stderr.trim()} ` +
          `(the host's policy and this extension disagree about the capability)`,
      );
    }
    return r;
  }
  try {
    return await runAsRoot(
      run,
      who,
      fallback.cmd,
      fallback.args,
      timeoutMs,
      opts,
    );
  } catch (e) {
    if (!(e instanceof PrivilegeError)) throw e;
    throw capabilityRefused(
      who,
      cap,
      fallback,
      granted === null
        ? "cap-gate is not usable on this host"
        : "is not granted",
      e,
    );
  }
}

function capabilityRefused(
  who: Identity,
  cap: Capability,
  fallback: Fallback,
  why: string,
  legacy?: PrivilegeError,
): PrivilegeError {
  const line = legacy?.sudoersLine ??
    `${who.user} ALL=(root) NOPASSWD: ${fallback.cmd}`;
  const exact = legacy?.exactLine ??
    `${who.user} ALL=(root) NOPASSWD: ${
      [fallback.cmd, ...fallback.args.map(sudoersEscape)].join(" ")
    }`;
  const capGateMissing = why.startsWith("cap-gate");
  return new PrivilegeError(
    `${who.user} may not ${cap.name} as root: ` +
      (capGateMissing
        ? `${why}. Install ${CAP_GATE}, grant ${who.user} ALL=(root) NOPASSWD: ${CAP_GATE}, and grant capability ${cap.name} in ${CAP_GATE_POLICY}`
        : `capability ${cap.name} ${why}; grant it in ${CAP_GATE_POLICY}`) +
      ` (or, without cap-gate, grant in sudoers: ${line})`,
    line,
    exact,
    legacy?.noSudo ?? false,
    cap.name,
  );
}
