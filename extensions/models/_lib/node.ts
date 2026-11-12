/**
 * A node's name, the identity every `@ehazlett/node/*` record is filed under.
 *
 * Shared by the `@ehazlett/node/*` packages; the swamp packager bundles a copy
 * into each published extension.
 *
 * @module
 */
import type { Runner } from "./privilege.ts";

/**
 * macOS's configured name: `HostName` when an administrator set one, else
 * `LocalHostName.local`, the Bonjour name. `gethostname` is not used there
 * because, with no `HostName` set, macOS takes it from DHCP or reverse DNS,
 * and a laptop changing networks would change identity. Throws rather than
 * fall back, so a record is never filed under the wrong name.
 */
export async function darwinNodeName(
  run: Runner,
  timeoutMs: number,
): Promise<string> {
  const scutil = "/usr/sbin/scutil";
  const configured = await run(scutil, ["--get", "HostName"], timeoutMs);
  if (configured.code === 0 && configured.stdout.trim() !== "") {
    return configured.stdout.trim();
  }
  const local = await run(scutil, ["--get", "LocalHostName"], timeoutMs);
  if (local.code !== 0 || local.stdout.trim() === "") {
    throw new Error(
      `cannot determine this Mac's name: ${scutil} --get LocalHostName exited ${local.code}: ${local.stderr.trim()}`,
    );
  }
  return `${local.stdout.trim()}.local`;
}

/**
 * This node's name: the kernel host name on Linux, {@link darwinNodeName} on
 * macOS.
 */
export async function nodeName(
  os: string,
  hostname: () => string,
  run: Runner,
  timeoutMs: number,
): Promise<string> {
  if (os === "darwin") return await darwinNodeName(run, timeoutMs);
  const name = hostname().trim();
  if (name === "") throw new Error("cannot determine this node's host name");
  return name;
}
