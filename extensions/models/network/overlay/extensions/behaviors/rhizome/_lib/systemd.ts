/**
 * Small systemd helpers shared by the VM supervisor and network persistence.
 *
 * @module
 */
import type { Runner } from "./exec.ts";
import { writeIfChanged } from "./exec.ts";

/** Default unit directory for admin-installed units. */
export const SYSTEMD_UNIT_DIR = "/etc/systemd/system";

/** Parsed `systemctl show` properties we care about. */
export interface UnitState {
  /** LoadState (loaded, not-found, ...). */
  loadState: string;
  /** ActiveState (active, inactive, failed, activating, deactivating). */
  activeState: string;
  /** SubState (running, dead, exited, ...). */
  subState: string;
  /** Main PID, 0 when not running. */
  mainPid: number;
  /** Exit status of the main process. */
  execMainStatus: number;
  /** Service result (success, exit-code, signal, timeout, ...). */
  result: string;
  /** UnitFileState (enabled, disabled, ...). */
  unitFileState: string;
  /** Timestamp the unit entered the active state. */
  activeEnterTimestamp: string;
}

/** Parse `systemctl show -p ...` key=value output. */
export function parseShow(out: string): UnitState {
  const kv: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1);
  }
  return {
    loadState: kv.LoadState ?? "unknown",
    activeState: kv.ActiveState ?? "unknown",
    subState: kv.SubState ?? "unknown",
    mainPid: Number(kv.MainPID ?? 0),
    execMainStatus: Number(kv.ExecMainStatus ?? 0),
    result: kv.Result ?? "",
    unitFileState: kv.UnitFileState ?? "",
    activeEnterTimestamp: kv.ActiveEnterTimestamp ?? "",
  };
}

/** systemctl / journalctl wrapper. */
export class Systemd {
  /** Create a wrapper; `unitDir` is overridable for tests. */
  constructor(
    private readonly runner: Runner,
    readonly unitDir: string = SYSTEMD_UNIT_DIR,
  ) {}

  /** Run `systemctl` with args. */
  async systemctl(...args: string[]): Promise<string> {
    return (await this.runner.run("systemctl", args)).stdout;
  }

  /** Write a unit (or drop-in) file if changed. Returns true when changed. */
  async writeUnit(relPath: string, content: string): Promise<boolean> {
    const path = `${this.unitDir}/${relPath}`;
    const dir = path.slice(0, path.lastIndexOf("/"));
    await Deno.mkdir(dir, { recursive: true });
    return await writeIfChanged(path, content);
  }

  /** Remove a unit file or drop-in directory; returns true when something was removed. */
  async removeUnitPath(relPath: string): Promise<boolean> {
    try {
      await Deno.remove(`${this.unitDir}/${relPath}`, { recursive: true });
      return true;
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) return false;
      throw err;
    }
  }

  /** `systemctl daemon-reload`. */
  async daemonReload(): Promise<void> {
    await this.systemctl("daemon-reload");
  }

  /** Read unit state. */
  async show(unit: string): Promise<UnitState> {
    const out = await this.systemctl(
      "show",
      unit,
      "-p",
      "LoadState,ActiveState,SubState,MainPID,ExecMainStatus,Result,UnitFileState,ActiveEnterTimestamp",
    );
    return parseShow(out);
  }

  /** Tail the unit's journal. */
  async journal(unit: string, lines: number): Promise<string> {
    const r = await this.runner.run(
      "journalctl",
      ["-u", unit, "-n", String(lines), "--no-pager", "-o", "short-iso"],
      { allowFailure: true },
    );
    return r.stdout;
  }
}
