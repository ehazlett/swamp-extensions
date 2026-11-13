/**
 * systemd, OpenRC, and launchd behind one interface: read a service's state,
 * and start, stop, restart, enable, or disable it.
 *
 * Reads run as the worker. Changes run as root through `sudo -n` (see
 * `_lib/privilege.ts`): as a cap-gate capability where the host grants one
 * (systemd and OpenRC; see `capabilities.json`), else the binary directly,
 * except launchd changes in the worker's own `gui/` or
 * `user/` domain, which need no privilege. Linux binaries are resolved from
 * the system directories only, never the worker's PATH.
 *
 * @module
 */
import type { CommandResult } from "../../_lib/command.ts";
import {
  type Capability,
  type Identity,
  runAsRoot,
  runCapability,
  type Runner,
  trustedPath,
} from "../../_lib/privilege.ts";

/** A service manager this package drives. */
export type ManagerKind = "systemd" | "openrc" | "launchd";

/** A state-changing action. */
export type Verb = "start" | "stop" | "restart" | "enable" | "disable";

/** A service's state, the same shape for every manager. */
export type ServiceState = {
  /** The manager's canonical name for the service (systemd: the unit id). */
  name: string;
  /** Whether the manager knows the service (for launchd: is it loaded). */
  exists: boolean;
  /** Normalized run state. */
  state: "running" | "stopped" | "failed" | "starting" | "stopping" | "unknown";
  /** The manager's own words, e.g. `active (running)` or `crashed`. */
  detail: string | null;
  /**
   * Whether it starts at boot. null where the manager has no such setting
   * for it (a static systemd unit, a launchd job with no override).
   */
  enabled: boolean | null;
  /** Main process id while running, where the manager reports one. */
  pid: number | null;
  /**
   * The job ran to completion successfully and exited, as a oneshot service
   * or a short launchd job does; such a job is not expected to stay running.
   */
  finished: boolean;
  /** OpenRC runlevels the service is in. */
  runlevels?: string[];
  /**
   * The manager will start it again by itself: a systemd unit between the
   * attempts of a `Restart=` loop. Such a unit is failed, but not stopped.
   */
  restarting?: boolean;
};

/** One service manager. */
export type Manager = {
  kind: ManagerKind;
  /** Read the state of `name` (in `domain`, for launchd). */
  status(name: string, domain: string): Promise<ServiceState>;
  /**
   * Refuse, before anything runs, what this manager must not do to this
   * service: returns why, or null when `verb` may proceed.
   */
  refuse(verb: Verb, s: ServiceState): string | null;
  /** Apply `verb` to the service read as `s`; throws when the manager refuses. */
  act(verb: Verb, s: ServiceState, domain: string): Promise<void>;
  /** Whether `verb` needs the service to exist (be loaded) first. */
  needsExisting(verb: Verb): boolean;
};

/** What managers need from the machine. */
export type ManagerContext = {
  run: Runner;
  who: Identity;
  /** Bound on reads. */
  readTimeoutMs: number;
  /** Bound on changes, which may wait for a service to start or stop. */
  actionTimeoutMs: number;
};

/** Throw unless `r` succeeded, naming the command. */
function check(cmd: string, args: string[], r: CommandResult): CommandResult {
  if (r.code !== 0) {
    const why = (r.stderr.trim() || r.stdout.trim() || "no output")
      .split("\n").slice(-3).join(" | ");
    throw new Error(`${[cmd, ...args].join(" ")} exited ${r.code}: ${why}`);
  }
  return r;
}

/** A resolver for system binaries that looks each one up once. */
function binaries(c: ManagerContext): (cmd: string) => Promise<string> {
  const cache = new Map<string, Promise<string>>();
  return (cmd) => {
    let p = cache.get(cmd);
    if (!p) {
      p = trustedPath(c.run, cmd, c.readTimeoutMs);
      cache.set(cmd, p);
    }
    return p;
  };
}

// ---------------------------------------------------------------- systemd

/** `systemctl show` output as a key → value map. */
export function parseSystemctlShow(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return out;
}

/** Unit types this package manages; anything else (targets, mounts) is not a service. */
const SYSTEMD_TYPES = new Set(["service", "socket", "timer", "path"]);

/**
 * Units that shut the machine down or suspend it when started: the services
 * behind systemd.special(7)'s poweroff, reboot, halt, kexec, exit, and sleep
 * targets. A backstop only: what a unit does is checked from its properties
 * (see {@link SYSTEMD_SHUTDOWN_PROPS}).
 */
const SYSTEMD_POWER =
  /^systemd-(poweroff|reboot|halt|kexec|soft-reboot|exit|suspend|hibernate|hybrid-sleep|suspend-then-hibernate|sleep)\.service$/;

/**
 * Properties by which a unit can take the host down: an action on success,
 * failure, timeout, or start-limit (`reboot`, `poweroff`, `exit-force`, …),
 * or a dependency on a target that stops everything.
 */
export const SYSTEMD_SHUTDOWN_PROPS = [
  "SuccessAction",
  "FailureAction",
  "JobTimeoutAction",
  "StartLimitAction",
  "Requires",
  "Wants",
  "BindsTo",
  "Requisite",
] as const;

const SHUTDOWN_TARGETS = new Set([
  "shutdown.target",
  "final.target",
  "umount.target",
  "exit.target",
  "poweroff.target",
  "reboot.target",
  "halt.target",
  "kexec.target",
  "soft-reboot.target",
  "sleep.target",
  "suspend.target",
  "hibernate.target",
  "hybrid-sleep.target",
  "suspend-then-hibernate.target",
]);

/** How a unit could shut the host down, from its properties, or null. */
export function systemdShutdownRisk(p: Record<string, string>): string | null {
  for (const k of SYSTEMD_SHUTDOWN_PROPS.slice(0, 4)) {
    const v = p[k] ?? "";
    if (v !== "" && v !== "none") return `${k}=${v}`;
  }
  for (const k of SYSTEMD_SHUTDOWN_PROPS.slice(4)) {
    const hit = (p[k] ?? "").split(/\s+/).find((u) => SHUTDOWN_TARGETS.has(u));
    if (hit) return `${k}=${hit}`;
  }
  return null;
}

/** A service's state from `systemctl show` properties. */
export function systemdState(
  p: Record<string, string>,
  asked: string,
): ServiceState {
  if (p.LoadState === undefined) {
    throw new Error("systemctl show reported no LoadState");
  }
  const exists = p.LoadState !== "not-found";
  const active = p.ActiveState ?? "";
  const sub = p.SubState ?? "";
  // A unit waiting to be restarted after it died (auto-restart, or
  // auto-restart-queued on systemd 254+) is crash-looping, not starting.
  const restarting = sub.startsWith("auto-restart");
  const state: ServiceState["state"] = restarting
    ? "failed"
    : active === "active"
    ? "running"
    : active === "inactive"
    ? "stopped"
    : active === "failed"
    ? "failed"
    : active === "activating" || active === "reloading"
    ? "starting"
    : active === "deactivating"
    ? "stopping"
    : "unknown";
  const file = p.UnitFileState ?? "";
  const enabled = /^enabled(-runtime)?$/.test(file)
    ? true
    // linked: placed with `systemctl link` and not enabled; enable works.
    : /^(disabled|masked(-runtime)?|linked(-runtime)?)$/.test(file)
    ? false
    : null;
  const pid = Number(p.MainPID);
  return {
    name: p.Id || asked,
    exists,
    state: exists ? state : "unknown",
    detail: exists
      ? `${active}${sub ? ` (${sub})` : ""}${
        file.startsWith("masked") ? ", masked" : ""
      }`
      : "not found",
    enabled: exists ? enabled : null,
    pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    finished: exists && p.Type === "oneshot" && active === "inactive" &&
      p.Result === "success",
    restarting: exists && restarting,
  };
}

/** Why systemd must not act on `s` with `verb`, or null. */
export function systemdRefusal(
  verb: Verb,
  s: ServiceState,
  props: Record<string, string> = {},
): string | null {
  const file = props.UnitFileState;
  const type = s.name.slice(s.name.lastIndexOf(".") + 1);
  if (!SYSTEMD_TYPES.has(type)) {
    return `${s.name} is a ${type} unit, not a service; node/services manages service, socket, timer, and path units`;
  }
  const risk = SYSTEMD_POWER.test(s.name)
    ? "it is a power unit"
    : systemdShutdownRisk(props);
  if (risk !== null) {
    return `${s.name} can power off, reboot, or suspend the host (${risk}); node/services will not act on it`;
  }
  if ((verb === "enable" || verb === "disable") && s.enabled === null) {
    return `${s.name} has no boot setting to change (unit file state ${
      file || "unknown"
    }); systemctl ${verb} would do nothing`;
  }
  return null;
}

function systemd(c: ManagerContext): Manager {
  const bin = binaries(c);
  const props = new Map<string, Record<string, string>>();
  return {
    kind: "systemd",
    needsExisting: () => true,
    status: async (name) => {
      const systemctl = await bin("systemctl");
      const args = [
        "show",
        "--no-pager",
        `--property=Id,LoadState,ActiveState,SubState,UnitFileState,MainPID,Type,Result,${
          SYSTEMD_SHUTDOWN_PROPS.join(",")
        }`,
        "--",
        name,
      ];
      const p = parseSystemctlShow(
        check(systemctl, args, await c.run(systemctl, args, c.readTimeoutMs))
          .stdout,
      );
      const s = systemdState(p, name);
      props.set(s.name, p);
      return s;
    },
    refuse: (verb, s) => systemdRefusal(verb, s, props.get(s.name)),
    act: async (verb, s) => {
      // The canonical id, not the name asked for: systemctl refuses to enable
      // through an alias ("Refusing to operate on linked unit file").
      const args = [verb, "--", s.name];
      const systemctl = await bin("systemctl");
      check(
        systemctl,
        args,
        await runCapability(
          c.run,
          c.who,
          { name: `services.systemd.${verb}`, args: { unit: s.name } },
          { cmd: systemctl, args },
          c.actionTimeoutMs,
        ),
      );
    },
  };
}

// ----------------------------------------------------------------- OpenRC

/** The state word from `rc-service <name> status` (` * status: started`). */
export function parseOpenrcStatus(text: string): string | null {
  return /status:\s*(\S+)/.exec(text)?.[1] ?? null;
}

/** The runlevels `rc-update show` lists `name` in (`sshd | boot default`). */
export function openrcRunlevels(text: string, name: string): string[] {
  for (const line of text.split("\n")) {
    const m = /^\s*(\S+)\s*\|\s*(.*?)\s*$/.exec(line);
    if (m && m[1] === name) return m[2] === "" ? [] : m[2].split(/\s+/);
  }
  return [];
}

/** Runlevels that start a service as the system comes up. */
const BOOT_RUNLEVELS = new Set(["sysinit", "boot", "default"]);

function openrc(c: ManagerContext): Manager {
  const bin = binaries(c);
  return {
    kind: "openrc",
    needsExisting: () => true,
    refuse: () => null,
    status: async (name) => {
      const [rcService, rcUpdate] = await Promise.all([
        bin("rc-service"),
        bin("rc-update"),
      ]);
      const exists = await c.run(
        rcService,
        ["--exists", name],
        c.readTimeoutMs,
      );
      if (exists.code !== 0) {
        return {
          name,
          exists: false,
          state: "unknown",
          detail: "not found",
          enabled: null,
          pid: null,
          finished: false,
        };
      }
      // status exits non-zero for a stopped service; the word is the answer.
      // `show -v` lists every runlevel, not only the current one.
      const [st, show] = await Promise.all([
        c.run(rcService, [name, "status"], c.readTimeoutMs),
        c.run(rcUpdate, ["show", "-v"], c.readTimeoutMs),
      ]);
      check(rcUpdate, ["show", "-v"], show);
      const word = parseOpenrcStatus(st.stdout + st.stderr);
      if (word === null) {
        throw new Error(
          `${rcService} ${name} status exited ${st.code} without a status: ${
            (st.stderr || st.stdout).trim()
          }`,
        );
      }
      const state: ServiceState["state"] = word === "started"
        ? "running"
        : word === "stopped" || word === "inactive"
        ? "stopped"
        : word === "crashed"
        ? "failed"
        : word === "starting"
        ? "starting"
        : word === "stopping"
        ? "stopping"
        : "unknown";
      const runlevels = openrcRunlevels(show.stdout, name);
      return {
        name,
        exists: true,
        state,
        detail: word,
        enabled: runlevels.some((r) => BOOT_RUNLEVELS.has(r)),
        pid: null,
        finished: false,
        runlevels,
      };
    },
    act: async (verb, s) => {
      const [rcService, rcUpdate] = await Promise.all([
        bin("rc-service"),
        bin("rc-update"),
      ]);
      const cap = `services.openrc.${verb}`;
      const steps: [string, string[], Capability][] = verb === "enable"
        ? [[rcUpdate, ["add", s.name, "default"], {
          name: cap,
          args: { service: s.name },
        }]]
        : verb === "disable"
        // Out of every runlevel that starts it at boot, not just default.
        ? (s.runlevels ?? []).filter((r) => BOOT_RUNLEVELS.has(r))
          .map((r) => [rcUpdate, ["del", s.name, r], {
            name: cap,
            args: { service: s.name, runlevel: r },
          }])
        : [[rcService, [s.name, verb], {
          name: cap,
          args: { service: s.name },
        }]];
      for (const [cmd, args, capability] of steps) {
        check(
          cmd,
          args,
          await runCapability(
            c.run,
            c.who,
            capability,
            { cmd, args },
            c.actionTimeoutMs,
          ),
        );
      }
    },
  };
}

// ---------------------------------------------------------------- launchd

/** launchctl's exit status for a service that is not loaded. */
const LAUNCHD_NOT_FOUND = 113;

/** `state`, `pid`, and `last exit code` from `launchctl print <domain>/<label>`. */
export function parseLaunchctlPrint(
  text: string,
): { state: string | null; pid: number | null; lastExit: string | null } {
  // The service's own fields are indented one tab; nested blocks (endpoints,
  // the job's environment) are indented further and may repeat these names.
  const own = text.split("\n").filter((l) => /^\t[^\t]/.test(l)).join("\n");
  const state = /^\tstate = (.+?)\s*$/m.exec(own)?.[1] ?? null;
  const pid = Number(/^\tpid = (\d+)\s*$/m.exec(own)?.[1]);
  const lastExit = /^\tlast exit code = (.+?)\s*$/m.exec(own)?.[1] ?? null;
  return {
    state,
    pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    lastExit,
  };
}

/**
 * Whether `launchctl print-disabled <domain>` marks `label` disabled: `true`
 * (disabled) or `false` (enabled) on older macOS, `disabled` or `enabled` on
 * newer; null when the label has no override.
 */
export function launchdEnabled(text: string, label: string): boolean | null {
  for (const line of text.split("\n")) {
    const m = /^\s*"(.+)"\s*=>\s*(\S+)\s*$/.exec(line);
    if (m && m[1] === label) {
      if (m[2] === "disabled" || m[2] === "true") return false;
      if (m[2] === "enabled" || m[2] === "false") return true;
    }
  }
  return null;
}

function launchd(c: ManagerContext): Manager {
  const LAUNCHCTL = "/bin/launchctl";
  // The worker's own per-user domains need no privilege; everything else does.
  const own = (domain: string) =>
    domain === `gui/${c.who.uid}` || domain === `user/${c.who.uid}`;
  return {
    kind: "launchd",
    // enable and disable set an override that applies whether or not the job
    // is loaded; the others need a loaded job.
    needsExisting: (verb) => verb !== "enable" && verb !== "disable",
    refuse: () => null,
    status: async (name, domain) => {
      const target = `${domain}/${name}`;
      const [p, d] = await Promise.all([
        c.run(LAUNCHCTL, ["print", target], c.readTimeoutMs),
        c.run(LAUNCHCTL, ["print-disabled", domain], c.readTimeoutMs),
      ]);
      check(LAUNCHCTL, ["print-disabled", domain], d);
      const enabled = launchdEnabled(d.stdout, name);
      if (p.code === LAUNCHD_NOT_FOUND) {
        return {
          name,
          exists: false,
          state: "unknown",
          detail: "not loaded",
          enabled,
          pid: null,
          finished: false,
        };
      }
      check(LAUNCHCTL, ["print", target], p);
      const { state: word, pid, lastExit } = parseLaunchctlPrint(p.stdout);
      const state: ServiceState["state"] = word === "running"
        ? "running"
        : word === "waiting" || word === "not running" || word === "exited"
        ? "stopped"
        : word === "spawn scheduled" || word === "xpcproxy"
        ? "starting"
        : "unknown";
      return {
        name,
        exists: true,
        state,
        detail: word,
        enabled,
        pid,
        finished: state === "stopped" && lastExit === "0",
      };
    },
    act: async (verb, s, domain) => {
      const target = `${domain}/${s.name}`;
      const args = verb === "start"
        ? ["kickstart", target]
        : verb === "restart"
        ? ["kickstart", "-k", target]
        : verb === "stop"
        ? ["kill", "SIGTERM", target]
        : [verb, target];
      const r = own(domain)
        ? await c.run(LAUNCHCTL, args, c.actionTimeoutMs)
        : await runAsRoot(c.run, c.who, LAUNCHCTL, args, c.actionTimeoutMs);
      check(LAUNCHCTL, args, r);
    },
  };
}

/** How a host's init system is identified. */
export type InitProbe = {
  os: string;
  /** Read a file (`/proc/1/comm`, `/run/openrc/softlevel`). */
  readTextFile(path: string, timeoutMs: number): Promise<string>;
};

/**
 * The manager for this host: launchd on macOS; on Linux, systemd when it is
 * PID 1, else OpenRC when it has booted the system. Anything else is refused
 * by name, since acting through a manager that is not in charge reports
 * success while changing nothing.
 */
export async function detectManager(
  host: InitProbe,
  c: ManagerContext,
): Promise<Manager> {
  if (host.os === "darwin") return launchd(c);
  if (host.os !== "linux") {
    throw new Error(
      `unsupported operating system ${host.os}; node/services supports linux and darwin`,
    );
  }
  const comm = (await host.readTextFile("/proc/1/comm", c.readTimeoutMs))
    .trim();
  if (comm === "systemd") return systemd(c);
  try {
    // OpenRC writes the runlevel it booted into here; its presence means
    // OpenRC manages services whether PID 1 is openrc-init or sysvinit.
    await host.readTextFile("/run/openrc/softlevel", c.readTimeoutMs);
    return openrc(c);
  } catch (e) {
    // Only a missing file means "no OpenRC"; a timeout or a hung read is an
    // error to report, not a verdict about the init system.
    if (!/No such file/i.test(e instanceof Error ? e.message : String(e))) {
      throw e;
    }
    throw new Error(
      `unsupported init system: PID 1 is ${
        comm || "unknown"
      } and OpenRC is not running; node/services supports systemd, OpenRC, and launchd`,
    );
  }
}
