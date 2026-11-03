/**
 * Boot persistence for networks: a oneshot template unit `nox-net@.service`
 * plus a per-network drop-in that runs the generated up/down scripts.
 *
 * @module
 */
import { Systemd } from "./systemd.ts";
import type { Runner } from "./exec.ts";

/** Template unit name. */
export const NET_TEMPLATE = "nox-net@.service";

/** Unit name for a network. */
export function netUnitName(network: string): string {
  return `nox-net@${network}.service`;
}

/** Template unit body. */
export const NET_TEMPLATE_UNIT = `# Managed by @ehazlett/nox — do not edit.
[Unit]
Description=nox network %i
After=network-pre.target
Before=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`;

/** Per-network drop-in. */
export function renderNetDropIn(dir: string): string {
  return `# Managed by @ehazlett/nox — do not edit.
[Service]
ExecStart=${dir}/up.sh
ExecStop=${dir}/down.sh
`;
}

/** Install the network template unit (idempotent). Returns true if changed. */
export async function installNetTemplate(runner: Runner, unitDir?: string): Promise<boolean> {
  const sd = new Systemd(runner, unitDir);
  return await sd.writeUnit(NET_TEMPLATE, NET_TEMPLATE_UNIT);
}
