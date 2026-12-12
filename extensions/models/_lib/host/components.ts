/**
 * The host helpers (nox-host, nox-migrate, nox-gateway, ...; built from nox's
 * source) as every host-side package finds them. They install under vm's root
 * (/opt/vm; /opt/nox before a host moved). On a host nox manages, the nox UI it
 * joined through (the console agent's config) also serves their binaries.
 *
 * @module
 */
import { z } from "npm:zod@4";
import type { Runner } from "./exec.ts";
import { optRoot } from "./paths.ts";

/** CPU architectures the helpers are built for (Deno.build.arch values). */
export const Arch = z.enum(["x86_64", "aarch64"]);
/** Supported CPU architecture. */
export type Arch = z.infer<typeof Arch>;

/** The architecture this process runs on; throws if unsupported. */
export function hostArch(): Arch {
  const parsed = Arch.safeParse(Deno.build.arch);
  if (!parsed.success) {
    throw new Error(`unsupported architecture: ${Deno.build.arch}`);
  }
  return parsed.data;
}

/** The console agent's config dir; its config.json names the nox UI it uses. */
export const AGENT_ETC = "/etc/nox-console-agent";

/**
 * nox-host: applies this host's networks and runs the steps around a VM's
 * cloud-hypervisor (vm's host install puts it here, or nox-bootstrap does).
 * Under vm's root, /opt/vm, or /opt/nox on a host that hasn't moved yet:
 * worked out when this module loads, which stays right after a move, since
 * the old root is then a symlink to the new one.
 */
export const HOST_BIN = `${optRoot()}/nox-host/nox-host`;

/**
 * Where nox-gateway's binary goes: nox-bootstrap's place for it. On a host vm
 * moved, /opt/nox is a symlink to /opt/vm, so it lands there.
 */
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
