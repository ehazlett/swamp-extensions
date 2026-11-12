import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import type { CommandResult, RunOptions } from "../../_lib/command.ts";
import type { Runner } from "../../_lib/privilege.ts";
import {
  aptLockWait,
  aptUpdateFailure,
  detectManager,
  type ManagerContext,
  newestInstalled,
  parseAptSimulate,
  parseAptUpgradable,
  parseBrewList,
  parseBrewOutdated,
  parseDnfCheckUpdate,
  parseDpkgQuery,
  parseRpmQuery,
} from "./managers.ts";

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const exit = (code: number, stderr = "", stdout = ""): CommandResult => ({
  code,
  stdout,
  stderr,
});

// Captured from Debian 13 (apt 3.0), Fedora 41 (dnf5 5.2), Rocky 9 (dnf 4.14),
// and Homebrew 4 on macOS 26.
const APT_LIST = `Listing...
apt/stable-security 3.0.4 arm64 [upgradable from: 3.0.3]
libbrotli1/stable-security 1.1.0-2+deb13u1 arm64 [upgradable from: 1.1.0-2+b7]
libc6/stable 2.41-12 i386 [upgradable from: 2.41-11]
base-files/stable 13.8 arm64 [upgradable from: 13.7]
`;
const APT_SIMULATE = `Reading package lists...
Building dependency tree...
The following packages have been kept back:
  base-files
The following packages will be upgraded:
  apt libbrotli1 libc6:i386
Inst apt [3.0.3] (3.0.4 Debian-Security:13/stable-security [arm64])
Inst libbrotli1 [1.1.0-2+b7] (1.1.0-2+deb13u1 Debian-Security:13/stable-security [arm64])
Inst libc6:i386 [2.41-11] (2.41-12 Debian:13.2/stable [i386])
Conf apt (3.0.4 Debian-Security:13/stable-security [arm64])
`;
const DPKG = [
  "ii \tadduser\t3.152\tall",
  "hi \tbase-files\t13.7\tarm64",
  "iU \thalf-unpacked\t1.0\tarm64",
  "iiR\treinst\t2.0\tarm64",
  "rc \told-pkg\t1.0\tarm64",
  "un \tnever\t\t",
  "ii \tlibc6\t2.41-11\ti386",
  "",
].join("\n");
const DNF5 =
  "xz.aarch64      1:5.8.1-4.fc41 updates\nxz-libs.aarch64 1:5.8.1-4.fc41 updates\n";
const DNF4 = `
alternatives.aarch64                   1.24-2.el9                         baseos
python3.11.x86_64                      3.11.9-7.el9                       appstream
Security: kernel-core-5.14.0-503.el9.x86_64 is an installed security update

Obsoleting Packages
grub2-tools.x86_64                     1:2.06-80.el9                      baseos
`;
const RPM =
  "xz\t1\t5.8.1-2.fc41\taarch64\nbash\t0\t5.2.32-1.fc41\taarch64\ngpg-pubkey\t0\tabc-def\t(none)\nxz-libs\t1\t5.8.1-2.fc41\taarch64\n";
const BREW_OUTDATED = JSON.stringify({
  formulae: [
    {
      name: "b2-tools",
      installed_versions: ["5.0.0"],
      current_version: "5.0.2",
    },
    {
      name: "ada-url",
      installed_versions: ["4.0.0", "3.10.0"],
      current_version: "4.0.0_1",
    },
    {
      name: "openai/tools/softnet",
      installed_versions: ["1.0"],
      current_version: "1.1",
    },
    { name: "codex", installed_versions: ["0.1"], current_version: "0.2" },
  ],
  casks: [{
    name: "codex",
    installed_versions: ["0.167.0"],
    current_version: "0.167.2",
  }],
});

Deno.test("parseAptUpgradable", () => {
  assertEquals(parseAptUpgradable(APT_LIST).map((u) => [u.name, u.arch]), [
    ["apt", "arm64"],
    ["base-files", "arm64"],
    ["libbrotli1", "arm64"],
    ["libc6", "i386"],
  ]);
  assertEquals(parseAptUpgradable("Listing...\n"), []);
});

Deno.test("parseAptSimulate keeps what apt would install, not what it keeps back", () => {
  assertEquals(
    [...parseAptSimulate(APT_SIMULATE)].sort(),
    [":apt:arm64", ":libbrotli1:arm64", ":libc6:i386"],
  );
});

Deno.test("parseDpkgQuery counts held and in-between packages as installed", () => {
  assertEquals(parseDpkgQuery(DPKG).map((p) => p.name), [
    "adduser",
    "base-files",
    "half-unpacked",
    "libc6",
    "reinst",
  ]);
});

Deno.test("aptUpdateFailure catches a refresh apt-get calls a success", () => {
  // Debian 12 with no network: apt-get update exits 0 with these warnings.
  assertEquals(
    aptUpdateFailure(
      "Err:1 http://deb.debian.org/debian bookworm InRelease\n  Temporary failure resolving 'deb.debian.org'\nReading package lists...\nW: Failed to fetch http://deb.debian.org/debian/dists/bookworm/InRelease  Temporary failure resolving 'deb.debian.org'\nW: Some index files failed to download. They have been ignored, or old ones used instead.\n",
    )?.startsWith("W: Failed to fetch"),
    true,
  );
  assertEquals(
    aptUpdateFailure(
      "E: The repository 'http://x stable Release' does not have a Release file.\n",
    )
      ?.startsWith("E:"),
    true,
  );
  assertEquals(
    aptUpdateFailure(
      "Hit:1 http://deb.debian.org/debian trixie InRelease\nReading package lists...\n",
    ),
    null,
  );
  // A harmless warning is not a failure.
  assertEquals(
    aptUpdateFailure(
      "W: http://x/dists/stable/InRelease: Key is stored in legacy trusted.gpg keyring\n",
    ),
    null,
  );
});

Deno.test("parseDnfCheckUpdate handles dnf4 and dnf5, dotted names, and obsoletes", () => {
  assertEquals(parseDnfCheckUpdate(DNF5).map((u) => u.name), ["xz", "xz-libs"]);
  assertEquals(parseDnfCheckUpdate(DNF5)[0].availableVersion, "1:5.8.1-4.fc41");
  assertEquals(parseDnfCheckUpdate(DNF4), [
    {
      name: "alternatives",
      arch: "aarch64",
      currentVersion: null,
      availableVersion: "1.24-2.el9",
    },
    {
      name: "python3.11",
      arch: "x86_64",
      currentVersion: null,
      availableVersion: "3.11.9-7.el9",
    },
  ]);
});

Deno.test("parseRpmQuery formats epochs as dnf does and skips gpg-pubkey", () => {
  assertEquals(parseRpmQuery(RPM), [
    { name: "bash", version: "5.2.32-1.fc41", arch: "aarch64" },
    { name: "xz", version: "1:5.8.1-2.fc41", arch: "aarch64" },
    { name: "xz-libs", version: "1:5.8.1-2.fc41", arch: "aarch64" },
  ]);
});

Deno.test("newestInstalled picks the newest of several installed kernels", () => {
  const have = newestInstalled(parseRpmQuery(
    "kernel-core\t0\t5.14.0-503.el9\tx86_64\nkernel-core\t0\t5.14.0-70.el9\tx86_64\n",
  ));
  assertEquals([...have.values()], ["5.14.0-503.el9"]);
});

Deno.test("Homebrew parsers keep formulae and casks apart and use short names", () => {
  const u = parseBrewOutdated(BREW_OUTDATED);
  assertEquals(u.map((x) => [x.name, x.kind]), [
    ["ada-url", "formula"],
    ["b2-tools", "formula"],
    ["codex", "cask"],
    ["codex", "formula"],
    ["softnet", "formula"],
  ]);
  assertEquals(u[0].currentVersion, "4.0.0");
  assertEquals(parseBrewOutdated('{"formulae":[],"casks":[]}'), []);
  assertThrows(() => parseBrewOutdated("not json"));
  assertEquals(
    parseBrewList("abseil 20260817.0\nada-url 10.1 9.2\n\n", "formula"),
    [
      { name: "abseil", kind: "formula", version: "20260817.0" },
      { name: "ada-url", kind: "formula", version: "10.1" },
    ],
  );
});

const DIRS = [
  "/usr/local/sbin",
  "/usr/local/bin",
  "/usr/sbin",
  "/usr/bin",
  "/sbin",
  "/bin",
];
const ALL_BINS = ["apt-get", "apt", "dpkg-query", "dnf", "rpm"];

function ctx(
  table: Record<string, CommandResult | Error>,
  uid = 1001,
  calls: string[] = [],
  bins: string[] = ALL_BINS,
  opts: (RunOptions | undefined)[] = [],
): ManagerContext {
  const run: Runner = (cmd, args, _t, o) => {
    if (cmd === "stat") {
      const path = args.at(-1)!;
      return Promise.resolve(
        (path.startsWith("/usr/bin/") && bins.includes(path.slice(9))) ||
          DIRS.includes(path)
          ? ok("0 755\n")
          : exit(1, "No such file"),
      );
    }
    const key = [cmd, ...args].join(" ");
    calls.push(key);
    opts.push(o);
    const r = table[key];
    if (r === undefined) {
      return Promise.reject(new Deno.errors.NotFound(`no ${key}`));
    }
    return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
  };
  return {
    run,
    who: { uid, user: uid === 0 ? "root" : "swamp-worker" },
    readTimeoutMs: 1000,
    refreshTimeoutMs: 1000,
    upgradeTimeoutMs: 1000,
  };
}

const DPKG_CMD =
  "/usr/bin/dpkg-query -W -f ${db:Status-Abbrev}\t${Package}\t${Version}\t${Architecture}\n";
const RPM_CMD =
  "/usr/bin/rpm -qa --qf %{NAME}\t%{EPOCHNUM}\t%{VERSION}-%{RELEASE}\t%{ARCH}\n";
const APT_UPDATE = "/usr/bin/apt-get -q -o DPkg::Lock::Timeout=0 update";
const APT_UPGRADE =
  "/usr/bin/apt-get -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -o Dpkg::Use-Pty=0 -o DPkg::Lock::Timeout=0 upgrade --with-new-pkgs";
const APT_SIM =
  "/usr/bin/apt-get -s -o Debug::NoLocking=1 upgrade --with-new-pkgs";

Deno.test("detectManager prefers apt, then dnf, and refuses neither", async () => {
  assertEquals((await detectManager("linux", ctx({}))).kind, "apt");
  assertEquals(
    (await detectManager("linux", ctx({}, 1001, [], ["dnf", "rpm"]))).kind,
    "dnf",
  );
  await assertRejects(
    () => detectManager("linux", ctx({}, 1001, [], [])),
    Error,
    "no supported package manager found",
  );
  await assertRejects(
    () => detectManager("freebsd", ctx({})),
    Error,
    "unsupported operating system",
  );
});

Deno.test("Homebrew is found by path and never run as root", async () => {
  assertEquals(
    (await detectManager(
      "darwin",
      ctx({ "/usr/local/bin/brew --version": ok() }),
    )).kind,
    "brew",
  );
  await assertRejects(
    () =>
      detectManager(
        "darwin",
        ctx({ "/opt/homebrew/bin/brew --version": ok() }, 0),
      ),
    Error,
    "Homebrew refuses to run as root",
  );
  await assertRejects(
    () => detectManager("darwin", ctx({})),
    Error,
    "Homebrew is not installed",
  );
});

Deno.test("apt reads and plans unprivileged, and escalates refresh and upgrade", async () => {
  const calls: string[] = [];
  const m = await detectManager(
    "linux",
    ctx(
      {
        "/usr/bin/apt list --upgradable": ok(APT_LIST),
        [DPKG_CMD]: ok(DPKG),
        [APT_SIM]: ok(APT_SIMULATE),
        [`sudo -n -- ${APT_UPDATE}`]: ok(
          "Hit:1 http://deb.debian.org/debian trixie InRelease\n",
        ),
        [`sudo -n -l -- ${APT_UPGRADE}`]: ok(),
        [`sudo -n -- ${APT_UPGRADE}`]: ok(),
      },
      1001,
      calls,
    ),
  );
  const updates = await m.updates();
  assertEquals(updates.length, 4);
  assertEquals((await m.planned(updates)).map((u) => u.name), [
    "apt",
    "libbrotli1",
    "libc6",
  ]);
  assertEquals((await m.installed()).length, 5);
  await m.refresh();
  await m.upgrade();
  assertEquals(calls.filter((c) => c.startsWith("sudo -n --")).length, 2);
  assertEquals(
    calls.some((c) => c.startsWith("sudo") && /list|dpkg-query| -s /.test(c)),
    false,
  );
});

Deno.test("a refresh with failed downloads is a failed refresh", async () => {
  const m = await detectManager(
    "linux",
    ctx({
      [APT_UPDATE]: ok(
        "W: Failed to fetch http://deb.debian.org/debian/dists/bookworm/InRelease\nW: Some index files failed to download.\n",
      ),
    }, 0),
  );
  await assertRejects(
    () => m.refresh(),
    Error,
    "apt-get update did not complete",
  );
});

Deno.test("as root, apt-get gets a noninteractive environment and upgrades are never killed", async () => {
  const opts: (RunOptions | undefined)[] = [];
  const m = await detectManager(
    "linux",
    ctx({ [APT_UPDATE]: ok(), [APT_UPGRADE]: ok() }, 0, [], ALL_BINS, opts),
  );
  await m.refresh();
  await m.upgrade();
  assertEquals(opts[0]?.env?.DEBIAN_FRONTEND, "noninteractive");
  assertEquals(opts[1]?.env?.NEEDRESTART_MODE, "l");
  assertEquals([opts[1]?.onTimeout, opts[1]?.output], ["abandon", "discard"]);
});

Deno.test("a failed apt upgrade points at apt's own log", async () => {
  const m = await detectManager("linux", ctx({ [APT_UPGRADE]: exit(100) }, 0));
  await assertRejects(
    () => m.upgrade(),
    Error,
    "apt-get upgrade exited 100; its output is in /var/log/apt/term.log",
  );
});

Deno.test("aptLockWait stays inside the timeout", () => {
  assertEquals(aptLockWait(300_000), ["-o", "DPkg::Lock::Timeout=270"]);
  assertEquals(aptLockWait(3_600_000), ["-o", "DPkg::Lock::Timeout=300"]);
  assertEquals(aptLockWait(10_000), ["-o", "DPkg::Lock::Timeout=0"]);
});

Deno.test("dnf as an unprivileged worker reads its own cache, not root's", async () => {
  const calls: string[] = [];
  const m = await detectManager(
    "linux",
    ctx(
      {
        "/usr/bin/dnf -q makecache --refresh": ok(),
        "/usr/bin/dnf -q check-update": exit(100, "", DNF5),
        [RPM_CMD]: ok(RPM),
        "sudo -n -l -- /usr/bin/dnf -y -q --refresh upgrade": ok(),
        "sudo -n -- /usr/bin/dnf -y -q --refresh upgrade": ok(),
      },
      1001,
      calls,
      ["dnf", "rpm"],
    ),
  );
  await m.refresh();
  assertEquals((await m.updates()).map((u) => [u.name, u.currentVersion]), [
    ["xz", "1:5.8.1-2.fc41"],
    ["xz-libs", "1:5.8.1-2.fc41"],
  ]);
  await m.upgrade();
  assertEquals(calls.some((c) => c.includes(" -C ")), false);
  // Permission is checked first, since the upgrade's own output is discarded.
  assertEquals(calls.filter((c) => c.startsWith("sudo")), [
    "sudo -n -l -- /usr/bin/dnf -y -q --refresh upgrade",
    "sudo -n -- /usr/bin/dnf -y -q --refresh upgrade",
  ]);
});

Deno.test("dnf as root reads the cache it just refreshed", async () => {
  const calls: string[] = [];
  const m = await detectManager(
    "linux",
    ctx(
      {
        "/usr/bin/dnf -q -C check-update": ok(""),
        [RPM_CMD]: ok(RPM),
      },
      0,
      calls,
      ["dnf", "rpm"],
    ),
  );
  assertEquals(await m.updates(), []);
  assertEquals(calls[0], "/usr/bin/dnf -q -C check-update");
});

Deno.test("dnf check-update exit 1 is an error", async () => {
  const m = await detectManager(
    "linux",
    ctx(
      {
        "/usr/bin/dnf -q check-update": exit(
          1,
          "Error: Failed to download metadata for repo 'baseos'",
        ),
        [RPM_CMD]: ok(RPM),
      },
      1001,
      [],
      ["dnf", "rpm"],
    ),
  );
  await assertRejects(() => m.updates(), Error, "Failed to download metadata");
});

Deno.test("Homebrew lists casks despite an untrusted tap, and never uses sudo", async () => {
  const calls: string[] = [];
  const m = await detectManager(
    "darwin",
    ctx(
      {
        "/opt/homebrew/bin/brew --version": ok(),
        "/opt/homebrew/bin/brew list --formula --versions": ok(
          "abseil 20260817.0\n",
        ),
        "/opt/homebrew/bin/brew list --cask --versions": exit(
          1,
          "Error: Refusing to load cask nikitabobko/tap/aerospace from untrusted tap",
        ),
        "/opt/homebrew/bin/brew list --cask -1": ok("aerospace\ncodex\n"),
        "/bin/ls -1 /opt/homebrew/Caskroom/aerospace": ok("0.19.2\n"),
        "/bin/ls -1 /opt/homebrew/Caskroom/codex": ok("0.9.0\n0.10.0\n"),
        "/opt/homebrew/bin/brew outdated --json=v2": ok(BREW_OUTDATED),
        "/opt/homebrew/bin/brew update --quiet": ok(),
        "/opt/homebrew/bin/brew upgrade": ok(),
      },
      501,
      calls,
    ),
  );
  assertEquals(await m.installed(), [
    { name: "abseil", kind: "formula", version: "20260817.0" },
    { name: "aerospace", kind: "cask", version: "0.19.2" },
    { name: "codex", kind: "cask", version: "0.10.0" },
  ]);
  assertEquals((await m.updates()).length, 5);
  await m.refresh();
  await m.upgrade();
  assertEquals(calls.some((c) => c.startsWith("sudo")), false);
});
