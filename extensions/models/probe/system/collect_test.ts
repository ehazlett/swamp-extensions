import {
  assert,
  assertAlmostEquals,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { SampleSchema } from "../../_lib/sample.ts";
import {
  collectSample,
  type CommandResult,
  type Host,
  liveHost,
  type MemoryInfo,
  parseDfInodes,
  parseDfRow,
  parseProcStat,
  parseTopCpu,
  resolvePath,
  runCommand,
  utilizationBetween,
} from "./collect.ts";

// --- fixtures: real output formats --------------------------------------

const PROC_STAT_A = "cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 2 3 4 5 6 7 8\n";
const PROC_STAT_B = "cpu  200 0 100 1550 100 0 0 0 0 0\ncpu0 1 2 3 4 5 6 7 8\n";

const LINUX_DF_K =
  `Filesystem     1024-blocks     Used Available Capacity Mounted on
/dev/sda1        102400000 51200000  46080000      53% /
`;
const LINUX_DF_I = `Filesystem      Inodes  IUsed   IFree IUse% Mounted on
/dev/sda1      6400000 400000 6000000    7% /
`;
const BTRFS_DF_I = `Filesystem     Inodes IUsed IFree IUse% Mounted on
/dev/sdb            0     0     0     - /data
`;
// GNU df on an over-full filesystem whose f_bavail is negative.
const OVERFULL_DF_K =
  `Filesystem     1024-blocks  Used Available Capacity Mounted on
/dev/sdc              1000  1100      -150     115% /scratch
`;

// Captured on macOS 26 (Darwin 25.6.0).
const MAC_DF_K =
  `Filesystem     1024-blocks      Used Available Capacity  Mounted on
/dev/disk3s1s1   971350180  12337752 271937920     5%    /
`;
const MAC_DF_I =
  `Filesystem     512-blocks       Used Available Capacity iused      ifree %iused  Mounted on
/dev/disk3s1s1 1942700360   24675504 543875832     5%  458732 2719379160    0%   /
`;
const MAC_AUTOFS_DF_I =
  `Filesystem     512-blocks Used Available Capacity iused ifree %iused  Mounted on
map auto_home           0    0         0   100%     0     0     -   /System/Volumes/Data/home
`;
const MAC_TOP = `Processes: 712 total
CPU usage: 5.16% user, 6.17% sys, 88.66% idle
Processes: 712 total
CPU usage: 7.68% user, 4.31% sys, 88.0% idle
`;

const MEMORY: MemoryInfo = {
  total: 16 * 2 ** 30,
  available: 4 * 2 ** 30,
  swapTotal: 2 * 2 ** 30,
  swapFree: 1.5 * 2 ** 30,
};

type Call = { cmd: string; args: string[]; timeoutMs: number };

function fakeHost(
  os: "linux" | "darwin" | string,
  respond: (cmd: string, args: string[]) => CommandResult | Error,
  overrides: Partial<Host> = {},
): { host: Host; calls: Call[]; sleeps: number[] } {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let reads = 0;
  const host: Host = {
    os,
    hostname: () => "web-01",
    cpuCount: () => 8,
    loadavg: () => [0.5, 0.75, 1.25],
    memoryInfo: () => MEMORY,
    readTextFile: (path) => {
      assertEquals(path, "/proc/stat");
      return Promise.resolve(reads++ === 0 ? PROC_STAT_A : PROC_STAT_B);
    },
    run: (cmd, args, timeoutMs) => {
      calls.push({ cmd, args, timeoutMs });
      const r = respond(cmd, args);
      return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
    },
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    realPath: (path) => Promise.resolve(path),
    ...overrides,
  };
  return { host, calls, sleeps };
}

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });

function linuxDf(cmd: string, args: string[]): CommandResult | Error {
  if (cmd !== "df") return new Error(`unexpected ${cmd}`);
  return ok(args[0] === "-Pk" ? LINUX_DF_K : LINUX_DF_I);
}

function macCmds(cmd: string, args: string[]): CommandResult {
  if (cmd === "top") return ok(MAC_TOP);
  return ok(args[0] === "-Pk" ? MAC_DF_K : MAC_DF_I);
}

const OPTS = {
  filesystems: [{ path: "/" }],
  cpuWindowMs: 1000,
  commandTimeoutMs: 10_000,
};

function metric(
  s: {
    metrics: {
      name: string;
      value: number;
      labels?: Record<string, string>;
    }[];
  },
  name: string,
  labels: Record<string, string> = {},
): number | undefined {
  return s.metrics.find((m) =>
    m.name === name &&
    Object.entries(labels).every(([k, v]) => m.labels?.[k] === v)
  )?.value;
}

// --- parsers ------------------------------------------------------------

Deno.test("parseProcStat excludes guest time and counts iowait as idle", () => {
  assertEquals(parseProcStat(PROC_STAT_A), { idle: 850, total: 1000 });
});

Deno.test("parseProcStat rejects text without an aggregate cpu line", () => {
  assertThrows(() => parseProcStat("cpu0 1 2 3 4\n"), Error, "aggregate");
});

Deno.test("utilizationBetween is busy ticks over elapsed ticks", () => {
  const u = utilizationBetween(
    parseProcStat(PROC_STAT_A),
    parseProcStat(PROC_STAT_B),
  );
  assertAlmostEquals(u, 150 / 950, 1e-9);
});

Deno.test("utilizationBetween refuses counters that did not advance", () => {
  const a = parseProcStat(PROC_STAT_A);
  assertThrows(() => utilizationBetween(a, a), Error, "did not advance");
});

Deno.test("parseTopCpu uses the last report, not the since-boot one", () => {
  assertAlmostEquals(parseTopCpu(MAC_TOP), 0.12, 1e-9);
});

Deno.test("parseTopCpu refuses a lone since-boot report", () => {
  const firstOnly = MAC_TOP.split("\n").slice(0, 2).join("\n");
  assertThrows(() => parseTopCpu(firstOnly), Error, "expected 2");
});

Deno.test("parseTopCpu rejects a malformed idle figure instead of returning NaN", () => {
  const bad = "CPU usage: 1% user, 1% sys, 90% idle\n" +
    "CPU usage: 1% user, 1% sys, .% idle\n";
  assertThrows(() => parseTopCpu(bad), Error, "idle");
});

Deno.test("parseDfRow keeps spaces in device and mount point", () => {
  const row = parseDfRow(
    "Filesystem 1024-blocks Used Available Capacity Mounted on\n" +
      "//nas/My Share  1000 400 600 40% /Volumes/My Share\n",
  );
  assertEquals(row.device, "//nas/My Share");
  assertEquals(row.mountpoint, "/Volumes/My Share");
  assertEquals(row.numbers, [1000, 400, 600]);
});

Deno.test("parseDfRow keeps a run of spaces in names verbatim", () => {
  // Captured from GNU df 9.7 on Debian trixie (mount at "/mnt/my  disk").
  const row = parseDfRow(
    "Filesystem     1024-blocks  Used Available Capacity Mounted on\n" +
      "/dev/loop1           56037 54727         0     100% /mnt/my  disk\n",
  );
  assertEquals(row.device, "/dev/loop1");
  assertEquals(row.mountpoint, "/mnt/my  disk");
  const spaced = parseDfRow(
    "Filesystem 1024-blocks Used Available Capacity Mounted on\n" +
      "//nas/a  b  1000 400 600 40% /Volumes/a  b\n",
  );
  assertEquals(spaced.device, "//nas/a  b");
  assertEquals(spaced.mountpoint, "/Volumes/a  b");
});

Deno.test("parseDfRow keeps a non-ASCII mount point", () => {
  // Captured from GNU df under LC_ALL=C.UTF-8 on Debian trixie.
  const row = parseDfRow(
    "Filesystem     1024-blocks  Used Available Capacity Mounted on\n" +
      "tmpfs                65536     0     65536       0% /mnt/données\n",
  );
  assertEquals(row.mountpoint, "/mnt/données");
});

Deno.test("parseDfRow joins a device name wrapped onto its own line", () => {
  const row = parseDfRow(
    "Filesystem 1024-blocks Used Available Capacity Mounted on\n" +
      "/dev/mapper/vg0-a-very-long-logical-volume-name\n" +
      "                 1000 400 600 40% /srv\n",
  );
  assertEquals(row.device, "/dev/mapper/vg0-a-very-long-logical-volume-name");
  assertEquals(row.mountpoint, "/srv");
});

Deno.test("parseDfRow accepts a negative Available on an over-full filesystem", () => {
  assertEquals(parseDfRow(OVERFULL_DF_K).numbers, [1000, 1100, -150]);
});

Deno.test("parseDfRow reads the macOS inode layout without eating the mount", () => {
  const row = parseDfRow(MAC_DF_I);
  assertEquals(row.mountpoint, "/");
  assertEquals(row.rest, ["458732", "2719379160", "0%"]);
});

Deno.test("parseDfRow rejects output with no data row", () => {
  assertThrows(() => parseDfRow("Filesystem Size\n"), Error, "unparseable");
});

Deno.test("parseDfInodes reads Linux and macOS layouts", () => {
  assertEquals(parseDfInodes(LINUX_DF_I, "linux"), {
    used: 400000,
    free: 6000000,
  });
  assertEquals(parseDfInodes(MAC_DF_I, "darwin"), {
    used: 458732,
    free: 2719379160,
  });
});

Deno.test("parseDfInodes returns undefined where inodes are not fixed", () => {
  assertEquals(parseDfInodes(BTRFS_DF_I, "linux"), undefined);
  assertEquals(parseDfInodes(MAC_AUTOFS_DF_I, "darwin"), undefined);
});

// --- collectSample ------------------------------------------------------

Deno.test("collectSample on Linux produces a valid, complete sample", async () => {
  const { host, calls, sleeps } = fakeHost("linux", linuxDf);
  const s = await collectSample(host, OPTS);

  SampleSchema.parse(s);
  assertEquals(s.probe, "@ehazlett/probe/system");
  assertEquals(s.target, "web-01");
  assertEquals(s.errors, undefined);
  assertEquals(s.status, undefined);
  assertEquals(sleeps, [1000]);
  assertAlmostEquals(metric(s, "system.cpu.utilization")!, 150 / 950, 1e-9);
  assertEquals(metric(s, "system.cpu.logical.count"), 8);
  assertEquals(metric(s, "system.cpu.load_average.15m"), 1.25);
  assertEquals(
    metric(s, "system.memory.utilization", { state: "used" }),
    0.75,
  );
  assertEquals(metric(s, "system.paging.utilization"), 0.25);
  assertAlmostEquals(
    metric(s, "system.filesystem.utilization", { path: "/" })!,
    51200000 / (51200000 + 46080000),
    1e-9,
  );
  const used = metric(s, "system.filesystem.usage", { state: "used" })!;
  const free = metric(s, "system.filesystem.usage", { state: "free" })!;
  assertEquals(used, 51200000 * 1024);
  assertEquals(free, 46080000 * 1024);
  // No "reserved" state: its meaning differs by filesystem.
  assertEquals(
    s.metrics.filter((m) => m.name === "system.filesystem.usage").length,
    2,
  );
  assertAlmostEquals(
    metric(s, "system.filesystem.inodes.utilization", { path: "/" })!,
    400000 / 6400000,
    1e-9,
  );
  // Every df call ends option parsing before the path, with the timeout.
  for (const c of calls) {
    assertEquals(c.args.slice(-2), ["--", "/"]);
    assertEquals(c.timeoutMs, 10_000);
  }
});

Deno.test("collectSample on macOS parses top and the macOS df layout", async () => {
  const { host, calls } = fakeHost("darwin", macCmds);
  const s = await collectSample(host, { ...OPTS, cpuWindowMs: 1500 });

  SampleSchema.parse(s);
  assertAlmostEquals(metric(s, "system.cpu.utilization")!, 0.12, 1e-9);
  assertEquals(
    metric(s, "system.filesystem.inodes.usage", { state: "used" }),
    458732,
  );
  // A 1.5s window rounds up to top's whole-second delay, and top's timeout
  // covers its own sampling delay.
  const top = calls.find((c) => c.cmd === "top")!;
  assertEquals(top.args, ["-l", "2", "-n", "0", "-s", "2"]);
  assertEquals(top.timeoutMs, 12_000);
});

Deno.test("collectSample omits swap utilization on macOS, where swap grows on demand", async () => {
  const { host } = fakeHost("darwin", macCmds);
  const s = await collectSample(host, OPTS);
  assertEquals(metric(s, "system.paging.utilization"), undefined);
  assert(metric(s, "system.paging.usage", { state: "used" }) !== undefined);
});

Deno.test("collectSample reports an over-full filesystem as fully utilized", async () => {
  const { host } = fakeHost(
    "linux",
    (_c, args) => args[0] === "-Pk" ? ok(OVERFULL_DF_K) : ok(BTRFS_DF_I),
  );
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/scratch" }],
  });
  assertEquals(s.errors, undefined);
  assertEquals(metric(s, "system.filesystem.utilization"), 1);
  assertEquals(metric(s, "system.filesystem.usage", { state: "free" }), 0);
});

Deno.test("collectSample reports an absent path as unknown, not an error", async () => {
  const { host } = fakeHost("linux", (cmd, args) =>
    args.at(-1) === "/tank"
      ? {
        code: 1,
        stdout: "",
        stderr: "df: /tank: No such file or directory\n",
      }
      : linuxDf(cmd, args));
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/" }, { path: "/tank", label: "pool" }],
  });

  assertEquals(s.errors, undefined);
  assertEquals(s.status, [{
    name: "system.filesystem.present",
    state: "unknown",
    detail: "path does not exist on this host",
    labels: { path: "/tank", label: "pool" },
  }]);
  assert(
    metric(s, "system.filesystem.utilization", { path: "/" }) !== undefined,
  );
});

Deno.test("collectSample attributes a failed filesystem to its path", async () => {
  const { host } = fakeHost(
    "linux",
    (cmd, args) =>
      args.at(-1) === "/mnt/nfs"
        ? new Error("df timed out after 10000ms")
        : linuxDf(cmd, args),
  );
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/" }, { path: "/mnt/nfs", label: "share" }],
  });

  assertEquals(s.errors, [
    "filesystem /mnt/nfs: df timed out after 10000ms",
  ]);
  assertEquals(s.status, [{
    name: "system.filesystem.collected",
    state: "unknown",
    detail: "df timed out after 10000ms",
    labels: { path: "/mnt/nfs", label: "share" },
  }]);
  assert(
    metric(s, "system.filesystem.utilization", { path: "/" }) !== undefined,
  );
});

Deno.test("collectSample attributes a non-ENOENT df failure", async () => {
  const { host } = fakeHost("linux", () => ({
    code: 1,
    stdout: "",
    stderr: "df: /root/x: Permission denied\n",
  }));
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/root/x" }],
  });
  assertEquals(
    s.errors?.at(-1),
    "filesystem /root/x: df exited 1: df: /root/x: Permission denied",
  );
  assertEquals(s.status?.[0].name, "system.filesystem.collected");
});

Deno.test("collectSample attributes df output it cannot parse", async () => {
  const { host } = fakeHost("linux", () => ok("garbage\n"));
  const s = await collectSample(host, OPTS);
  assert(s.errors?.some((e) => e.startsWith("filesystem /: unparseable")));
});

Deno.test("collectSample keeps capacity when only the inode query fails", async () => {
  const { host } = fakeHost(
    "linux",
    (_cmd, args) =>
      args[0] === "-Pi"
        ? new Error("df timed out after 10000ms")
        : ok(LINUX_DF_K),
  );
  const s = await collectSample(host, OPTS);

  assertEquals(s.errors, undefined);
  assert(metric(s, "system.filesystem.utilization") !== undefined);
  assertEquals(metric(s, "system.filesystem.inodes.utilization"), undefined);
});

Deno.test("collectSample raises crit and measures nothing for an unmounted expected mount", async () => {
  // /tank's directory exists but nothing is mounted there: df reports /.
  const { host } = fakeHost("linux", linuxDf);
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/tank", expectMount: true }],
  });
  assertEquals(s.status, [{
    name: "system.filesystem.mounted",
    state: "crit",
    detail: "not a mount point; df measured / instead",
    labels: { path: "/tank" },
  }]);
  assertEquals(metric(s, "system.filesystem.utilization"), undefined);
});

Deno.test("collectSample resolves symlinks before the mount check", async () => {
  // /data is a symlink to /, a real mount: df names /, and the path's real
  // location is /, so it is mounted.
  const { host } = fakeHost("linux", linuxDf, {
    realPath: () => Promise.resolve("/"),
  });
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/data", expectMount: true }],
  });
  assertEquals(s.status?.[0].state, "ok");
  assert(metric(s, "system.filesystem.utilization") !== undefined);
});

Deno.test("collectSample raises crit for an expected mount whose path is gone", async () => {
  const { host } = fakeHost("linux", () => ({
    code: 1,
    stdout: "",
    stderr: "df: /tank: No such file or directory\n",
  }));
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/tank", expectMount: true }],
  });
  assertEquals(s.status, [{
    name: "system.filesystem.mounted",
    state: "crit",
    detail: "path does not exist on this host",
    labels: { path: "/tank" },
  }]);
});

Deno.test("collectSample attributes a mount check that times out", async () => {
  const { host } = fakeHost("linux", linuxDf, {
    realPath: () => Promise.reject(new Error("realpath /tank timed out")),
  });
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/tank", expectMount: true }],
  });
  assertEquals(s.status?.[0].name, "system.filesystem.collected");
  assertEquals(s.errors, ["filesystem /tank: realpath /tank timed out"]);
});

Deno.test("collectSample skips macOS devfs inodes, which are always full", async () => {
  const devK = `Filesystem 1024-blocks Used Available Capacity Mounted on
devfs              215  215         0   100%    /dev
`;
  const { host, calls } = fakeHost(
    "darwin",
    (cmd) => cmd === "top" ? ok(MAC_TOP) : ok(devK),
  );
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/dev" }],
  });
  assertEquals(metric(s, "system.filesystem.inodes.usage"), undefined);
  assert(!calls.some((c) => c.args[0] === "-Pi"));
});

Deno.test("collectSample measures at most four paths at once", async () => {
  let inflight = 0;
  let peak = 0;
  const { host } = fakeHost("linux", linuxDf, {
    run: async (cmd, args) => {
      peak = Math.max(peak, ++inflight);
      await new Promise((r) => setTimeout(r, 2));
      inflight--;
      return linuxDf(cmd, args) as CommandResult;
    },
  });
  const paths = ["/", "/a", "/b", "/c", "/d", "/e", "/f", "/g"];
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: paths.map((path) => ({ path })),
  });
  assertEquals(peak, 4);
  assertEquals(
    s.metrics.filter((m) => m.name === "system.filesystem.limit").length,
    8,
  );
});

Deno.test("collectSample reports ok for a present expected mount", async () => {
  const { host } = fakeHost("linux", linuxDf);
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/", expectMount: true }],
  });
  assertEquals(s.status?.[0].state, "ok");
  assert(metric(s, "system.filesystem.utilization") !== undefined);
});

Deno.test("collectSample records a CPU failure and keeps the rest", async () => {
  const { host } = fakeHost(
    "darwin",
    (cmd, args) =>
      cmd === "top"
        ? { code: 1, stdout: "", stderr: "top: failure\n" }
        : ok(args[0] === "-Pk" ? MAC_DF_K : MAC_DF_I),
  );
  const s = await collectSample(host, OPTS);

  assertEquals(s.errors, ["cpu utilization: top exited 1: top: failure"]);
  assertEquals(metric(s, "system.cpu.utilization"), undefined);
  assert(metric(s, "system.memory.limit") !== undefined);
});

Deno.test("collectSample survives a throwing loadavg or cpu count", async () => {
  const { host } = fakeHost("linux", linuxDf, {
    loadavg: () => {
      throw new Error("loadavg unavailable");
    },
    cpuCount: () => {
      throw new Error("no cpu count");
    },
  });
  const s = await collectSample(host, OPTS);
  assertEquals(s.errors, [
    "cpu count: no cpu count",
    "load average: loadavg unavailable",
  ]);
  assert(metric(s, "system.cpu.utilization") !== undefined);
});

Deno.test("collectSample discards a non-finite value rather than the sample", async () => {
  const { host } = fakeHost("linux", linuxDf, {
    loadavg: () => [NaN, 1, 1],
  });
  const s = await collectSample(host, OPTS);
  SampleSchema.parse(s);
  assertEquals(metric(s, "system.cpu.load_average.1m"), undefined);
  assertEquals(s.errors, [
    "system.cpu.load_average.1m: non-finite value NaN discarded",
  ]);
});

Deno.test("collectSample omits swap metrics on a host without swap", async () => {
  const { host } = fakeHost("linux", linuxDf, {
    memoryInfo: () => ({ ...MEMORY, swapTotal: 0, swapFree: 0 }),
  });
  const s = await collectSample(host, OPTS);
  assertEquals(metric(s, "system.paging.usage", { state: "used" }), undefined);
});

Deno.test("collectSample measures each path once, keeping the first entry", async () => {
  const { host, calls } = fakeHost("linux", linuxDf);
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/", label: "root" }, { path: "/", label: "dup" }],
  });
  assertEquals(calls.length, 2); // one -Pk and one -Pi
  assertEquals(
    s.metrics.find((m) => m.name === "system.filesystem.limit")?.labels?.label,
    "root",
  );
});

Deno.test("collectSample refuses a relative path without running df", async () => {
  const { host, calls } = fakeHost("linux", linuxDf);
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/" }, { path: "-h" }],
  });
  assertEquals(s.errors, ['filesystem -h: not an absolute path: "-h"']);
  assert(calls.every((c) => c.args.at(-1) === "/"));
});

Deno.test("collectSample throws when nothing at all could be collected", async () => {
  const { host } = fakeHost(
    "linux",
    () => new Error("df: not found"),
    {
      readTextFile: () => Promise.reject(new Error("permission denied")),
      memoryInfo: () => ({ total: 0, available: 0, swapTotal: 0, swapFree: 0 }),
    },
  );
  await assertRejects(
    () => collectSample(host, OPTS),
    Error,
    "nothing could be collected",
  );
});

Deno.test("collectSample refuses an unsupported platform", async () => {
  const { host } = fakeHost("windows", linuxDf);
  await assertRejects(
    () => collectSample(host, OPTS),
    Error,
    "unsupported platform",
  );
});

// --- runCommand: real processes ----------------------------------------

Deno.test("runCommand captures output and runs under the C locale", async () => {
  const r = await runCommand("sh", ["-c", 'printf "%s" "$LC_ALL"'], 5000);
  assertEquals(r, { code: 0, stdout: "C", stderr: "" });
});

Deno.test("runCommand passes the requested locale", async () => {
  const r = await runCommand(
    "sh",
    ["-c", 'printf "%s" "$LC_ALL"'],
    5000,
    "C.UTF-8",
  );
  assertEquals(r.stdout, "C.UTF-8");
});

Deno.test("runCommand reports a non-zero exit without throwing", async () => {
  const r = await runCommand("sh", ["-c", "echo nope >&2; exit 3"], 5000);
  assertEquals(r.code, 3);
  assertEquals(r.stderr, "nope\n");
});

Deno.test({
  name: "runCommand gives up on a process that ignores SIGTERM",
  // The abandoned grandchild outlives the test by design; that is the point.
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const start = performance.now();
    await assertRejects(
      () => runCommand("sh", ["-c", "trap '' TERM; sleep 5"], 300),
      Error,
      "sh timed out after 300ms",
    );
    const elapsed = performance.now() - start;
    assert(elapsed < 2000, `took ${Math.round(elapsed)}ms`);
  },
});

Deno.test({
  name: "runCommand refuses to stack a second copy of a still-hung command",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    // The backgrounded sleep survives SIGKILL of sh and keeps the pipes open,
    // just as a df stuck on a dead mount would.
    const args = ["-c", "sleep 3 & wait; : refuse-test"];
    await assertRejects(
      () => runCommand("sh", args, 200),
      Error,
      "timed out",
    );
    await assertRejects(
      () => runCommand("sh", args, 200),
      Error,
      "still hung; not starting another",
    );
  },
});

Deno.test("collectSample matches a mount name with repeated spaces", async () => {
  const dfK = `Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/sdd  1000 400 600 40% /mnt/a  b
`;
  const { host } = fakeHost("linux", () => ok(dfK));
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/mnt/a  b", expectMount: true }],
  });
  assertEquals(s.status?.[0].state, "ok");
  assertEquals(
    s.metrics.find((m) => m.name === "system.filesystem.limit")?.labels
      ?.mountpoint,
    "/mnt/a  b",
  );
});

Deno.test("collectSample does not equate mount names that differ only in spacing", async () => {
  const dfK = `Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/sdd  1000 400 600 40% /mnt/a  b
`;
  const { host } = fakeHost("linux", () => ok(dfK));
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/mnt/a b", expectMount: true }],
  });
  assertEquals(s.status?.[0].state, "crit");
  assertEquals(s.metrics.filter((m) => m.name.includes("filesystem")), []);
});

Deno.test("collectSample omits utilization for a filesystem with no capacity", async () => {
  // GNU df on /proc, captured on Debian trixie.
  const procDf = `Filesystem     1024-blocks  Used Available Capacity Mounted on
proc                     0     0         0        - /proc
`;
  const procDfI = `Filesystem     Inodes IUsed IFree IUse% Mounted on
proc                0     0     0     - /proc
`;
  const { host } = fakeHost(
    "linux",
    (_c, args) => ok(args[0] === "-Pk" ? procDf : procDfI),
  );
  const s = await collectSample(host, {
    ...OPTS,
    filesystems: [{ path: "/proc" }],
  });
  assertEquals(s.errors, undefined);
  assertEquals(metric(s, "system.filesystem.limit"), 0);
  assertEquals(metric(s, "system.filesystem.utilization"), undefined);
  assertEquals(metric(s, "system.filesystem.inodes.utilization"), undefined);
});

// --- resolvePath: real filesystem -------------------------------------------

Deno.test("resolvePath follows a symlink to its target", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.symlink("/", `${dir}/root`);
    assertEquals(await resolvePath(`${dir}/root`, 5000), "/");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("resolvePath rejects for a missing path", async () => {
  await assertRejects(() => resolvePath("/definitely/not/here", 5000));
});

// --- liveHost: real host ------------------------------------------------------

Deno.test({
  name: "liveHost reads /proc/stat without read permission",
  // swamp's runtime refuses Deno.readTextFile("/proc/stat") ("Requires all
  // access"), so the probe reads it through cat. With reads denied here, a
  // direct read would fail and only the subprocess path succeeds.
  ignore: Deno.build.os !== "linux",
  permissions: { read: false, run: ["cat"] },
  fn: async () => {
    await assertRejects(() => Deno.readTextFile("/proc/stat"));
    const text = await liveHost().readTextFile("/proc/stat");
    assert(parseProcStat(text).total > 0);
  },
});

Deno.test("liveHost's read rejects for a missing file", async () => {
  await assertRejects(() => liveHost().readTextFile("/definitely/not/here"));
});
