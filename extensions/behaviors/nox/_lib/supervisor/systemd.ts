/**
 * systemd-backed {@link Supervisor}: one template unit `nox-vm@.service`
 * plus a per-instance drop-in pointing at scripts in the VM's runtime dir.
 * Units are persistent (not transient), so they can be enabled for boot.
 *
 * @module
 */
import type { Runner } from "../exec.ts";
import { pathExists, shQuote, writeIfChanged } from "../exec.ts";
import { Systemd } from "../systemd.ts";
import { HOST_BIN } from "../migrate.ts";
import type {
  LaunchSpec,
  ProcessState,
  ProcessStatus,
  Supervisor,
  SupervisorHandle,
} from "./types.ts";

/** Template unit name prefix. */
export const VM_UNIT_PREFIX = "nox-vm@";

/** Template unit body. Instance-specific paths come from the drop-in. */
export const VM_TEMPLATE_UNIT = `# Managed by @ehazlett/nox — do not edit.
[Unit]
Description=nox VM %i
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

/**
 * Render the per-instance drop-in: with `hostBin`, each step is
 * `nox-host vm <step> launch.json`; without, the generated scripts.
 */
export function renderDropIn(spec: LaunchSpec, hostBin: string | null = null): string {
  const step = hostBin
    ? (s: string) => `${hostBin} vm ${s} ${spec.workDir}/launch.json`
    : (s: string) => `${spec.workDir}/${s}.sh`;
  return `# Managed by @ehazlett/nox — do not edit.
[Service]
WorkingDirectory=${spec.workDir}
ExecStartPre=${step("prestart")}
ExecStart=${step("run")}
${spec.gracefulStop ? `ExecStop=${step("stop")}\n` : ""}ExecStopPost=${step("poststop")}
${spec.afterStop ? `ExecStopPost=${step("afterstop")}\n` : ""}TimeoutStopSec=${spec.stopTimeoutSeconds}
`;
}

/** launch.json for nox-host (host/nox-host vm.go Launch). */
export function renderLaunch(spec: LaunchSpec): string {
  const l = spec.launch!;
  return JSON.stringify({
    version: 1,
    name: spec.name,
    command: spec.command,
    apiSocket: l.apiSocket,
    vsockSocket: l.vsockSocket,
    nics: l.nics,
    stopTimeoutSeconds: l.stopTimeoutSeconds,
    disks: l.disks,
  }, null, 2) + "\n";
}

/** The VM steps nox-host must offer before a unit uses it. */
const HOST_VM_STEPS = ["prestart", "run", "stop", "poststop", "afterstop"];

/** Can this host's nox-host run a VM's steps? (`nox-host caps`; a build without it can't.) */
export async function hostRunsVms(runner: Runner, bin = HOST_BIN): Promise<boolean> {
  if (!(await pathExists(bin))) return false;
  const r = await runner.run(bin, ["caps"], { allowFailure: true });
  if (r.code !== 0) return false;
  try {
    const vm = (JSON.parse(r.stdout) as { areas?: Record<string, string[]> }).areas?.vm ?? [];
    return HOST_VM_STEPS.every((s) => vm.includes(s));
  } catch {
    return false;
  }
}

/** Render `run.sh`, which execs the VMM so systemd supervises it directly. */
export function renderRunScript(command: string[]): string {
  return `#!/bin/sh\n# Managed by @ehazlett/nox — do not edit.\nexec ${
    command.map(shQuote).join(" \\\n  ")
  }\n`;
}

function lenient(body: string): string {
  return `#!/bin/sh\n# Managed by @ehazlett/nox — do not edit.\n${body}\nexit 0\n`;
}

function script(body: string): string {
  return `#!/bin/sh\n# Managed by @ehazlett/nox — do not edit.\nset -eu\n${body}\n`;
}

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

/** {@link Supervisor} implemented with systemd units. */
export class SystemdSupervisor implements Supervisor {
  /** Supervisor kind. */
  readonly kind = "systemd" as const;
  private readonly sd: Systemd;
  private readonly runner: Runner;
  private hostBin: Promise<string | null> | null = null;

  /** Create a systemd supervisor; `unitDir` is overridable for tests, as is nox-host's path. */
  constructor(runner: Runner, unitDir?: string, private readonly hostBinPath: string = HOST_BIN) {
    this.sd = new Systemd(runner, unitDir);
    this.runner = runner;
  }

  /** nox-host's path when it can run VMs' steps here, else null (asked once per supervisor). */
  private noxHost(): Promise<string | null> {
    this.hostBin ??= hostRunsVms(this.runner, this.hostBinPath).then((ok) => (ok ? this.hostBinPath : null));
    return this.hostBin;
  }

  private unit(h: SupervisorHandle): string {
    if (h.kind !== "systemd") throw new Error(`not a systemd handle: ${h.kind}`);
    return h.ref;
  }

  async install(): Promise<void> {
    if (await this.sd.writeUnit(`${VM_UNIT_PREFIX}.service`, VM_TEMPLATE_UNIT)) {
      await this.sd.daemonReload();
    }
  }

  async prepare(spec: LaunchSpec): Promise<SupervisorHandle> {
    await Deno.mkdir(spec.workDir, { recursive: true });
    await writeIfChanged(`${spec.workDir}/run.sh`, renderRunScript(spec.command), 0o755);
    await writeIfChanged(`${spec.workDir}/prestart.sh`, script(spec.preStart), 0o755);
    await writeIfChanged(`${spec.workDir}/poststop.sh`, script(spec.postStop), 0o755);
    // Not set -e: a stop helper must never fail the stop.
    if (spec.gracefulStop) await writeIfChanged(`${spec.workDir}/stop.sh`, lenient(spec.gracefulStop), 0o755);
    if (spec.afterStop) await writeIfChanged(`${spec.workDir}/afterstop.sh`, lenient(spec.afterStop), 0o755);
    // The same steps for nox-host, used where it can run them (the scripts stay for a host without).
    const host = spec.launch ? await this.noxHost() : null;
    if (spec.launch) await writeIfChanged(`${spec.workDir}/launch.json`, renderLaunch(spec), 0o600);
    const unit = unitName(spec.name);
    const t = await this.sd.writeUnit(`${VM_UNIT_PREFIX}.service`, VM_TEMPLATE_UNIT);
    const d = await this.sd.writeUnit(`${unit}.d/10-launch.conf`, renderDropIn(spec, host));
    if (t || d) await this.sd.daemonReload();
    const h: SupervisorHandle = { kind: "systemd", ref: unit };
    await this.setAutostart(h, spec.autostart);
    return h;
  }

  async start(h: SupervisorHandle): Promise<void> {
    await this.sd.systemctl("start", this.unit(h));
  }

  async stop(h: SupervisorHandle): Promise<void> {
    await this.sd.systemctl("stop", this.unit(h));
  }

  async kill(h: SupervisorHandle): Promise<void> {
    const unit = this.unit(h);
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
    const s = await this.sd.show(this.unit(h));
    const state = mapState(s.activeState, s.loadState);
    return {
      state,
      pid: s.mainPid > 0 ? s.mainPid : undefined,
      exitCode: state === "running" ? undefined : s.execMainStatus,
      detail: s.result || undefined,
      autostart: s.unitFileState === "enabled",
    };
  }

  async logs(h: SupervisorHandle, lines: number): Promise<string> {
    return await this.sd.journal(this.unit(h), lines);
  }

  async setAutostart(h: SupervisorHandle, on: boolean): Promise<void> {
    await this.sd.systemctl(on ? "enable" : "disable", "--quiet", this.unit(h));
  }

  async remove(h: SupervisorHandle): Promise<void> {
    const unit = this.unit(h);
    const s = await this.sd.show(unit);
    if (s.loadState !== "not-found" && s.loadState !== "bad-setting") {
      if (s.activeState !== "inactive" && s.activeState !== "failed") {
        await this.sd.systemctl("stop", unit);
      }
      await this.sd.systemctl("disable", "--quiet", unit);
      await this.sd.systemctl("reset-failed", unit).catch(() => "");
    }
    if (await this.sd.removeUnitPath(`${unit}.d`)) await this.sd.daemonReload();
  }

  async list(): Promise<string[]> {
    const names: string[] = [];
    try {
      for await (const e of Deno.readDir(this.sd.unitDir)) {
        const m = e.name.match(/^nox-vm@(.+)\.service\.d$/);
        if (m && e.isDirectory) names.push(m[1]);
      }
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
    return names.sort();
  }
}
