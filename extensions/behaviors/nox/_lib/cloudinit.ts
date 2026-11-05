/**
 * cloud-init NoCloud seed rendering. Documents are emitted as JSON, which is
 * valid YAML, so no YAML dependency is needed.
 *
 * @module
 */
import { durableRename, type Runner } from "./exec.ts";

/** One guest NIC as cloud-init should configure it. */
export interface GuestNic {
  /** MAC used to match the interface. */
  mac: string;
  /** Static address (no prefix). Omit for DHCP. */
  ip?: string;
  /** Prefix length for `ip`. */
  prefix?: number;
  /** Default gateway (only applied on the first NIC that sets one). */
  gateway?: string;
  /** DNS servers. */
  nameservers?: string[];
  /** Interface MTU (overlay networks run below 1500). */
  mtu?: number;
}

/** User-facing cloud-init options. */
export interface CloudInitOptions {
  /** Guest hostname. */
  hostname: string;
  /** Stable instance id; changing it makes cloud-init re-run first-boot modules. */
  instanceId: string;
  /** Default user's authorized SSH keys. */
  sshAuthorizedKeys?: string[];
  /** Packages to install on first boot. */
  packages?: string[];
  /** Commands to run on first boot. */
  runcmd?: (string | string[])[];
  /** Raw user-data; replaces the generated document when set. */
  userData?: string;
  /** DNS servers, written to /etc/resolv.conf when the guest has none (see resolvConfBootcmd). */
  nameservers?: string[];
  /** Install nox-agent from the seed ISO at first boot (the binary itself isn't in user-data). */
  noxAgent?: boolean;
}

/**
 * First-boot install of nox-agent. The binary rides on the seed ISO as a
 * plain file (not in user-data, so a new agent build doesn't change the VM's
 * config); this copies it in and starts it under systemd or OpenRC. A seed
 * without the file (the host had no agent) installs nothing. Exported for tests.
 */
export const NOX_AGENT_SETUP = `set -u
dev=$(blkid -L cidata 2>/dev/null || blkid -L CIDATA 2>/dev/null || findfs LABEL=cidata 2>/dev/null || true)
[ -n "$dev" ] || exit 0
m=$(mktemp -d)
if mount -o ro "$dev" "$m" 2>/dev/null; then
  if [ -f "$m/nox-agent" ]; then
    mkdir -p /usr/local/bin
    cp "$m/nox-agent" /usr/local/bin/.nox-agent.new && chmod 0755 /usr/local/bin/.nox-agent.new && mv -f /usr/local/bin/.nox-agent.new /usr/local/bin/nox-agent
  fi
  umount "$m"
fi
rmdir "$m"
[ -x /usr/local/bin/nox-agent ] || exit 0
mkdir -p /usr/local/lib/nox-agent /var/lib/nox-agent
chmod 0700 /var/lib/nox-agent
cat > /usr/local/lib/nox-agent/start <<'LAUNCH'
#!/bin/sh
# nox-agent launcher (managed by nox). Applies an update the host staged, keeps
# the previous binary, and puts it back if the update fails to start 3 times
# (nox-agent clears the trial once it has run for 30 s).
B=/usr/local/bin/nox-agent
D=/var/lib/nox-agent
mkdir -p "$D"
if [ -f "$D/staged" ] && [ -f "$D/staged.sha256" ]; then
  if [ "$(sha256sum "$D/staged" | cut -d' ' -f1)" = "$(cat "$D/staged.sha256")" ]; then
    cp -p "$B" "$D/prev" 2>/dev/null
    chmod 0755 "$D/staged" && mv -f "$D/staged" "$B" && echo 0 > "$D/trial"
    echo "nox-agent: applied staged update" >&2
  fi
  rm -f "$D/staged" "$D/staged.sha256"
fi
if [ -f "$D/trial" ]; then
  n=$(( $(cat "$D/trial" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "$D/trial"
  if [ "$n" -gt 3 ] && [ -f "$D/prev" ]; then
    sha256sum "$B" | cut -d' ' -f1 > "$D/rejected"
    mv -f "$D/prev" "$B" && rm -f "$D/trial"
    echo "nox-agent: the update failed to start 3 times; rolled back" >&2
  fi
fi
exec "$B" serve
LAUNCH
chmod 0755 /usr/local/lib/nox-agent/start
modprobe vmw_vsock_virtio_transport 2>/dev/null || true
if command -v systemctl >/dev/null 2>&1; then
  cat > /etc/systemd/system/nox-agent.service <<'UNIT'
[Unit]
Description=nox agent (host access over vsock)
After=local-fs.target
StartLimitIntervalSec=0

[Service]
ExecStart=/usr/local/lib/nox-agent/start
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now nox-agent.service
elif command -v rc-update >/dev/null 2>&1; then
  cat > /etc/init.d/nox-agent <<'RC'
#!/sbin/openrc-run
name="nox-agent"
description="nox agent (host access over vsock)"
command=/usr/local/lib/nox-agent/start
supervisor=supervise-daemon
respawn_delay=2
respawn_max=0
output_log=/var/log/nox-agent.log
error_log=/var/log/nox-agent.log
depend() { need localmount; }
RC
  chmod 0755 /etc/init.d/nox-agent
  rc-update add nox-agent default
  rc-service nox-agent start
fi`;

/**
 * Write /etc/resolv.conf when the guest has none. netplan-style nameservers in
 * network-config are applied by Ubuntu and Debian, but Alpine's ifupdown-ng
 * ignores them unless resolvconf is installed, leaving the guest with no DNS.
 * Runs as bootcmd (early, before package installs) and does nothing when a
 * resolv.conf (or systemd-resolved's symlink) is already there. Exported for tests.
 */
export function resolvConfBootcmd(nameservers: string[]): string | null {
  const ns = nameservers.filter((n) => /^[0-9a-fA-F.:]+$/.test(n));
  if (!ns.length) return null;
  return `[ -s /etc/resolv.conf ] || printf '${ns.map((n) => `nameserver ${n}\\n`).join("")}' > /etc/resolv.conf`;
}

/** Render `meta-data`. */
export function renderMetaData(o: CloudInitOptions): string {
  return JSON.stringify({ "instance-id": o.instanceId, "local-hostname": o.hostname }, null, 2) + "\n";
}

/** Render `user-data` (#cloud-config). */
/** Enable weekly TRIM whatever the guest's init system. */
export const TRIM_SETUP = [
  "if command -v systemctl >/dev/null 2>&1; then systemctl enable --now fstrim.timer;",
  "elif [ -d /etc/periodic/weekly ]; then printf '#!/bin/sh\\nexec fstrim -a\\n' > /etc/periodic/weekly/fstrim",
  "&& chmod +x /etc/periodic/weekly/fstrim && { rc-update add crond default; rc-service crond start; } 2>/dev/null || true; fi",
].join(" ");

export function renderUserData(o: CloudInitOptions): string {
  if (o.userData) return o.userData.endsWith("\n") ? o.userData : o.userData + "\n";
  const doc: Record<string, unknown> = {
    hostname: o.hostname,
    fqdn: o.hostname,
    preserve_hostname: false,
    // Grow the root partition/filesystem to fill a resized volume.
    growpart: { mode: "auto", devices: ["/"] },
    resize_rootfs: true,
    ...(() => {
      const cmd = resolvConfBootcmd(o.nameservers ?? []);
      return cmd ? { bootcmd: [["sh", "-c", cmd]] } : {};
    })(),
    // Periodic TRIM so freed guest blocks become holes in the host file:
    // fstrim.timer under systemd, a weekly crond job elsewhere (Alpine/OpenRC).
    runcmd: [
      ...(o.noxAgent ? [["sh", "-c", NOX_AGENT_SETUP]] : []),
      ["sh", "-c", TRIM_SETUP],
      ...(o.runcmd ?? []),
    ],
  };
  if (o.sshAuthorizedKeys?.length) doc.ssh_authorized_keys = o.sshAuthorizedKeys;
  if (o.packages?.length) {
    doc.packages = o.packages;
    doc.package_update = true;
  }
  return "#cloud-config\n" + JSON.stringify(doc, null, 2) + "\n";
}

/** Render netplan-v2 style `network-config`. */
export function renderNetworkConfig(nics: GuestNic[]): string {
  const ethernets: Record<string, unknown> = {};
  let gatewaySet = false;
  nics.forEach((n, i) => {
    const name = `eth${i}`;
    const e: Record<string, unknown> = {
      match: { macaddress: n.mac },
      "set-name": name,
    };
    if (n.mtu) e.mtu = n.mtu;
    if (n.ip) {
      e.addresses = [`${n.ip}/${n.prefix ?? 24}`];
      if (n.gateway && !gatewaySet) {
        e.routes = [{ to: "default", via: n.gateway }];
        gatewaySet = true;
      }
      if (n.nameservers?.length) e.nameservers = { addresses: n.nameservers };
    } else {
      e.dhcp4 = true;
    }
    ethernets[name] = e;
  });
  return JSON.stringify({ version: 2, ethernets }, null, 2) + "\n";
}

/** Write the seed files into `dir` and build `isoPath` (volume label `cidata`). */
export async function buildSeedIso(
  runner: Runner,
  dir: string,
  isoPath: string,
  o: CloudInitOptions,
  nics: GuestNic[],
  /** nox-agent binary to put on the ISO (see NOX_AGENT_SETUP). */
  agentBinary?: string | null,
): Promise<void> {
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(`${dir}/meta-data`, renderMetaData(o));
  await Deno.writeTextFile(`${dir}/user-data`, renderUserData(o));
  await Deno.writeTextFile(`${dir}/network-config`, renderNetworkConfig(nics));
  const extra: string[] = [];
  if (agentBinary) {
    await Deno.copyFile(agentBinary, `${dir}/nox-agent`);
    extra.push(`${dir}/nox-agent`);
  } else {
    await Deno.remove(`${dir}/nox-agent`).catch(() => {});
  }
  const tmp = `${isoPath}.partial`;
  await runner.run("genisoimage", [
    "-quiet",
    "-output",
    tmp,
    "-volid",
    "cidata",
    "-joliet",
    "-rock",
    `${dir}/user-data`,
    `${dir}/meta-data`,
    `${dir}/network-config`,
    ...extra,
  ]);
  await durableRename(tmp, isoPath);
}
