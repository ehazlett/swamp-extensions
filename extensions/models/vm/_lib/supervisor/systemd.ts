/**
 * systemd-backed {@link Supervisor}: one template unit `vm@.service` plus a
 * per-instance drop-in calling `nox-host vm <step>` with the VM's
 * launch.json.
 * Units are persistent (not transient), so they can be enabled for boot.
 *
 * Before vm's own names a VM's unit was `nox-vm@<vm>`. systemd can't rename
 * a running unit, so a VM moves to `vm@<vm>` when it isn't running: at its
 * next prepare or start, or when `host install` moves the host. A running VM
 * stays on its old unit until then; the host move gives it its `vm@` drop-in
 * and moves its start at boot there, so after a reboot it runs as `vm@<vm>`.
 * Every method finds whichever unit the VM is on ({@link unitOf}).
 *
 * @module
 */
import type { Runner } from "../../../_lib/host/exec.ts";
import { pathExists, writeIfChanged } from "../../../_lib/host/exec.ts";
import { Systemd, type UnitState } from "../../../_lib/host/systemd.ts";
import {
  DEFAULT_DATA_DIR,
  hostRoots,
  OLD_DATA_DIR,
  OLD_OPT_DIR,
  OPT_DIR,
} from "../../../_lib/host/paths.ts";
import { HOST_BIN, requireHost } from "../migrate.ts";
import type {
  LaunchSpec,
  ProcessState,
  ProcessStatus,
  Supervisor,
  SupervisorHandle,
} from "./types.ts";

/** Template unit name prefix. */
export const VM_UNIT_PREFIX = "vm@";
/** The prefix before vm's own names. */
export const OLD_VM_UNIT_PREFIX = "nox-vm@";

/** Template unit body. Instance-specific paths come from the drop-in. */
export const VM_TEMPLATE_UNIT = `# Managed by @ehazlett/vm — do not edit.
[Unit]
Description=VM %i
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
KillMode=mixed
KillSignal=SIGTERM
Restart=no
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
`;

/** systemd unit name for a VM. */
export function unitName(vm: string): string {
  return `${VM_UNIT_PREFIX}${vm}.service`;
}

/** The VM's unit name before vm's own names. */
export function oldUnitName(vm: string): string {
  return `${OLD_VM_UNIT_PREFIX}${vm}.service`;
}

/** The VM a unit name (either prefix, with or without `.service`) is for. */
export function vmOfUnit(ref: string): string {
  return ref.replace(/^(nox-vm|vm)@/, "").replace(/\.service$/, "");
}

/**
 * A drop-in's text with the old roots changed to the new ones, for each new
 * root that exists here (after the host moved: both reach the same files).
 */
export function newRootSpelling(
  text: string,
  exists: (p: string) => boolean = hostRoots.exists,
): string {
  let out = text;
  if (exists(OPT_DIR)) out = out.replaceAll(`${OLD_OPT_DIR}/`, `${OPT_DIR}/`);
  if (exists(DEFAULT_DATA_DIR)) {
    out = out.replaceAll(`${OLD_DATA_DIR}/`, `${DEFAULT_DATA_DIR}/`);
  }
  return out;
}

/** Is a unit in this state up (running, starting or stopping)? */
function up(s: UnitState): boolean {
  return s.activeState !== "inactive" && s.activeState !== "failed" &&
    s.loadState !== "not-found" && s.activeState !== "unknown";
}

/** Render the per-instance drop-in: each step is `nox-host vm <step> launch.json`. */
export function renderDropIn(spec: LaunchSpec, hostBin: string): string {
  const step = (s: string) => `${hostBin} vm ${s} ${spec.workDir}/launch.json`;
  return `# Managed by @ehazlett/vm — do not edit.
[Service]
WorkingDirectory=${spec.workDir}
${
    spec.launch.volumes
      ? `ExecStartPre=/bin/sh ${spec.workDir}/volumes-up.sh\n`
      : ""
  }ExecStartPre=${step("prestart")}
ExecStart=${step("run")}
ExecStop=${step("stop")}
ExecStopPost=${step("poststop")}
ExecStopPost=${step("afterstop")}
TimeoutStopSec=${spec.stopTimeoutSeconds}
`;
}

/** launch.json for nox-host (host/nox-host vm.go Launch). */
export function renderLaunch(spec: LaunchSpec): string {
  const l = spec.launch;
  return JSON.stringify(
    {
      version: 1,
      name: spec.name,
      command: spec.command,
      apiSocket: l.apiSocket,
      vsockSocket: l.vsockSocket,
      nics: l.nics,
      stopTimeoutSeconds: l.stopTimeoutSeconds,
      disks: l.disks,
    },
    null,
    2,
  ) + "\n";
}

/** The VM steps nox-host must offer. */
const HOST_VM_STEPS = ["prestart", "run", "stop", "poststop", "afterstop"];

/** The step scripts a VM dir had before nox-host ran its steps. */
const SCRIPT_FILES = [
  "run.sh",
  "prestart.sh",
  "stop.sh",
  "poststop.sh",
  "afterstop.sh",
];

function mapState(active: string, load: string): ProcessState {
  // A template instance whose drop-in was removed loads as "bad-setting"
  // (no ExecStart): treat it, like a missing unit, as absent.
  if (load === "not-found" || load === "bad-setting") return "absent";
  switch (active) {
    case "active":
      return "running";
    case "activating":
    case "reloading":
      return "starting";
    case "deactivating":
      return "stopping";
    case "failed":
      return "failed";
    default:
      return "stopped";
  }
}

/** A stopped VM's unit moved off its old name (see {@link SystemdSupervisor.moveUnit}). */
export interface UnitMove {
  vm: string;
  /** What happened: moved (stopped), staged (running: new drop-in, boot start moved), or none. */
  action: "moved" | "staged" | "none";
}

/** {@link Supervisor} implemented with systemd units. */
export class SystemdSupervisor implements Supervisor {
  /** Supervisor kind. */
  readonly kind = "systemd" as const;
  private readonly sd: Systemd;
  private readonly runner: Runner;

  /** Create a systemd supervisor; `unitDir` is overridable for tests, as is nox-host's path. */
  constructor(
    runner: Runner,
    unitDir?: string,
    private readonly hostBinPath: string = HOST_BIN,
    private readonly rootExists: (p: string) => boolean = hostRoots.exists,
  ) {
    this.sd = new Systemd(runner, unitDir);
    this.runner = runner;
  }

  /** nox-host must run the VM's steps here (asked once per supervisor). */
  private hostChecked: Promise<void> | null = null;
  private requireNoxHost(): Promise<void> {
    this.hostChecked ??= requireHost(
      this.runner,
      "vm",
      HOST_VM_STEPS,
      this.hostBinPath,
    );
    return this.hostChecked;
  }

  private checkKind(h: SupervisorHandle): string {
    if (h.kind !== "systemd") {
      throw new Error(`not a systemd handle: ${h.kind}`);
    }
    return vmOfUnit(h.ref);
  }

  private dropInDir(unit: string): string {
    return `${this.sd.unitDir}/${unit}.d`;
  }

  /**
   * The unit a VM is on: its old `nox-vm@` one while that has a drop-in and
   * either runs or is all it has; else `vm@<vm>`.
   */
  async unitOf(vm: string): Promise<string> {
    const old = oldUnitName(vm);
    if (!(await pathExists(this.dropInDir(old)))) return unitName(vm);
    if (!(await pathExists(this.dropInDir(unitName(vm))))) return old;
    return up(await this.sd.show(old)) ? old : unitName(vm);
  }

  private async unit(h: SupervisorHandle): Promise<string> {
    return await this.unitOf(this.checkKind(h));
  }

  /**
   * Move a VM off its old unit name (no-op without one). Stopped: its
   * drop-in moves to `vm@<vm>` (old roots spelled as the new ones where they
   * exist), start at boot with it, and the old unit goes. Running: it keeps
   * its old unit, but gets the `vm@` drop-in and its start at boot moves
   * there, so it comes back on the new name after a reboot or its next
   * start. On a failure the step is undone and the error raised.
   */
  async moveUnit(vm: string): Promise<UnitMove> {
    const old = oldUnitName(vm), next = unitName(vm);
    const oldConf = `${this.dropInDir(old)}/10-launch.conf`;
    let text: string;
    try {
      text = await Deno.readTextFile(oldConf);
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) {
        // A drop-in dir without the launch drop-in (or none at all): nothing runs from it.
        if (await this.sd.removeUnitPath(`${old}.d`)) {
          await this.sd.daemonReload();
          await this.dropOldTemplate();
        }
        return { vm, action: "none" };
      }
      throw err;
    }
    const st = await this.sd.show(old);
    const running = up(st);
    const enabled = st.unitFileState === "enabled";
    const hadNew = await pathExists(this.dropInDir(next));
    const nextConf = `${next}.d/10-launch.conf`;
    const prevNext = hadNew
      ? await Deno.readTextFile(`${this.sd.unitDir}/${nextConf}`).catch(() =>
        null
      )
      : null;
    const undo: Array<() => Promise<unknown>> = [];
    try {
      if (
        await this.sd.writeUnit(`${VM_UNIT_PREFIX}.service`, VM_TEMPLATE_UNIT)
      ) {
        undo.push(() => this.sd.removeUnitPath(`${VM_UNIT_PREFIX}.service`));
      }
      // A running VM's new drop-in keeps whatever a prepare already gave it.
      if (!running || prevNext === null) {
        await this.sd.writeUnit(
          nextConf,
          newRootSpelling(text, this.rootExists),
        );
        undo.push(() =>
          prevNext === null
            ? this.sd.removeUnitPath(`${next}.d`)
            : this.sd.writeUnit(nextConf, prevNext)
        );
      }
      await this.sd.daemonReload();
      if (enabled) {
        await this.sd.systemctl("enable", "--quiet", next);
        undo.push(() => this.sd.systemctl("disable", "--quiet", next));
        await this.sd.systemctl("disable", "--quiet", old);
        undo.push(() => this.sd.systemctl("enable", "--quiet", old));
      }
      if (running) return { vm, action: "staged" };
      await this.sd.systemctl("reset-failed", old).catch(() => "");
      await this.sd.removeUnitPath(`${old}.d`);
      undo.push(() => this.sd.writeUnit(`${old}.d/10-launch.conf`, text));
      await this.sd.daemonReload();
    } catch (err) {
      for (const u of undo.reverse()) await u().catch(() => {});
      await this.sd.daemonReload().catch(() => {});
      throw new Error(
        `${old} -> ${next} failed (${(err as Error).message}); undone`,
      );
    }
    await this.dropOldTemplate();
    return { vm, action: "moved" };
  }

  /**
   * Whether a VM's unit move is as far as it goes while the VM runs: it still
   * runs on its old unit, and its new unit is in place to start it from now
   * on. A later install changes nothing for it; it moves when it next starts.
   */
  async staged(vm: string): Promise<boolean> {
    if (!(await pathExists(`${this.dropInDir(unitName(vm))}/10-launch.conf`))) {
      return false;
    }
    return up(await this.sd.show(oldUnitName(vm)));
  }

  /** The VMs still with an old-named drop-in. */
  async oldUnits(): Promise<string[]> {
    return await this.namesWith(OLD_VM_UNIT_PREFIX);
  }

  /** Remove the old template once no VM unit uses it. */
  private async dropOldTemplate(): Promise<void> {
    if ((await this.oldUnits()).length) return;
    if (await this.sd.removeUnitPath(`${OLD_VM_UNIT_PREFIX}.service`)) {
      await this.sd.daemonReload();
    }
  }

  async install(): Promise<void> {
    if (
      await this.sd.writeUnit(`${VM_UNIT_PREFIX}.service`, VM_TEMPLATE_UNIT)
    ) {
      await this.sd.daemonReload();
    }
  }

  async prepare(spec: LaunchSpec): Promise<SupervisorHandle> {
    await this.requireNoxHost();
    await Deno.mkdir(spec.workDir, { recursive: true });
    await writeIfChanged(
      `${spec.workDir}/launch.json`,
      renderLaunch(spec),
      0o600,
    );
    const old = oldUnitName(spec.name);
    const oldRunning = (await pathExists(this.dropInDir(old))) &&
      up(await this.sd.show(old));
    // A stopped VM leaves its old unit now; a running one keeps it until it stops.
    if (!oldRunning) await this.moveUnit(spec.name);
    const unit = unitName(spec.name);
    const t = await this.sd.writeUnit(
      `${VM_UNIT_PREFIX}.service`,
      VM_TEMPLATE_UNIT,
    );
    const dropIn = renderDropIn(spec, this.hostBinPath);
    // A running VM's unit switches in place: systemd uses the new steps from its next stop or start.
    const d = await this.sd.writeUnit(`${unit}.d/10-launch.conf`, dropIn);
    const o = oldRunning &&
      await this.sd.writeUnit(`${old}.d/10-launch.conf`, dropIn);
    if (t || d || o) await this.sd.daemonReload();
    for (const f of SCRIPT_FILES) {
      await Deno.remove(`${spec.workDir}/${f}`).catch(() => {});
    }
    const h: SupervisorHandle = {
      kind: "systemd",
      ref: oldRunning ? old : unit,
    };
    // Its start at boot is the new unit's, even while it runs on the old one.
    await this.setAutostart(h, spec.autostart);
    return h;
  }

  async start(h: SupervisorHandle): Promise<void> {
    const vm = this.checkKind(h);
    const old = oldUnitName(vm);
    // A VM still on its old unit, stopped: it starts on the new one.
    if (
      (await pathExists(this.dropInDir(old))) && !up(await this.sd.show(old))
    ) await this.moveUnit(vm);
    await this.sd.systemctl("start", await this.unitOf(vm));
  }

  async stop(h: SupervisorHandle): Promise<void> {
    await this.sd.systemctl("stop", await this.unit(h));
  }

  async kill(h: SupervisorHandle): Promise<void> {
    const unit = await this.unit(h);
    // Signal the VMM directly (ExecStop would ask the guest again and wait).
    await this.sd.systemctl("kill", "--signal=SIGTERM", unit).catch(() => {});
    for (let i = 0; i < 10; i++) {
      const st = mapState((await this.sd.show(unit)).activeState, "loaded");
      if (st !== "running" && st !== "stopping" && st !== "starting") break;
      await new Promise((r) => setTimeout(r, 500));
    }
    await this.sd.systemctl("kill", "--signal=SIGKILL", unit).catch(() => {});
    // Settles the unit (runs ExecStopPost if it hasn't) without ExecStop: the process is gone.
    await this.sd.systemctl("stop", unit);
  }

  async status(h: SupervisorHandle): Promise<ProcessStatus> {
    const vm = this.checkKind(h);
    const unit = await this.unitOf(vm);
    const s = await this.sd.show(unit);
    const boot = await this.bootUnit(vm);
    const state = mapState(s.activeState, s.loadState);
    return {
      state,
      pid: s.mainPid > 0 ? s.mainPid : undefined,
      exitCode: state === "running" ? undefined : s.execMainStatus,
      detail: s.result || undefined,
      autostart: (boot === unit ? s : await this.sd.show(boot))
        .unitFileState === "enabled",
      ref: unit,
    };
  }

  /** The unit that starts the VM at boot: `vm@<vm>` once it has a drop-in, else the old one if it has. */
  private async bootUnit(vm: string): Promise<string> {
    if (await pathExists(this.dropInDir(unitName(vm)))) return unitName(vm);
    return (await pathExists(this.dropInDir(oldUnitName(vm))))
      ? oldUnitName(vm)
      : unitName(vm);
  }

  async logs(h: SupervisorHandle, lines: number): Promise<string> {
    return await this.sd.journal(await this.unit(h), lines);
  }

  async setAutostart(h: SupervisorHandle, on: boolean): Promise<void> {
    const vm = this.checkKind(h);
    const boot = await this.bootUnit(vm);
    await this.sd.systemctl(on ? "enable" : "disable", "--quiet", boot);
    if (
      boot !== oldUnitName(vm) &&
      await pathExists(this.dropInDir(oldUnitName(vm)))
    ) {
      await this.sd.systemctl("disable", "--quiet", oldUnitName(vm));
    }
  }

  async remove(h: SupervisorHandle): Promise<void> {
    const vm = this.checkKind(h);
    let changed = false;
    for (const unit of [oldUnitName(vm), unitName(vm)]) {
      const s = await this.sd.show(unit);
      if (s.loadState !== "not-found" && s.loadState !== "bad-setting") {
        if (s.activeState !== "inactive" && s.activeState !== "failed") {
          await this.sd.systemctl("stop", unit);
        }
        await this.sd.systemctl("disable", "--quiet", unit);
        await this.sd.systemctl("reset-failed", unit).catch(() => "");
      }
      if (await this.sd.removeUnitPath(`${unit}.d`)) changed = true;
    }
    if (changed) await this.sd.daemonReload();
    await this.dropOldTemplate();
  }

  private async namesWith(prefix: string): Promise<string[]> {
    const names: string[] = [];
    const re = new RegExp(`^${prefix}(.+)\\.service\\.d$`);
    try {
      for await (const e of Deno.readDir(this.sd.unitDir)) {
        const m = e.name.match(re);
        if (m && e.isDirectory) names.push(m[1]);
      }
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
    return names.sort();
  }

  async list(): Promise<string[]> {
    return [
      ...new Set([
        ...await this.namesWith(VM_UNIT_PREFIX),
        ...await this.namesWith(OLD_VM_UNIT_PREFIX),
      ]),
    ].sort();
  }
}
