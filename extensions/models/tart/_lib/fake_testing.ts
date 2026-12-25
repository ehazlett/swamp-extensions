/**
 * A pretend Mac for tests: a `tart` that keeps VMs in memory and a `launchctl`
 * whose jobs run them, so methods can be driven end to end without either.
 *
 * @module
 */
import { type CommandResult, CommandTimeout } from "../../_lib/command.ts";
import type { TartHost } from "./host.ts";
import { PROBE_SWAMP_SCRIPT, REMOVE_PLISTS_SCRIPT } from "./worker.ts";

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
  /** The domain it was loaded into; print, kill, and bootout see it only there. */
  domain: string;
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
  /** Images already in the cache; all of `images` when unset. */
  cached?: string[];
  /** When cached images were last used; now when unset. */
  accessed?: Record<string, string>;
  /** The data directory's file system. */
  fsType?: string;
  /** macOS keeps launchd jobs off the data directory: they fail, or hang. */
  volumeDenied?: "fails" | "hangs";
  /** Homebrew's installed formulae; no brew at all when unset. */
  brew?: string[];
  /** The Tart version `brew upgrade` installs. */
  upgradeTo?: string;
  /**
   * What a host worker's log says once its job starts, by id; unset, it
   * enrolls as `<id>-worker`.
   */
  hostWorkerLog?: (id: string) => string;
  /**
   * `swamp --version` on the Mac; null when no swamp is installed, `fails`
   * when it is there but `--version` exits non-zero.
   */
  swampVersion?: string | null | "fails";
  /** Paths on the Mac that `rm -f` cannot remove. */
  rmFails?: string[];
};

/** The swamp release the fake Mac has. */
export const SWAMP_VERSION = "20261112.171308.0-sha.1bffe9bc";
/** Where the fake Mac's swamp is. */
export const SWAMP_BIN = "/Users/runner/.local/bin/swamp";
/** The Mac worker's user name. */
export const USER = "runner";

/** One `/bin/sh` script the fake Mac ran: its text, `$1…`, and stdin. */
export type ShCall = {
  script: string;
  args: string[];
  stdin?: string;
  env: Record<string, string>;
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
  /** Symbolic links, to where they point. */
  const links = new Map<string, string>();
  /** File modes the host scripts set, by path. */
  const modes = new Map<string, number>();
  /** Host worker jobs loaded in launchd, keyed `<domain>/<label>`. */
  const agents = new Map<string, { plist: string }>();
  /** How many times each host worker label was started. */
  const starts = new Map<string, number>();
  const shCalls: ShCall[] = [];
  const calls: string[] = [];
  /** Commands run in guests, as argv, with the VM's name first. */
  const guestCalls: string[][] = [];
  const env: Record<string, string>[] = [];
  const images = opts.images ??
    { "ghcr.io/cirruslabs/macos-sequoia-base:latest": MACOS };
  let pid = 1000;
  let tartVersion = "2.22.4";
  const brewCalls: string[][] = [];
  const formulae = opts.brew ? new Set(opts.brew) : null;
  /** The OCI cache: each image under its tag and its digest. */
  const cache = new Map<string, { digest: string; accessed: string }>();
  const cacheRoot = () =>
    `${env.at(-1)?.TART_HOME ?? `${HOME}/.tart`}/cache/OCIs`;
  const digestFor = (ref: string) =>
    `sha256:${
      [...ref].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)
        .toString(16).padStart(8, "0").repeat(8)
    }`;
  const repoOf = (ref: string) =>
    ref.includes("@")
      ? ref.slice(0, ref.indexOf("@"))
      : ref.slice(0, ref.lastIndexOf(":"));
  const addCached = (ref: string, accessed: string) => {
    const digest = digestFor(ref);
    const repo = repoOf(ref);
    cache.set(ref, { digest, accessed });
    cache.set(`${repo}@${digest}`, { digest, accessed });
    const root = cacheRoot();
    links.set(
      `${root}/${repo}/${ref.slice(repo.length + 1)}`,
      `${root}/${repo}/${digest}`,
    );
  };
  let clock = Date.parse("2026-11-19T12:00:00Z");

  /** The VM of a job's label, under this version's prefix or an earlier one's. */
  const labelVm = (label: string) =>
    label.replace(/^(?:dev|com)\.ehazlett\.tart\./, "");

  /** launchd starting a job: `tart run` brings its VM up, or fails. */
  const spawn = (label: string, job: Job) => {
    if (labelVm(label) === "_probe") {
      // tart list under launchd: done at once, unless macOS refuses it.
      if (opts.volumeDenied === "hangs") {
        Object.assign(job, { state: "running", pid: ++pid });
      } else {
        Object.assign(job, {
          state: "not running",
          pid: null,
          lastExit: opts.volumeDenied === "fails" ? "1" : "0",
        });
      }
      return;
    }
    const vm = vms.get(labelVm(label));
    if (opts.runFails || !vm) {
      job.state = "spawn scheduled";
      job.pid = null;
      job.lastExit = "1";
      // Where the loaded plist sends the job's output.
      const log = logIn(job.plist);
      if (log) files.set(log, `${opts.runFails ?? "no such VM"}\n`);
      return;
    }
    job.state = "running";
    job.pid = ++pid;
    if (!opts.runHangs) vm.state = "running";
  };

  /** `tart run` ending cleanly: its job, under whichever label, stays loaded, not running. */
  const exited = (vm: string) => {
    for (const [l, job] of jobs) {
      if (labelVm(l) === vm && job.pid !== null) {
        Object.assign(job, { state: "not running", pid: null, lastExit: "0" });
      }
    }
  };

  const tart = (args: string[]): CommandResult => {
    const [verb, name] = args;
    const vm = name ? vms.get(name) : undefined;
    switch (verb) {
      case "--version":
        return ok(`${tartVersion}\n`);
      case "pull": {
        if (!images[name]) return fail(1, `failed to pull ${name}`);
        addCached(name, new Date(clock).toISOString());
        return ok();
      }
      case "list":
        return ok(JSON.stringify([
          ...[...cache].map(([n, c]) => ({
            Name: n,
            Source: "OCI",
            Disk: 50,
            Size: 25,
            Accessed: c.accessed,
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
      case "rename": {
        const [, , to] = args;
        if (!vm) return fail(1, `the specified VM "${name}" does not exist`);
        if (vms.has(to)) return fail(1, `VM "${to}" already exists`);
        vms.delete(name);
        vms.set(to, vm);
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
        if (cache.has(name)) {
          // A tag or digest: the one copy on disk goes, under every name.
          const d = cache.get(name)!.digest;
          for (const [n, c] of cache) if (c.digest === d) cache.delete(n);
          return ok();
        }
        if (!vm) return fail(2, `the specified VM "${name}" does not exist`);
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
    const inDomain = (t: string) => {
      const j = jobs.get(t.replace(/^(gui|user)\/\d+\//, ""));
      return j && t.startsWith(`${j.domain}/`) ? j : undefined;
    };
    switch (verb) {
      case "print": {
        const j = inDomain(target);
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
          domain: args[1],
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
        const j = inDomain(args[2]);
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
        const j = inDomain(target);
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

  const under = (d: string) =>
    dirs.has(d) || files.has(d) ||
    [...files.keys(), ...dirs].some((p) => p.startsWith(`${d}/`));
  const removeTree = (d: string) => {
    dirs.delete(d);
    files.delete(d);
    for (const p of [...files.keys()]) {
      if (p.startsWith(`${d}/`)) files.delete(p);
    }
    for (const p of [...dirs]) if (p.startsWith(`${d}/`)) dirs.delete(p);
  };
  const logIn = (plist: string) =>
    /<key>StandardOutPath<\/key>\s*<string>([^<]+)<\/string>/.exec(
      files.get(plist) ?? "",
    )?.[1];
  /** The worker's own scripts on the Mac, answered against its files. */
  const sh = (
    args: string[],
    stdin?: string,
    env: Record<string, string> = {},
  ): CommandResult => {
    const [, script, , ...a] = args;
    shCalls.push({ script, args: a, stdin, env });
    if (script.startsWith('printf "%s')) {
      return ok(`${HOME}\n${UID}\n${USER}\n`);
    }
    if (script === PROBE_SWAMP_SCRIPT) {
      const v = opts.swampVersion === undefined
        ? `swamp ${SWAMP_VERSION}`
        : opts.swampVersion;
      if (a[0] !== SWAMP_BIN || v === null) return fail(3, "");
      return v === "fails"
        ? { code: 4, stdout: "dyld: Library not loaded\n", stderr: "" }
        : ok(`${v}\n`);
    }
    if (script.startsWith("# tart: host worker probe")) {
      const [d, m] = a;
      return ok(
        files.has(`${d}/${m}`)
          ? "ours\n"
          : under(d)
          ? "unmarked\n"
          : "absent\n",
      );
    }
    if (script.startsWith("# tart: host worker claim")) {
      const [d, m] = a;
      for (const o of [...dirs]) {
        if (
          (o.startsWith(`${d}.tmp.`) || o.startsWith(`${d}.rm.`)) &&
          files.has(`${o}/${m}`)
        ) {
          removeTree(o);
        }
      }
      if (files.has(`${d}/${m}`)) return ok("same\n");
      if (under(d)) return { code: 4, stdout: "unmarked\n", stderr: "" };
      dirs.add(d);
      modes.set(d, 0o700);
      files.set(`${d}/${m}`, stdin ?? "");
      modes.set(`${d}/${m}`, 0o600);
      return ok("changed\n");
    }
    if (script.startsWith("# tart: host worker remove")) {
      const [d, m] = a;
      if (!under(d)) return ok("absent\n");
      if (!files.has(`${d}/${m}`)) {
        return { code: 4, stdout: "unmarked\n", stderr: "" };
      }
      removeTree(d);
      return ok("removed\n");
    }
    if (script.startsWith("umask 077")) {
      const same = files.get(a[0]) === stdin;
      files.set(a[0], stdin ?? "");
      modes.set(a[0], 0o600);
      return ok(same ? "same\n" : "changed\n");
    }
    if (script === REMOVE_PLISTS_SCRIPT) {
      let was = false;
      for (const p of a) {
        if (files.has(p)) was = true;
        if (opts.rmFails?.includes(p)) {
          return fail(3, `rm: ${p}: Operation not permitted`);
        }
        files.delete(p);
      }
      return ok(was ? "0\n" : "1\n");
    }
    if (script.startsWith('launchctl print "$2/$1"')) {
      const [label, d, other] = a;
      if (!agents.has(`${d}/${label}`)) return fail(1, "");
      return agents.has(`${other}/${label}`) ? fail(2, "") : ok();
    }
    if (script.startsWith('mkdir -p "$(dirname "$1")" && : > "$1"')) {
      files.set(a[0], "");
      return ok();
    }
    if (script.includes('launchctl bootstrap "$3" "$4"')) {
      const [label, uid, d, plist] = a;
      for (const x of [`gui/${uid}`, `user/${uid}`]) {
        agents.delete(`${x}/${label}`);
      }
      if (!files.has(plist)) {
        return fail(1, "Bootstrap failed: 5: Input/output error");
      }
      if (d.startsWith("gui/") && opts.noGui) {
        return fail(
          1,
          "Bootstrap failed: 125: Domain does not support specified action",
        );
      }
      agents.set(`${d}/${label}`, { plist });
      starts.set(label, (starts.get(label) ?? 0) + 1);
      const id = label.slice(label.lastIndexOf(".") + 1);
      const log = logIn(plist);
      if (log) {
        files.set(
          log,
          `Connecting...\n${
            opts.hostWorkerLog?.(id) ?? `Enrolled as "${id}-worker"`
          }\n`,
        );
      }
      return ok();
    }
    if (script.startsWith('gone=1; for d in "gui/$2" "user/$2"')) {
      const [label, uid, ...plists] = a;
      let was = false;
      for (const x of [`gui/${uid}`, `user/${uid}`]) {
        was = agents.delete(`${x}/${label}`) || was;
      }
      for (const p of plists) {
        if (files.has(p)) was = true;
        if (opts.rmFails?.includes(p)) {
          return fail(3, `rm: ${p}: Operation not permitted`);
        }
        files.delete(p);
      }
      return ok(was ? "0\n" : "1\n");
    }
    if (
      script.startsWith('for d in "gui/$2" "user/$2"; do launchctl bootout')
    ) {
      for (const x of [`gui/${a[1]}`, `user/${a[1]}`]) {
        agents.delete(`${x}/${a[0]}`);
      }
      return ok();
    }
    if (script.startsWith("tail -c")) return ok(files.get(a[0]) ?? "");
    return fail(127, `unexpected script ${script}`);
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
      if (cmd === "/bin/sh") return Promise.resolve(sh(args, o?.stdin, o?.env));
      if (cmd === "/bin/df") {
        return Promise.resolve(ok(
          [
            "Filesystem   1024-blocks      Used  Available Capacity iused       ifree %iused  Mounted on",
            "/dev/disk7s1  3906813744 912161848 2994178064    24%   15002 29941780640    0%   /Volumes/External",
          ].join("\n"),
        ));
      }
      if (cmd === "/sbin/mount") {
        return Promise.resolve(ok(
          `/dev/disk7s1 on /Volumes/External (${
            opts.fsType ?? "apfs"
          }, local, journaled)\n`,
        ));
      }
      if (cmd === "/usr/sbin/sysctl") {
        const v: Record<string, string> = {
          "hw.memsize": "103079215104",
          "hw.ncpu": "28",
          "machdep.cpu.brand_string": "Apple M3 Ultra",
        };
        return Promise.resolve(ok(`${v[args[1]]}\n`));
      }
      if (cmd === "/usr/bin/sw_vers") return Promise.resolve(ok("26.6.2\n"));
      if (cmd === "/opt/homebrew/bin/brew" && formulae) {
        brewCalls.push(args);
        switch (args[0]) {
          case "list":
            return Promise.resolve(ok([...formulae].join("\n") + "\n"));
          case "trust":
            return Promise.resolve(ok());
          case "install":
            formulae.add(args[1]);
            tartVersion = "2.42.0";
            return Promise.resolve(ok());
          case "upgrade":
            if (opts.upgradeTo) tartVersion = opts.upgradeTo;
            return Promise.resolve(ok());
        }
      }
      return Promise.resolve(fail(127, `${cmd}: not found`));
    },
    uid: () => Promise.resolve(UID),
    realPath: (p) =>
      Promise.resolve(links.get(p) ?? (dirs.has(p) || files.has(p) ? p : null)),
    kind: (p) =>
      Promise.resolve(
        p === "/opt/homebrew/bin/brew"
          ? (formulae ? "file" : null)
          : p === TART
          ? (opts.noTart && !formulae?.has("openai/tools/tart") ? null : "file")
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
  for (const i of opts.cached ?? Object.keys(images)) {
    addCached(i, opts.accessed?.[i] ?? new Date(clock).toISOString());
  }
  return {
    host,
    vms,
    jobs,
    files,
    dirs,
    links,
    calls,
    env,
    guestCalls,
    cache,
    brewCalls,
    modes,
    agents,
    starts,
    shCalls,
  };
}
