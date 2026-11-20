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
import { renderPlist } from "./launchd.ts";
import type { Tart } from "./tart.ts";

/** The swamp installer, which picks the guest's platform itself. */
export const INSTALLER = "https://swamp-club.com/install.sh";

/** The guest worker's launchd label and systemd unit name. */
export const GUEST_LABEL = "com.ehazlett.tart.guest-worker";
export const GUEST_UNIT = "swamp-worker.service";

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

/** The guest user the agent runs as, and where its worker lives. */
export type GuestUser = {
  home: string;
  uid: number;
  user: string;
};

/** Where the guest worker keeps its files. */
export function workerPaths(home: string) {
  const dir = `${home}/.swamp-worker`;
  return {
    dir,
    bin: `${home}/.local/bin/swamp`,
    token: `${dir}/token`,
    serverToken: `${dir}/server-token`,
    cache: `${dir}/cache`,
    log: `${dir}/worker.log`,
    plist: `${home}/Library/LaunchAgents/${GUEST_LABEL}.plist`,
    unit: `/etc/systemd/system/${GUEST_UNIT}`,
  };
}

/** What the guest worker connects with; no secrets. */
export type WorkerSpec = {
  url: string;
  labels: Record<string, string>;
  serverToken: boolean;
};

/** `swamp worker connect`'s arguments, after the program. */
export function connectArgs(p: ReturnType<typeof workerPaths>, w: WorkerSpec) {
  const a = ["worker", "connect", w.url, "--token-file", p.token];
  if (w.serverToken) a.push("--server-token-file", p.serverToken);
  a.push("--cache-dir", p.cache);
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

/** The LaunchAgent that runs a macOS guest's worker. */
export function guestPlist(u: GuestUser, w: WorkerSpec): string {
  const p = workerPaths(u.home);
  return renderPlist({
    label: GUEST_LABEL,
    program: p.bin,
    args: connectArgs(p, w),
    env: { HOME: u.home, PATH: GUEST_PATH },
    log: p.log,
    runAtLoad: true,
  });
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

/** The systemd unit that runs a Linux guest's worker. */
export function guestUnit(u: GuestUser, w: WorkerSpec): string {
  const p = workerPaths(u.home);
  return [
    "[Unit]",
    "Description=swamp worker in this Tart VM",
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

/** Runs a script in the guest with `/bin/sh -c`, optionally fed `stdin`. */
type Sh = (
  script: string,
  args?: string[],
  opts?: { stdin?: string; timeoutMs?: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** A guest shell over `tart exec`. Scripts get `args` as `$1`, `$2`, … */
export function guestShell(tart: Tart, vm: string): Sh {
  return (script, args = [], opts = {}) =>
    tart.exec(
      vm,
      ["/bin/sh", "-c", script, "sh", ...args],
      opts.timeoutMs ?? 60_000,
      opts.stdin,
    );
}

const fail = (
  what: string,
  r: { code: number; stdout: string; stderr: string },
) =>
  new Error(
    `${what} exited ${r.code} in the guest: ${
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
    throw fail("reading the guest user", r);
  }
  return { home, uid: Number(uid), user };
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

/** Write `text` to `path` readable by the guest user only; whether it changed. */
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
  if (r.code !== 0) throw fail(`writing ${path}`, r);
  return r.stdout.trim() === "changed";
}

/** Write a root-owned file (the systemd unit) with sudo; whether it changed. */
export async function writeRoot(
  sh: Sh,
  path: string,
  text: string,
): Promise<boolean> {
  const r = await sh(
    't=$(mktemp) || exit 3; cat > "$t" || exit 3; if sudo -n cmp -s "$t" "$1"; then rm -f "$t"; echo same; else sudo -n install -m 0644 -o root -g root "$t" "$1" && rm -f "$t" && echo changed; fi',
    [path],
    { stdin: text },
  );
  if (r.code !== 0) {
    throw fail(`writing ${path} with sudo (needs password-less sudo)`, r);
  }
  return r.stdout.trim() === "changed";
}

/** The guest worker's service: whether it runs, and what it says last. */
export type ServiceState = { running: boolean; detail: string };

/** (Re)start the worker's service; `restart` when its files changed. */
export async function startService(
  sh: Sh,
  os: "darwin" | "linux",
  u: GuestUser,
  restart: boolean,
): Promise<void> {
  const p = workerPaths(u.home);
  const r = os === "darwin"
    ? await sh(
      // The GUI session if the user is logged in, as Cirrus Labs images are;
      // else the background domain.
      'd="gui/$2"; launchctl print "$d" >/dev/null 2>&1 || d="user/$2"; if [ "$3" = 1 ] || ! launchctl print "$d/$4" >/dev/null 2>&1; then launchctl bootout "$d/$4" 2>/dev/null; : > "$5"; launchctl bootstrap "$d" "$1"; fi',
      [p.plist, String(u.uid), restart ? "1" : "0", GUEST_LABEL, p.log],
    )
    : await sh(
      'sudo -n systemctl daemon-reload && sudo -n systemctl enable -q "$1" && if [ "$2" = 1 ] || ! systemctl is-active -q "$1"; then : > "$3"; sudo -n systemctl restart "$1"; fi',
      [GUEST_UNIT, restart ? "1" : "0", p.log],
    );
  if (r.code !== 0) throw fail("starting the worker's service", r);
}

/** Stop the worker's service and remove it and its tokens; whether it was there. */
export async function removeService(
  sh: Sh,
  os: "darwin" | "linux",
  u: GuestUser,
): Promise<boolean> {
  const p = workerPaths(u.home);
  const r = os === "darwin"
    ? await sh(
      'gone=1; for d in "gui/$2" "user/$2"; do launchctl bootout "$d/$3" 2>/dev/null && gone=0; done; [ -f "$1" ] && gone=0; rm -f "$1" "$4" "$5"; echo $gone',
      [p.plist, String(u.uid), GUEST_LABEL, p.token, p.serverToken],
    )
    : await sh(
      'gone=1; [ -f "$2" ] && gone=0; sudo -n systemctl disable -q --now "$1" 2>/dev/null; sudo -n rm -f "$2" && sudo -n systemctl daemon-reload; rm -f "$3" "$4"; echo $gone',
      [GUEST_UNIT, p.unit, p.token, p.serverToken],
    );
  if (r.code !== 0) throw fail("removing the worker's service", r);
  return r.stdout.trim() === "0";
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

/**
 * Wait for the worker's log to say it enrolled. Throws, naming why, as soon
 * as it says the worker stopped, or with the log's end if neither comes in
 * time.
 */
export async function waitForEnrollment(
  host: TartHost,
  sh: Sh,
  log: string,
  timeoutMs: number,
): Promise<string> {
  const deadline = host.now().getTime() + timeoutMs;
  let text = "";
  for (;;) {
    const r = await sh('tail -c 4000 "$1" 2>/dev/null', [log]);
    text = r.stdout;
    const e = enrollment(text);
    if (e.name !== null) return e.name;
    if (e.stopped !== null) {
      throw new Error(`the guest's swamp worker stopped: ${e.stopped}`);
    }
    if (host.now().getTime() >= deadline) break;
    await host.sleep(2000);
  }
  throw new Error(
    `the guest's swamp worker did not enroll within ${timeoutMs}ms; its log ends:\n${
      text.trim().slice(-1500) || "(empty)"
    }`,
  );
}

/** Stop the worker's service, leaving it installed, so it stops retrying. */
export async function stopService(
  sh: Sh,
  os: "darwin" | "linux",
  u: GuestUser,
): Promise<void> {
  if (os === "darwin") {
    await sh(
      'for d in "gui/$1" "user/$1"; do launchctl bootout "$d/$2" 2>/dev/null; done; true',
      [String(u.uid), GUEST_LABEL],
    );
  } else {
    await sh('sudo -n systemctl stop "$1"', [GUEST_UNIT]);
  }
}
