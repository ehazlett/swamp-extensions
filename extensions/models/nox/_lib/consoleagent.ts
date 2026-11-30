/**
 * Install nox-console-agent on a host: the binary (downloaded from the nox UI
 * that will use it), its config, a one-time enrollment token, the CA for the
 * UI's certificate, and a hardened systemd unit.
 *
 * @module
 */
import { pathExists, type Runner, writeFileAtomic } from "./exec.ts";
import { hostArch } from "./artifacts.ts";
import { HOST_BIN, MIGRATE_BIN } from "./migrate.ts";

export const AGENT_BIN = "/usr/local/bin/nox-console-agent";
export const AGENT_ETC = "/etc/nox-console-agent";
export const AGENT_STATE = "/var/lib/nox-console-agent";
export const AGENT_UNIT = "nox-console-agent.service";
/** The host's copy of nox-agent (the in-guest agent) for this host's architecture; new VMs get it at first boot. */
export const GUEST_AGENT = "/opt/nox/nox-agent/nox-agent";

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
  const tmp = `${AGENT_BIN}.download`;
  await runner.run("curl", [
    "-fsSL",
    "--retry",
    "3",
    ...(a.caCert.trim() ? ["--cacert", ca] : []),
    "-o",
    tmp,
    `${a.url}/api/v1/agent/download/${arch}`,
  ]);
  await Deno.chmod(tmp, 0o755);
  await Deno.rename(tmp, AGENT_BIN);
  changed.push(`${AGENT_BIN} (${arch})`);
  // The in-guest agent comes from the same UI. An older UI doesn't serve it: carry on without.
  await Deno.mkdir(GUEST_AGENT.replace(/\/[^/]+$/, ""), {
    recursive: true,
    mode: 0o755,
  });
  const gtmp = `${GUEST_AGENT}.download`;
  const g = await runner.run("curl", [
    "-fsSL",
    "--retry",
    "3",
    ...(a.caCert.trim() ? ["--cacert", ca] : []),
    "-o",
    gtmp,
    `${a.url}/api/v1/agent/download/guest/${arch}`,
  ], { allowFailure: true });
  if (g.code === 0) {
    await Deno.chmod(gtmp, 0o755);
    await Deno.rename(gtmp, GUEST_AGENT);
    changed.push(`${GUEST_AGENT} (${arch})`);
  } else {
    await Deno.remove(gtmp).catch(() => {});
    changed.push(
      `nox-agent not available from ${a.url} (${
        g.stderr.trim().slice(0, 120)
      })`,
    );
  }
  // nox-migrate, for live migration (optional: a nox-ui without it still installs the agent).
  await Deno.mkdir(MIGRATE_BIN.replace(/\/[^/]+$/, ""), {
    recursive: true,
    mode: 0o755,
  });
  const mtmp = `${MIGRATE_BIN}.download`;
  const mg = await runner.run("curl", [
    "-fsSL",
    "--retry",
    "3",
    ...(a.caCert.trim() ? ["--cacert", ca] : []),
    "-o",
    mtmp,
    `${a.url}/api/v1/agent/download/migrate/${arch}`,
  ], { allowFailure: true });
  if (mg.code === 0) {
    await Deno.chmod(mtmp, 0o755);
    await Deno.rename(mtmp, MIGRATE_BIN);
    changed.push(`${MIGRATE_BIN} (${arch})`);
  } else {
    await Deno.remove(mtmp).catch(() => {});
    changed.push(
      `nox-migrate not available from ${a.url} (${
        mg.stderr.trim().slice(0, 120)
      })`,
    );
  }
  // nox-host (optional: behaviors use their generated scripts on a host without it).
  await Deno.mkdir(HOST_BIN.replace(/\/[^/]+$/, ""), {
    recursive: true,
    mode: 0o755,
  });
  const htmp = `${HOST_BIN}.download`;
  const hg = await runner.run("curl", [
    "-fsSL",
    "--retry",
    "3",
    ...(a.caCert.trim() ? ["--cacert", ca] : []),
    "-o",
    htmp,
    `${a.url}/api/v1/agent/download/host/${arch}`,
  ], { allowFailure: true });
  if (hg.code === 0) {
    await Deno.chmod(htmp, 0o755);
    await Deno.rename(htmp, HOST_BIN);
    changed.push(`${HOST_BIN} (${arch})`);
  } else {
    await Deno.remove(htmp).catch(() => {});
    changed.push(
      `nox-host not available from ${a.url} (${
        hg.stderr.trim().slice(0, 120)
      })`,
    );
  }
  // nox-gateway (optional; it only runs where the gateway behavior installs it).
  changed.push(await fetchGateway(runner, a.url, a.caCert.trim() ? ca : null));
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

/** Where nox-gateway's binary goes (with the host's other nox components). */
export const GATEWAY_BINARY = "/opt/nox/nox-gateway/nox-gateway";

/**
 * Download nox-gateway from a nox UI (the one the console agent uses) and put
 * it in place. Returns a line for the log; never throws for a UI that doesn't
 * serve it.
 */
export async function fetchGateway(
  runner: Runner,
  url: string,
  caFile: string | null,
): Promise<string> {
  await Deno.mkdir(GATEWAY_BINARY.replace(/\/[^/]+$/, ""), {
    recursive: true,
    mode: 0o755,
  });
  const tmp = `${GATEWAY_BINARY}.download`;
  const r = await runner.run("curl", [
    "-fsSL",
    "--retry",
    "3",
    ...(caFile ? ["--cacert", caFile] : []),
    "-o",
    tmp,
    `${url}/api/v1/agent/download/gateway/${hostArch()}`,
  ], { allowFailure: true });
  if (r.code !== 0) {
    await Deno.remove(tmp).catch(() => {});
    return `nox-gateway not available from ${url} (${
      r.stderr.trim().slice(0, 120)
    })`;
  }
  await Deno.chmod(tmp, 0o755);
  await Deno.rename(tmp, GATEWAY_BINARY);
  return `${GATEWAY_BINARY} (${hostArch()})`;
}

/** The nox UI URL and CA file the console agent was installed with, if it's here. */
export async function agentSource(): Promise<
  { url: string; caFile: string | null } | null
> {
  try {
    const c = JSON.parse(await Deno.readTextFile(`${AGENT_ETC}/config.json`));
    if (typeof c.url !== "string") return null;
    let caFile: string | null = `${AGENT_ETC}/ca.crt`;
    try {
      await Deno.stat(caFile);
    } catch {
      caFile = null;
    }
    return { url: c.url, caFile };
  } catch {
    return null;
  }
}
