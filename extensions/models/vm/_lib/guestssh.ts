/**
 * Run commands inside a guest over SSH from its host, with the VM's console
 * key. The private key never touches disk: it is loaded through stdin into a
 * throwaway ssh-agent that lives only for the call.
 *
 * The guest's host key is pinned on first use in the VM's own known_hosts
 * file, which goes away with the VM dir.
 *
 * @module
 */
import type { Runner } from "../../_lib/host/exec.ts";

export interface GuestTarget {
  ip: string;
  user: string;
  /** known_hosts file for this VM. */
  knownHosts: string;
}

/** Users that cloud images log in as, tried in order when the VM doesn't record one. */
export const LOGIN_CANDIDATES = [
  "ubuntu",
  "debian",
  "alpine",
  "fedora",
  "cloud-user",
  "rocky",
  "almalinux",
  "arch",
];

/** Start an agent holding only `privateKey`, run `fn` with its socket, then kill it. */
export async function withAgent<T>(
  runner: Runner,
  privateKey: string,
  fn: (sock: string) => Promise<T>,
): Promise<T> {
  const out = (await runner.run("ssh-agent", ["-s"])).stdout;
  const sock = /SSH_AUTH_SOCK=([^;]+);/.exec(out)?.[1];
  const pid = /SSH_AGENT_PID=(\d+);/.exec(out)?.[1];
  if (!sock || !pid) {
    throw new Error(`could not start ssh-agent: ${out.slice(0, 200)}`);
  }
  const env = { SSH_AUTH_SOCK: sock, SSH_AGENT_PID: pid };
  try {
    await runner.run("ssh-add", ["-q", "-"], {
      stdin: privateKey.endsWith("\n") ? privateKey : privateKey + "\n",
      env,
    });
    return await fn(sock);
  } finally {
    await runner.run("ssh-agent", ["-k"], { env, allowFailure: true });
  }
}

/** ssh arguments for one remote command. Exported for tests. */
export function sshArgs(
  sock: string,
  t: GuestTarget,
  remote: string,
): string[] {
  return [
    "-F",
    "/dev/null",
    "-o",
    `IdentityAgent=${sock}`,
    "-o",
    "IdentityFile=none",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    `UserKnownHostsFile=${t.knownHosts}`,
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=5",
    "-o",
    "ServerAliveCountMax=2",
    "-o",
    "LogLevel=ERROR",
    `${t.user}@${t.ip}`,
    remote,
  ];
}

export class GuestSshError extends Error {
  constructor(readonly code: number, readonly stderr: string) {
    super(
      `ssh exited ${code}: ${stderr.trim().slice(0, 500) || "(no output)"}`,
    );
    this.name = "GuestSshError";
  }
}

/** True when ssh failed to authenticate (as opposed to connect or run). */
export function isAuthFailure(e: unknown): boolean {
  return e instanceof GuestSshError &&
    /Permission denied|Too many authentication failures/i.test(e.stderr);
}

/** Run `remote` (a POSIX sh command line) in the guest. */
export async function guestRun(
  runner: Runner,
  sock: string,
  t: GuestTarget,
  remote: string,
  stdin?: string,
  signal?: AbortSignal,
): Promise<string> {
  const r = await runner.run("ssh", sshArgs(sock, t, remote), {
    stdin,
    allowFailure: true,
    signal,
  });
  if (r.code !== 0) throw new GuestSshError(r.code, r.stderr);
  return r.stdout;
}

export const READ_KEYS = "cat ~/.ssh/authorized_keys 2>/dev/null || true";
export const WRITE_KEYS =
  "umask 077 && mkdir -p ~/.ssh && cat > ~/.ssh/.authorized_keys.nox && mv -f ~/.ssh/.authorized_keys.nox ~/.ssh/authorized_keys";
