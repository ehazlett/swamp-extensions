/**
 * Running host commands from a model: bounded in time, without a shell, with a
 * fixed locale so output parses the same everywhere.
 *
 * Shared by the `@ehazlett/node/*` packages; the swamp packager bundles a copy
 * into each published extension.
 *
 * @module
 */

/** Result of running one external command. */
export type CommandResult = {
  /** Process exit code. */
  code: number;
  /** Captured standard output. */
  stdout: string;
  /** Captured standard error. */
  stderr: string;
};

/** How {@link runCommand} runs a command. */
export type RunOptions = {
  /** Extra environment variables, on top of the fixed locale. */
  env?: Record<string, string>;
  /**
   * What to do when the timeout passes. `kill` (the default) sends SIGKILL.
   * `abandon` leaves the process running and only stops waiting: for a
   * package transaction, where a kill can leave the package database broken
   * — and through sudo would not reach the root process anyway.
   */
  onTimeout?: "kill" | "abandon";
  /**
   * `capture` (the default) pipes stdout and stderr back. `discard` connects
   * them to /dev/null instead: a process that may outlive this one must not
   * write to pipes this process owns, since once it exits the next write
   * fails, and dpkg treats that as fatal mid-transaction.
   */
  output?: "capture" | "discard";
  /**
   * Text to write to the command's standard input, which is then closed.
   * Unset, standard input is /dev/null. For secrets, which would show in the
   * process list as arguments.
   */
  stdin?: string;
};

/** Raised when a command outlives its timeout. */
export class CommandTimeout extends Error {
  /** Whether the process was left running (`onTimeout: "abandon"`). */
  readonly stillRunning: boolean;
  constructor(message: string, stillRunning: boolean) {
    super(message);
    this.name = "CommandTimeout";
    this.stillRunning = stillRunning;
  }
}

/**
 * Commands abandoned after a timeout whose output pipes are still open, keyed
 * by command line. While one is listed, the same command line is refused
 * rather than spawned again, so a command that stays hung holds at most one
 * stuck process per command line instead of one per run.
 */
const abandoned = new Set<string>();

/**
 * The locale commands run under. GNU tools escape bytes invalid in the current
 * locale, so plain C would mangle UTF-8 names; C.UTF-8 keeps them and its
 * messages are still untranslated English. macOS has no C.UTF-8.
 */
export function commandLocale(os: string = Deno.build.os): string {
  return os === "linux" ? "C.UTF-8" : "C";
}

/**
 * Run `cmd` without a shell, rejecting after `timeoutMs` whether or not the
 * process can be killed. On expiry the child is sent SIGKILL and abandoned: a
 * process in uninterruptible sleep survives any signal, and waiting for it
 * would stall the caller indefinitely.
 */
export async function runCommand(
  cmd: string,
  args: string[],
  timeoutMs: number,
  locale: string = commandLocale(),
  opts: RunOptions = {},
): Promise<CommandResult> {
  const key = [cmd, ...args].join("\0");
  if (abandoned.has(key)) {
    throw new Error(
      `${cmd} from an earlier run is still hung; not starting another`,
    );
  }
  // Reading the host is these models' whole job: no swamp primitive reports
  // host facts or manages its services or packages. Each package's README
  // lists the commands it runs.
  // swamp-quality-ignore deno-command: no swamp primitive reads or manages the host
  const child = new Deno.Command(cmd, {
    args,
    stdin: opts.stdin === undefined ? "null" : "piped",
    stdout: opts.output === "discard" ? "null" : "piped",
    stderr: opts.output === "discard" ? "null" : "piped",
    // LC_ALL fixes the locale; an empty LANGUAGE stops gettext translating
    // messages and labels (lscpu's "Model name:") regardless of it.
    env: { ...opts.env, LC_ALL: locale, LANGUAGE: "" },
  }).spawn();
  if (opts.stdin !== undefined) {
    const w = child.stdin.getWriter();
    // A command that exits without reading its input closes the pipe; its
    // exit code says what went wrong, not the failed write.
    w.write(new TextEncoder().encode(opts.stdin)).then(() => w.close())
      .catch(() => {});
  }
  const output = child.output();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        if (opts.onTimeout !== "abandon") child.kill("SIGKILL");
      } catch {
        // Already exited between the timer firing and the kill.
      }
      child.unref();
      abandoned.add(key);
      output.finally(() => abandoned.delete(key)).catch(() => {});
      const left = opts.onTimeout === "abandon";
      reject(
        new CommandTimeout(
          `${cmd} timed out after ${timeoutMs}ms${
            left ? " and was left running" : ""
          }`,
          left,
        ),
      );
    }, timeoutMs);
  });
  // The abandoned output promise may settle later; never let it go unhandled.
  output.catch(() => {});
  const finished = output.then((out) => {
    if (out.signal) throw new Error(`${cmd} was killed by ${out.signal}`);
    const dec = new TextDecoder();
    return {
      code: out.code,
      // Unpiped streams have nothing to read.
      stdout: opts.output === "discard" ? "" : dec.decode(out.stdout),
      stderr: opts.output === "discard" ? "" : dec.decode(out.stderr),
    };
  });
  return await Promise.race([finished, expired]).finally(() =>
    clearTimeout(timer)
  );
}

/**
 * Read a text file through `cat`. Deno treats `/proc` as privileged, and swamp
 * does not grant extensions the permissions to read it directly; `cat` needs
 * only the run permission the models already hold.
 */
export async function catFile(
  path: string,
  timeoutMs: number,
  locale: string = commandLocale(),
): Promise<string> {
  const r = await runCommand("cat", ["--", path], timeoutMs, locale);
  if (r.code !== 0) {
    throw new Error(`cat ${path} exited ${r.code}: ${r.stderr.trim()}`);
  }
  return r.stdout;
}

/**
 * The data instance name for a host: characters outside `[A-Za-z0-9._-]`
 * become `-`, and a trailing dot (a fully qualified host name) is dropped.
 */
export function instanceName(host: string): string {
  return host.replace(/[^A-Za-z0-9._-]/g, "-").replace(/\.+$/, "");
}
