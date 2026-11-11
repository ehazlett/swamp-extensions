/**
 * Host CPU, memory, and filesystem collection for `@ehazlett/probe/system`.
 *
 * Everything that touches the host goes through {@link Host}, so the parsers
 * and the assembly logic are tested against captured command output without a
 * live machine.
 *
 * @module
 */
import {
  type Metric,
  type Sample,
  SAMPLE_SCHEMA,
  type Status,
} from "../../_lib/sample.ts";

/** The probe type name, as written into every sample. */
export const PROBE_TYPE = "@ehazlett/probe/system";

/** Result of running one external command. */
export type CommandResult = {
  /** Process exit code. */
  code: number;
  /** Captured standard output. */
  stdout: string;
  /** Captured standard error. */
  stderr: string;
};

/** Memory figures in bytes, as reported by `Deno.systemMemoryInfo()`. */
export type MemoryInfo = {
  /** Total physical memory. */
  total: number;
  /** Memory available for new allocations without swapping. */
  available: number;
  /** Total swap. */
  swapTotal: number;
  /** Unused swap. */
  swapFree: number;
};

/** Everything collection needs from the machine it runs on. */
export type Host = {
  /** `Deno.build.os`: `linux` and `darwin` are supported. */
  os: string;
  /** The machine's host name. */
  hostname(): string;
  /** Number of logical CPUs. */
  cpuCount(): number;
  /** 1, 5, and 15 minute load averages. */
  loadavg(): number[];
  /** Current memory figures. */
  memoryInfo(): MemoryInfo;
  /** Read a text file, e.g. `/proc/stat`. */
  readTextFile(path: string): Promise<string>;
  /**
   * Run a command without a shell. Must reject once `timeoutMs` has elapsed
   * even if the process cannot be killed (e.g. `df` blocked on a hung NFS
   * mount), so one stuck command never stalls a sample.
   */
  run(cmd: string, args: string[], timeoutMs: number): Promise<CommandResult>;
  /**
   * `path` with every symlink resolved. Must reject after `timeoutMs`, like
   * {@link Host.run}.
   */
  realPath(path: string, timeoutMs: number): Promise<string>;
  /** Wait for `ms` milliseconds. */
  sleep(ms: number): Promise<void>;
};

/** One filesystem path to report on. */
export type FilesystemTarget = {
  /** Absolute path; the filesystem containing it is measured. */
  path: string;
  /** Optional operator-facing name, carried as a label. */
  label?: string;
  /**
   * The path must itself be a mount point (symlinks are resolved first).
   * When it is not — the filesystem is unmounted and `df` would silently
   * measure the parent — or the path does not exist at all, no capacity
   * metrics are reported for it and a `crit` status is raised instead.
   */
  expectMount?: boolean;
};

/** What to collect, resolved from global arguments and method inputs. */
export type CollectOptions = {
  /** Paths whose filesystems are measured. */
  filesystems: FilesystemTarget[];
  /** Window over which CPU utilization is measured. */
  cpuWindowMs: number;
  /** Upper bound on any single external command. */
  commandTimeoutMs: number;
};

/** Raw CPU counters from the aggregate line of `/proc/stat`. */
export type CpuTicks = {
  /** Ticks spent idle, including waiting on I/O. */
  idle: number;
  /** All ticks, excluding guest time (already counted in user). */
  total: number;
};

/** Parse the aggregate `cpu` line of Linux `/proc/stat`. */
export function parseProcStat(text: string): CpuTicks {
  const line = text.split("\n").find((l) => /^cpu\s/.test(l));
  if (!line) throw new Error("/proc/stat has no aggregate cpu line");
  const f = line.trim().split(/\s+/).slice(1).map(Number);
  if (f.length < 4 || f.some((n) => !Number.isFinite(n))) {
    throw new Error(`unparseable /proc/stat cpu line: ${line}`);
  }
  // user nice system idle iowait irq softirq steal [guest guest_nice]
  const total = f.slice(0, 8).reduce((a, b) => a + b, 0);
  const idle = f[3] + (f[4] ?? 0);
  return { idle, total };
}

/** CPU utilization (0–1) between two `/proc/stat` readings. */
export function utilizationBetween(a: CpuTicks, b: CpuTicks): number {
  const total = b.total - a.total;
  if (total <= 0) throw new Error("CPU counters did not advance");
  return clampRatio((total - (b.idle - a.idle)) / total);
}

/**
 * CPU utilization (0–1) from `top -l 2 -n 0` on macOS. The first report
 * covers time since boot, so two reports are required and the last is used;
 * a single report would silently pass off the since-boot average as current.
 */
export function parseTopCpu(stdout: string): number {
  const lines = stdout.split("\n").filter((l) => l.startsWith("CPU usage:"));
  if (lines.length < 2) {
    throw new Error(`top printed ${lines.length} CPU report(s), expected 2`);
  }
  const idle = lines.at(-1)!.match(/(\d+(?:\.\d+)?)%\s+idle/);
  const pct = Number(idle?.[1]);
  if (!idle || !Number.isFinite(pct)) {
    throw new Error("top output has no CPU idle figure");
  }
  return clampRatio(1 - pct / 100);
}

/** One row of `df -P` output. */
export type DfRow = {
  /** Device or filesystem source. */
  device: string;
  /** Mount point of the filesystem containing the path. */
  mountpoint: string;
  /** The three leading numeric columns, in output order. */
  numbers: number[];
  /** Extra columns between the capacity column and the mount point. */
  rest: string[];
};

/**
 * Parse the data row of `df -P` output. Device names and mount points may
 * contain spaces, so the row is anchored on its numeric columns rather than
 * split by position. The third column may be negative: GNU `df` prints a
 * negative Available on an over-full filesystem.
 */
export function parseDfRow(stdout: string): DfRow {
  const line = stdout.trim().split("\n").slice(1).join(" ").trim();
  // Keep each token's offset so the device and mount point can be sliced
  // from the line verbatim: a name with a run of spaces must survive intact.
  const tokens = [...line.matchAll(/\S+/g)];
  const t = tokens.map((m) => m[0]);
  const isInt = (s: string | undefined): boolean => /^\d+$/.test(s ?? "");
  const isSigned = (s: string | undefined): boolean => /^-?\d+$/.test(s ?? "");
  const isPct = (s: string | undefined): boolean => /^(\d+%|-)$/.test(s ?? "");
  for (let i = 1; i + 3 < t.length; i++) {
    if (
      isInt(t[i]) && isInt(t[i + 1]) && isSigned(t[i + 2]) && isPct(t[i + 3])
    ) {
      const rest = t.slice(i + 4);
      // macOS `df -Pi` inserts `iused ifree %iused` before the mount point.
      const extra = isInt(rest[0]) && isInt(rest[1]) && isPct(rest[2]) ? 3 : 0;
      const mountAt = i + 4 + extra;
      if (mountAt >= tokens.length) continue;
      const lastDevice = tokens[i - 1];
      return {
        device: line.slice(0, lastDevice.index + lastDevice[0].length),
        numbers: [t[i], t[i + 1], t[i + 2]].map(Number),
        rest: rest.slice(0, extra),
        mountpoint: line.slice(tokens[mountAt].index),
      };
    }
  }
  throw new Error(`unparseable df output: ${line}`);
}

/** Inode counts for one filesystem. */
export type Inodes = {
  /** Inodes in use. */
  used: number;
  /** Inodes free. */
  free: number;
};

/**
 * Inode counts from `df -Pi`. Linux reports `Inodes IUsed IFree`; macOS
 * reports blocks first and `iused ifree` after the capacity column. Returns
 * undefined for filesystems without fixed inodes, which both platforms report
 * as zeros (btrfs on Linux; autofs, devfs and similar on macOS).
 */
export function parseDfInodes(stdout: string, os: string): Inodes | undefined {
  const row = parseDfRow(stdout);
  if (os === "darwin") {
    if (row.rest.length < 3 || row.rest[2] === "-") return undefined;
    const used = Number(row.rest[0]);
    const free = Number(row.rest[1]);
    return used + free === 0 ? undefined : { used, free };
  }
  const [total, used, free] = row.numbers;
  return total === 0 ? undefined : { used, free };
}

/** Collect one sample from `host`. Throws only when nothing was collected. */
export async function collectSample(
  host: Host,
  opts: CollectOptions,
): Promise<Sample> {
  if (host.os !== "linux" && host.os !== "darwin") {
    throw new Error(`unsupported platform: ${host.os}`);
  }
  const target = host.hostname();
  const metrics: Metric[] = [];
  const status: Status[] = [];
  const errors: string[] = [];

  const [cpu, filesystems] = await Promise.all([
    settle(() => cpuUtilization(host, opts)),
    mapLimit(dedupe(opts.filesystems), FS_CONCURRENCY, async (fs) => ({
      fs,
      result: await settle(() =>
        filesystemMetrics(host, fs, opts.commandTimeoutMs)
      ),
    })),
  ]);

  if (cpu.ok) {
    metrics.push(gauge("system.cpu.utilization", cpu.value, "1"));
  } else errors.push(`cpu utilization: ${cpu.error}`);

  const count = attempt(() => host.cpuCount());
  if (count.ok) {
    metrics.push(gauge("system.cpu.logical.count", count.value, "{cpu}"));
  } else errors.push(`cpu count: ${count.error}`);

  const load = attempt(() => host.loadavg());
  if (load.ok) {
    const [l1, l5, l15] = load.value;
    metrics.push(
      gauge("system.cpu.load_average.1m", l1, "1"),
      gauge("system.cpu.load_average.5m", l5, "1"),
      gauge("system.cpu.load_average.15m", l15, "1"),
    );
  } else errors.push(`load average: ${load.error}`);

  const mem = attempt(() => memoryMetrics(host.memoryInfo(), host.os));
  if (mem.ok) metrics.push(...mem.value);
  else errors.push(`memory: ${mem.error}`);

  for (const { fs, result } of filesystems) {
    if (result.ok) {
      metrics.push(...result.value.metrics);
      status.push(...result.value.status);
      continue;
    }
    // A failed path is attributed, not just logged: a hung mount must be
    // visible to a rule keyed on its path, not only as a vanished series.
    errors.push(`filesystem ${fs.path}: ${result.error}`);
    status.push({
      name: "system.filesystem.collected",
      state: "unknown",
      detail: result.error,
      labels: fsLabels(fs),
    });
  }

  // A non-finite value would fail schema validation and lose the whole
  // sample; drop the one measurement instead and say so.
  const finite = metrics.filter((m) => Number.isFinite(m.value));
  for (const m of metrics) {
    if (!Number.isFinite(m.value)) {
      errors.push(`${m.name}: non-finite value ${m.value} discarded`);
    }
  }

  const fsCollected = filesystems.some(({ result }) => result.ok);
  if (!cpu.ok && !mem.ok && !fsCollected) {
    throw new Error(`nothing could be collected: ${errors.join("; ")}`);
  }

  const sample: Sample = {
    schema: SAMPLE_SCHEMA,
    probe: PROBE_TYPE,
    target,
    collectedAt: new Date().toISOString(),
    metrics: finite,
  };
  if (status.length) sample.status = status;
  if (errors.length) sample.errors = errors;
  return sample;
}

async function cpuUtilization(
  host: Host,
  opts: CollectOptions,
): Promise<number> {
  if (host.os === "linux") {
    const a = parseProcStat(await host.readTextFile("/proc/stat"));
    await host.sleep(opts.cpuWindowMs);
    const b = parseProcStat(await host.readTextFile("/proc/stat"));
    return utilizationBetween(a, b);
  }
  // top's delay is whole seconds; round the window up, never below one.
  const seconds = Math.max(1, Math.ceil(opts.cpuWindowMs / 1000));
  const r = await host.run(
    "top",
    ["-l", "2", "-n", "0", "-s", String(seconds)],
    opts.commandTimeoutMs + seconds * 1000,
  );
  if (r.code !== 0) throw new Error(`top exited ${r.code}: ${r.stderr.trim()}`);
  return parseTopCpu(r.stdout);
}

function memoryMetrics(m: MemoryInfo, os: string): Metric[] {
  if (!(m.total > 0)) throw new Error("total memory reported as zero");
  const used = Math.max(0, m.total - m.available);
  const out = [
    gauge("system.memory.limit", m.total, "By"),
    gauge("system.memory.usage", used, "By", { state: "used" }),
    gauge("system.memory.usage", m.available, "By", { state: "available" }),
    gauge("system.memory.utilization", clampRatio(used / m.total), "1", {
      state: "used",
    }),
  ];
  if (m.swapTotal > 0) {
    const swapUsed = Math.max(0, m.swapTotal - m.swapFree);
    out.push(
      gauge("system.paging.usage", swapUsed, "By", { state: "used" }),
      gauge("system.paging.usage", m.swapFree, "By", { state: "free" }),
    );
    // macOS grows swap on demand, so used/total sits near 1 on a healthy
    // machine and would mean nothing to a threshold rule.
    if (os !== "darwin") {
      out.push(
        gauge(
          "system.paging.utilization",
          clampRatio(swapUsed / m.swapTotal),
          "1",
        ),
      );
    }
  }
  return out;
}

type FsResult = { metrics: Metric[]; status: Status[] };

async function filesystemMetrics(
  host: Host,
  fs: FilesystemTarget,
  timeoutMs: number,
): Promise<FsResult> {
  // Paths reach df as a single argv entry (no shell). Requiring an absolute
  // path, plus `--` to end option parsing, means a configured path can only
  // ever name a file, never act as a flag.
  if (!fs.path.startsWith("/") || fs.path.includes("\0")) {
    throw new Error(`not an absolute path: ${JSON.stringify(fs.path)}`);
  }
  const blocks = await host.run("df", ["-Pk", "--", fs.path], timeoutMs);
  if (blocks.code !== 0) {
    // Commands run with a C locale, so this message is not localized.
    if (/no such file or directory/i.test(blocks.stderr)) {
      return {
        metrics: [],
        status: [{
          // A path that must be a mount and does not even exist is the same
          // failure as an unmounted one: the filesystem is not there.
          name: fs.expectMount
            ? "system.filesystem.mounted"
            : "system.filesystem.present",
          state: fs.expectMount ? "crit" : "unknown",
          detail: "path does not exist on this host",
          labels: fsLabels(fs),
        }],
      };
    }
    throw new Error(`df exited ${blocks.code}: ${blocks.stderr.trim()}`);
  }
  const row = parseDfRow(blocks.stdout);
  const status: Status[] = [];

  if (fs.expectMount) {
    // Compare df's mount point with the path's real location, so a symlink
    // to a mount counts as mounted. Device numbers cannot decide this: APFS
    // firmlinks give `/` and `/System/Volumes/Data` the same st_dev.
    const real = await host.realPath(fs.path, timeoutMs);
    const mounted = sameMountPath(real, row.mountpoint);
    status.push({
      name: "system.filesystem.mounted",
      state: mounted ? "ok" : "crit",
      detail: mounted
        ? `mounted from ${row.device}`
        : `not a mount point; df measured ${row.mountpoint} instead`,
      labels: fsLabels(fs),
    });
    // The parent's numbers under this path's labels would be wrong data,
    // which is worse than none.
    if (!mounted) return { metrics: [], status };
  }

  const [sizeKiB, usedKiB, availKiB] = row.numbers;
  const labels = {
    ...fsLabels(fs),
    device: row.device,
    mountpoint: row.mountpoint,
  };
  const used = usedKiB * 1024;
  const free = Math.max(0, availKiB) * 1024;
  // No third "reserved" state: limit − used − free is root-reserved blocks on
  // ext4 but space taken by sibling volumes on APFS, ZFS, and btrfs, so a
  // single name for it would be wrong on half the platforms.
  const metrics = [
    gauge("system.filesystem.limit", sizeKiB * 1024, "By", labels),
    gauge("system.filesystem.usage", used, "By", { ...labels, state: "used" }),
    gauge("system.filesystem.usage", free, "By", { ...labels, state: "free" }),
  ];
  // used / (used + available) matches df's own Capacity: blocks reserved for
  // root are not space an ordinary writer can reach. An over-full filesystem
  // (negative Available) clamps to 1. A filesystem with no capacity at all
  // (/proc, sysfs) has no utilization: 0 would read as an empty disk.
  if (used + free > 0) {
    metrics.push(
      gauge(
        "system.filesystem.utilization",
        clampRatio(used / (used + free)),
        "1",
        labels,
      ),
    );
  }

  // Inodes are best effort: some filesystems have none, and their absence is
  // not a reason to discard the capacity figures above. macOS devfs reports
  // a fixed-looking table that is always full, which is not a real limit.
  if (host.os === "darwin" && row.device === "devfs") {
    return { metrics, status };
  }
  const inodeRun = await settle(() =>
    host.run("df", ["-Pi", "--", fs.path], timeoutMs)
  );
  const inodes = inodeRun.ok && inodeRun.value.code === 0
    ? attempt(() => parseDfInodes(inodeRun.value.stdout, host.os))
    : undefined;
  if (inodes?.ok && inodes.value) {
    const { used: iu, free: ifr } = inodes.value;
    metrics.push(
      gauge("system.filesystem.inodes.usage", iu, "{inode}", {
        ...labels,
        state: "used",
      }),
      gauge("system.filesystem.inodes.usage", ifr, "{inode}", {
        ...labels,
        state: "free",
      }),
      gauge(
        "system.filesystem.inodes.utilization",
        iu + ifr > 0 ? clampRatio(iu / (iu + ifr)) : 0,
        "1",
        labels,
      ),
    );
  }
  return { metrics, status };
}

/**
 * Whether two mount paths name the same place, ignoring trailing slashes.
 */
function sameMountPath(a: string, b: string): boolean {
  const norm = (p: string): string => p.length > 1 ? p.replace(/\/+$/, "") : p;
  return norm(a) === norm(b);
}

/** Paths measured at once; each may hold a df for up to the timeout. */
const FS_CONCURRENCY = 4;

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return out;
}

function fsLabels(fs: FilesystemTarget): Record<string, string> {
  return fs.label ? { path: fs.path, label: fs.label } : { path: fs.path };
}

/** Keep the first entry for each path; later duplicates are ignored. */
function dedupe(fss: FilesystemTarget[]): FilesystemTarget[] {
  const seen = new Set<string>();
  return fss.filter((f) => !seen.has(f.path) && seen.add(f.path));
}

function gauge(
  name: string,
  value: number,
  unit: string,
  labels?: Record<string, string>,
): Metric {
  return labels ? { name, value, unit, labels } : { name, value, unit };
}

function clampRatio(n: number): number {
  return Math.min(1, Math.max(0, n));
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };

function attempt<T>(fn: () => T): Outcome<T> {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function settle<T>(fn: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Commands abandoned after a timeout whose output pipes are still open, keyed
 * by command line. While one is listed, the same command line is refused
 * rather than spawned again, so a mount that stays hung holds at most one
 * stuck `df` per command line in this process instead of one per run.
 */
const abandoned = new Set<string>();

/**
 * Run `cmd` with locale `locale`, rejecting after `timeoutMs` whether or not
 * the process can be killed. On expiry the child is sent SIGKILL and
 * abandoned: a `df` in uninterruptible sleep on a dead NFS server survives
 * any signal, and waiting for it would stall the sample indefinitely.
 */
export async function runCommand(
  cmd: string,
  args: string[],
  timeoutMs: number,
  locale = "C",
): Promise<CommandResult> {
  const key = [cmd, ...args].join("\0");
  if (abandoned.has(key)) {
    throw new Error(
      `${cmd} from an earlier run is still hung; not starting another`,
    );
  }
  // Reading top and df is the probe's whole job: no swamp primitive reports
  // host CPU or filesystem usage. Commands and argument validation are
  // documented in the README.
  // swamp-quality-ignore deno-command: no swamp primitive reads host usage
  const child = new Deno.Command(cmd, {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    env: { LC_ALL: locale },
  }).spawn();
  const output = child.output();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited between the timer firing and the kill.
      }
      child.unref();
      abandoned.add(key);
      output.finally(() => abandoned.delete(key)).catch(() => {});
      reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  // The abandoned output promise may settle later; never let it go unhandled.
  output.catch(() => {});
  const finished = output.then((out) => {
    if (out.signal) throw new Error(`${cmd} was killed by ${out.signal}`);
    const dec = new TextDecoder();
    return {
      code: out.code,
      stdout: dec.decode(out.stdout),
      stderr: dec.decode(out.stderr),
    };
  });
  return await Promise.race([finished, expired]).finally(() =>
    clearTimeout(timer)
  );
}

/** Reject with `what timed out` if `p` has not settled after `timeoutMs`. */
async function withTimeout<T>(
  p: Promise<T>,
  timeoutMs: number,
  what: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  p.catch(() => {});
  return await Promise.race([p, expired]).finally(() => clearTimeout(timer));
}

/** `path` with every symlink resolved, rejecting after `timeoutMs`. */
export async function resolvePath(
  path: string,
  timeoutMs: number,
): Promise<string> {
  return await withTimeout(Deno.realPath(path), timeoutMs, `realpath ${path}`);
}

/** Upper bound on reading a kernel counter file such as /proc/stat. */
const READ_TIMEOUT_MS = 5_000;

/** The real host this process runs on. */
export function liveHost(): Host {
  // GNU df escapes bytes invalid in the current locale, so plain C would turn
  // UTF-8 mount names into `?`. C.UTF-8 keeps them, and its messages are
  // still untranslated English. macOS has no C.UTF-8 and does not escape.
  const locale = Deno.build.os === "linux" ? "C.UTF-8" : "C";
  return {
    os: Deno.build.os,
    hostname: () => Deno.hostname(),
    cpuCount: () => navigator.hardwareConcurrency,
    loadavg: () => Deno.loadavg(),
    memoryInfo: () => Deno.systemMemoryInfo(),
    // Deno treats /proc as privileged: reading it needs full permissions,
    // which swamp does not grant extensions. `cat` needs only --allow-run,
    // which df already requires.
    readTextFile: async (path) => {
      const r = await runCommand(
        "cat",
        ["--", path],
        READ_TIMEOUT_MS,
        locale,
      );
      if (r.code !== 0) {
        throw new Error(`cat ${path} exited ${r.code}: ${r.stderr.trim()}`);
      }
      return r.stdout;
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    run: (cmd, args, timeoutMs) => runCommand(cmd, args, timeoutMs, locale),
    realPath: resolvePath,
  };
}
