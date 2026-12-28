/**
 * Install nox-console-agent, nox's web console agent, on a host that a nox UI
 * uses (optional; vm runs without it): the binary (downloaded from that UI), its config, a one-time enrollment token, the CA for the
 * UI's certificate, and a hardened systemd unit.
 *
 * @module
 */
import {
  pathExists,
  type Runner,
  writeFileAtomic,
} from "../../_lib/host/exec.ts";
import {
  AGENT_ETC,
  agentSource,
  downloadBinary,
  fetchGateway,
  gatewayBin,
  HOST_BIN,
  hostArch,
} from "../../_lib/host/components.ts";
import { MIGRATE_BIN } from "./migrate.ts";
import { optRoot } from "../../_lib/host/paths.ts";

export { AGENT_ETC, agentSource, fetchGateway, gatewayBin };

export const AGENT_BIN = "/usr/local/bin/nox-console-agent";
export const AGENT_STATE = "/var/lib/nox-console-agent";
export const AGENT_UNIT = "nox-console-agent.service";
/** The host's copy of nox-agent (the in-guest agent) for this host's architecture; new VMs get it at first boot. */
export const GUEST_AGENT = `${optRoot()}/nox-agent/nox-agent`;

export interface AgentInstall {
  url: string;
  worker: string;
  enrollToken: string;
  /** PEM, or "" when the UI's certificate is publicly trusted (or plain http in dev). */
  caCert: string;
  allow: string[];
}

/** The systemd unit. Exported for tests. */
export function renderAgentUnit(withCa: boolean): string {
  return `[Unit]
Description=Nox web console agent (relays SSH to this host's VMs for the nox UI)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${AGENT_BIN}
${
    withCa
      ? `Environment=DENO_CERT=${AGENT_ETC}/ca.crt\n`
      : ""
  }Environment=NOX_AGENT_ENROLL=${AGENT_STATE}/enroll.token
Restart=always
RestartSec=5
StateDirectory=nox-console-agent
StateDirectoryMode=0700
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
CapabilityBoundingSet=
LockPersonality=yes

[Install]
WantedBy=multi-user.target
`;
}

/** Install or update the agent; returns what changed. */
export async function installAgent(
  runner: Runner,
  a: AgentInstall,
): Promise<string[]> {
  if (!/^https?:\/\/[^\s'"]+$/.test(a.url)) {
    throw new Error(`bad agent url ${a.url}`);
  }
  const changed: string[] = [];
  await Deno.mkdir(AGENT_ETC, { recursive: true, mode: 0o755 });
  await Deno.mkdir(AGENT_STATE, { recursive: true, mode: 0o700 });
  const ca = `${AGENT_ETC}/ca.crt`;
  if (a.caCert.trim()) {
    if (!a.caCert.includes("BEGIN CERTIFICATE")) {
      throw new Error("caCert must be a PEM certificate");
    }
    await writeFileAtomic(ca, a.caCert.trim() + "\n", 0o644);
  } else {
    await Deno.remove(ca).catch(() => {});
  }
  const arch = hostArch();
  const caFile = a.caCert.trim() ? ca : null;
  const download = `${a.url}/api/v1/agent/download`;
  const error = await downloadBinary(
    runner,
    `${download}/${arch}`,
    caFile,
    AGENT_BIN,
  );
  if (error !== null) {
    throw new Error(
      `nox-console-agent not available from ${download}/${arch}: ${
        error.slice(0, 2000)
      }`,
    );
  }
  changed.push(`${AGENT_BIN} (${arch})`);
  // The rest come from the same UI. An older UI doesn't serve them all: carry on without.
  for (
    const [name, kind, dest] of [
      ["nox-agent", "guest", GUEST_AGENT], // the in-guest agent
      ["nox-migrate", "migrate", MIGRATE_BIN], // for live migration
      ["nox-host", "host", HOST_BIN], // behaviors use their generated scripts on a host without it
    ]
  ) {
    const error = await downloadBinary(
      runner,
      `${download}/${kind}/${arch}`,
      caFile,
      dest,
    );
    changed.push(
      error === null
        ? `${dest} (${arch})`
        : `${name} not available from ${a.url} (${error.slice(0, 120)})`,
    );
  }
  // nox-gateway (optional; it only runs where the gateway behavior installs it).
  changed.push(await fetchGateway(runner, a.url, caFile));
  await writeFileAtomic(
    `${AGENT_ETC}/config.json`,
    JSON.stringify({ url: a.url, worker: a.worker, allow: a.allow }, null, 2) +
      "\n",
    0o644,
  );
  // A fresh enrollment replaces whatever token the agent had.
  await writeFileAtomic(
    `${AGENT_STATE}/enroll.token`,
    a.enrollToken + "\n",
    0o600,
  );
  await Deno.remove(`${AGENT_STATE}/token`).catch(() => {});
  const unit = `/etc/systemd/system/${AGENT_UNIT}`;
  const text = renderAgentUnit(!!a.caCert.trim());
  const prev = (await pathExists(unit)) ? await Deno.readTextFile(unit) : "";
  if (prev !== text) {
    await writeFileAtomic(unit, text, 0o644);
    changed.push(unit);
  }
  await runner.run("systemctl", ["daemon-reload"]);
  await runner.run("systemctl", ["enable", AGENT_UNIT]);
  await runner.run("systemctl", ["restart", AGENT_UNIT]);
  return changed;
}

/** Whether the agent's unit is running. */
export async function agentActive(runner: Runner): Promise<boolean> {
  const r = await runner.run("systemctl", ["is-active", AGENT_UNIT], {
    allowFailure: true,
  });
  return r.stdout.trim() === "active";
}
