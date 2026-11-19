/**
 * A pretend Mac for tests: a `tart` that keeps VMs in memory and a `launchctl`
 * whose jobs run them, so methods can be driven end to end without either.
 *
 * @module
 */
import { type CommandResult, CommandTimeout } from "../../_lib/command.ts";
import type { TartHost } from "./host.ts";

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const fail = (code: number, stderr: string): CommandResult => ({
  code,
  stdout: "",
  stderr,
});

/** One VM in the fake Tart. */
export type FakeVm = {
  os: "darwin" | "linux";
  cpu: number;
  memoryMb: number;
  diskGb: number;
  display: string;
  state: "running" | "stopped" | "suspended";
};

/** One loaded job in the fake launchd. */
type Job = {
  plist: string;
  state: string;
  pid: number | null;
  lastExit: string;
};

/** How the fake Mac misbehaves. */
export type FakeOptions = {
  /** No GUI session is logged in. */
  noGui?: boolean;
  /** `tart run` exits 1 straight away, saying this. */
  runFails?: string;
  /** `tart run` keeps running but its VM never comes up. */
  runHangs?: boolean;
  /** The machine is not an Apple silicon Mac. */
  os?: string;
  /** tart is not installed. */
  noTart?: boolean;
  /** Images `tart clone` can pull, with the VM each makes. */
  images?: Record<string, FakeVm>;
  /** The guest ignores a shutdown request (SIGUSR2 to tart run). */
  ignoresShutdown?: boolean;
  /** The guest's address; none when null. */
  ip?: string | null;
  /** The guest has no agent: tart exec cannot reach it. */
  noAgent?: boolean;
  /**
   * What the guest does with a command: its result, or "hang" to outlive any
   * timeout. Unset, every command succeeds with no output.
   */
  guest?: (argv: string[], stdin?: string) => CommandResult | "hang";
};

export const UID = 501;
export const HOME = "/Users/runner";
export const TART = "/opt/homebrew/bin/tart";

export const MACOS: FakeVm = {
  os: "darwin",
  cpu: 4,
  memoryMb: 8192,
  diskGb: 50,
  display: "1024x768",
  state: "stopped",
};

/** A fake Mac, and everything that was done to it. */
export function fakeMac(opts: FakeOptions = {}) {
  const vms = new Map<string, FakeVm>();
  const jobs = new Map<string, Job>();
  const files = new Map<string, string>();
  const dirs = new Set<string>([HOME]);
  const calls: string[] = [];
  /** Commands run in guests, as argv, with the VM's name first. */
  const guestCalls: string[][] = [];
  const env: Record<string, string>[] = [];
  const images = opts.images ??
    { "ghcr.io/cirruslabs/macos-sequoia-base:latest": MACOS };
  let pid = 1000;
  let clock = Date.parse("2026-11-19T12:00:00Z");

  const labelVm = (label: string) =>
    label.replace(/^com\.ehazlett\.tart\./, "");
  const logOf = (vm: string) =>
    `${HOME}/Library/Application Support/com.ehazlett.tart/logs/${vm}.log`;

  /** launchd starting a job: `tart run` brings its VM up, or fails. */
  const spawn = (label: string, job: Job) => {
    const vm = vms.get(labelVm(label));
    if (opts.runFails || !vm) {
      job.state = "spawn scheduled";
      job.pid = null;
      job.lastExit = "1";
      files.set(logOf(labelVm(label)), `${opts.runFails ?? "no such VM"}\n`);
      return;
    }
    job.state = "running";
    job.pid = ++pid;
    if (!opts.runHangs) vm.state = "running";
  };

  /** `tart run` ending cleanly: its job stays loaded, not running. */
  const exited = (vm: string) => {
    const job = jobs.get(`com.ehazlett.tart.${vm}`);
    if (job) {
      Object.assign(job, { state: "not running", pid: null, lastExit: "0" });
    }
  };

  const tart = (args: string[]): CommandResult => {
    const [verb, name] = args;
    const vm = name ? vms.get(name) : undefined;
    switch (verb) {
      case "--version":
        return ok("2.22.4\n");
      case "list":
        return ok(JSON.stringify([
          ...Object.keys(images).map((i) => ({
            Name: i,
            Source: "OCI",
            Disk: 50,
            Size: 25,
            SizeOnDisk: 25,
            Running: false,
            State: "stopped",
          })),
          ...[...vms].map(([n, v]) => ({
            Name: n,
            Source: "local",
            Disk: v.diskGb,
            Size: 20,
            SizeOnDisk: 20,
            Running: v.state === "running",
            State: v.state,
          })),
        ]));
      case "get":
        if (!vm) return fail(1, `the specified VM "${name}" does not exist`);
        return ok(JSON.stringify({
          OS: vm.os,
          CPU: vm.cpu,
          Memory: vm.memoryMb,
          Disk: vm.diskGb,
          DiskFormat: "raw",
          Size: "20.000",
          Display: vm.display,
          Running: vm.state === "running",
          State: vm.state,
        }));
      case "clone": {
        const [, src, dst] = args;
        const from = images[src] ?? vms.get(src);
        if (!from) return fail(1, `failed to pull ${src}`);
        if (vms.has(dst)) return fail(1, `VM "${dst}" already exists`);
        vms.set(dst, { ...from, state: "stopped" });
        return ok();
      }
      case "set": {
        if (!vm) return fail(1, `the specified VM "${name}" does not exist`);
        for (let i = 2; i < args.length; i += 2) {
          const v = args[i + 1];
          if (args[i] === "--cpu") vm.cpu = Number(v);
          if (args[i] === "--memory") vm.memoryMb = Number(v);
          if (args[i] === "--disk-size") {
            if (Number(v) < vm.diskGb) return fail(1, "disk can only grow");
            vm.diskGb = Number(v);
          }
          if (args[i] === "--display") vm.display = v;
        }
        return ok();
      }
      case "stop":
        if (!vm || vm.state !== "running") {
          return fail(1, `VM "${name}" is not running`);
        }
        vm.state = "stopped";
        exited(name);
        return ok();
      case "suspend":
        if (!vm || vm.state !== "running") {
          return fail(1, `VM "${name}" is not running`);
        }
        vm.state = "suspended";
        exited(name);
        return ok();
      case "ip": {
        if (!vm || vm.state !== "running") {
          return fail(1, `VM "${name}" is not running`);
        }
        const ip = opts.ip === undefined ? "192.168.64.3" : opts.ip;
        return ip === null ? fail(1, "no IP address found") : ok(`${ip}\n`);
      }
      case "delete":
        if (!vm) return fail(1, `the specified VM "${name}" does not exist`);
        if (vm.state === "running") return fail(1, `VM "${name}" is running`);
        vms.delete(name);
        return ok();
    }
    return fail(64, `unknown tart command ${verb}`);
  };

  const launchctl = (args: string[]): CommandResult => {
    const [verb, target] = args;
    if (verb === "print" && /^(gui|user)\/\d+$/.test(target)) {
      return target.startsWith("gui/") && opts.noGui
        ? fail(113, "Bad request.")
        : ok();
    }
    const label = target?.replace(/^(gui|user)\/\d+\//, "");
    switch (verb) {
      case "print": {
        const j = jobs.get(label);
        if (!j) return fail(113, `Could not find service "${label}" in domain`);
        return ok(
          [
            `${target} = {`,
            `\tactive count = ${j.pid ? 1 : 0}`,
            `\tpath = ${j.plist}`,
            `\tstate = ${j.state}`,
            ...(j.pid ? [`\tpid = ${j.pid}`] : []),
            `\tlast exit code = ${j.lastExit}`,
            `\tenvironment = {`,
            `\t\tstate = nested`,
            `\t}`,
            `}`,
          ].join("\n"),
        );
      }
      case "bootstrap": {
        const plist = args[2];
        const text = files.get(plist);
        if (!text) return fail(5, "Bootstrap failed: 5: Input/output error");
        const l =
          /<key>Label<\/key>\s*<string>([^<]+)<\/string>/.exec(text)![1];
        if (jobs.has(l)) {
          return fail(5, "Bootstrap failed: 5: Input/output error");
        }
        const job: Job = {
          plist,
          state: "not running",
          pid: null,
          lastExit: "(never exited)",
        };
        jobs.set(l, job);
        if (/<key>RunAtLoad<\/key>\s*<true\/>/.test(text)) spawn(l, job);
        return ok();
      }
      case "kill": {
        // launchctl kill <signal> <domain>/<label>
        const j = jobs.get(args[2].replace(/^(gui|user)\/\d+\//, ""));
        if (!j || !j.pid) return fail(3, "No such process");
        const name = labelVm(args[2].replace(/^(gui|user)\/\d+\//, ""));
        const v = vms.get(name);
        if (args[1] === "SIGUSR2" && v && !opts.ignoresShutdown) {
          // The guest shuts itself down and tart run exits cleanly.
          v.state = "stopped";
          exited(name);
        }
        return ok();
      }
      case "bootout": {
        const j = jobs.get(label);
        if (!j) return fail(3, "Boot-out failed: 3: No such process");
        // SIGTERM to tart run: the VM goes down with it.
        const v = vms.get(labelVm(label));
        if (j.pid && v?.state === "running") v.state = "stopped";
        jobs.delete(label);
        return ok();
      }
    }
    return fail(64, `unknown launchctl command ${verb}`);
  };

  const host: TartHost = {
    os: opts.os ?? "darwin",
    arch: "aarch64",
    home: HOME,
    hostname: () => "mac-mini",
    run: (cmd, args, _t, o) => {
      calls.push([cmd, ...args].join(" "));
      if (cmd === TART) {
        env.push(o?.env ?? {});
        if (args[0] === "exec") {
          const rest = args[1] === "-i" ? args.slice(2) : args.slice(1);
          const [name, ...argv] = rest;
          const v = vms.get(name);
          if (!v || v.state !== "running") {
            return Promise.resolve(fail(1, `VM "${name}" is not running`));
          }
          if (opts.noAgent) {
            return Promise.resolve(
              fail(1, "Failed to connect to the guest agent"),
            );
          }
          guestCalls.push([name, ...argv]);
          if (argv.join(" ") === "sudo -n /sbin/shutdown -h now") {
            if (opts.ignoresShutdown) {
              return Promise.resolve(fail(1, "sudo: a password is required"));
            }
            // The guest goes away under tart exec.
            v.state = "stopped";
            exited(name);
            return Promise.resolve(
              fail(1, "Error: unavailable (14): Transport became inactive"),
            );
          }
          const r = opts.guest?.(argv, o?.stdin) ?? ok();
          if (r === "hang") {
            clock += _t;
            return Promise.reject(
              new CommandTimeout(`tart exec timed out after ${_t}ms`, false),
            );
          }
          return Promise.resolve(r);
        }
        return Promise.resolve(tart(args));
      }
      if (cmd === "/bin/launchctl") return Promise.resolve(launchctl(args));
      return Promise.resolve(fail(127, `${cmd}: not found`));
    },
    uid: () => Promise.resolve(UID),
    kind: (p) =>
      Promise.resolve(
        p === TART
          ? (opts.noTart ? null : "file")
          : dirs.has(p)
          ? "dir"
          : files.has(p)
          ? "file"
          : null,
      ),
    mkdir: (p) => Promise.resolve(void dirs.add(p)),
    writeFile: (p, t) => Promise.resolve(void files.set(p, t)),
    remove: (p) => Promise.resolve(void files.delete(p)),
    tail: (p, n) => Promise.resolve((files.get(p) ?? "").slice(-n)),
    now: () => new Date(clock),
    sleep: (ms) => Promise.resolve(void (clock += ms)),
  };
  return { host, vms, jobs, files, dirs, calls, env, guestCalls };
}
