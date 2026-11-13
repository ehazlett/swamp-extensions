/**
 * apt, dnf, and Homebrew behind one interface: refresh the index, list what is
 * installed, list what has updates, plan an upgrade, and upgrade.
 *
 * Reads run as the worker. apt and dnf changes run as root through `sudo -n`
 * (see `_lib/privilege.ts`); Homebrew refuses to run as root, so it is never
 * escalated. Linux binaries are resolved from the system directories only,
 * never the worker's PATH.
 *
 * @module
 */
import type { CommandResult, RunOptions } from "../../_lib/command.ts";
import {
  type Identity,
  runCapability,
  type Runner,
  trustedPath,
} from "../../_lib/privilege.ts";

/** A package manager this package drives. */
export type ManagerKind = "apt" | "dnf" | "brew";

/** One package with an update available. */
export type Update = {
  name: string;
  /** Architecture where the manager distinguishes them (apt, dnf). */
  arch?: string;
  /** Homebrew: a formula or a cask, which share no namespace. */
  kind?: "formula" | "cask";
  currentVersion: string | null;
  availableVersion: string | null;
};

/** One installed package. */
export type Installed = {
  name: string;
  version: string;
  arch?: string;
  kind?: "formula" | "cask";
};

/** One package manager. */
export type Manager = {
  kind: ManagerKind;
  /** Refresh the package index. Throws on failure, including partial ones. */
  refresh(): Promise<void>;
  /** Installed packages, sorted. */
  installed(): Promise<Installed[]>;
  /** Packages with an update available, from the current index, sorted. */
  updates(): Promise<Update[]>;
  /**
   * Of `updates`, those an upgrade would install now; the rest are held,
   * kept back, or deferred (apt phasing). Managers that cannot tell return
   * `updates` unchanged.
   */
  planned(updates: Update[]): Promise<Update[]>;
  /**
   * Install every available update. On a timeout the manager is left running
   * rather than killed (see `RunOptions.onTimeout`).
   */
  upgrade(): Promise<CommandResult>;
};

/** What managers need from the machine. */
export type ManagerContext = {
  run: Runner;
  who: Identity;
  /** Bound on reads. */
  readTimeoutMs: number;
  /** Bound on an index refresh. */
  refreshTimeoutMs: number;
  /** Bound on an upgrade. */
  upgradeTimeoutMs: number;
};

/** Identity key of a package across reads: name, architecture, and kind. */
export function packageKey(
  p: { name: string; arch?: string; kind?: string },
): string {
  return [p.kind ?? "", p.name, p.arch ?? ""].join(":");
}

const naturally = (x: string, y: string) =>
  x.localeCompare(y, "en", { numeric: true });

function byKey<T extends { name: string; arch?: string; kind?: string }>(
  a: T,
  b: T,
): number {
  // By name, then architecture, so related packages (xz, xz-libs) stay
  // together in the order a person would list them.
  const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  return cmp(a.name, b.name) || cmp(a.arch ?? "", b.arch ?? "") ||
    cmp(a.kind ?? "", b.kind ?? "");
}

/** Throw unless `r` exited with one of `codes`, naming the command. */
function check(
  cmd: string,
  args: string[],
  r: CommandResult,
  codes: number[] = [0],
): CommandResult {
  if (!codes.includes(r.code)) {
    const why = (r.stderr.trim() || r.stdout.trim() || "no output")
      .split("\n").slice(-5).join(" | ");
    throw new Error(`${[cmd, ...args].join(" ")} exited ${r.code}: ${why}`);
  }
  return r;
}

/**
 * A runner that resolves each bare command name to its trusted system path,
 * once, before running it.
 */
function systemRunner(c: ManagerContext): Runner {
  const cache = new Map<string, Promise<string>>();
  return async (cmd, args, t, opts) => {
    let p = cache.get(cmd);
    if (!p) {
      p = trustedPath(c.run, cmd, c.readTimeoutMs);
      cache.set(cmd, p);
    }
    return await c.run(await p, args, t, opts);
  };
}

// -------------------------------------------------------------------- apt

/**
 * `apt list --upgradable` lines:
 * `bash/stable 5.2.37-2 arm64 [upgradable from: 5.2.15-2]`.
 */
export function parseAptUpgradable(text: string): Update[] {
  const out: Update[] = [];
  for (const line of text.split("\n")) {
    const m =
      /^([^/\s]+)\/\S+\s+(\S+)\s+(\S+)\s+\[upgradable from:\s*([^\]]+)\]/
        .exec(line);
    if (m) {
      out.push({
        name: m[1],
        arch: m[3],
        currentVersion: m[4].trim(),
        availableVersion: m[2],
      });
    }
  }
  return out.sort(byKey);
}

/**
 * Packages an `apt-get -s upgrade` would install: `Inst name [old] (new
 * suite [arch])`, the name possibly qualified `name:arch`.
 */
export function parseAptSimulate(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split("\n")) {
    const m = /^Inst (\S+) (?:\[[^\]]*\] )?\(\S+ .*\[([^\]]+)\]\)/.exec(line);
    if (m) {
      const [name] = m[1].split(":");
      out.add(packageKey({ name, arch: m[2] }));
    }
  }
  return out;
}

/**
 * `dpkg-query -W -f '${db:Status-Abbrev}\t${Package}\t${Version}\t${Architecture}\n'`.
 * The status's second letter is the package state: `i` installed, and the
 * in-between states `W`/`t` (triggers), `U`/`F`/`H` (unpacked,
 * half-configured, half-installed) are on disk too. A held package (`hi`)
 * is installed; `n` (not installed) and `c` (config files only) are not.
 */
export function parseDpkgQuery(text: string): Installed[] {
  const out: Installed[] = [];
  for (const line of text.split("\n")) {
    const [status, name, version, arch] = line.split("\t");
    if (status && /^.[iWtUFH]/.test(status) && name && version) {
      out.push({ name, version, ...(arch ? { arch } : {}) });
    }
  }
  return out.sort(byKey);
}

/**
 * How long apt waits for a dpkg lock held by another run: five minutes, but
 * always 30 seconds inside `timeoutMs`, so a held lock is reported as one
 * rather than as a timeout.
 */
export function aptLockWait(timeoutMs: number): string[] {
  return ["-o", `DPkg::Lock::Timeout=${aptLockSeconds(timeoutMs)}`];
}

/** The seconds {@link aptLockWait} waits, as a capability argument. */
export function aptLockSeconds(timeoutMs: number): string {
  return String(Math.max(0, Math.min(300, Math.floor(timeoutMs / 1000) - 30)));
}

/**
 * Run an upgrade so it survives this process: not killed on timeout, and with
 * no pipes back to it, since a package manager whose next write fails stops
 * mid-transaction. Its output is then in the manager's own log.
 */
const TRANSACTION: RunOptions = { onTimeout: "abandon", output: "discard" };

/** Throw unless an upgrade succeeded, pointing at the log that holds why. */
function checkTransaction(cmd: string, r: CommandResult, log: string): void {
  if (r.code !== 0) {
    throw new Error(
      `${cmd} exited ${r.code}; its output is in ${log} on the host`,
    );
  }
}

/**
 * Options that keep apt-get from prompting. They are arguments because sudo's
 * env_reset strips DEBIAN_FRONTEND, and stdin is closed, so anything that
 * still asks reads EOF instead of hanging.
 */
const APT_NONINTERACTIVE = [
  "-y",
  "-q",
  "-o",
  "Dpkg::Options::=--force-confdef",
  "-o",
  "Dpkg::Options::=--force-confold",
  "-o",
  "Dpkg::Use-Pty=0",
];

/**
 * When apt-get runs directly as root, debconf and needrestart can be told
 * not to ask; through sudo these are stripped (see the README).
 */
const APT_ROOT_ENV: RunOptions = {
  env: { DEBIAN_FRONTEND: "noninteractive", NEEDRESTART_MODE: "l" },
};

/**
 * Why an `apt-get update` failed, from its output, or null. apt-get exits 0
 * when an index fails to download, warning only (`W: Failed to fetch`,
 * `W: Some index files failed to download`); that is a failed refresh.
 */
export function aptUpdateFailure(output: string): string | null {
  const bad = output.split("\n").filter((l) =>
    /^E: /.test(l) ||
    /^W: (Failed to fetch|Some index files failed|.*(Temporary failure resolving|Could not resolve|Connection failed|Unable to connect))/
      .test(l)
  );
  return bad.length ? bad.slice(0, 3).join(" | ") : null;
}

function apt(c: ManagerContext): Manager {
  const sys = systemRunner(c);
  return {
    kind: "apt",
    refresh: async () => {
      const args = ["-q", ...aptLockWait(c.refreshTimeoutMs), "update"];
      const r = check(
        "apt-get",
        args,
        await runCapability(
          c.run,
          c.who,
          {
            name: "packages.apt.refresh",
            args: { lockWait: aptLockSeconds(c.refreshTimeoutMs) },
          },
          { cmd: "apt-get", args },
          c.refreshTimeoutMs,
          APT_ROOT_ENV,
        ),
      );
      const failed = aptUpdateFailure(`${r.stdout}\n${r.stderr}`);
      if (failed) throw new Error(`apt-get update did not complete: ${failed}`);
    },
    installed: async () => {
      const args = [
        "-W",
        "-f",
        "${db:Status-Abbrev}\t${Package}\t${Version}\t${Architecture}\n",
      ];
      const r = check(
        "dpkg-query",
        args,
        await sys("dpkg-query", args, c.readTimeoutMs),
      );
      return parseDpkgQuery(r.stdout);
    },
    updates: async () => {
      // apt warns on stderr that its CLI is not stable; the list format has
      // been unchanged since apt 1.0.
      const args = ["list", "--upgradable"];
      const r = check("apt", args, await sys("apt", args, c.readTimeoutMs));
      return parseAptUpgradable(r.stdout);
    },
    planned: async (updates) => {
      // A simulation needs no root and no lock. What it would not install —
      // held, kept back, or deferred by Ubuntu's phasing — is left out.
      const args = [
        "-s",
        "-o",
        "Debug::NoLocking=1",
        "upgrade",
        "--with-new-pkgs",
      ];
      const r = check(
        "apt-get",
        args,
        await sys("apt-get", args, c.readTimeoutMs),
      );
      const will = parseAptSimulate(r.stdout);
      return updates.filter((u) => will.has(packageKey(u)));
    },
    upgrade: async () => {
      // --with-new-pkgs installs new dependencies an update needs but never
      // removes a package; anything that would need a removal is kept back.
      const args = [
        ...APT_NONINTERACTIVE,
        ...aptLockWait(c.upgradeTimeoutMs),
        "upgrade",
        "--with-new-pkgs",
      ];
      const r = await runCapability(
        c.run,
        c.who,
        {
          name: "packages.apt.upgrade",
          args: { lockWait: aptLockSeconds(c.upgradeTimeoutMs) },
        },
        { cmd: "apt-get", args },
        c.upgradeTimeoutMs,
        { ...APT_ROOT_ENV, ...TRANSACTION },
      );
      checkTransaction("apt-get upgrade", r, "/var/log/apt/term.log");
      return r;
    },
  };
}

// -------------------------------------------------------------------- dnf

/**
 * `dnf check-update` lines: `name.arch  version  repo`. The name may itself
 * contain dots, so the architecture is what follows the last one. Obsoletes
 * are listed after an `Obsoleting Packages` heading and are not updates.
 */
export function parseDnfCheckUpdate(text: string): Update[] {
  const out: Update[] = [];
  for (const line of text.split("\n")) {
    if (/^Obsoleting/i.test(line.trim())) break;
    const m = /^(\S+)\.([A-Za-z0-9_]+)\s+(\S+)\s+(\S+)\s*$/.exec(line);
    if (m && !/^(Last|Security:)/.test(line)) {
      out.push({
        name: m[1],
        arch: m[2],
        currentVersion: null,
        availableVersion: m[3],
      });
    }
  }
  return out.sort(byKey);
}

/** `rpm -qa --qf '%{NAME}\t%{EPOCHNUM}\t%{VERSION}-%{RELEASE}\t%{ARCH}\n'`. */
export function parseRpmQuery(text: string): Installed[] {
  const out: Installed[] = [];
  for (const line of text.split("\n")) {
    const [name, epoch, vr, arch] = line.split("\t");
    if (!name || !vr) continue;
    // gpg-pubkey entries are imported keys, not packages.
    if (name === "gpg-pubkey") continue;
    const version = epoch && epoch !== "0" ? `${epoch}:${vr}` : vr;
    out.push({
      name,
      version,
      ...(arch && arch !== "(none)" ? { arch } : {}),
    });
  }
  return out.sort(byKey);
}

/**
 * The installed version of each package: with several installed (kernels,
 * which dnf installs side by side), the newest.
 */
export function newestInstalled(installed: Installed[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of installed) {
    const k = packageKey(p);
    const prev = out.get(k);
    if (prev === undefined || naturally(p.version, prev) > 0) {
      out.set(k, p.version);
    }
  }
  return out;
}

function dnf(c: ManagerContext): Manager {
  const sys = systemRunner(c);
  const RPM_QF = "%{NAME}\t%{EPOCHNUM}\t%{VERSION}-%{RELEASE}\t%{ARCH}\n";
  const installed = async () => {
    const args = ["-qa", "--qf", RPM_QF];
    const r = check("rpm", args, await sys("rpm", args, c.readTimeoutMs));
    return parseRpmQuery(r.stdout);
  };
  return {
    kind: "dnf",
    refresh: async () => {
      // An unprivileged dnf keeps its own metadata cache, so a refresh needs
      // no root.
      const args = ["-q", "makecache", "--refresh"];
      check("dnf", args, await sys("dnf", args, c.refreshTimeoutMs));
    },
    installed,
    updates: async () => {
      // -C (cache only) as root. Not otherwise: dnf 4's -C reads the system
      // cache even for an unprivileged user, so it would miss the refresh
      // above or fail outright; without -C dnf uses the user's own cache,
      // fetching only metadata that has expired. check-update exits 100 when
      // there are updates and 0 when none.
      const args = c.who.uid === 0
        ? ["-q", "-C", "check-update"]
        : ["-q", "check-update"];
      const r = check(
        "dnf",
        args,
        await sys("dnf", args, c.refreshTimeoutMs),
        [0, 100],
      );
      const have = newestInstalled(await installed());
      return parseDnfCheckUpdate(r.stdout).map((u) => ({
        ...u,
        currentVersion: have.get(packageKey(u)) ?? null,
      }));
    },
    planned: (updates) => Promise.resolve(updates),
    upgrade: async () => {
      // --refresh: root's metadata cache is not the worker's.
      const args = ["-y", "-q", "--refresh", "upgrade"];
      const r = await runCapability(
        c.run,
        c.who,
        { name: "packages.dnf.upgrade" },
        { cmd: "dnf", args },
        c.upgradeTimeoutMs,
        TRANSACTION,
      );
      checkTransaction(
        "dnf upgrade",
        r,
        "/var/log/dnf.log (/var/log/dnf5.log on dnf 5)",
      );
      return r;
    },
  };
}

// --------------------------------------------------------------- Homebrew

type BrewOutdated = {
  formulae?: {
    name: string;
    installed_versions?: string[];
    current_version?: string;
  }[];
  casks?: {
    name: string;
    installed_versions?: string[] | string;
    current_version?: string;
  }[];
};

/**
 * A formula or cask by its short name: `brew outdated` names tap packages in
 * full (`openai/tools/softnet`) where `brew list` gives `softnet`.
 */
function shortName(name: string): string {
  return name.slice(name.lastIndexOf("/") + 1);
}

/** `brew outdated --json=v2`: formulae and casks with updates. */
export function parseBrewOutdated(text: string): Update[] {
  const j = JSON.parse(text) as BrewOutdated;
  const newest = (v: string[] | string | undefined) =>
    Array.isArray(v) ? [...v].sort(naturally).at(-1) ?? null : v ?? null;
  const out: Update[] = [
    ...(j.formulae ?? []).map((f) => ({
      name: shortName(f.name),
      kind: "formula" as const,
      currentVersion: newest(f.installed_versions),
      availableVersion: f.current_version ?? null,
    })),
    ...(j.casks ?? []).map((k) => ({
      name: shortName(k.name),
      kind: "cask" as const,
      currentVersion: newest(k.installed_versions),
      availableVersion: k.current_version ?? null,
    })),
  ];
  return out.sort(byKey);
}

/** `brew list --versions` lines: `name v1 [v2 …]`; the newest is kept. */
export function parseBrewList(
  text: string,
  kind: "formula" | "cask",
): Installed[] {
  const out: Installed[] = [];
  for (const line of text.split("\n")) {
    const [name, ...versions] = line.trim().split(/\s+/);
    if (name && versions.length > 0) {
      out.push({
        name: shortName(name),
        kind,
        version: versions.sort(naturally).at(-1)!,
      });
    }
  }
  return out;
}

function brew(c: ManagerContext, path: string): Manager {
  const read = async (args: string[], t = c.readTimeoutMs) =>
    check(path, args, await c.run(path, args, t)).stdout;
  // Casks are installed under <prefix>/Caskroom/<name>/<version>.
  const caskroom = `${path.slice(0, path.lastIndexOf("/bin/brew"))}/Caskroom`;
  const brewCasks = async (): Promise<Installed[]> => {
    const listed = await c.run(
      path,
      ["list", "--cask", "--versions"],
      c.readTimeoutMs,
    );
    if (listed.code === 0) return parseBrewList(listed.stdout, "cask");
    // One cask from an untrusted or broken tap makes --versions fail for all
    // of them. The names still list; each version is its Caskroom directory.
    const names = (await read(["list", "--cask", "-1"])).split("\n")
      .map((n) => shortName(n.trim())).filter((n) => n !== "");
    const found = await Promise.all(names.map(async (name) => {
      const r = await c.run(
        "/bin/ls",
        ["-1", `${caskroom}/${name}`],
        c.readTimeoutMs,
      );
      const version = r.code === 0
        ? r.stdout.split("\n").map((v) => v.trim()).filter((v) => v !== "")
          .sort(naturally).at(-1)
        : undefined;
      return version ? [{ name, kind: "cask" as const, version }] : [];
    }));
    return found.flat();
  };
  return {
    kind: "brew",
    refresh: async () => {
      await read(["update", "--quiet"], c.refreshTimeoutMs);
    },
    installed: async () => {
      const [formulae, casks] = await Promise.all([
        read(["list", "--formula", "--versions"]),
        brewCasks(),
      ]);
      return [...parseBrewList(formulae, "formula"), ...casks].sort(byKey);
    },
    updates: async () =>
      parseBrewOutdated(await read(["outdated", "--json=v2"])),
    planned: (updates) => Promise.resolve(updates),
    upgrade: async () => {
      const r = await c.run(path, ["upgrade"], c.upgradeTimeoutMs, TRANSACTION);
      checkTransaction(
        "brew upgrade",
        r,
        "Homebrew's logs (~/Library/Logs/Homebrew)",
      );
      return r;
    },
  };
}

/** Where Homebrew installs itself: Apple silicon, then Intel. */
const BREW_PATHS = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"];

/** Whether system binary `cmd` is installed in a trusted directory. */
async function installed(c: ManagerContext, cmd: string): Promise<boolean> {
  try {
    await trustedPath(c.run, cmd, c.readTimeoutMs);
    return true;
  } catch (e) {
    if (/is not installed in/.test(e instanceof Error ? e.message : "")) {
      return false;
    }
    throw e;
  }
}

/** Whether `cmd --version` runs. */
async function present(
  c: ManagerContext,
  cmd: string,
): Promise<boolean> {
  try {
    return (await c.run(cmd, ["--version"], c.readTimeoutMs)).code === 0;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return false;
    throw e;
  }
}

/**
 * The package manager for this host: apt, then dnf, on Linux; Homebrew on
 * macOS. Anything else is refused by name.
 */
export async function detectManager(
  os: string,
  c: ManagerContext,
): Promise<Manager> {
  if (os === "darwin") {
    for (const path of BREW_PATHS) {
      if (await present(c, path)) {
        if (c.who.uid === 0) {
          throw new Error(
            "Homebrew refuses to run as root; run this worker as the account that owns the Homebrew install",
          );
        }
        return brew(c, path);
      }
    }
    throw new Error(
      `Homebrew is not installed (looked for ${
        BREW_PATHS.join(" and ")
      }); node/packages manages Homebrew on macOS`,
    );
  }
  if (os !== "linux") {
    throw new Error(
      `unsupported operating system ${os}; node/packages supports linux and darwin`,
    );
  }
  if (await installed(c, "apt-get")) return apt(c);
  if (await installed(c, "dnf")) return dnf(c);
  throw new Error(
    "no supported package manager found: node/packages supports apt and dnf on Linux",
  );
}
