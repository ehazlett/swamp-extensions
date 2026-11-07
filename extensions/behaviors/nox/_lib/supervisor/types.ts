/**
 * Process supervisor abstraction for long-running VMM processes.
 *
 * A supervisor owns the cloud-hypervisor process lifecycle so VMs outlive the
 * swamp method execution that started them. The handle it returns is stored in
 * the VM's data; later methods always use the recorded `kind`, never the
 * current default, so a VM keeps its supervisor if defaults change.
 *
 * @module
 */
import { z } from "npm:zod@4";

/** Supported supervisor kinds. Add new kinds here and in `mod.ts`. */
export const SupervisorKind = z.enum(["systemd"]);
/** Supervisor kind. */
export type SupervisorKind = z.infer<typeof SupervisorKind>;

/** Persisted reference to a supervised process. */
export const SupervisorHandleSchema = z.object({
  kind: SupervisorKind,
  /** Implementation-specific id (e.g. a systemd unit name). */
  ref: z.string(),
});
/** Persisted reference to a supervised process. */
export type SupervisorHandle = z.infer<typeof SupervisorHandleSchema>;

/** What to run and how. */
export interface LaunchSpec {
  /** Instance name (VM name). */
  name: string;
  /** Working directory; launch scripts are written here. */
  workDir: string;
  /** argv; argv[0] is the binary. */
  command: string[];
  /** Shell script body run (as root) before the process starts. */
  preStart: string;
  /** Shell script body run after the process exits (always). */
  postStop: string;
  /**
   * Shell script body run to stop the process gracefully before it is
   * signalled (e.g. ACPI shutdown, then wait). $MAINPID is the process.
   */
  gracefulStop?: string;
  /** Shell script body run after postStop (e.g. flush the VM's disk files). */
  afterStop?: string;
  /**
   * The same steps as data, for nox-host (`nox-host vm …` reads them from
   * launch.json in workDir). Where nox-host can run VMs the unit calls it;
   * elsewhere the shell script bodies above are used.
   */
  launch?: LaunchConfig;
  /** Start automatically at host boot. */
  autostart: boolean;
  /** Seconds the supervisor waits after SIGTERM before SIGKILL. */
  stopTimeoutSeconds: number;
}

/** What nox-host needs to run a VM's steps (written to launch.json beside the command). */
export interface LaunchConfig {
  apiSocket: string;
  vsockSocket: string;
  /** Each NIC's tap, the bridge it goes on, and whether its port is isolated. */
  nics: { tap: string; bridge: string; isolated: boolean }[];
  /** Disk files flushed after the VMM stops. */
  disks: string[];
  /** How long a graceful stop waits for the guest to power off. */
  stopTimeoutSeconds: number;
}

/** Normalised process state. */
export type ProcessState =
  | "running"
  | "starting"
  | "stopping"
  | "stopped"
  | "failed"
  | "absent";

/** Observed process status. */
export interface ProcessStatus {
  /** Normalised state. */
  state: ProcessState;
  /** Main PID while running. */
  pid?: number;
  /** Exit code of the last run. */
  exitCode?: number;
  /** Supervisor-specific result detail (e.g. systemd Result=). */
  detail?: string;
  /** Whether it will start at boot. */
  autostart: boolean;
}

/** Process supervisor contract. */
export interface Supervisor {
  /** Kind recorded in handles. */
  readonly kind: SupervisorKind;
  /** One-time, idempotent host setup (e.g. install template units). */
  install(): Promise<void>;
  /** Write/refresh launch configuration without starting. */
  prepare(spec: LaunchSpec): Promise<SupervisorHandle>;
  /** Start the process. No-op when already running. */
  start(h: SupervisorHandle): Promise<void>;
  /** Stop the process: gracefulStop, then SIGTERM, then SIGKILL after the configured timeout. */
  stop(h: SupervisorHandle): Promise<void>;
  /** Stop the process now, skipping gracefulStop (SIGTERM, then SIGKILL after a few seconds). */
  kill(h: SupervisorHandle): Promise<void>;
  /** Current status. */
  status(h: SupervisorHandle): Promise<ProcessStatus>;
  /** Recent log lines from the supervisor. */
  logs(h: SupervisorHandle, lines: number): Promise<string>;
  /** Enable/disable start at boot. */
  setAutostart(h: SupervisorHandle, on: boolean): Promise<void>;
  /** Stop (if needed) and remove all supervisor configuration. */
  remove(h: SupervisorHandle): Promise<void>;
  /** Names of every VM this supervisor has configuration for on this host. */
  list(): Promise<string[]>;
}
