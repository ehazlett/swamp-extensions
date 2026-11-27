/**
 * Keeping `tart run` going under launchd. `tart run` blocks for as long as
 * the VM runs, so each VM gets its own launchd job in the worker user's
 * domain, which outlives the method that started it.
 *
 * @module
 */
import type { Runner } from "./tart.ts";

/** launchctl's absolute path; launchd jobs and workers may lack a PATH. */
export const LAUNCHCTL = "/bin/launchctl";

/** launchctl's exit status for a job that is not loaded. */
const NOT_FOUND = 113;

/** The launchd label prefix of this extension's jobs. */
export const LABEL_PREFIX = "dev.ehazlett.tart";

/**
 * The prefix earlier versions used. Jobs and plists under it are still found,
 * stopped and removed, and move to `LABEL_PREFIX` when next started.
 */
export const LEGACY_LABEL_PREFIX = "com.ehazlett.tart";

/** The launchd label of a VM's job. */
export function jobLabel(vm: string): string {
  return `${LABEL_PREFIX}.${vm}`;
}

/** The label a VM's job had under earlier versions. */
export function legacyJobLabel(vm: string): string {
  return `${LEGACY_LABEL_PREFIX}.${vm}`;
}

/** What `launchctl print <domain>/<label>` says of a job. */
export type JobState = {
  loaded: boolean;
  /** launchd's own word: `running`, `not running`, `spawn scheduled`, … */
  state: string | null;
  pid: number | null;
  lastExit: string | null;
};

/** `state`, `pid`, and `last exit code` from `launchctl print`. */
export function parsePrint(text: string): Omit<JobState, "loaded"> {
  // The job's own fields are indented one tab; nested blocks (endpoints, the
  // job's environment) are indented further and may repeat these names.
  const own = text.split("\n").filter((l) => /^\t[^\t]/.test(l)).join("\n");
  const pid = Number(/^\tpid = (\d+)\s*$/m.exec(own)?.[1]);
  return {
    state: /^\tstate = (.+?)\s*$/m.exec(own)?.[1] ?? null,
    pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    lastExit: /^\tlast exit code = (.+?)\s*$/m.exec(own)?.[1] ?? null,
  };
}

const xml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** What a VM's launchd job runs. */
export type JobSpec = {
  label: string;
  program: string;
  args: string[];
  env: Record<string, string>;
  /** Where the job's output goes. */
  log: string;
  /** Start the job when it is loaded (at login, for an autostart VM). */
  runAtLoad: boolean;
  /** For a LaunchDaemon: the user the job runs as. */
  userName?: string;
};

/**
 * The job's property list. KeepAlive restarts `tart run` only after it fails:
 * a guest that powers itself off, a `tart stop`, or a `tart suspend` all end
 * `tart run` with status 0 and leave the VM down.
 */
export function renderPlist(j: JobSpec): string {
  const str = (s: string) => `<string>${xml(s)}</string>`;
  const env = Object.entries(j.env).sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `\t\t<key>${xml(k)}</key>\n\t\t${str(v)}`).join("\n");
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `\t<key>Label</key>`,
    `\t${str(j.label)}`,
    ...(j.userName === undefined
      ? []
      : [`\t<key>UserName</key>`, `\t${str(j.userName)}`]),
    `\t<key>ProgramArguments</key>`,
    `\t<array>`,
    ...[j.program, ...j.args].map((a) => `\t\t${str(a)}`),
    `\t</array>`,
    `\t<key>EnvironmentVariables</key>`,
    `\t<dict>`,
    ...(env ? [env] : []),
    `\t</dict>`,
    `\t<key>RunAtLoad</key>`,
    `\t<${j.runAtLoad}/>`,
    `\t<key>KeepAlive</key>`,
    `\t<dict>`,
    `\t\t<key>SuccessfulExit</key>`,
    `\t\t<false/>`,
    `\t</dict>`,
    `\t<key>ThrottleInterval</key>`,
    `\t<integer>10</integer>`,
    `\t<key>ProcessType</key>`,
    `\t<string>Interactive</string>`,
    `\t<key>StandardOutPath</key>`,
    `\t${str(j.log)}`,
    `\t<key>StandardErrorPath</key>`,
    `\t${str(j.log)}`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
}

/** Domains a worker can run its VMs' jobs in without privilege. */
export type Domain = `gui/${number}` | `user/${number}`;

/**
 * The domain for `requested`: `auto` takes the user's GUI session when one is
 * logged in, since Virtualization.framework guests are most reliable there,
 * and falls back to the per-user background domain.
 */
export async function resolveDomain(
  run: Runner,
  uid: number,
  requested: string,
  timeoutMs: number,
): Promise<Domain> {
  if (requested !== "auto") {
    const m = /^(gui|user)\/(\d+)$/.exec(requested);
    if (!m) {
      throw new Error(
        `launchd domain ${requested} is not gui/<uid> or user/<uid>`,
      );
    }
    if (Number(m[2]) !== uid) {
      throw new Error(
        `launchd domain ${requested} belongs to another user; this worker runs as uid ${uid}`,
      );
    }
    return requested as Domain;
  }
  const r = await run(LAUNCHCTL, ["print", `gui/${uid}`], timeoutMs);
  return r.code === 0 ? `gui/${uid}` : `user/${uid}`;
}

/** One launchd domain's jobs. */
export class Launchd {
  constructor(
    private run: Runner,
    readonly domain: Domain,
    private timeoutMs: number,
  ) {}

  private async ctl(args: string[], ok: number[] = [0]): Promise<number> {
    const r = await this.run(LAUNCHCTL, args, this.timeoutMs);
    if (!ok.includes(r.code)) {
      throw new Error(
        `launchctl ${args.join(" ")} exited ${r.code}: ${
          (r.stderr.trim() || r.stdout.trim()).slice(-1000)
        }`,
      );
    }
    return r.code;
  }

  async print(label: string): Promise<JobState> {
    const r = await this.run(
      LAUNCHCTL,
      ["print", `${this.domain}/${label}`],
      this.timeoutMs,
    );
    if (r.code === NOT_FOUND) {
      return { loaded: false, state: null, pid: null, lastExit: null };
    }
    if (r.code !== 0) {
      throw new Error(
        `launchctl print ${this.domain}/${label} exited ${r.code}: ${r.stderr.trim()}`,
      );
    }
    return { loaded: true, ...parsePrint(r.stdout) };
  }

  /** Load the job at `plist`; it starts now if it runs at load. */
  async bootstrap(plist: string): Promise<void> {
    await this.ctl(["bootstrap", this.domain, plist]);
  }

  /** Start a loaded job that is not running. */
  async kickstart(label: string): Promise<void> {
    await this.ctl(["kickstart", `${this.domain}/${label}`]);
  }

  /**
   * Send `signal` (e.g. `SIGUSR2`) to a loaded job's process; nothing to do
   * if it has just exited.
   */
  async kill(signal: string, label: string): Promise<void> {
    // 3 (no such process): the job's process is already gone.
    await this.ctl(["kill", signal, `${this.domain}/${label}`], [0, 3]);
  }

  /** Unload a job, ending its process; nothing to do if it is not loaded. */
  async bootout(label: string): Promise<void> {
    // 3 (no such process) and 113 (not found): already unloaded.
    await this.ctl(["bootout", `${this.domain}/${label}`], [0, 3, NOT_FOUND]);
  }
}
