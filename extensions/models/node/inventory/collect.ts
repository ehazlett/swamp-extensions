/**
 * Collect a node's inventory: what the machine is, not how busy it is.
 *
 * Every field has the same meaning on Linux and macOS. Apart from
 * `collectedAt` and `changedAt`, no field changes between two runs on an
 * unchanged machine, and `changedAt` marks the last run at which one did: an
 * upgrade, a new kernel, a reboot, more memory.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  catFile,
  commandLocale,
  type CommandResult,
  runCommand,
} from "../../_lib/command.ts";

/** Schema identifier of an inventory record. */
export const INVENTORY_SCHEMA = "ehazlett.node.inventory/v1" as const;

/** Longest string fact kept; a longer value is reported, not recorded. */
const MAX_FIELD = 256;

/**
 * A boot time within this distance of the previous one is the same boot: the
 * kernel derives boot time from the wall clock, so a clock step (NTP, a VM
 * resumed after its host slept) moves it without a reboot.
 */
export const BOOT_JITTER_MS = 60_000;

const Fact = z.string().min(1).max(MAX_FIELD).nullable();

/** One node's inventory record. */
export const InventorySchema = z.object({
  schema: z.literal(INVENTORY_SCHEMA),
  hostname: z.string().min(1).max(MAX_FIELD).describe(
    "The node's host name; on macOS its configured HostName, else LocalHostName.local",
  ),
  os: z.enum(["linux", "darwin"]).describe("Operating system family"),
  arch: z.string().min(1).describe("CPU architecture, e.g. x86_64 or aarch64"),
  distroId: Fact.describe(
    "Distribution id: os-release ID on Linux (debian, fedora), macos on macOS",
  ),
  distroVersion: Fact.describe(
    "Release as the distribution numbers it: os-release VERSION_ID (13, 24.04, 9.4) or the macOS version (26.1)",
  ),
  distroVersionFull: Fact.describe(
    "Point release where the distribution has one: 13.2, 24.04.3, 26.1 (a)",
  ),
  distroName: Fact.describe(
    "Display name, e.g. Debian GNU/Linux 13 (trixie) or macOS 26.1",
  ),
  kernelVersion: Fact.describe("Kernel release, e.g. 6.12.48+deb13-arm64"),
  cpuModel: Fact.describe("CPU model name, e.g. Apple M3 Max"),
  cpuCount: z.number().int().positive().nullable().describe(
    "Logical CPUs online, regardless of the runtime's CPU affinity or quota",
  ),
  memoryBytes: z.number().int().positive().nullable().describe(
    "Physical memory",
  ),
  bootedAt: z.string().datetime().nullable().describe("When the node booted"),
  collectedAt: z.string().datetime().describe("When this record was taken"),
  changedAt: z.string().datetime().describe(
    "When a fact other than the timestamps last differed from the previous record",
  ),
  errors: z.array(z.string()).optional().describe(
    "Facts not read this run, and why, in field order; each keeps its last known value, or null",
  ),
});

/** One node's inventory record. */
export type Inventory = z.infer<typeof InventorySchema>;

/** Everything collection needs from the machine it runs on. */
export type InventoryHost = {
  /** `Deno.build.os`: `linux` and `darwin` are supported. */
  os: string;
  /** `Deno.build.arch`. */
  arch: string;
  /** The kernel's host name (`gethostname`). */
  hostname(): string;
  /** Physical memory in bytes. */
  memoryTotal(): number;
  /** Kernel release (`uname -r`). */
  osRelease(): string;
  /** Read a text file such as `/etc/os-release`. */
  readTextFile(path: string, timeoutMs: number): Promise<string>;
  /** Run a command without a shell; must reject once `timeoutMs` elapses. */
  run(cmd: string, args: string[], timeoutMs: number): Promise<CommandResult>;
  /** The current time. */
  now(): Date;
};

/** The real machine this process runs on. */
export function liveHost(): InventoryHost {
  const locale = commandLocale();
  return {
    os: Deno.build.os,
    arch: Deno.build.arch,
    hostname: () => Deno.hostname(),
    memoryTotal: () => Deno.systemMemoryInfo().total,
    osRelease: () => Deno.osRelease(),
    readTextFile: (path, timeoutMs) => catFile(path, timeoutMs, locale),
    run: (cmd, args, timeoutMs) => runCommand(cmd, args, timeoutMs, locale),
    now: () => new Date(),
  };
}

/**
 * Parse an os-release file (os-release(5)): `KEY=value` lines, values
 * optionally single- or double-quoted, `\` escaping `$ " \` and backtick
 * inside double quotes. Comments, blank lines, and malformed lines are
 * skipped.
 */
export function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    const v = unquote(m[2]);
    if (v !== null) out[m[1]] = v;
  }
  return out;
}

function unquote(v: string): string | null {
  const q = v[0];
  if (q !== '"' && q !== "'") return v;
  if (v.length < 2 || v[v.length - 1] !== q) return null;
  const body = v.slice(1, -1);
  return q === "'" ? body : body.replace(/\\([$"\\`])/g, "$1");
}

/**
 * The point release of a Linux distribution, from its os-release fields and,
 * for Debian before 13, `/etc/debian_version`. Only a value that extends
 * `VERSION_ID` is taken, so an unrelated number is never mistaken for one.
 */
export function fullVersion(
  release: Record<string, string>,
  debianVersion?: string,
): string | undefined {
  const id = release.VERSION_ID;
  if (id === undefined) return undefined;
  const extends_ = (v: string | undefined) =>
    v !== undefined && (v === id || v.startsWith(`${id}.`)) ? v : undefined;
  return extends_(release.DEBIAN_VERSION_FULL) ??
    extends_(debianVersion?.trim()) ??
    extends_(/^\d+(?:\.\d+)*/.exec(release.VERSION ?? "")?.[0]) ??
    id;
}

/** `sw_vers` output as a key → value map (`ProductName: macOS`). */
export function parseSwVers(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^\s*([A-Za-z]+):\s*(.*?)\s*$/.exec(line);
    if (m && m[2] !== "") out[m[1]] = m[2];
  }
  return out;
}

/** The `model name` of the first CPU in `/proc/cpuinfo`, if there is one. */
export function parseCpuinfoModel(text: string): string | null {
  const m = /^model name\s*:\s*(.+?)\s*$/m.exec(text);
  return m ? m[1] : null;
}

/** `Model name:` from `lscpu`; `-` (unknown) counts as absent. */
export function parseLscpuModel(text: string): string | null {
  const m = /^Model name:\s*(.+?)\s*$/m.exec(text);
  return m && m[1] !== "-" ? m[1] : null;
}

/** The number of CPUs in a kernel CPU list such as `0-3,6,8-9`. */
export function parseCpuList(text: string): number {
  const list = text.trim();
  if (!/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(list)) {
    throw new Error(`unrecognized CPU list: ${list}`);
  }
  let n = 0;
  for (const part of list.split(",")) {
    const [a, b] = part.split("-").map(Number);
    if (b !== undefined && b < a) {
      throw new Error(`reversed CPU range: ${part}`);
    }
    n += b === undefined ? 1 : b - a + 1;
  }
  return n;
}

/** Boot time in Unix seconds from `/proc/stat`'s `btime` line. */
export function parseBtime(text: string): number {
  const m = /^btime\s+(\d+)\s*$/m.exec(text);
  if (!m) throw new Error("no btime line in /proc/stat");
  return Number(m[1]);
}

/** Boot time in Unix seconds from `sysctl -n kern.boottime`. */
export function parseKernBoottime(text: string): number {
  const m = /\bsec\s*=\s*(\d+)/.exec(text);
  if (!m) throw new Error(`unrecognized kern.boottime: ${text.trim()}`);
  return Number(m[1]);
}

/**
 * The record fields each `errors` label covers. A fact that failed this run
 * keeps its last known value (see {@link reconcile}).
 */
const ERROR_FIELDS: Record<string, (keyof Inventory)[]> = {
  "distribution": [
    "distroId",
    "distroVersion",
    "distroVersionFull",
    "distroName",
  ],
  "distribution version": ["distroVersion"],
  "distribution point release": ["distroVersionFull"],
  "distribution name": ["distroName"],
  "kernel version": ["kernelVersion"],
  "CPU model": ["cpuModel"],
  "CPU count": ["cpuCount"],
  "memory": ["memoryBytes"],
  "boot time": ["bootedAt"],
};

/** Options for {@link collectInventory}. */
export type CollectOptions = {
  /** Upper bound on any single command or file read. */
  commandTimeoutMs: number;
};

/** The outcome of reading one fact: a value, or why there is none. */
type Read<T> = { value: T | null; error?: string };

/** Facts that differ by platform, before validation. */
type PlatformFacts = {
  hostname: Read<string>;
  distroId: Read<string>;
  distroVersion: Read<string>;
  distroVersionFull: Read<string>;
  distroName: Read<string>;
  cpuModel: Read<string>;
  cpuCount: Read<number>;
  bootSeconds: Read<number>;
};

/**
 * Collect the inventory of `host`. A fact that cannot be read is null and
 * listed in `errors`, in a fixed order; the record is still produced, because
 * a host that reports nine facts of ten is better known than one that reports
 * none. Throws on an unsupported operating system and when no host name can
 * be determined, since the host name is the record's identity.
 *
 * The record's `changedAt` is its `collectedAt`; {@link reconcile} carries it
 * forward from the previous record when nothing changed.
 */
export async function collectInventory(
  host: InventoryHost,
  opts: CollectOptions,
): Promise<Inventory> {
  if (host.os !== "linux" && host.os !== "darwin") {
    throw new Error(
      `unsupported operating system ${host.os}; node/inventory supports linux and darwin`,
    );
  }
  const t = opts.commandTimeoutMs;
  const p = host.os === "linux"
    ? await linuxFacts(host, t)
    : await darwinFacts(host, t);
  const now = host.now();
  const errors: string[] = [];
  const keep = <T>(what: string, r: Read<T>): T | null => {
    if (r.error !== undefined) errors.push(`${what}: ${r.error}`);
    return r.value;
  };

  // macOS must not fall back to gethostname: with no HostName set it is the
  // DHCP or reverse-DNS name, and a record filed under it is a second host.
  const named = host.os === "darwin"
    ? p.hostname
    : sync(() => fact(host.hostname()));
  if (named.value === null) {
    throw new Error(
      `cannot determine this node's host name${
        named.error ? `: ${named.error}` : ""
      }`,
    );
  }
  const hostname = named.value;
  const bootTime = (): string | null => {
    const boot = keep("boot time", p.bootSeconds);
    if (boot === null) return null;
    // A boot time in the future is a clock or parse fault, not a fact.
    if (boot > 0 && boot * 1000 <= now.getTime() + BOOT_JITTER_MS) {
      return new Date(boot * 1000).toISOString();
    }
    errors.push(`boot time: implausible value ${boot}`);
    return null;
  };
  // Facts are kept in field order, so `errors` reads in that order too.
  const record: Inventory = {
    schema: INVENTORY_SCHEMA,
    hostname,
    os: host.os,
    arch: host.arch,
    distroId: keep("distribution", p.distroId),
    distroVersion: keep("distribution version", p.distroVersion),
    distroVersionFull: keep("distribution point release", p.distroVersionFull),
    distroName: keep("distribution name", p.distroName),
    kernelVersion: keep(
      "kernel version",
      sync(() => fact(host.osRelease())),
    ),
    cpuModel: keep("CPU model", p.cpuModel),
    cpuCount: keep("CPU count", p.cpuCount),
    memoryBytes: keep(
      "memory",
      sync(() => positiveInt(host.memoryTotal(), "memory total")),
    ),
    bootedAt: bootTime(),
    collectedAt: now.toISOString(),
    changedAt: now.toISOString(),
    ...(errors.length > 0 ? { errors } : {}),
  };
  return InventorySchema.parse(record);
}

/**
 * `next`, with what is unchanged since `previous` carried forward: a boot time
 * within {@link BOOT_JITTER_MS} of the previous one keeps the previous value,
 * and `changedAt` stays at the previous record's when no other fact differs.
 * A `previous` that is not a valid record (none yet, another schema) is
 * ignored.
 */
export function reconcile(previous: unknown, next: Inventory): Inventory {
  const prev = InventorySchema.safeParse(previous);
  if (!prev.success) return next;
  const p = prev.data;
  const out = { ...next };
  const facts = out as Record<string, unknown>;
  // A fact that could not be read this run is not a change: it keeps its last
  // known value, and `errors` still says it was not read.
  for (const e of next.errors ?? []) {
    for (const f of ERROR_FIELDS[e.slice(0, e.indexOf(":"))] ?? []) {
      if (facts[f] === null) facts[f] = p[f];
    }
  }
  if (
    p.bootedAt !== null && out.bootedAt !== null &&
    Math.abs(Date.parse(p.bootedAt) - Date.parse(out.bootedAt)) <=
      BOOT_JITTER_MS
  ) {
    out.bootedAt = p.bootedAt;
  }
  out.changedAt = sameFacts(p, out) ? p.changedAt : out.collectedAt;
  return out;
}

/**
 * Whether two records hold the same facts. Timestamps are not facts, and
 * neither is `errors`: a read that failed is carried forward, not a change.
 */
function sameFacts(a: Inventory, b: Inventory): boolean {
  const strip = (
    { collectedAt: _c, changedAt: _d, errors: _e, ...facts }: Inventory,
  ) => canonical(facts);
  return strip(a) === strip(b);
}

/** JSON with object keys sorted at every depth, for order-free comparison. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${
      Object.keys(o).sort().map((k) =>
        `${JSON.stringify(k)}:${canonical(o[k])}`
      ).join(",")
    }}`;
  }
  return JSON.stringify(v) ?? "null";
}

async function linuxFacts(
  host: InventoryHost,
  t: number,
): Promise<PlatformFacts> {
  const [release, cpuModel, cpuCount, bootSeconds] = await Promise.all([
    attempt(() => readOsRelease(host, t)),
    attempt(() => linuxCpuModel(host, t)),
    attempt(async () =>
      positiveInt(
        parseCpuList(
          await host.readTextFile("/sys/devices/system/cpu/online", t),
        ),
        "online CPU count",
      )
    ),
    attempt(async () => parseBtime(await host.readTextFile("/proc/stat", t))),
  ]);
  const r = release.value;
  const fail = release.error;
  // os-release(5) defaults, for a file that omits them.
  const distro = (v: string | undefined): Read<string> =>
    fail !== undefined ? { value: null, error: fail } : checked(v);
  return {
    // Linux's gethostname is the configured name; nothing to override it.
    hostname: { value: null },
    distroId: distro(r?.os.ID ?? "linux"),
    distroVersion: fail !== undefined
      ? { value: null }
      : checked(r?.os.VERSION_ID),
    distroVersionFull: fail !== undefined
      ? { value: null }
      : checked(r ? fullVersion(r.os, r.debianVersion) : undefined),
    distroName: fail !== undefined
      ? { value: null }
      : checked(r?.os.PRETTY_NAME ?? r?.os.NAME ?? "Linux"),
    cpuModel: cpuModel.error !== undefined ? cpuModel : checked(cpuModel.value),
    cpuCount,
    bootSeconds,
  };
}

async function readOsRelease(
  host: InventoryHost,
  t: number,
): Promise<{ os: Record<string, string>; debianVersion?: string }> {
  let os: Record<string, string>;
  try {
    os = parseOsRelease(await host.readTextFile("/etc/os-release", t));
  } catch (first) {
    try {
      os = parseOsRelease(await host.readTextFile("/usr/lib/os-release", t));
    } catch {
      throw first;
    }
  }
  // Debian 13 has DEBIAN_VERSION_FULL; older releases keep the point release
  // only in /etc/debian_version.
  if (os.ID === "debian" && os.DEBIAN_VERSION_FULL === undefined) {
    try {
      return {
        os,
        debianVersion: await host.readTextFile("/etc/debian_version", t),
      };
    } catch {
      // Without it the point release is VERSION_ID: less precise, not wrong.
    }
  }
  return { os };
}

async function linuxCpuModel(
  host: InventoryHost,
  t: number,
): Promise<string | undefined> {
  // x86 names its CPU in /proc/cpuinfo; most ARM kernels do not, and lscpu
  // decodes the implementer and part numbers instead.
  const fromCpuinfo = parseCpuinfoModel(
    await host.readTextFile("/proc/cpuinfo", t),
  );
  if (fromCpuinfo !== null && fromCpuinfo.trim() !== "") return fromCpuinfo;
  let r: CommandResult;
  try {
    r = await host.run("lscpu", [], t);
  } catch (e) {
    // No lscpu (a minimal image): the model is simply unknown.
    if (e instanceof Deno.errors.NotFound) return undefined;
    throw e;
  }
  if (r.code !== 0) {
    throw new Error(`lscpu exited ${r.code}: ${r.stderr.trim()}`);
  }
  return parseLscpuModel(r.stdout) ?? undefined;
}

// Absolute paths: /usr/sbin is not on every PATH (cron's default lacks it),
// and these are fixed parts of macOS.
const SW_VERS = "/usr/bin/sw_vers";
const SYSCTL = "/usr/sbin/sysctl";
const SCUTIL = "/usr/sbin/scutil";

async function darwinFacts(
  host: InventoryHost,
  t: number,
): Promise<PlatformFacts> {
  const [name, vers, cpuModel, cpuCount, bootSeconds] = await Promise.all([
    attempt(() => darwinHostname(host, t)),
    attempt(async () => parseSwVers(await output(host, SW_VERS, [], t))),
    attempt(async () =>
      await output(host, SYSCTL, ["-n", "machdep.cpu.brand_string"], t)
    ),
    attempt(async () =>
      positiveInt(
        Number(
          (await output(host, SYSCTL, ["-n", "hw.logicalcpu"], t)).trim(),
        ),
        "hw.logicalcpu",
      )
    ),
    attempt(async () =>
      parseKernBoottime(
        await output(host, SYSCTL, ["-n", "kern.boottime"], t),
      )
    ),
  ]);
  const v = vers.value;
  const product = v?.ProductName;
  const version = v?.ProductVersion;
  const extra = v?.ProductVersionExtra;
  const fail = vers.error ??
    (v !== null && version === undefined
      ? "sw_vers reported no ProductVersion"
      : undefined);
  return {
    hostname: name.error !== undefined ? name : checked(name.value),
    distroId: fail !== undefined
      ? { value: null, error: fail }
      : { value: "macos" },
    distroVersion: fail !== undefined ? { value: null } : checked(version),
    distroVersionFull: fail !== undefined
      ? { value: null }
      : checked(extra ? `${version} ${extra}` : version),
    distroName: fail !== undefined
      ? { value: null }
      : checked(product ? `${product} ${version}` : `macOS ${version}`),
    cpuModel: cpuModel.error !== undefined ? cpuModel : checked(cpuModel.value),
    cpuCount,
    bootSeconds,
  };
}

/**
 * macOS's configured name: `HostName` when an administrator set one, else
 * `LocalHostName.local`, the Bonjour name. `gethostname` is not used because,
 * with no `HostName` set, macOS takes it from DHCP or reverse DNS, so a laptop
 * changing networks would change identity.
 */
async function darwinHostname(
  host: InventoryHost,
  t: number,
): Promise<string> {
  const configured = await host.run(SCUTIL, ["--get", "HostName"], t);
  if (configured.code === 0 && configured.stdout.trim() !== "") {
    return configured.stdout.trim();
  }
  const local = await output(host, SCUTIL, ["--get", "LocalHostName"], t);
  if (local.trim() === "") throw new Error("scutil reported no LocalHostName");
  return `${local.trim()}.local`;
}

async function output(
  host: InventoryHost,
  cmd: string,
  args: string[],
  t: number,
): Promise<string> {
  const r = await host.run(cmd, args, t);
  if (r.code !== 0) {
    throw new Error(
      `${[cmd, ...args].join(" ")} exited ${r.code}: ${r.stderr.trim()}`,
    );
  }
  return r.stdout;
}

/** A trimmed string fact, or why it cannot be recorded. Absent is not an error. */
function checked(v: string | null | undefined): Read<string> {
  const s = v?.trim() ?? "";
  if (s === "") return { value: null };
  if (s.length > MAX_FIELD) {
    return {
      value: null,
      error: `value of ${s.length} characters exceeds ${MAX_FIELD}`,
    };
  }
  return { value: s };
}

/** `checked` for a value that must be present; throws so it is reported. */
function fact(v: string): string | null {
  const r = checked(v);
  if (r.error !== undefined) throw new Error(r.error);
  return r.value;
}

function positiveInt(n: number, what: string): number {
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`${what} is not a positive integer: ${n}`);
  }
  return n;
}

async function attempt<T>(fn: () => Promise<T | undefined>): Promise<Read<T>> {
  try {
    return { value: (await fn()) ?? null };
  } catch (e) {
    return { value: null, error: message(e) };
  }
}

function sync<T>(fn: () => T | null): Read<T> {
  try {
    return { value: fn() };
  } catch (e) {
    return { value: null, error: message(e) };
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
