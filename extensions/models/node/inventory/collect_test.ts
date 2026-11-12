import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import type { CommandResult } from "../../_lib/command.ts";
import {
  collectInventory,
  fullVersion,
  type Inventory,
  INVENTORY_SCHEMA,
  type InventoryHost,
  InventorySchema,
  liveHost,
  parseBtime,
  parseCpuinfoModel,
  parseCpuList,
  parseKernBoottime,
  parseLscpuModel,
  parseOsRelease,
  parseSwVers,
  reconcile,
} from "./collect.ts";

const OS_RELEASE_DEBIAN = `PRETTY_NAME="Debian GNU/Linux 13 (trixie)"
NAME="Debian GNU/Linux"
VERSION_ID="13"
VERSION="13 (trixie)"
VERSION_CODENAME=trixie
DEBIAN_VERSION_FULL=13.2
ID=debian
HOME_URL="https://www.debian.org/"
`;

const OS_RELEASE_UBUNTU = `PRETTY_NAME="Ubuntu 24.04.3 LTS"
NAME="Ubuntu"
VERSION_ID="24.04"
VERSION="24.04.3 LTS (Noble Numbat)"
ID=ubuntu
ID_LIKE=debian
`;

const PROC_STAT = `cpu  10 0 10 80 0 0 0 0 0 0
intr 12345
btime 1762851600
processes 4242
`;

const CPUINFO_X86 = `processor\t: 0
vendor_id\t: GenuineIntel
model name\t: Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz

processor\t: 1
model name\t: Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz
`;

const CPUINFO_ARM = `processor\t: 0
BogoMIPS\t: 48.00
CPU implementer\t: 0x61
CPU part\t: 0x000
`;

const SW_VERS = `ProductName:\t\tmacOS
ProductVersion:\t\t26.1
BuildVersion:\t\t25B78
`;

const NOW = new Date("2026-11-12T03:00:00Z");

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string, code = 1): CommandResult => ({
  code,
  stdout: "",
  stderr,
});

const LINUX_FILES = {
  "/etc/os-release": OS_RELEASE_DEBIAN,
  "/proc/stat": PROC_STAT,
  "/proc/cpuinfo": CPUINFO_X86,
  "/sys/devices/system/cpu/online": "0-3\n",
};

function linux(
  files: Record<string, string> = LINUX_FILES,
  commands: Record<string, CommandResult | Error> = {},
  overrides: Partial<InventoryHost> = {},
): InventoryHost {
  return {
    os: "linux",
    arch: "aarch64",
    hostname: () => "web-01",
    memoryTotal: () => 8 * 1024 ** 3,
    osRelease: () => "6.12.48+deb13-arm64",
    readTextFile: (path) =>
      path in files
        ? Promise.resolve(files[path])
        : Promise.reject(new Error(`cat ${path} exited 1: No such file`)),
    run: (cmd, args) => {
      const r = commands[[cmd, ...args].join(" ")];
      if (r === undefined) {
        return Promise.reject(new Deno.errors.NotFound(`${cmd} not found`));
      }
      return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
    },
    now: () => NOW,
    ...overrides,
  };
}

const DARWIN_COMMANDS: Record<string, CommandResult | Error> = {
  "/usr/sbin/scutil --get HostName": fail("HostName: not set"),
  "/usr/sbin/scutil --get LocalHostName": ok("studio\n"),
  "/usr/bin/sw_vers": ok(SW_VERS),
  "/usr/sbin/sysctl -n machdep.cpu.brand_string": ok("Apple M3 Max\n"),
  "/usr/sbin/sysctl -n hw.logicalcpu": ok("16\n"),
  "/usr/sbin/sysctl -n kern.boottime": ok(
    "{ sec = 1762851600, usec = 0 } Tue Nov 11 09:00:00 2026\n",
  ),
};

function darwin(
  commands: Record<string, CommandResult | Error> = {},
): InventoryHost {
  return linux({}, { ...DARWIN_COMMANDS, ...commands }, {
    os: "darwin",
    // gethostname follows DHCP when HostName is unset; it must not be used.
    hostname: () => "dhcp-10-0-0-7.example.net",
    osRelease: () => "25.1.0",
  });
}

const OPTS = { commandTimeoutMs: 1000 };

Deno.test("parseOsRelease handles quoting, escapes, and comments", () => {
  assertEquals(
    parseOsRelease(
      [
        "# comment",
        "",
        'NAME="Fedora Linux"',
        "ID=fedora",
        "VERSION_ID=41",
        "PRETTY_NAME='Fedora Linux 41 (Server Edition)'",
        'ESCAPED="a \\"quoted\\" \\$word"',
        'BROKEN="no closing quote',
        "lower=ignored",
      ].join("\n"),
    ),
    {
      NAME: "Fedora Linux",
      ID: "fedora",
      VERSION_ID: "41",
      PRETTY_NAME: "Fedora Linux 41 (Server Edition)",
      ESCAPED: 'a "quoted" $word',
    },
  );
});

Deno.test("fullVersion takes only values that extend VERSION_ID", () => {
  assertEquals(fullVersion(parseOsRelease(OS_RELEASE_DEBIAN)), "13.2");
  assertEquals(fullVersion(parseOsRelease(OS_RELEASE_UBUNTU)), "24.04.3");
  assertEquals(
    fullVersion({ VERSION_ID: "12", VERSION: "12 (bookworm)" }, "12.11\n"),
    "12.11",
  );
  assertEquals(
    fullVersion({ VERSION_ID: "9.4", VERSION: "9.4 (Plow)" }),
    "9.4",
  );
  assertEquals(fullVersion({ VERSION_ID: "41", VERSION: "41 (Server)" }), "41");
  // An unrelated number is not a point release of this version.
  assertEquals(fullVersion({ VERSION_ID: "12" }, "trixie/sid"), "12");
  assertEquals(fullVersion({ VERSION_ID: "3", VERSION: "31.1" }), "3");
  assertEquals(fullVersion({ ID: "arch" }), undefined);
});

Deno.test("parseSwVers reads product name and version", () => {
  assertEquals(parseSwVers(SW_VERS), {
    ProductName: "macOS",
    ProductVersion: "26.1",
    BuildVersion: "25B78",
  });
});

Deno.test("CPU parsers", () => {
  assertEquals(
    parseCpuinfoModel(CPUINFO_X86),
    "Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz",
  );
  assertEquals(parseCpuinfoModel(CPUINFO_ARM), null);
  assertEquals(
    parseLscpuModel("Architecture: aarch64\nModel name:   Cortex-A72\n"),
    "Cortex-A72",
  );
  assertEquals(parseLscpuModel("Model name: -\n"), null);
  assertEquals(parseLscpuModel("Architecture: aarch64\n"), null);
  assertEquals(parseCpuList("0-3\n"), 4);
  assertEquals(parseCpuList("0"), 1);
  assertEquals(parseCpuList("0-3,6,8-9"), 7);
  assertThrows(() => parseCpuList(""), Error, "unrecognized CPU list");
  assertThrows(() => parseCpuList("0-3,x"), Error, "unrecognized CPU list");
  assertThrows(() => parseCpuList("3-1"), Error, "reversed CPU range");
});

Deno.test("boot time parsers", () => {
  assertEquals(parseBtime(PROC_STAT), 1762851600);
  assertEquals(
    parseKernBoottime(
      "{ sec = 1762851600, usec = 512000 } Tue Nov 11 09:00:00 2026\n",
    ),
    1762851600,
  );
  assertThrows(() => parseBtime("cpu 1 2 3\n"), Error, "no btime");
  assertThrows(() => parseKernBoottime("{ usec = 5 }"), Error, "unrecognized");
});

Deno.test("collectInventory on Linux records every fact", async () => {
  const inv = await collectInventory(linux(), OPTS);
  assertEquals(inv, {
    schema: INVENTORY_SCHEMA,
    hostname: "web-01",
    os: "linux",
    arch: "aarch64",
    distroId: "debian",
    distroVersion: "13",
    distroVersionFull: "13.2",
    distroName: "Debian GNU/Linux 13 (trixie)",
    kernelVersion: "6.12.48+deb13-arm64",
    cpuModel: "Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz",
    cpuCount: 4,
    memoryBytes: 8 * 1024 ** 3,
    bootedAt: "2025-11-11T09:00:00.000Z",
    collectedAt: "2026-11-12T03:00:00.000Z",
    changedAt: "2026-11-12T03:00:00.000Z",
  });
});

Deno.test("older Debian reads its point release from /etc/debian_version", async () => {
  const inv = await collectInventory(
    linux({
      ...LINUX_FILES,
      "/etc/os-release":
        'ID=debian\nVERSION_ID="12"\nVERSION="12 (bookworm)"\nPRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n',
      "/etc/debian_version": "12.11\n",
    }),
    OPTS,
  );
  assertEquals([inv.distroVersion, inv.distroVersionFull], ["12", "12.11"]);
  assertEquals(inv.errors, undefined);
});

Deno.test("Linux falls back to /usr/lib/os-release and lscpu", async () => {
  const { "/etc/os-release": _, ...rest } = LINUX_FILES;
  const inv = await collectInventory(
    linux(
      {
        ...rest,
        "/usr/lib/os-release": 'ID=arch\nNAME="Arch Linux"\n',
        "/proc/cpuinfo": CPUINFO_ARM,
      },
      { lscpu: ok("Architecture: aarch64\nModel name: Cortex-A72\n") },
    ),
    OPTS,
  );
  // A rolling release has no VERSION_ID; PRETTY_NAME falls back to NAME.
  assertEquals(
    [
      inv.distroId,
      inv.distroVersion,
      inv.distroVersionFull,
      inv.distroName,
      inv.cpuModel,
    ],
    ["arch", null, null, "Arch Linux", "Cortex-A72"],
  );
  assertEquals(inv.errors, undefined);
});

Deno.test("an os-release without ID or NAME takes the os-release(5) defaults", async () => {
  const inv = await collectInventory(
    linux({ ...LINUX_FILES, "/etc/os-release": "VERSION_ID=1\n" }),
    OPTS,
  );
  assertEquals([inv.distroId, inv.distroName], ["linux", "Linux"]);
});

Deno.test("Linux without lscpu leaves an ARM CPU model unknown, not failed", async () => {
  const inv = await collectInventory(
    linux({ ...LINUX_FILES, "/proc/cpuinfo": CPUINFO_ARM }),
    OPTS,
  );
  assertEquals(inv.cpuModel, null);
  assertEquals(inv.errors, undefined);
});

Deno.test("lscpu failing is reported", async () => {
  const inv = await collectInventory(
    linux({ ...LINUX_FILES, "/proc/cpuinfo": CPUINFO_ARM }, {
      lscpu: fail("lscpu: failed to read", 2),
    }),
    OPTS,
  );
  assertEquals(inv.cpuModel, null);
  assertEquals(inv.errors, [
    "CPU model: lscpu exited 2: lscpu: failed to read",
  ]);
});

Deno.test("unreadable facts are null and listed in a fixed order", async () => {
  // Reads fail in a different order each time; the record must not.
  const delays = [[5, 0, 10, 1], [0, 10, 1, 5], [10, 1, 5, 0]];
  const results: Inventory[] = [];
  for (const d of delays) {
    let i = 0;
    results.push(
      await collectInventory(
        linux({}, {}, {
          readTextFile: (path) => {
            const ms = d[i++ % d.length];
            return new Promise((_, reject) =>
              setTimeout(() => reject(new Error(`${path} denied`)), ms)
            );
          },
        }),
        OPTS,
      ),
    );
  }
  for (const inv of results) {
    assertEquals(inv.errors, [
      "distribution: /etc/os-release denied",
      "CPU model: /proc/cpuinfo denied",
      "CPU count: /sys/devices/system/cpu/online denied",
      "boot time: /proc/stat denied",
    ]);
    assertEquals(
      [inv.distroId, inv.distroName, inv.cpuModel, inv.cpuCount, inv.bootedAt],
      [null, null, null, null, null],
    );
    assertEquals(InventorySchema.safeParse(inv).success, true);
  }
});

Deno.test("an over-long value is reported, not silently dropped", async () => {
  const long = "x".repeat(300);
  const inv = await collectInventory(
    linux({
      ...LINUX_FILES,
      "/etc/os-release": `ID=debian\nPRETTY_NAME="${long}"\n`,
    }),
    OPTS,
  );
  assertEquals(inv.distroName, null);
  assertEquals(inv.errors, [
    "distribution name: value of 300 characters exceeds 256",
  ]);
});

Deno.test("memory and kernel failures are facts, not crashes", async () => {
  const inv = await collectInventory(
    linux(LINUX_FILES, {}, {
      memoryTotal: () => 0,
      osRelease: () => {
        throw new Error("uname failed");
      },
    }),
    OPTS,
  );
  assertEquals([inv.memoryBytes, inv.kernelVersion], [null, null]);
  assertEquals(inv.errors, [
    "kernel version: uname failed",
    "memory: memory total is not a positive integer: 0",
  ]);
});

Deno.test("no host name is the one failure that stops a record", async () => {
  await assertRejects(
    () =>
      collectInventory(linux(LINUX_FILES, {}, { hostname: () => "" }), OPTS),
    Error,
    "cannot determine this node's host name",
  );
});

Deno.test("a boot time in the future is reported, not recorded", async () => {
  const future = Math.floor(NOW.getTime() / 1000) + 86_400;
  const inv = await collectInventory(
    linux({ ...LINUX_FILES, "/proc/stat": `btime ${future}\n` }),
    OPTS,
  );
  assertEquals(inv.bootedAt, null);
  assertEquals(inv.errors, [`boot time: implausible value ${future}`]);
});

Deno.test("collectInventory on macOS has the same shape", async () => {
  const mac = await collectInventory(darwin(), OPTS);
  assertEquals(
    [mac.hostname, mac.os, mac.distroId, mac.distroVersion, mac.distroName],
    ["studio.local", "darwin", "macos", "26.1", "macOS 26.1"],
  );
  assertEquals(
    [mac.kernelVersion, mac.cpuModel, mac.cpuCount, mac.bootedAt],
    ["25.1.0", "Apple M3 Max", 16, "2025-11-11T09:00:00.000Z"],
  );
  assertEquals(mac.errors, undefined);
  const lin = await collectInventory(linux(), OPTS);
  assertEquals(Object.keys(mac).sort(), Object.keys(lin).sort());
});

Deno.test("macOS prefers a configured HostName and keeps Rapid Security Responses", async () => {
  const inv = await collectInventory(
    darwin({
      "/usr/sbin/scutil --get HostName": ok("studio.example.com\n"),
      "/usr/bin/sw_vers": ok(`${SW_VERS}ProductVersionExtra:\t(a)\n`),
    }),
    OPTS,
  );
  assertEquals(inv.hostname, "studio.example.com");
  assertEquals([inv.distroVersion, inv.distroVersionFull], [
    "26.1",
    "26.1 (a)",
  ]);
});

Deno.test("macOS without scutil fails rather than filing under the DHCP name", async () => {
  await assertRejects(
    () =>
      collectInventory(
        darwin({ "/usr/sbin/scutil --get LocalHostName": fail("no such key") }),
        OPTS,
      ),
    Error,
    "cannot determine this node's host name: /usr/sbin/scutil --get LocalHostName exited 1: no such key",
  );
});

Deno.test("a Linux host name failure keeps its reason", async () => {
  await assertRejects(
    () =>
      collectInventory(
        linux(LINUX_FILES, {}, {
          hostname: () => {
            throw new Error('Requires sys access to "hostname"');
          },
        }),
        OPTS,
      ),
    Error,
    'cannot determine this node\'s host name: Requires sys access to "hostname"',
  );
});

Deno.test("macOS command failures name the command, in a fixed order", async () => {
  const inv = await collectInventory(
    darwin({
      "/usr/bin/sw_vers": fail("boom"),
      "/usr/sbin/sysctl -n machdep.cpu.brand_string": ok("\n"),
      "/usr/sbin/sysctl -n hw.logicalcpu": ok("lots\n"),
      "/usr/sbin/sysctl -n kern.boottime": ok("garbage\n"),
    }),
    OPTS,
  );
  assertEquals(
    [inv.distroId, inv.distroName, inv.cpuModel, inv.cpuCount, inv.bootedAt],
    [null, null, null, null, null],
  );
  assertEquals(inv.errors, [
    "distribution: /usr/bin/sw_vers exited 1: boom",
    "CPU count: hw.logicalcpu is not a positive integer: NaN",
    "boot time: unrecognized kern.boottime: garbage",
  ]);
});

Deno.test("an empty sw_vers is an error, not a version-less macOS", async () => {
  const inv = await collectInventory(
    darwin({ "/usr/bin/sw_vers": ok("") }),
    OPTS,
  );
  assertEquals([inv.distroId, inv.distroVersion], [null, null]);
  assertEquals(inv.errors, [
    "distribution: sw_vers reported no ProductVersion",
  ]);
});

Deno.test("an unsupported operating system is refused", async () => {
  await assertRejects(
    () => collectInventory(linux(LINUX_FILES, {}, { os: "windows" }), OPTS),
    Error,
    "unsupported operating system windows",
  );
});

Deno.test("reconcile keeps changedAt while nothing changes", async () => {
  const first = await collectInventory(linux(), OPTS);
  const later = new Date(NOW.getTime() + 3_600_000);
  const second = await collectInventory(
    linux(LINUX_FILES, {}, { now: () => later }),
    OPTS,
  );
  const r = reconcile(first, second);
  assertEquals(r.collectedAt, later.toISOString());
  assertEquals(r.changedAt, first.changedAt);
});

Deno.test("reconcile moves changedAt when a fact changes", async () => {
  const first = await collectInventory(linux(), OPTS);
  const later = new Date(NOW.getTime() + 3_600_000);
  const upgraded = await collectInventory(
    linux(LINUX_FILES, {}, {
      now: () => later,
      osRelease: () => "6.12.57+deb13-arm64",
    }),
    OPTS,
  );
  assertEquals(reconcile(first, upgraded).changedAt, later.toISOString());
});

Deno.test("reconcile treats a clock-stepped boot time as the same boot", async () => {
  const first = await collectInventory(linux(), OPTS);
  const later = new Date(NOW.getTime() + 3_600_000);
  const stepped = await collectInventory(
    linux({ ...LINUX_FILES, "/proc/stat": "btime 1762851642\n" }, {}, {
      now: () => later,
    }),
    OPTS,
  );
  const r = reconcile(first, stepped);
  assertEquals(r.bootedAt, first.bootedAt);
  assertEquals(r.changedAt, first.changedAt);
  // A real reboot is further away, and is a change.
  const rebooted = await collectInventory(
    linux({ ...LINUX_FILES, "/proc/stat": "btime 1762855200\n" }, {}, {
      now: () => later,
    }),
    OPTS,
  );
  const r2 = reconcile(first, rebooted);
  assertEquals(r2.bootedAt, "2025-11-11T10:00:00.000Z");
  assertEquals(r2.changedAt, later.toISOString());
});

Deno.test("a read that fails once is carried forward, not a change", async () => {
  const first = await collectInventory(linux(), OPTS);
  const t1 = new Date(NOW.getTime() + 3_600_000);
  const { "/proc/cpuinfo": _, "/proc/stat": __, ...rest } = LINUX_FILES;
  const flaky = reconcile(
    first,
    await collectInventory(linux(rest, {}, { now: () => t1 }), OPTS),
  );
  // Last known values, with errors saying they were not read this time.
  assertEquals(flaky.cpuModel, first.cpuModel);
  assertEquals(flaky.bootedAt, first.bootedAt);
  assertEquals(flaky.errors?.length, 2);
  assertEquals(flaky.changedAt, first.changedAt);
  // And recovering is not a change either.
  const t2 = new Date(NOW.getTime() + 7_200_000);
  const recovered = reconcile(
    flaky,
    await collectInventory(linux(LINUX_FILES, {}, { now: () => t2 }), OPTS),
  );
  assertEquals(recovered.errors, undefined);
  assertEquals(recovered.changedAt, first.changedAt);
});

Deno.test("a failed distribution read keeps every distribution field", async () => {
  const first = await collectInventory(linux(), OPTS);
  const { "/etc/os-release": _, ...rest } = LINUX_FILES;
  const r = reconcile(first, await collectInventory(linux(rest), OPTS));
  assertEquals(
    [r.distroId, r.distroVersion, r.distroVersionFull, r.distroName],
    [
      first.distroId,
      first.distroVersion,
      first.distroVersionFull,
      first.distroName,
    ],
  );
});

Deno.test("reconcile ignores a previous record that is not a valid one", async () => {
  const next = await collectInventory(linux(), OPTS);
  assertEquals(reconcile(null, next), next);
  assertEquals(reconcile({ schema: "something/v0" }, next), next);
});

Deno.test({
  name: "liveHost collects a valid inventory of this machine",
  ignore: Deno.build.os !== "linux" && Deno.build.os !== "darwin",
  permissions: {
    read: false,
    sys: ["hostname", "osRelease", "systemMemoryInfo"],
    run: [
      "cat",
      "lscpu",
      "/usr/bin/sw_vers",
      "/usr/sbin/sysctl",
      "/usr/sbin/scutil",
    ],
  },
  fn: async () => {
    const inv = await collectInventory(liveHost(), {
      commandTimeoutMs: 10_000,
    });
    assertEquals(InventorySchema.safeParse(inv).success, true);
    assertEquals(inv.os, Deno.build.os);
    assertEquals(inv.errors, undefined);
    assertEquals(
      inv.distroId !== null && inv.bootedAt !== null && inv.cpuCount !== null,
      true,
    );
  },
});
