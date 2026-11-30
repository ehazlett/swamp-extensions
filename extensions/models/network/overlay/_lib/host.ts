/**
 * Host helpers for the overlay extension's member methods: they must run on the Linux host
 * they configure (as root), and install the few OS packages they need.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { commandExists, pathExists, type Runner } from "./exec.ts";

/** nox-host: it applies a network from network.json (`nox-host net up|down|check`). */
export const HOST_BIN = "/opt/nox/nox-host/nox-host";

/** Does this host's nox-host offer `net up|down|check` (`nox-host caps`)? */
export async function hostRunsNets(
  runner: Runner,
  bin = HOST_BIN,
): Promise<boolean> {
  if (!(await pathExists(bin))) return false;
  const r = await runner.run(bin, ["caps"], { allowFailure: true });
  if (r.code !== 0) return false;
  try {
    const net =
      (JSON.parse(r.stdout) as { areas?: Record<string, string[]> }).areas
        ?.net ?? [];
    return ["up", "down", "check"].every((c) => net.includes(c));
  } catch {
    return false;
  }
}

/** Refuse to go on without a nox-host that can apply networks. */
export async function requireHostNets(
  runner: Runner,
  bin = HOST_BIN,
): Promise<void> {
  if (!(await hostRunsNets(runner, bin))) {
    throw new Error(
      `${bin} is missing here or too old to apply networks; update this host's nox components first (Rolling Update)`,
    );
  }
}

/** Absolute host path. */
export const AbsPath = z.string().regex(/^\//, "must be an absolute path");

/** Names that become file and unit names: lowercase DNS-label characters. */
export const ResourceName = z.string().regex(
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/,
  "lowercase letters, digits and '-', 1-63 chars, not starting/ending with '-'",
);

/** Member methods change the host's network: they must run there, as root. */
export function requireLinuxRoot(): void {
  if (Deno.build.os !== "linux") {
    throw new Error(
      `this method configures a Linux host's network (running on ${Deno.build.os}); place the step on the host's worker (target)`,
    );
  }
  if (Deno.uid?.() !== 0) {
    throw new Error(
      "this method must run as root (the swamp worker's service user)",
    );
  }
}

/** Debian/Ubuntu package providing each tool the overlay extension uses. */
export const DEBIAN_PACKAGES: Record<string, string> = {
  ip: "iproute2",
  bridge: "iproute2",
  nft: "nftables",
  wg: "wireguard-tools",
  // dnsmasq-base: the binary only (the dnsmasq package also starts a system-wide resolver on :53).
  dnsmasq: "dnsmasq-base",
};

function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
  }
  return out;
}

/** Install packages for any missing `tools` (Debian family). Returns the packages installed. */
export async function ensurePackages(
  runner: Runner,
  tools: string[],
): Promise<string[]> {
  const missing: string[] = [];
  for (const t of tools) if (!(await commandExists(runner, t))) missing.push(t);
  if (!missing.length) return [];
  const unknown = missing.filter((t) => !DEBIAN_PACKAGES[t]);
  if (unknown.length) {
    throw new Error(`no known package provides: ${unknown.join(", ")}`);
  }
  const pkgs = [...new Set(missing.map((t) => DEBIAN_PACKAGES[t]))].sort();
  const os = parseOsRelease(
    (await runner.run("cat", ["/etc/os-release"], { allowFailure: true }))
      .stdout,
  );
  const ids = `${os.ID ?? ""} ${os.ID_LIKE ?? ""}`.split(/\s+/);
  if (!ids.includes("debian") && !ids.includes("ubuntu")) {
    throw new Error(
      `missing tools ${
        missing.join(", ")
      }; automatic install supports Debian/Ubuntu only — install: ${
        pkgs.join(" ")
      }`,
    );
  }
  const env = { DEBIAN_FRONTEND: "noninteractive" };
  await runner.run("apt-get", ["update", "-qq"], { env });
  await runner.run("apt-get", [
    "install",
    "-y",
    "-qq",
    "--no-install-recommends",
    ...pkgs,
  ], { env });
  return pkgs;
}
