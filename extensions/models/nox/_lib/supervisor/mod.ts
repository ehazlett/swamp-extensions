/**
 * Supervisor registry. To add a backend: implement {@link Supervisor}, add its
 * kind to `SupervisorKind`, and add a case here.
 *
 * @module
 */
import type { Runner } from "../../../_lib/host/exec.ts";
import { SystemdSupervisor } from "./systemd.ts";
import type { Supervisor, SupervisorKind } from "./types.ts";

export * from "./types.ts";

/** Construct the supervisor for `kind`. */
export function supervisorFor(
  kind: SupervisorKind,
  runner: Runner,
): Supervisor {
  switch (kind) {
    case "systemd":
      return new SystemdSupervisor(runner);
  }
}
