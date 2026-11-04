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
}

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
): Promise<void> {
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(`${dir}/meta-data`, renderMetaData(o));
  await Deno.writeTextFile(`${dir}/user-data`, renderUserData(o));
  await Deno.writeTextFile(`${dir}/network-config`, renderNetworkConfig(nics));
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
  ]);
  await durableRename(tmp, isoPath);
}
