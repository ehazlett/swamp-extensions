/**
 * Boot persistence for networks: a oneshot template unit `nox-net@.service`
 * plus a per-network drop-in that runs `nox-host nat up|down`.
 *
 * @module
 */
import { Systemd } from "../../_lib/host/systemd.ts";
import type { Runner } from "../../_lib/host/exec.ts";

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

/** The per-network drop-in's file (an older one, 10-scripts.conf, ran up.sh/down.sh). */
export const NET_DROPIN = "10-nox-host.conf";
export const OLD_NET_DROPIN = "10-scripts.conf";

/** Per-network drop-in: `nox-host nat up|down` with nat.json. */
export function renderNetDropIn(dir: string, hostBin: string): string {
  return `# Managed by @ehazlett/nox — do not edit.
[Service]
ExecStart=${hostBin} nat up ${dir}/nat.json
ExecStop=${hostBin} nat down ${dir}/nat.json
`;
}

/** Install the network template unit (idempotent). Returns true if changed. */
export async function installNetTemplate(
  runner: Runner,
  unitDir?: string,
): Promise<boolean> {
  const sd = new Systemd(runner, unitDir);
  return await sd.writeUnit(NET_TEMPLATE, NET_TEMPLATE_UNIT);
}
