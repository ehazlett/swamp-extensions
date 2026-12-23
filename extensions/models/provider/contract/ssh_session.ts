/**
 * One SSH session with one key: a private agent that holds the key, a pinned
 * host key, and nothing of either in an argument, the environment, an error
 * or a log line. It runs `ssh` itself, for what must not go through
 * `@swamp/ssh`, which records arguments and output: secret delivery (the
 * serve package) and proving a key before the fleet has it (a provider).
 */
import {
  fingerprint,
  hostKeyAlgorithms,
  jumpProxyCommand,
  type SshTarget,
  sshTarget,
} from "./contract.ts";

/** Why a delivery did not happen. None of them holds remote output. */
export const failures = [
  /** The request itself: path, owner, size, source or deadline. */
  "invalid",
  /** The private key could not be read or loaded into the agent. */
  "key",
  /** The secret could not be read, or its command failed or printed nothing. */
  "source-failed",
  /** The machine did not present the pinned host key. */
  "host-key",
  /** The machine refused the key. */
  "auth",
  /** No SSH session. */
  "unreachable",
  /** The login user is neither the owner nor root. */
  "refused-user",
  /** The directory is missing, a symlink, not the owner's, or not 0700. */
  "refused-directory",
  /** The file is a symlink, not regular, not the owner's, or not 0600. */
  "refused-file",
  /** The machine wrote other bytes than were sent. Nothing was replaced. */
  "digest-mismatch",
  "timeout",
  /** Anything else, such as a reply that is not the protocol's. */
  "failed",
] as const;
export type Failure = typeof failures[number];
export class DeliveryError extends Error {
  constructor(
    readonly code: Failure,
    /** Secret bytes written to `ssh` before the failure. */
    readonly sent = 0,
  ) {
    super("secret delivery failed: " + code);
  }
}

/** The programs used. Tests replace `ssh` to inject faults. */
export interface Tools {
  ssh: string;
  sshAgent: string;
  sshAdd: string;
}
export const defaultTools: Tools = {
  ssh: "ssh",
  sshAgent: "ssh-agent",
  sshAdd: "ssh-add",
};

const decode = (data: Uint8Array) => new TextDecoder().decode(data);
const encode = (text: string) => new TextEncoder().encode(text);

export async function collect(
  stream: ReadableStream<Uint8Array>,
  limit: number,
) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if (size < limit) chunks.push(chunk.slice(0, limit - size));
    size += chunk.length;
  }
  return decode(await new Blob(chunks as BlobPart[]).bytes());
}

async function tool(
  command: string,
  args: string[],
  env: Record<string, string>,
  signal: AbortSignal,
  stdin?: string,
) {
  // swamp-quality-ignore deno-command
  const child = new Deno.Command(command, {
    args,
    clearEnv: true,
    env: { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin", ...env },
    stdin: stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "null",
    signal,
  }).spawn();
  if (stdin !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(encode(stdin));
    await writer.close();
  }
  const result = await child.output();
  return { success: result.success, stdout: decode(result.stdout) };
}

export type Ssh = (
  command: string,
  stdin: "piped" | "null",
) => Deno.ChildProcess;

/**
 * One target, one private agent that holds its key, one known_hosts file
 * that holds its host key. All of it is gone when `use` returns.
 */
export async function session<T>(
  target: SshTarget,
  key: string,
  signal: AbortSignal,
  tools: Tools,
  use: (ssh: Ssh) => Promise<T>,
): Promise<T> {
  const t = sshTarget.parse(target);
  if (
    await fingerprint(t.hostKey) !== t.hostKeyFingerprint ||
    (t.jump && await fingerprint(t.jump.hostKey) !== t.jump.hostKeyFingerprint)
  ) {
    throw new DeliveryError("host-key");
  }
  const dir = await Deno.makeTempDir({ prefix: "swamp-deliver-" });
  let agent: Deno.ChildProcess | undefined;
  try {
    await Deno.chmod(dir, 0o700);
    const socket = dir + "/a.sock";
    const known = dir + "/known_hosts";
    const identity = dir + "/k.pub";
    if (/\s/.test(dir) || socket.length > 100) throw new DeliveryError("key");
    const host = t.port === 22 ? t.address : "[" + t.address + "]:" + t.port;
    await Deno.writeTextFile(known, host + " " + t.hostKey + "\n", {
      mode: 0o600,
    });
    const env = { PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" };
    try {
      // swamp-quality-ignore deno-command
      agent = new Deno.Command(tools.sshAgent, {
        args: ["-D", "-a", socket],
        clearEnv: true,
        env,
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).spawn();
      for (;;) {
        signal.throwIfAborted();
        try {
          await Deno.lstat(socket);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      const auth = { SSH_AUTH_SOCK: socket };
      // The key lives in the agent's memory for this call only. The lifetime
      // bounds it should the agent outlive us.
      const added = await tool(
        tools.sshAdd,
        ["-q", "-t", "960", "-"],
        auth,
        signal,
        key.endsWith("\n") ? key : key + "\n",
      );
      const listed = (await tool(tools.sshAdd, ["-L"], auth, signal)).stdout
        .split("\n").filter((line) => line !== "");
      if (!added.success || listed.length !== 1) throw new Error();
      await Deno.writeTextFile(identity, listed[0] + "\n", { mode: 0o600 });
    } catch (error) {
      if (signal.aborted) throw new DeliveryError("timeout");
      throw error instanceof DeliveryError ? error : new DeliveryError("key");
    }
    const options = [
      "BatchMode=yes",
      "StrictHostKeyChecking=yes",
      "UserKnownHostsFile=" + known,
      "GlobalKnownHostsFile=/dev/null",
      "UpdateHostKeys=no",
      "CheckHostIP=no",
      "HostKeyAlgorithms=" + hostKeyAlgorithms(t.hostKey),
      // The jump host's own ssh gets no agent: it offers only its file.
      ...(t.jump ? ["ProxyCommand=" + jumpProxyCommand(t.jump)] : []),
      "IdentityAgent=" + socket,
      "IdentityFile=" + identity,
      "IdentitiesOnly=yes",
      "PreferredAuthentications=publickey",
      "ForwardAgent=no",
      "ForwardX11=no",
      "ClearAllForwardings=yes",
      "ControlMaster=no",
      "ControlPath=none",
      "RequestTTY=no",
      "ConnectTimeout=30",
      "ServerAliveInterval=10",
      "ServerAliveCountMax=3",
      "LogLevel=ERROR",
    ];
    return await use((command, stdin) =>
      // swamp-quality-ignore deno-command
      new Deno.Command(tools.ssh, {
        // -F /dev/null: neither the runner's ssh_config nor the system's.
        args: [
          "-F",
          "/dev/null",
          ...options.flatMap((option) => ["-o", option]),
          "-p",
          String(t.port),
          "-l",
          t.user,
          t.address,
          command,
        ],
        clearEnv: true,
        env,
        stdin,
        stdout: "piped",
        stderr: "piped",
        signal,
      }).spawn()
    );
  } finally {
    try {
      agent?.kill("SIGTERM");
    } catch { /* already gone */ }
    await agent?.status.catch(() => {});
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

/** Why `ssh` itself failed. Its words are read here and go no further. */
export function sshFailure(stderr: string): Failure {
  if (
    /Host key verification failed|HOST IDENTIFICATION HAS CHANGED|host key .*(known|match)|no matching host key/i
      .test(stderr)
  ) return "host-key";
  if (/Permission denied/i.test(stderr)) return "auth";
  return "unreachable";
}

export async function ended(
  child: Deno.ChildProcess,
  stderr: Promise<string>,
  signal: AbortSignal,
): Promise<Failure> {
  const [status, words] = await Promise.all([child.status, stderr]);
  if (signal.aborted) return "timeout";
  return status.code === 255 ? sshFailure(words) : "failed";
}

/** How a machine answered one key. Anything but a clear yes or no is `unclear`. */
export type LoginAnswer = "accepted" | "refused" | "unclear";

/**
 * Try one login on the target with this key and no other. `refused` is only
 * the machine's own answer about the key: a jump host that refuses the
 * runner, or a machine that is not there, is `unclear`.
 */
export async function tryLogin(
  target: SshTarget,
  key: string,
  timeoutMs = 60000,
  tools: Partial<Tools> = {},
): Promise<LoginAnswer> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await session(
      target,
      key,
      signal,
      { ...defaultTools, ...tools },
      async (ssh) => {
        const child = ssh("true", "null");
        const [status, words] = await Promise.all([
          child.status,
          collect(child.stderr, 8192),
          collect(child.stdout, 0),
        ]);
        if (status.success) return "accepted";
        const no = target.user + "@" + target.address + ": Permission denied";
        return status.code === 255 && words.includes(no)
          ? "refused"
          : "unclear";
      },
    );
  } catch {
    return "unclear";
  }
}
