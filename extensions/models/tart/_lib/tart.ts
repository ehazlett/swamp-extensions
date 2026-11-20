/**
 * The `tart` command line: reading VMs as JSON and changing them, with every
 * call bounded in time and pointed at one Tart data directory.
 *
 * @module
 */
import { z } from "npm:zod@4";
import type { CommandResult, RunOptions } from "../../_lib/command.ts";

/** Runs a command without a shell; must reject once `timeoutMs` elapses. */
export type Runner = (
  cmd: string,
  args: string[],
  timeoutMs: number,
  opts?: RunOptions,
) => Promise<CommandResult>;

/** A VM's run state, as Tart reports it. */
export type TartState = "running" | "stopped" | "suspended";

/**
 * One entry of `tart list --format json`. Tart lists both local VMs
 * (`Source: "local"`) and cached OCI images (`Source: "OCI"`).
 */
const ListEntrySchema = z.object({
  Name: z.string(),
  Source: z.string(),
  Disk: z.number().optional(),
  Size: z.number().optional(),
  SizeOnDisk: z.number().optional(),
  Running: z.boolean(),
  State: z.string().optional(),
  Accessed: z.string().optional(),
}).passthrough();

/** What `tart get <vm> --format json` reports. */
const GetSchema = z.object({
  OS: z.string(),
  CPU: z.number().int(),
  Memory: z.number().int(),
  Disk: z.number().int(),
  DiskFormat: z.string().optional(),
  Size: z.string().optional(),
  Display: z.string().optional(),
  Running: z.boolean(),
  State: z.string().optional(),
}).passthrough();

/** A local VM as listed. */
export type TartListEntry = {
  name: string;
  source: "local" | "oci";
  state: TartState;
  diskGb: number | null;
  /** The disk's allocated size, in GB. */
  sizeGb: number | null;
  sizeOnDiskGb: number | null;
  /** When Tart last used it (ISO 8601), if it says. */
  accessed: string | null;
};

/** A local VM's configuration and state. */
export type TartVm = {
  os: "darwin" | "linux";
  cpu: number;
  memoryMb: number;
  diskGb: number;
  display: string | null;
  state: TartState;
};

/**
 * The state from Tart's `State` field, which newer releases report, else from
 * `Running`. Older releases have no `suspended`: a suspended VM reads as not
 * running.
 */
export function stateOf(running: boolean, state?: string): TartState {
  const s = state?.toLowerCase();
  if (s === "running" || s === "stopped" || s === "suspended") return s;
  return running ? "running" : "stopped";
}

/** Parse `tart list --format json`. */
export function parseList(text: string): TartListEntry[] {
  const raw = z.array(ListEntrySchema).parse(JSON.parse(text));
  return raw.map((e) => ({
    name: e.Name,
    source: e.Source.toLowerCase() === "local" ? "local" : "oci",
    state: stateOf(e.Running, e.State),
    diskGb: e.Disk ?? null,
    sizeGb: e.Size ?? null,
    sizeOnDiskGb: e.SizeOnDisk ?? null,
    accessed: e.Accessed ?? null,
  }));
}

/** Parse `tart get <vm> --format json`. */
export function parseGet(text: string): TartVm {
  const g = GetSchema.parse(JSON.parse(text));
  const os = g.OS.toLowerCase();
  if (os !== "darwin" && os !== "linux") {
    throw new Error(`tart get reported an unknown OS ${g.OS}`);
  }
  return {
    os,
    cpu: g.CPU,
    memoryMb: g.Memory,
    diskGb: g.Disk,
    display: g.Display ?? null,
    state: stateOf(g.Running, g.State),
  };
}

/** The settings `tart set` can change. */
export type TartSettings = {
  cpu?: number;
  memoryMb?: number;
  diskGb?: number;
  display?: string;
};

/** Arguments for `tart set` that make `have` into `want`; empty if it is. */
export function setArgs(have: TartVm, want: TartSettings): string[] {
  const a: string[] = [];
  if (want.cpu !== undefined && want.cpu !== have.cpu) {
    a.push("--cpu", String(want.cpu));
  }
  if (want.memoryMb !== undefined && want.memoryMb !== have.memoryMb) {
    a.push("--memory", String(want.memoryMb));
  }
  if (want.diskGb !== undefined && want.diskGb !== have.diskGb) {
    a.push("--disk-size", String(want.diskGb));
  }
  if (want.display !== undefined && want.display !== have.display) {
    a.push("--display", want.display);
  }
  return a;
}

/** A failed `tart` call. */
export class TartError extends Error {
  constructor(args: string[], r: CommandResult) {
    super(
      `tart ${args.join(" ")} exited ${r.code}: ${
        (r.stderr.trim() || r.stdout.trim()).slice(-2000)
      }`,
    );
    this.name = "TartError";
  }
}

/** How to reach one Tart installation. */
export type TartConfig = {
  /** Absolute path of the `tart` binary. */
  path: string;
  /** `TART_HOME`; null uses Tart's default (`~/.tart`). */
  home: string | null;
  /** Upper bound on reads and quick changes. */
  timeoutMs: number;
};

/** The `tart` CLI for one data directory. */
export class Tart {
  constructor(private run: Runner, readonly cfg: TartConfig) {}

  /** The environment every call (and the launchd job) runs with. */
  env(): Record<string, string> {
    return this.cfg.home ? { TART_HOME: this.cfg.home } : {};
  }

  async call(args: string[], timeoutMs = this.cfg.timeoutMs): Promise<string> {
    const r = await this.run(this.cfg.path, args, timeoutMs, {
      env: this.env(),
    });
    if (r.code !== 0) throw new TartError(args, r);
    return r.stdout;
  }

  async version(): Promise<string> {
    return (await this.call(["--version"])).trim();
  }

  async list(): Promise<TartListEntry[]> {
    return parseList(await this.call(["list", "--format", "json"]));
  }

  /** A local VM, or null when there is none by that name. */
  async find(name: string): Promise<TartListEntry | null> {
    return (await this.list()).find((e) =>
      e.source === "local" && e.name === name
    ) ?? null;
  }

  async get(name: string): Promise<TartVm> {
    return parseGet(await this.call(["get", name, "--format", "json"]));
  }

  /** Pull an OCI image into Tart's cache. */
  async pull(image: string, timeoutMs: number): Promise<void> {
    await this.call(["pull", image], timeoutMs);
  }

  /** Clone `source` (an OCI reference, pulled if not cached, or a local VM). */
  async clone(source: string, name: string, timeoutMs: number): Promise<void> {
    await this.call(["clone", source, name], timeoutMs);
  }

  /** Rename a local VM. */
  async rename(name: string, to: string): Promise<void> {
    await this.call(["rename", name, to]);
  }

  async set(name: string, args: string[]): Promise<void> {
    if (args.length > 0) await this.call(["set", name, ...args]);
  }

  /** Shut the guest down, forcing it off after `timeoutS`. */
  async stop(name: string, timeoutS: number): Promise<void> {
    await this.call(
      ["stop", name, "--timeout", String(timeoutS)],
      this.cfg.timeoutMs + timeoutS * 1000,
    );
  }

  async suspend(name: string): Promise<void> {
    await this.call(["suspend", name], Math.max(this.cfg.timeoutMs, 120_000));
  }

  async delete(name: string): Promise<void> {
    await this.call(["delete", name], Math.max(this.cfg.timeoutMs, 120_000));
  }

  /**
   * The VM's IP address, waiting up to `waitS` for it to boot far enough to
   * have one; null when it has none yet.
   */
  async ip(
    name: string,
    waitS: number,
    resolver: IpResolver,
  ): Promise<string | null> {
    const args = ["ip", name, "--wait", String(waitS), "--resolver", resolver];
    const r = await this.run(
      this.cfg.path,
      args,
      this.cfg.timeoutMs + waitS * 1000,
      { env: this.env() },
    );
    const ip = r.stdout.trim();
    if (r.code === 0 && ip !== "") return ip;
    // Tart exits non-zero both when there is no address yet and when the VM
    // is missing or stopped; the caller has already read which.
    return null;
  }

  /**
   * Run `argv` in the running VM through the Tart Guest Agent. Resolves with
   * the guest command's exit code and output, whatever the code. Tart itself
   * exits 125 when the command cannot be started (not found, or no agent).
   * A timeout kills `tart exec` only: the guest's command keeps running.
   * `stdin`, when given, is the command's standard input: for secrets, which
   * would show in the Mac's process list as arguments.
   */
  async exec(
    name: string,
    argv: string[],
    timeoutMs: number,
    stdin?: string,
  ): Promise<CommandResult> {
    if (argv.length === 0 || argv[0].startsWith("-")) {
      // tart exec has no "--": a leading "-" would be read as its option.
      throw new Error(`a guest command must not start with "-": ${argv[0]}`);
    }
    // -i passes standard input on to the guest's command.
    const args = stdin === undefined
      ? ["exec", name, ...argv]
      : ["exec", "-i", name, ...argv];
    return await this.run(this.cfg.path, args, timeoutMs, {
      env: this.env(),
      stdin,
    });
  }
}

/** How `tart ip` finds a VM's address. */
export type IpResolver = "dhcp" | "arp" | "agent";
