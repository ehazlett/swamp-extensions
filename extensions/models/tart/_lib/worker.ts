/**
 * A swamp worker inside a VM: swamp installed in the guest, its tokens in
 * files only its user can read, and `swamp worker connect` kept running as a
 * service there (a LaunchAgent in a macOS guest, a systemd unit in a Linux
 * one). Everything goes through the Tart Guest Agent; tokens are written
 * through standard input, so they never appear in a process's arguments.
 *
 * @module
 */
import { z } from "npm:zod@4";
import type { TartHost } from "./host.ts";
import { type Domain, renderPlist } from "./launchd.ts";
import type { Tart } from "./tart.ts";

/** The swamp installer, which picks the guest's platform itself. */
export const INSTALLER = "https://swamp-club.com/install.sh";

/** The guest worker's launchd label and systemd unit name. */
export const GUEST_LABEL = "dev.ehazlett.tart.guest-worker";
export const GUEST_UNIT = "swamp-worker.service";

/**
 * The guest worker's label under earlier versions. A service under it is
 * still found, listed, stopped and removed; connectWorker moves it to
 * `GUEST_LABEL`.
 */
export const LEGACY_GUEST_LABEL = "com.ehazlett.tart.guest-worker";

/**
 * The launchd label prefix of a project's worker on the Mac itself. A VM
 * name cannot start with `_`, so no VM's job (`dev.ehazlett.tart.<vm>`)
 * ever shares it.
 */
export const HOST_LABEL = "dev.ehazlett.tart._host-worker";

/**
 * The file that marks a host worker's directory as this extension's. A
 * directory without it is never written to or removed.
 */
export const HOST_MARKER = ".tart-host-worker";

/** Worker label keys and values, as `swamp worker connect --label` takes. */
export const LabelKey = z.string().regex(
  /^[A-Za-z0-9][A-Za-z0-9._/-]{0,62}$/,
  "letters, digits, and . _ / -, starting with a letter or digit",
);
export const LabelValue = z.string().regex(
  /^[A-Za-z0-9._:/-]{0,63}$/,
  "letters, digits, and . _ : / -",
);

/** A worker URL: the serve's, or a proxy's in front of it. */
export const WorkerUrl = z.string().regex(
  /^wss?:\/\/[^\s"'\\]+$/,
  "a ws:// or wss:// URL",
);

/** A swamp token, `<name>.<secret>`. */
// swamp-quality-ignore credentials-sensitive-field: a format; the arguments that use it are sensitive
export const Token = z.string().regex(
  /^[A-Za-z0-9][A-Za-z0-9_-]*\.[^\s]+$/,
  "<name>.<secret>",
);

/** A swamp release: `stable` or a version such as 20261112.171308.0-sha.1bffe9bc. */
export const SwampVersion = z.string().regex(
  /^(stable|\d{8}\.\d{6}\.\d+-sha\.[0-9a-f]+)$/,
  "stable or a release version",
);

/** A guest user, and where its worker lives. */
export type GuestUser = {
  home: string;
  uid: number;
  user: string;
};

/**
 * A worker's id: empty for the VM's original single worker, else a short
 * name safe in a launchd label, a unit name, a path, a record name and a
 * label value. The names of the default worker's own files are refused, since
 * an id's directory sits beside them.
 */
export const RESERVED_IDS = ["token", "server-token", "cache"];
export const WorkerId = z.string().regex(
  /^([a-z0-9][a-z0-9-]{0,30})?$/,
  "lower-case letters, digits and -, starting with a letter or digit, at most 31",
).refine((id) => !RESERVED_IDS.includes(id), {
  message: `${RESERVED_IDS.join(", ")} are reserved`,
});

/** Users a worker may never run as, whatever else allows. */
export const REFUSED_USERS = ["root", "daemon", "nobody"];

/** A guest user name for a project's worker. */
export const GuestUserName = z.string().regex(
  /^[a-z][a-z0-9_-]{0,30}$/,
  "lower-case letters, digits, _ and -, starting with a letter, at most 31",
).refine((u) => !REFUSED_USERS.includes(u), {
  message: `${REFUSED_USERS.join(", ")} are refused`,
});

/** The mark on a user this extension created; only marked users are removed. */
export const USER_MARK = "swamp tart worker";

/** The lowest uid an existing user may have to run a worker; below is a system account. */
export const MIN_UID = { darwin: 500, linux: 1000 } as const;
/** The first uid a created user may get. */
export const FIRST_UID = { darwin: 601, linux: 1001 } as const;
/** Where the highest uid ever given out is kept, so none is given twice. */
export const UID_MARK_FILE = {
  darwin: "/var/db/swamp-tart-worker-uid",
  linux: "/var/lib/swamp-tart-worker-uid",
} as const;
/**
 * Linux groups carry no comment to mark them, so the names of the groups this
 * extension made are listed here, one per line.
 */
export const GROUPS_FILE = "/var/lib/swamp-tart-worker-groups";

/**
 * Rewrite the Linux group list (`$l`) to the listed names whose group still
 * exists, so a group someone makes later under a name whose group is gone is
 * never taken for this extension's. No name is singled out: a group of ours
 * left by a failed `useradd` or `groupdel` stays listed. A name goes only when
 * `getent group` says it is not there (exit 2), never on a lookup error (a
 * directory service that is down). A missing list is an empty one, a last
 * line without its newline is still read, and a failed rewrite fails the
 * script.
 */
const REWRITE_GROUPS =
  `{ while read -r n || [ -n "$n" ]; do [ -n "$n" ] || continue; getent group "$n" >/dev/null; [ $? -eq 2 ] || echo "$n"; done 2>/dev/null < "$l"; true; } | sudo -n tee "$l.new" >/dev/null && sudo -n mv "$l.new" "$l" || exit 3`;

/** Whether a worker runs in a Tart guest or on the Mac itself. */
export type WorkerKind = "guest" | "host";

/**
 * The launchd label and systemd unit of worker `id`; `legacy`, the label an
 * earlier version gave a guest's worker.
 */
export function serviceNames(
  id: string,
  kind: WorkerKind = "guest",
  legacy = false,
) {
  if (kind === "host") {
    return { label: `${HOST_LABEL}.${id}`, unit: "" };
  }
  const base = legacy ? LEGACY_GUEST_LABEL : GUEST_LABEL;
  return id === ""
    ? { label: base, unit: GUEST_UNIT }
    : { label: `${base}.${id}`, unit: `swamp-worker-${id}.service` };
}

/**
 * Where worker `id` keeps its files in `home`. A `daemon` worker (a project
 * user's, on macOS) is a LaunchDaemon, so its plist is system-wide. A host
 * worker's plist is a LaunchAgent in the GUI domain, which launchd loads
 * again at login; in the background `user/` domain it sits in the id's own
 * directory, so a login never loads a second copy. `plists` is every place
 * the worker's plist may be.
 */
export function workerPaths(
  home: string,
  id = "",
  daemon = false,
  kind: WorkerKind = "guest",
  domain?: Domain,
  legacy = false,
) {
  const dir = id === ""
    ? `${home}/.swamp-worker`
    : `${home}/.swamp-worker/${id}`;
  const { label, unit } = serviceNames(id, kind, legacy);
  const agent = `${home}/Library/LaunchAgents/${label}.plist`;
  const plist = daemon
    ? `/Library/LaunchDaemons/${label}.plist`
    : kind === "host" && domain?.startsWith("user/")
    ? `${dir}/${label}.plist`
    : agent;
  return {
    dir,
    bin: `${home}/.local/bin/swamp`,
    token: `${dir}/token`,
    serverToken: `${dir}/server-token`,
    cache: `${dir}/cache`,
    log: `${dir}/worker.log`,
    label,
    unitName: unit,
    plist,
    plists: kind === "host" ? [agent, `${dir}/${label}.plist`] : [plist],
    marker: `${dir}/${HOST_MARKER}`,
    unit: `/etc/systemd/system/${unit}`,
  };
}

/** One worker in the guest: its id, the user it runs as, and how. */
export type WorkerTarget = {
  id: string;
  user: GuestUser;
  /** A LaunchDaemon run as `user` (macOS); else the agent's LaunchAgent. */
  daemon: boolean;
  /** A guest's worker (the default), or one on the Mac itself. */
  kind?: WorkerKind;
  /**
   * The launchd domain a host worker runs in. Unset (a guest's), the GUI
   * session is used when there is one, else the background domain.
   */
  domain?: Domain;
  /** A macOS guest's service under the label an earlier version gave it. */
  legacy?: boolean;
};

/** The paths of a worker target. */
export const targetPaths = (t: WorkerTarget) =>
  workerPaths(t.user.home, t.id, t.daemon, t.kind, t.domain, t.legacy);

/** What the guest worker connects with; no secrets. */
export type WorkerSpec = {
  url: string;
  labels: Record<string, string>;
  serverToken: boolean;
  /** Dispatch slots, a positive integer or `auto`; unset keeps swamp's 1. */
  concurrency?: string;
  /** The PATH the worker's jobs get; unset, `GUEST_PATH`. */
  path?: string;
};

/** `swamp worker connect`'s arguments, after the program. */
export function connectArgs(p: ReturnType<typeof workerPaths>, w: WorkerSpec) {
  const a = ["worker", "connect", w.url, "--token-file", p.token];
  if (w.serverToken) a.push("--server-token-file", p.serverToken);
  a.push("--cache-dir", p.cache);
  if (w.concurrency !== undefined) a.push("--concurrency", w.concurrency);
  for (
    const [k, v] of Object.entries(w.labels).sort(([a], [b]) =>
      a.localeCompare(b)
    )
  ) {
    a.push("--label", `${k}=${v}`);
  }
  a.push("--no-color");
  return a;
}

/** The PATH the worker's jobs run with in the guest. */
export const GUEST_PATH =
  "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * The launchd job that runs a macOS guest's worker: the agent user's
 * LaunchAgent, or for a project user a LaunchDaemon run as that user, which
 * starts at boot with no one logged in.
 */
export function guestPlist(
  u: GuestUser,
  w: WorkerSpec,
  id = "",
  daemon = false,
): string {
  const p = workerPaths(u.home, id, daemon);
  return renderPlist({
    label: p.label,
    program: p.bin,
    args: connectArgs(p, w),
    env: daemon
      ? { HOME: u.home, LOGNAME: u.user, PATH: GUEST_PATH, USER: u.user }
      : { HOME: u.home, PATH: GUEST_PATH },
    log: p.log,
    runAtLoad: true,
    ...(daemon ? { userName: u.user } : {}),
  });
}

/**
 * The LaunchAgent that runs a project's worker on the Mac itself, as the
 * Mac worker's own user, with swamp at `bin`.
 */
export function hostPlist(
  u: GuestUser,
  w: WorkerSpec,
  t: WorkerTarget,
  bin: string,
): string {
  const p = targetPaths(t);
  return renderPlist({
    label: p.label,
    program: bin,
    args: connectArgs(p, w),
    env: {
      HOME: u.home,
      LOGNAME: u.user,
      PATH: w.path ?? GUEST_PATH,
      USER: u.user,
    },
    log: p.log,
    runAtLoad: true,
  });
}

/** What the Mac holds at a host worker's directory. */
export type HostDir = "absent" | "ours" | "unmarked";

/**
 * Whether a host worker's directory is there, and whether this extension
 * made it. Only an unmarked directory is refused: a plist or a job under
 * this extension's own label is this extension's, whatever is left of it.
 */
export async function probeHostDir(sh: Sh, dir: string): Promise<HostDir> {
  const r = await sh(
    `# tart: host worker probe
if [ -f "$1/$2" ]; then echo ours; elif [ -e "$1" ] || [ -L "$1" ]; then echo unmarked; else echo absent; fi`,
    [dir, HOST_MARKER],
  );
  const v = r.stdout.trim();
  if (r.code !== 0 || !["absent", "ours", "unmarked"].includes(v)) {
    throw fail(`looking at ${dir}`, r, sh.where);
  }
  return v as HostDir;
}

/**
 * Remove plists, exiting 3 at the first one `rm` cannot remove; prints 0
 * when any was there, else 1.
 */
export const REMOVE_PLISTS_SCRIPT =
  'gone=1; for f in "$@"; do [ -e "$f" ] && gone=0; rm -f "$f" || exit 3; done; echo $gone';

/**
 * Remove a host worker's plists from other domains' places; whether any was
 * there. Throws when one cannot be removed, so no second copy is left for a
 * login to load.
 */
export async function removeStalePlists(
  sh: Sh,
  paths: string[],
): Promise<boolean> {
  if (paths.length === 0) return false;
  const r = await sh(REMOVE_PLISTS_SCRIPT, paths);
  if (r.code !== 0) throw fail(`removing ${paths.join(", ")}`, r, sh.where);
  return r.stdout.trim() === "0";
}

/**
 * Exit 3 when `$1` is not an executable file; exit 4 when its `--version`
 * fails; else print what `--version` printed. Only its standard output is
 * read for the release.
 */
export const PROBE_SWAMP_SCRIPT =
  '[ -f "$1" ] && [ -x "$1" ] || exit 3; "$1" --version || exit 4';

/** What `probeSwamp` found at a swamp's path. */
export type SwampProbe =
  | "missing"
  | { version: string | null; failed: string | null };

/**
 * Whether a swamp is at `bin`, and its release. A swamp whose `--version`
 * fails is there, of unknown release: `failed` holds what it printed.
 */
export async function probeSwamp(sh: Sh, bin: string): Promise<SwampProbe> {
  const r = await sh(PROBE_SWAMP_SCRIPT, [bin]);
  if (r.code === 3) return "missing";
  if (r.code === 4) {
    return {
      version: null,
      failed: (r.stdout.trim() || r.stderr.trim()).slice(-500) || "(no output)",
    };
  }
  if (r.code !== 0) throw fail(`looking at ${bin}`, r, sh.where);
  return { version: parseVersion(r.stdout), failed: null };
}

/** The text of a host worker's marker file. */
export const hostMark = (id: string) => `@ehazlett/tart host worker ${id}\n`;

/**
 * Make a host worker's directory (700) with its marker (600) in it, in one
 * step: both are made under a temporary name and renamed into place, so the
 * directory is never there without its mark. Earlier temporary directories
 * of this extension's (they hold the mark) are cleared first. Refuses a
 * directory that appears unmarked meanwhile. Whether it made one.
 */
export async function claimHostDir(
  sh: Sh,
  dir: string,
  id: string,
): Promise<boolean> {
  const r = await sh(
    `# tart: host worker claim
d="$1"; m="$2"
for o in "$d".tmp.* "$d".rm.*; do [ -f "$o/$m" ] && rm -rf "$o"; done
[ -f "$d/$m" ] && { echo same; exit 0; }
{ [ -e "$d" ] || [ -L "$d" ]; } && { echo unmarked; exit 4; }
umask 077
t="$d.tmp.$$"
mkdir -p "$(dirname "$d")" && mkdir "$t" && chmod 700 "$t" && cat > "$t/$m" && chmod 600 "$t/$m" || exit 3
{ [ -e "$d" ] || [ -L "$d" ]; } && { rm -rf "$t"; echo unmarked; exit 4; }
mv "$t" "$d" && echo changed`,
    [dir, HOST_MARKER],
    { stdin: hostMark(id) },
  );
  if (r.code === 4) {
    throw new Error(
      `${dir} appeared, not made by this extension; it is left alone`,
    );
  }
  if (r.code !== 0) throw fail(`making ${dir}`, r, sh.where);
  return r.stdout.trim() === "changed";
}

/**
 * Remove a host worker's directory, only when it holds the mark. It is
 * renamed away first and removed after, so a removal cut off part way
 * leaves the id's path either marked or gone. Whether it was there.
 */
export async function removeHostDir(sh: Sh, dir: string): Promise<boolean> {
  const r = await sh(
    `# tart: host worker remove
d="$1"; m="$2"
{ [ -e "$d" ] || [ -L "$d" ]; } || { echo absent; exit 0; }
[ -f "$d/$m" ] || { echo unmarked; exit 4; }
g="$d.rm.$$"
mv "$d" "$g" && rm -rf "$g" && echo removed`,
    [dir, HOST_MARKER],
  );
  if (r.code === 4) {
    throw new Error(`${dir} was not made by this extension; it is left alone`);
  }
  if (r.code !== 0) throw fail(`removing ${dir}`, r, sh.where);
  return r.stdout.trim() === "removed";
}

/**
 * systemd quotes an argument with double quotes, escaping \ and ", and
 * expands % specifiers and $ variables even inside quotes, so those double.
 */
export const sdQuote = (s: string) =>
  `"${
    s.replace(/[\\"]/g, (c) => `\\${c}`).replace(/%/g, "%%").replace(
      /\$/g,
      "$$$$",
    )
  }"`;

/** The arguments of an ExecStart= line that sdQuote wrote. */
export function sdUnquote(line: string): string[] {
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
    m[1].replace(/\\(.)/g, "$1").replace(/%%/g, "%").replace(/\$\$/g, "$")
  );
}

/** The systemd unit that runs a Linux guest's worker. */
export function guestUnit(u: GuestUser, w: WorkerSpec, id = ""): string {
  const p = workerPaths(u.home, id);
  return [
    "[Unit]",
    id === ""
      ? "Description=swamp worker in this Tart VM"
      : `Description=swamp worker ${id} in this Tart VM`,
    "Wants=network-online.target",
    "After=network-online.target",
    "",
    "[Service]",
    `User=${u.user}`,
    `Environment=${sdQuote(`HOME=${u.home}`)} ${sdQuote(`PATH=${GUEST_PATH}`)}`,
    `ExecStart=${[p.bin, ...connectArgs(p, w)].map(sdQuote).join(" ")}`,
    // A worker that exits cleanly was stopped or lost its token: leave it.
    "Restart=on-failure",
    "RestartSec=10",
    `StandardOutput=append:${p.log}`,
    `StandardError=append:${p.log}`,
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

/**
 * Runs a script with `/bin/sh -c`, optionally fed `stdin`: in a guest, or on
 * the Mac itself. `where` names the place in errors; unset, the guest.
 */
export type Sh =
  & ((
    script: string,
    args?: string[],
    opts?: { stdin?: string; timeoutMs?: number },
  ) => Promise<{ code: number; stdout: string; stderr: string }>)
  & {
    where?: string;
  };

/** The PATH host scripts run with: the worker running them may have none. */
export const HOST_SCRIPT_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * A shell on the Mac itself, as the worker's own user, with the same
 * contract as a guest shell: scripts get `args` as `$1`, `$2`, … and secrets
 * only on standard input.
 */
export function hostShell(host: TartHost): Sh {
  const sh: Sh = (script, args = [], opts = {}) =>
    host.run(
      "/bin/sh",
      ["-c", script, "sh", ...args],
      opts.timeoutMs ?? 60_000,
      { stdin: opts.stdin, env: { PATH: HOST_SCRIPT_PATH } },
    );
  sh.where = "on the Mac";
  return sh;
}

/**
 * The exit code of an `asUser` script whose user's home cannot be entered.
 * curl, whose codes `ensureSwamp` passes on, stops at 99.
 */
export const NO_HOME = 111;

/** `s` quoted for `/bin/sh`. */
const shQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * A guest shell over `tart exec`. Scripts get `args` as `$1`, `$2`, … With
 * `asUser`, they run as that user through the agent's password-less sudo,
 * standard input included, so a project user's files are only ever touched
 * as that user. Such a script starts in the user's own home: `tart exec`
 * starts in the agent's, which `lockAgentHome` closes to other users, and a
 * program that reads its working directory (the swamp installer) fails there.
 * The home is the one the guest's user lookup gave, not sudo's `HOME`. When
 * it cannot be entered, the script does not run and exits `NO_HOME`.
 */
export function guestShell(
  tart: Tart,
  vm: string,
  asUser?: { user: string; home: string },
): Sh {
  const pre = asUser === undefined
    ? []
    : ["sudo", "-n", "-u", asUser.user, "-H"];
  const cd = asUser === undefined
    ? ""
    : `cd ${shQuote(asUser.home)} || exit ${NO_HOME}\n`;
  return (script, args = [], opts = {}) =>
    tart.exec(
      vm,
      [...pre, "/bin/sh", "-c", cd + script, "sh", ...args],
      opts.timeoutMs ?? 60_000,
      opts.stdin,
    );
}

const fail = (
  what: string,
  r: { code: number; stdout: string; stderr: string },
  where = "in the guest",
) =>
  new Error(
    r.code === NO_HOME
      ? `${what} failed ${where}: the user's home cannot be entered: ${
        r.stderr.trim().slice(-1500)
      }`
      : `${what} exited ${r.code} ${where}: ${
        (r.stderr.trim() || r.stdout.trim()).slice(-1500)
      }`,
  );

/** The agent's user in the guest. */
export async function guestUser(sh: Sh): Promise<GuestUser> {
  const r = await sh('printf "%s\\n%s\\n%s\\n" "$HOME" "$(id -u)" "$(id -un)"');
  const [home, uid, user] = r.stdout.split("\n");
  if (
    r.code !== 0 || !home?.startsWith("/") || !/^\d+$/.test(uid ?? "") || !user
  ) {
    throw fail(
      sh.where ? "reading the user" : "reading the guest user",
      r,
      sh.where,
    );
  }
  return { home, uid: Number(uid), user };
}

/** What the guest knows of a user name. */
export type UserLookup =
  | {
    exists: true;
    uid: number;
    home: string;
    marked: boolean;
    /** A Linux user only a directory service (LDAP, sssd) knows: never used. */
    directory: boolean;
  }
  | {
    exists: false;
    /** A user record cut off part way: no uid or no home yet. */
    partial: boolean;
    marked: boolean;
    uid: number | null;
    /** A group of that name: none, one this extension made, or another. */
    group: "none" | "ours" | "other";
    /** A macOS user only a directory service (LDAP, AD) knows: never used. */
    directory: boolean;
    maxId: number;
  };

/**
 * Look a user up. Also the highest uid or gid in use (below 60000) and the
 * highest ever given out, so a new user never gets a uid an earlier one had.
 * A macOS user record without a uid or home (a create cut off part way) is
 * `partial`, so a marked one can be finished or removed.
 */
export async function lookupUser(
  sh: Sh,
  os: "darwin" | "linux",
  name: string,
): Promise<UserLookup> {
  const r = await sh(
    os === "darwin"
      ? `# tart: user lookup
u="$1"; m="$2"; f="$3"
max=$({ dscl . -list /Users UniqueID; dscl . -list /Groups PrimaryGroupID; echo "x $(cat "$f" 2>/dev/null || echo 0)"; } | awk '$2 ~ /^[0-9]+$/ && $2 < 60000 && $2 > m { m = $2 } END { print m + 0 }')
if dscl . -read "/Users/$u" >/dev/null 2>&1; then
  uid=$(dscl . -read "/Users/$u" UniqueID 2>/dev/null | awk 'END { print $NF }')
  home=$(dscl . -read "/Users/$u" NFSHomeDirectory 2>/dev/null | awk 'END { print $NF }')
  if dscl . -read "/Users/$u" Comment 2>/dev/null | grep -qF "$m"; then k=1; else k=0; fi
  case "$uid" in ''|*[!0-9]*) uid=- ;; esac
  case "$home" in /*) ;; *) home=- ;; esac
  if [ "$uid" != - ] && [ "$home" != - ]; then s=exists; else s=partial; fi
else s=absent; k=0; uid=-; home=-; fi
if dscl . -read "/Groups/$u" >/dev/null 2>&1; then
  if dscl . -read "/Groups/$u" Comment 2>/dev/null | grep -qF "$m"; then g=ours; else g=other; fi
else g=none; fi
if [ "$s" = absent ] && id -u "$u" >/dev/null 2>&1; then s=directory; fi
printf '%s %s %s %s %s %s 0\n' "$s" "$k" "$g" "$uid" "$max" "$home"`
      : `# tart: user lookup
u="$1"; m="$2"; f="$3"
max=$({ getent passwd | cut -d: -f3; getent group | cut -d: -f3; cat "$f" 2>/dev/null; } | awk '/^[0-9]+$/ && $1 < 60000 && $1 > m { m = $1 } END { print m + 0 }')
if e=$(getent passwd "$u"); then
  case "$(echo "$e" | cut -d: -f5)" in *"$m"*) k=1 ;; *) k=0 ;; esac
  s=exists; uid=$(echo "$e" | cut -d: -f3); home=$(echo "$e" | cut -d: -f6)
  # Known to getent but not in /etc/passwd (the whole name field): LDAP, sssd.
  if awk -F: -v u="$u" '$1 == u { f = 1 } END { exit !f }' /etc/passwd; then d=0; else d=1; fi
else s=absent; k=0; uid=-; home=-; d=0; fi
if getent group "$u" >/dev/null; then
  if grep -qxF "$u" "$4" 2>/dev/null; then g=ours; else g=other; fi
else g=none; fi
printf '%s %s %s %s %s %s %s\n' "$s" "$k" "$g" "$uid" "$max" "$home" "$d"`,
    [name, USER_MARK, UID_MARK_FILE[os], GROUPS_FILE],
  );
  const m =
    /^(exists|partial|absent|directory) ([01]) (none|ours|other) (\d+|-) (\d+) (\/\S*|-) ([01])\s*$/
      .exec(r.stdout);
  if (r.code !== 0 || !m) throw fail(`looking up guest user ${name}`, r);
  const [, state, k, group, uid, max, home, d] = m;
  if (state === "exists") {
    return {
      exists: true,
      uid: Number(uid),
      marked: k === "1",
      home,
      directory: d === "1",
    };
  }
  return {
    exists: false,
    partial: state === "partial",
    marked: k === "1",
    uid: uid === "-" ? null : Number(uid),
    group: group as "none" | "ours" | "other",
    directory: state === "directory",
    maxId: Number(max),
  };
}

/**
 * Close the agent's own home to every other user. Every local macOS account
 * is in group staff, which owns a home, so a project user's own group alone
 * would still let it read the agent's (750) home. Whether it was open.
 */
export async function lockAgentHome(sh: Sh): Promise<boolean> {
  const r = await sh(
    // Permission bits 5-10 of ls -ld, the same on macOS and Linux.
    'm=$(ls -ld "$HOME" | cut -c5-10) || exit 3; if [ "$m" != "------" ]; then chmod go-rwx "$HOME" && echo changed; else echo same; fi',
  );
  if (r.code !== 0) throw fail("closing the agent's home to other users", r);
  return r.stdout.trim() === "changed";
}

/** The home a user this extension creates gets. */
export const createdHome = (os: "darwin" | "linux", name: string) =>
  os === "darwin" ? `/Users/${name}` : `/home/${name}`;

/**
 * A project's guest user, created when missing: a standard account (not an
 * admin, no sudo, no password, hidden from the login window on macOS) with
 * its own group and a home only it can read. A user this extension created
 * is marked, and only a marked user is ever repaired or removed. An existing
 * user may run a worker unless it is a system account.
 */
export async function ensureUser(
  sh: Sh,
  os: "darwin" | "linux",
  name: string,
): Promise<{ user: GuestUser; created: boolean; marked: boolean }> {
  let look = await lookupUser(sh, os, name);
  let created = false;
  if (!look.exists) {
    if (look.directory) {
      throw new Error(
        `guest user ${name} is a directory service (LDAP, AD) account, not a local one; pick another user`,
      );
    }
    if (look.partial && !look.marked) {
      throw new Error(
        `guest user ${name} exists but is incomplete and was not created by this extension; pick another user`,
      );
    }
    if (!look.partial && look.group === "other") {
      throw new Error(
        `guest group ${name} exists but user ${name} does not; pick another user or remove the group`,
      );
    }
    // A marked user or group left part way is finished, keeping its uid.
    const id = look.uid ?? Math.max(look.maxId + 1, FIRST_UID[os]);
    const r = await sh(
      os === "darwin"
        // The first write carries the mark, so a user cut off part way is
        // still known as this extension's and is repaired or removed.
        ? `# tart: user create
u="$1"; id="$2"; m="$3"; f="$4"
sudo -n dscl . -create "/Users/$u" Comment "$m" || exit 3
sudo -n dscl . -create "/Groups/$u" Comment "$m" && sudo -n dscl . -create "/Groups/$u" PrimaryGroupID "$id" && sudo -n dscl . -create "/Groups/$u" Password '*' || exit 3
# UniqueID and NFSHomeDirectory go last: until both are there, lookup calls
# the user partial, and the next connect writes every attribute again.
for kv in "Password *" "IsHidden 1" "UserShell /bin/zsh" "RealName $u" "PrimaryGroupID $id" "UniqueID $id" "NFSHomeDirectory /Users/$u"; do
  sudo -n dscl . -create "/Users/$u" \${kv%% *} "\${kv#* }" || exit 3
done
echo "$id" | sudo -n tee "$f" >/dev/null`
        : `# tart: user create
u="$1"; id="$2"; m="$3"; f="$4"; l="$5"
# Names whose group is gone leave the list first.
${REWRITE_GROUPS}
# The group is listed as this extension's before it exists.
grep -qxF "$u" "$l" 2>/dev/null || echo "$u" | sudo -n tee -a "$l" >/dev/null || exit 3
if getent group "$u" >/dev/null; then g="-g $u"; else g=-U; fi
if ! sudo -n useradd -M $g -u "$id" -c "$m" -d "/home/$u" -s /bin/bash "$u"; then
  # The name stays listed only if its group is still there.
  ${REWRITE_GROUPS}
  exit 3
fi
echo "$id" | sudo -n tee "$f" >/dev/null`,
      [name, String(id), USER_MARK, UID_MARK_FILE[os], GROUPS_FILE],
    );
    if (r.code !== 0) throw fail(`creating guest user ${name}`, r);
    created = true;
    look = await lookupUser(sh, os, name);
    if (!look.exists) throw new Error(`guest user ${name} was not created`);
  }
  if (look.directory) {
    throw new Error(
      `guest user ${name} is a directory service (LDAP, sssd) account, not a local one; pick another user`,
    );
  }
  if (look.uid < MIN_UID[os]) {
    throw new Error(
      `guest user ${name} has uid ${look.uid}, a system account; pick another user`,
    );
  }
  if (look.marked) {
    const home = createdHome(os, name);
    if (look.home !== home) {
      throw new Error(
        `guest user ${name} is marked as this extension's but its home is ${look.home}, not ${home}`,
      );
    }
    const r = await sh(
      os === "darwin"
        ? `# tart: user home
u="$1"; h="$2"
[ -d "$h" ] || sudo -n createhomedir -c -u "$u" >/dev/null 2>&1
[ -d "$h" ] || sudo -n mkdir -p "$h" || exit 3
sudo -n chown "$u:$u" "$h" && sudo -n chmod 700 "$h"`
        : `# tart: user home
u="$1"; h="$2"
sudo -n mkdir -p "$h" && sudo -n chown "$u:$u" "$h" && sudo -n chmod 700 "$h"`,
      [name, home],
    );
    if (r.code !== 0) throw fail(`making guest user ${name}'s home`, r);
  }
  return {
    user: { home: look.home, uid: look.uid, user: name },
    created,
    marked: look.marked,
  };
}

/**
 * Remove a user this extension created, its group and its home, after
 * killing its processes. Refuses an unmarked user or one whose home is not
 * where a created user's goes. Returns what was removed: the user (with its
 * group and home), only a group of this extension's left behind, or nothing.
 */
export async function removeGuestUser(
  sh: Sh,
  os: "darwin" | "linux",
  name: string,
): Promise<"user" | "group" | null> {
  const look = await lookupUser(sh, os, name);
  refuseRemoval(os, name, look);
  if (!look.exists && !look.partial) {
    // A removal cut off after the user went leaves this extension's group.
    if (look.group !== "ours") return null;
    const g = await sh(
      os === "darwin"
        ? 'sudo -n dscl . -delete "/Groups/$1"'
        : `# tart: group remove
u="$1"; l="$2"
sudo -n groupdel "$u" || exit 3
${REWRITE_GROUPS}`,
      os === "darwin" ? [name] : [name, GROUPS_FILE],
    );
    if (g.code !== 0) throw fail(`removing guest group ${name}`, g);
    return "group";
  }
  const r = await sh(
    os === "darwin"
      ? `# tart: user remove
u="$1"; uid="$2"; m="$3"; h="$4"
if [ -n "$uid" ]; then sudo -n pkill -KILL -u "$uid" 2>/dev/null; sleep 1; fi
sudo -n dscl . -delete "/Users/$u" || exit 3
if dscl . -read "/Groups/$u" Comment 2>/dev/null | grep -qF "$m"; then sudo -n dscl . -delete "/Groups/$u"; fi
sudo -n rm -rf "$h"`
      : `# tart: user remove
u="$1"; uid="$2"; m="$3"; h="$4"; l="$5"
if [ -n "$uid" ]; then sudo -n pkill -KILL -u "$uid" 2>/dev/null; sleep 1; fi
sudo -n userdel "$u" || exit 3
sudo -n rm -rf "$h"
# userdel usually takes the user's group itself; only a listed one is removed.
if getent group "$u" >/dev/null && grep -qxF "$u" "$l" 2>/dev/null; then
  sudo -n groupdel "$u" || exit 4
fi
${REWRITE_GROUPS}`,
    [
      name,
      look.uid === null ? "" : String(look.uid),
      USER_MARK,
      createdHome(
        os,
        name,
      ),
      GROUPS_FILE,
    ],
  );
  if (r.code !== 0) throw fail(`removing guest user ${name}`, r);
  return "user";
}

/**
 * Throw unless `look` is a user removeGuestUser may delete: one this extension
 * created (marked), with the home it gives, and not a system account. A user
 * that is not there passes. Run before anything is changed.
 */
export function refuseRemoval(
  os: "darwin" | "linux",
  name: string,
  look: UserLookup,
): void {
  if (look.directory) {
    throw new Error(
      `guest user ${name} is a directory service account; it is left alone`,
    );
  }
  if (!look.exists && !look.partial) return;
  if (!look.marked) {
    throw new Error(
      `guest user ${name} was not created by this extension; it is left alone`,
    );
  }
  const home = createdHome(os, name);
  if (look.exists && look.home !== home) {
    throw new Error(
      `guest user ${name} has home ${look.home}; only a user with home ${home} is removed`,
    );
  }
  if (look.uid !== null && look.uid < MIN_UID[os]) {
    throw new Error(
      `guest user ${name} has uid ${look.uid}, a system account's; it is left alone`,
    );
  }
}

/**
 * swamp in the guest at `bin`, installed when missing or not `version`
 * (`stable` takes whatever is there). Returns its version.
 */
export async function ensureSwamp(
  sh: Sh,
  bin: string,
  version: string,
  timeoutMs: number,
): Promise<{ version: string; installed: boolean }> {
  const have = await sh('[ -x "$1" ] && "$1" --version', [bin]);
  const current = have.code === 0 ? parseVersion(have.stdout) : null;
  if (current !== null && (version === "stable" || current === version)) {
    return { version: current, installed: false };
  }
  const dir = bin.slice(0, bin.lastIndexOf("/"));
  const r = await sh(
    // Downloaded first: piped, a failed download would hand sh nothing to
    // run, and it would succeed.
    'mkdir -p "$1" && i=$(mktemp) && { curl -fsSL "$3" -o "$i" && sh "$i" -d "$1" -V "$2"; c=$?; rm -f "$i"; exit $c; }',
    [dir, version, INSTALLER],
    { timeoutMs },
  );
  if (r.code !== 0) throw fail(`installing swamp ${version}`, r);
  const now = await sh('"$1" --version', [bin]);
  const v = now.code === 0 ? parseVersion(now.stdout) : null;
  if (v === null) throw fail("swamp --version after installing it", now);
  return { version: v, installed: true };
}

/** The version in `swamp --version` output. */
export function parseVersion(out: string): string | null {
  return /(\d{8}\.\d{6}\.\d+-sha\.[0-9a-f]+)/.exec(out)?.[1] ?? null;
}

/** Write `text` to `path` readable by the shell's user only; whether it changed. */
export async function writePrivate(
  sh: Sh,
  path: string,
  text: string,
): Promise<boolean> {
  // The text arrives on standard input and is compared there, never in an
  // argument; cmp exits 0 when the file already holds it.
  const r = await sh(
    'umask 077; mkdir -p "$(dirname "$1")"; t="$1.tmp.$$"; cat > "$t" || exit 3; if cmp -s "$t" "$1"; then rm -f "$t"; echo same; else chmod 600 "$t" && mv -f "$t" "$1" && echo changed; fi',
    [path],
    { stdin: text },
  );
  if (r.code !== 0) throw fail(`writing ${path}`, r, sh.where);
  return r.stdout.trim() === "changed";
}

/**
 * Write a root-owned file (a systemd unit, a LaunchDaemon) with sudo; whether
 * it changed. macOS has no group root: its gid 0 is wheel.
 */
export async function writeRoot(
  sh: Sh,
  path: string,
  text: string,
  group: "root" | "wheel" = "root",
): Promise<boolean> {
  const r = await sh(
    't=$(mktemp) || exit 3; cat > "$t" || exit 3; if sudo -n cmp -s "$t" "$1"; then rm -f "$t"; echo same; else sudo -n install -m 0644 -o root -g "$2" "$t" "$1" && rm -f "$t" && echo changed; fi',
    [path, group],
    { stdin: text },
  );
  if (r.code !== 0) {
    throw fail(`writing ${path} with sudo (needs password-less sudo)`, r);
  }
  return r.stdout.trim() === "changed";
}

/** A worker's plist or unit, written root-owned or as the agent; whether it changed. */
export function writeService(
  sh: Sh,
  os: "darwin" | "linux",
  t: WorkerTarget,
  w: WorkerSpec,
): Promise<boolean> {
  const p = targetPaths(t);
  if (os === "linux") return writeRoot(sh, p.unit, guestUnit(t.user, w, t.id));
  const plist = guestPlist(t.user, w, t.id, t.daemon);
  return t.daemon
    ? writeRoot(sh, p.plist, plist, "wheel")
    : writePrivate(sh, p.plist, plist);
}

/** The other of a user's two launchd domains. */
const otherDomain = (d: Domain) =>
  d.startsWith("gui/") ? `user/${d.slice(4)}` : `gui/${d.slice(5)}`;

/** The agent's launchd domain script fragment: its GUI session, else its background one. */
const AGENT_DOMAIN =
  'd="gui/$2"; launchctl print "$d" >/dev/null 2>&1 || d="user/$2";';

/** Whether a worker's service is loaded (launchd) or active (systemd). */
export async function serviceRunning(
  sh: Sh,
  os: "darwin" | "linux",
  t: WorkerTarget,
): Promise<boolean> {
  const p = targetPaths(t);
  if (t.domain !== undefined) {
    // Running means loaded where it belongs, and not also in the other
    // domain, where a second copy would share its token and cache.
    const r = await sh(
      'launchctl print "$2/$1" >/dev/null 2>&1 || exit 1; if launchctl print "$3/$1" >/dev/null 2>&1; then exit 2; fi',
      [p.label, t.domain, otherDomain(t.domain)],
    );
    return r.code === 0;
  }
  const r = os === "linux"
    ? await sh('systemctl is-active -q "$1"', [p.unitName])
    : t.daemon
    ? await sh('sudo -n launchctl print "system/$1" >/dev/null 2>&1', [
      p.label,
    ])
    : await sh(`${AGENT_DOMAIN} launchctl print "$d/$1" >/dev/null 2>&1`, [
      p.label,
      String(t.user.uid),
    ]);
  return r.code === 0;
}

/**
 * Start a worker's service, or restart it when its files changed. Its log is
 * emptied first, by the worker's own user (`ush`), so the user owns it.
 * Whether it started the service: false when it was running already and
 * nothing changed.
 */
export async function startService(
  sh: Sh,
  ush: Sh,
  os: "darwin" | "linux",
  t: WorkerTarget,
  restart: boolean,
): Promise<boolean> {
  const p = targetPaths(t);
  if (os === "linux") {
    const r = await sh(
      'sudo -n systemctl daemon-reload && sudo -n systemctl enable -q "$1"',
      [p.unitName],
    );
    if (r.code !== 0) throw fail("enabling the worker's service", r);
  }
  if (!restart && await serviceRunning(sh, os, t)) return false;
  const e = await ush('mkdir -p "$(dirname "$1")" && : > "$1"', [p.log]);
  if (e.code !== 0) throw fail("emptying the worker's log", e, ush.where);
  if (t.domain !== undefined) {
    // Out of both domains first, so a domain change never leaves a second
    // copy. launchd can refuse a bootstrap while the old job is still
    // going away, so it is tried a few times.
    const b = await sh(
      `for d in "gui/$2" "user/$2"; do launchctl bootout "$d/$1" 2>/dev/null; done
i=0; until launchctl bootstrap "$3" "$4"; do i=$((i + 1)); [ "$i" -ge 5 ] && exit 1; sleep 1; done`,
      [p.label, String(t.user.uid), t.domain, p.plist],
    );
    if (b.code !== 0) throw fail("starting the worker's service", b, sh.where);
    return true;
  }
  const r = os === "linux"
    ? await sh('sudo -n systemctl restart "$1"', [p.unitName])
    : t.daemon
    ? await sh(
      'sudo -n launchctl bootout "system/$1" 2>/dev/null; sudo -n launchctl bootstrap system "$2"',
      [p.label, p.plist],
    )
    : await sh(
      `${AGENT_DOMAIN} launchctl bootout "$d/$1" 2>/dev/null; launchctl bootstrap "$d" "$3"`,
      [p.label, String(t.user.uid), p.plist],
    );
  if (r.code !== 0) throw fail("starting the worker's service", r);
  return true;
}

/** Stop a worker's service, leaving it installed, so it stops retrying. */
export async function stopService(
  sh: Sh,
  os: "darwin" | "linux",
  t: WorkerTarget,
): Promise<void> {
  const p = targetPaths(t);
  if (os === "linux") {
    await sh('sudo -n systemctl stop "$1"', [p.unitName]);
  } else if (t.daemon) {
    await sh('sudo -n launchctl bootout "system/$1" 2>/dev/null; true', [
      p.label,
    ]);
  } else {
    await sh(
      'for d in "gui/$2" "user/$2"; do launchctl bootout "$d/$1" 2>/dev/null; done; true',
      [p.label, String(t.user.uid)],
    );
  }
}

/**
 * Stop a worker's service and remove it; whether it was there. Only this
 * worker's: another id's service and files are never touched.
 */
export async function removeService(
  sh: Sh,
  os: "darwin" | "linux",
  t: WorkerTarget,
): Promise<boolean> {
  const p = targetPaths(t);
  if (t.kind === "host") {
    // Every place its plist may be, whichever domain it ran in last.
    const h = await sh(
      'gone=1; for d in "gui/$2" "user/$2"; do launchctl bootout "$d/$1" 2>/dev/null && gone=0; done; shift 2; for f in "$@"; do [ -e "$f" ] && gone=0; rm -f "$f" || exit 3; done; echo $gone',
      [p.label, String(t.user.uid), ...p.plists],
    );
    if (h.code !== 0) {
      throw fail("removing the worker's service", h, sh.where);
    }
    return h.stdout.trim() === "0";
  }
  const r = os === "linux"
    ? await sh(
      'gone=1; [ -f "$2" ] && gone=0; sudo -n systemctl disable -q --now "$1" 2>/dev/null; sudo -n rm -f "$2" && sudo -n systemctl daemon-reload; echo $gone',
      [p.unitName, p.unit],
    )
    : t.daemon
    ? await sh(
      'gone=1; sudo -n launchctl bootout "system/$1" 2>/dev/null && gone=0; [ -f "$2" ] && gone=0; sudo -n rm -f "$2"; echo $gone',
      [p.label, p.plist],
    )
    : await sh(
      'gone=1; for d in "gui/$2" "user/$2"; do launchctl bootout "$d/$3" 2>/dev/null && gone=0; done; [ -f "$1" ] && gone=0; rm -f "$1"; echo $gone',
      [p.plist, String(t.user.uid), p.label],
    );
  if (r.code !== 0) throw fail("removing the worker's service", r);
  return r.stdout.trim() === "0";
}

/**
 * Remove a worker's tokens, as its own user (`ush`): the default worker's two
 * token files, or an id's whole directory. Whether any were there.
 */
export async function removeWorkerFiles(
  ush: Sh,
  t: WorkerTarget,
): Promise<boolean> {
  const p = targetPaths(t);
  const r = t.id === ""
    ? await ush(
      'gone=1; for f in "$1" "$2"; do [ -e "$f" ] && gone=0; rm -f "$f"; done; echo $gone',
      [p.token, p.serverToken],
    )
    : await ush('gone=1; [ -e "$1" ] && gone=0; rm -rf "$1"; echo $gone', [
      p.dir,
    ]);
  // A user whose home is gone or closed has no files of the worker's left
  // to remove: say so, as for files that are not there.
  if (r.code === NO_HOME) return false;
  if (r.code !== 0) throw fail("removing the worker's files", r);
  return r.stdout.trim() === "0";
}

/** One worker service found in the guest. */
export type ScannedWorker = {
  id: string;
  user: string;
  daemon: boolean;
  /** Under the label an earlier version gave it (macOS guests only). */
  legacy: boolean;
  service: { kind: "launchd" | "systemd"; name: string; path: string };
  url: string | null;
  labels: Record<string, string>;
};

const unxml = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

/** The url and labels in `swamp worker connect`'s arguments. */
export function parseConnect(
  args: string[],
): { url: string | null; labels: Record<string, string> } {
  const at = args.indexOf("connect");
  const url = at >= 0 && args[at + 1] !== undefined ? args[at + 1] : null;
  const labels: Record<string, string> = {};
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] !== "--label") continue;
    const kv = args[i + 1];
    const eq = kv.indexOf("=");
    if (eq > 0) labels[kv.slice(0, eq)] = kv.slice(eq + 1);
  }
  return { url: WorkerUrl.safeParse(url).success ? url : null, labels };
}

/** The id in a worker's launchd label or unit name; null for anything else. */
export function idOf(name: string): string | null {
  const m =
    /^(?:dev|com)\.ehazlett\.tart\.guest-worker(?:\.(.+))?$/.exec(name) ??
      /^swamp-worker(?:-(.+))?\.service$/.exec(name);
  if (!m) return null;
  const id = m[1] ?? "";
  return id !== "" && !WorkerId.safeParse(id).success ? null : id;
}

/**
 * Every worker service in the guest, read from the plists and units
 * themselves (no secrets are in them). One whose id or user is not one this
 * extension would write is skipped and named in `skipped`, never acted on.
 */
export async function scanWorkers(
  sh: Sh,
  os: "darwin" | "linux",
  agent: GuestUser,
): Promise<{ workers: ScannedWorker[]; skipped: string[] }> {
  const r = await sh(
    os === "darwin"
      ? `# tart: worker scan
for f in "$1"/Library/LaunchAgents/dev.ehazlett.tart.guest-worker*.plist /Library/LaunchDaemons/dev.ehazlett.tart.guest-worker*.plist "$1"/Library/LaunchAgents/com.ehazlett.tart.guest-worker*.plist /Library/LaunchDaemons/com.ehazlett.tart.guest-worker*.plist; do
  [ -f "$f" ] || continue; printf '\\n@@file %s\\n' "$f"; cat "$f"
done; true`
      : `# tart: worker scan
for f in /etc/systemd/system/swamp-worker*.service; do
  [ -f "$f" ] || continue; printf '\\n@@file %s\\n' "$f"; cat "$f"
done; true`,
    [agent.home],
  );
  if (r.code !== 0) throw fail("listing the guest's worker services", r);
  const workers: ScannedWorker[] = [];
  const skipped: string[] = [];
  for (const chunk of r.stdout.split("\n@@file ").slice(1)) {
    const nl = chunk.indexOf("\n");
    const path = chunk.slice(0, nl);
    const text = chunk.slice(nl + 1);
    const file = path.slice(path.lastIndexOf("/") + 1);
    const name = os === "darwin" ? file.replace(/\.plist$/, "") : file;
    const id = idOf(name);
    let user: string;
    let args: string[];
    const daemon = path.startsWith("/Library/LaunchDaemons/");
    if (os === "darwin") {
      const arr =
        /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(
          text,
        )?.[1] ?? "";
      args = [...arr.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) =>
        unxml(m[1])
      );
      const un = /<key>UserName<\/key>\s*<string>([^<]*)<\/string>/.exec(
        text,
      )?.[1];
      user = daemon ? unxml(un ?? "") : agent.user;
    } else {
      args = sdUnquote(/^ExecStart=(.*)$/m.exec(text)?.[1] ?? "");
      user = /^User=(.*)$/m.exec(text)?.[1]?.trim() ?? "";
    }
    const userOk = user === agent.user ||
      GuestUserName.safeParse(user).success;
    // This extension writes a LaunchDaemon only for an id and a project user.
    if (
      id === null || !userOk || (daemon && (user === agent.user || id === ""))
    ) {
      skipped.push(path);
      continue;
    }
    workers.push({
      id,
      user,
      daemon,
      legacy: os === "darwin" && name.startsWith(`${LEGACY_GUEST_LABEL}`),
      service: os === "darwin"
        ? { kind: "launchd", name, path }
        : { kind: "systemd", name, path },
      ...parseConnect(args),
    });
  }
  // An id's old-label service before its new one, so a record written for
  // each in turn ends with the new one.
  workers.sort((a, b) =>
    a.id.localeCompare(b.id) || Number(b.legacy) - Number(a.legacy)
  );
  return { workers, skipped };
}

/**
 * What the worker's log says since it last started: the name it enrolled as,
 * or the reason it stopped (a refused, revoked, expired, or used-up token).
 */
export function enrollment(
  log: string,
): { name: string | null; stopped: string | null } {
  let name: string | null = null;
  let stopped: string | null = null;
  for (const line of log.split("\n")) {
    const n = /Enrolled as "?([A-Za-z0-9_.-]+)"?/.exec(line);
    if (n) [name, stopped] = [n[1], null];
    const st = /Worker stopped: (.+)$/.exec(line);
    if (st) [name, stopped] = [null, st[1].trim()];
  }
  return { name, stopped };
}

/** The end of a worker's log, read as its own user (`ush`). */
export async function readLog(ush: Sh, log: string): Promise<string> {
  return (await ush('tail -c 4000 "$1" 2>/dev/null', [log])).stdout;
}

/**
 * Wait for the worker's log to say it enrolled. Throws, naming why, as soon
 * as it says the worker stopped, or with the log's end if neither comes in
 * time.
 */
export async function waitForEnrollment(
  host: TartHost,
  ush: Sh,
  log: string,
  timeoutMs: number,
): Promise<string> {
  const who = ush.where === undefined
    ? "the guest's swamp worker"
    : `the swamp worker ${ush.where}`;
  const deadline = host.now().getTime() + timeoutMs;
  let text = "";
  for (;;) {
    text = await readLog(ush, log);
    const e = enrollment(text);
    if (e.name !== null) return e.name;
    if (e.stopped !== null) {
      throw new Error(`${who} stopped: ${e.stopped}`);
    }
    if (host.now().getTime() >= deadline) break;
    await host.sleep(2000);
  }
  throw new Error(
    `${who} did not enroll within ${timeoutMs}ms; its log ends:\n${
      text.trim().slice(-1500) || "(empty)"
    }`,
  );
}
