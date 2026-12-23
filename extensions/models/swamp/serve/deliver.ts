/**
 * Secret delivery. One secret goes over SSH standard input into a 0600 file
 * in a 0700 directory the service account owns, and is renamed into place
 * only after both sides agree on its SHA-256 digest.
 *
 * This file runs `ssh` itself. `@swamp/ssh` records arguments and output
 * verbatim in data, so it never carries a secret. Here nothing of the secret
 * or of the private key is in an argument, the environment, a log line, an
 * error or a record: the key goes to a per-call `ssh-agent` over standard
 * input, the secret to `ssh` over standard input.
 */
import { z } from "npm:zod@4";
import {
  type SshTarget,
  sshTarget,
  vaultRef,
} from "../../provider/contract/contract.ts";
import {
  collect,
  defaultTools,
  DeliveryError,
  ended,
  type Failure,
  failures,
  session,
  sshFailure,
  type Tools,
} from "../../provider/contract/ssh_session.ts";
import { type DeliverSecret, maxPiece, type RemoteFile } from "./remote.ts";
import { digest, hash } from "./state.ts";

export {
  collect,
  defaultTools,
  DeliveryError,
  ended,
  type Failure,
  failures,
  session,
  type Tools,
};

/** The largest secret, in bytes. */
export const maxSecret = 65536;

export const outcomes = ["delivered", ...failures] as const;

const path = z.string().regex(/^(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/).max(200);
const account = z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/);
const decode = (data: Uint8Array) => new TextDecoder().decode(data);
const encode = (text: string) => new TextEncoder().encode(text);
export const quote = (value: string) =>
  "'" + value.replaceAll("'", "'\\''") + "'";

/**
 * What runs on the machine, as `/bin/sh -c 'eval "$0"' <this> <directory>
 * <name> <owner>`. It holds no single quote. It speaks three lines, each
 * `swamp-deliver <word>`:
 *
 * 1. `ready` after its checks, or `refused <what>`. Nothing secret is sent
 *    before `ready`.
 * 2. `wrote <sha256>` after it read a size line and that many bytes into a
 *    temporary file beside the destination.
 * 3. `done` after it read `commit` and renamed the file into place. Without
 *    `commit` it removes the temporary file and the destination is untouched.
 *
 * As root for another owner it runs itself again as that owner, so no file
 * here is ever opened with more rights than the service account has.
 */
export const remoteScript = String.raw`set -eu
dir=$1 name=$2 owner=$3
say() { printf "swamp-deliver %s\n" "$*"; }
refuse() { say refused "$1"; exit 3; }
if [ "$(id -un)" != "$owner" ]; then
  [ "$(id -u)" = 0 ] || refuse user
  exec runuser -u "$owner" -- /bin/sh -c "eval \"\$0\"" "$0" "$@"
fi
umask 077
dst=$dir/$name
[ "$(cd -P -- "$dir" 2>/dev/null && pwd -P)" = "$dir" ] || refuse directory
[ "$(stat -c "%U %a" -- "$dir")" = "$owner 700" ] || refuse directory
if [ -L "$dst" ] || [ -e "$dst" ]; then
  [ ! -L "$dst" ] && [ -f "$dst" ] || refuse file
  [ "$(stat -c "%U %a %h" -- "$dst")" = "$owner 600 1" ] || refuse file
fi
tmp=$(mktemp -- "$dir/.deliver.XXXXXXXXXX") || refuse directory
cleanup() { rm -f -- "$tmp"; }
trap cleanup EXIT
trap "exit 1" HUP INT TERM PIPE
say ready
IFS= read -r size
case $size in ""|*[!0-9]*) exit 1 ;; esac
head -c "$size" > "$tmp"
set -- $(sha256sum < "$tmp")
say wrote "$1"
IFS= read -r verdict
[ "$verdict" = commit ] || exit 1
[ "$(stat -c "%U %a %h %s" -- "$tmp")" = "$owner 600 1 $size" ] || exit 1
mv -fT -- "$tmp" "$dst"
trap - EXIT
say done
`;

/**
 * The command line of {@link remoteScript} for one destination. With `sudo`
 * it starts as root (`sudo -n`) and runs itself again as `owner`.
 */
export function remoteCommand(file: string, owner: string, sudo = false) {
  const cut = file.lastIndexOf("/");
  return (sudo ? "sudo -n -- " : "") + "/bin/sh -c " + quote('eval "$0"') +
    " " +
    [remoteScript, file.slice(0, cut), file.slice(cut + 1), owner].map(quote)
      .join(" ");
}

export interface Delivery {
  target: SshTarget;
  /** The target's private key. */
  key: string;
  file: RemoteFile;
  data: Uint8Array;
  timeoutMs: number;
  tools?: Partial<Tools>;
  /** Start as root through `sudo -n`; the file is still written as its owner. */
  sudo?: boolean;
  /**
   * The size cap: {@link maxSecret} when left out. A file that holds no
   * secret may be up to {@link maxPiece}.
   */
  limit?: number;
}

function deadline(ms: number) {
  if (!Number.isFinite(ms) || ms <= 0 || ms > 900000) {
    throw new DeliveryError("invalid");
  }
  return AbortSignal.timeout(Math.ceil(ms));
}

/**
 * Deliver `data` to `file` on the target. Returns the digest both sides
 * agreed on. Throws a {@link DeliveryError}, which holds a code and nothing
 * else.
 */
export async function deliver(
  request: Delivery,
  signal = deadline(request.timeoutMs),
): Promise<{ path: string; sha256: string }> {
  const { target, key, file, data } = request;
  const tools = { ...defaultTools, ...request.tools };
  const sudo = request.sudo === true;
  const limit = request.limit ?? maxSecret;
  if (
    !sshTarget.safeParse(target).success ||
    !path.safeParse(file.path).success ||
    !account.safeParse(file.owner).success || file.mode !== "0600" ||
    !Number.isSafeInteger(limit) || limit < 1 || limit > maxPiece ||
    !(data instanceof Uint8Array) || data.length === 0 ||
    data.length > limit
  ) throw new DeliveryError("invalid");
  if (!sudo && target.user !== "root" && target.user !== file.owner) {
    throw new DeliveryError("refused-user");
  }
  const sha256 = await digest(data);
  let sent = 0;
  try {
    return await session(target, key, signal, tools, async (ssh) => {
      const child = ssh(remoteCommand(file.path, file.owner, sudo), "piped");
      const stderr = collect(child.stderr, 8192);
      const writer = child.stdin.getWriter();
      const reader = child.stdout.getReader();
      let buffer = "";
      /** The next protocol line's words, or null when the stream ended. */
      const line = async () => {
        while (!buffer.includes("\n")) {
          const { value, done } = await reader.read();
          if (done || buffer.length > 1024) return null;
          buffer += decode(value);
        }
        const cut = buffer.indexOf("\n");
        const words = buffer.slice(0, cut).split(" ");
        buffer = buffer.slice(cut + 1);
        return words.shift() === "swamp-deliver" ? words : [];
      };
      const fail = async (code?: Failure): Promise<never> => {
        await writer.close().catch(() => {});
        await reader.cancel().catch(() => {});
        const cause = await ended(child, stderr, signal);
        throw new DeliveryError(
          signal.aborted ? "timeout" : code ?? cause,
          sent,
        );
      };
      try {
        const first = await line();
        if (first === null) return await fail();
        if (first[0] === "refused") {
          const what = "refused-" + first[1] as Failure;
          return await fail(failures.includes(what) ? what : "failed");
        }
        if (first.join(" ") !== "ready") return await fail("failed");
        // Only now, on a session with the pinned host that passed its
        // checks, does a secret byte leave this process.
        await writer.write(encode(data.length + "\n"));
        await writer.write(data);
        sent = data.length;
        const wrote = await line();
        if (wrote === null) return await fail();
        if (wrote.length !== 2 || wrote[0] !== "wrote") {
          return await fail("failed");
        }
        if (wrote[1] !== sha256) return await fail("digest-mismatch");
        await writer.write(encode("commit\n"));
        await writer.close();
        const last = await line();
        if (last === null) return await fail();
        if (last.join(" ") !== "done") return await fail("failed");
        await reader.cancel().catch(() => {});
        await stderr;
        if (!(await child.status).success) {
          throw new DeliveryError(signal.aborted ? "timeout" : "failed", sent);
        }
        return { path: file.path, sha256 };
      } catch (error) {
        if (error instanceof DeliveryError) throw error;
        // A pipe that broke under a write: ssh is gone, and says why.
        return await fail();
      }
    });
  } catch (error) {
    if (error instanceof DeliveryError) throw error;
    throw new DeliveryError(signal.aborted ? "timeout" : "failed", sent);
  }
}

const argv = z.array(z.string().min(1).max(4096).regex(/^[^\0\r\n]*$/)).min(1)
  .max(64);

/** Where a command that prints the secret runs. */
export type CommandSource =
  | { argv: string[] }
  | { argv: string[]; target: SshTarget; key: string };

/**
 * Run a command and return its standard output, at most {@link maxSecret}
 * bytes. Locally the command runs without a shell. With a target it runs on
 * that machine over SSH, each argument quoted. The caller zeroes the result.
 */
export async function capture(
  source: CommandSource,
  signal: AbortSignal,
  tools: Partial<Tools> = {},
): Promise<Uint8Array> {
  const command = argv.safeParse(source.argv);
  if (!command.success) throw new DeliveryError("invalid");
  const held = new Uint8Array(maxSecret + 1);
  const read = async (child: Deno.ChildProcess) => {
    let size = 0;
    for await (const chunk of child.stdout) {
      const room = held.length - size;
      held.set(chunk.subarray(0, room), size);
      size += Math.min(chunk.length, room);
      chunk.fill(0);
    }
    return size;
  };
  try {
    let size: number;
    if ("target" in source) {
      size = await session(
        source.target,
        source.key,
        signal,
        { ...defaultTools, ...tools },
        async (ssh) => {
          const child = ssh(command.data.map(quote).join(" "), "null");
          const stderr = collect(child.stderr, 8192);
          const size = await read(child);
          const [status, words] = await Promise.all([child.status, stderr]);
          if (signal.aborted) throw new DeliveryError("timeout");
          if (status.code === 255) throw new DeliveryError(sshFailure(words));
          return status.success ? size : 0;
        },
      );
    } else {
      // swamp-quality-ignore deno-command
      const child = new Deno.Command(command.data[0], {
        args: command.data.slice(1),
        stdin: "null",
        stdout: "piped",
        stderr: "null",
        signal,
      }).spawn();
      size = await read(child);
      if (!(await child.status).success) size = 0;
    }
    if (signal.aborted) throw new DeliveryError("timeout");
    if (size === 0 || size > maxSecret) {
      throw new DeliveryError("source-failed");
    }
    return held.subarray(0, size);
  } catch (error) {
    held.fill(0);
    if (error instanceof DeliveryError) throw error;
    throw new DeliveryError(signal.aborted ? "timeout" : "source-failed");
  }
}

/**
 * The runtime's secret seam, filled: every secret file serve installs goes
 * through {@link deliver}. `key` returns the target's private key at use.
 */
export function sshDeliverSecret(
  key: (target: SshTarget) => Promise<string>,
  tools?: Partial<Tools>,
): DeliverSecret {
  return async (target, file, data, timeoutMs, options = {}) => {
    const signal = deadline(timeoutMs);
    let secret: string;
    try {
      secret = await key(target);
    } catch {
      throw new DeliveryError("key");
    }
    await deliver(
      { target, key: secret, file, data, timeoutMs, tools, ...options },
      signal,
    );
  };
}

const source = z.discriminatedUnion("kind", [
  /** A value in a vault. */
  z.strictObject({ kind: z.literal("vault"), ...vaultRef.shape }),
  /** The output of a command run here, on the Hub. */
  z.strictObject({ kind: z.literal("hub"), argv }),
  /** The output of a command run on another member, over SSH. */
  z.strictObject({ kind: z.literal("member"), target: sshTarget, argv }),
]);

// swamp validates a method's arguments together with the definition's global
// arguments, so the top level is not strict.
export const deliverArguments = z.object({
  /** The machine that receives the secret. */
  target: sshTarget,
  /** The file to write. Its directory must exist, 0700, the owner's. */
  path,
  /** The service account that owns the directory and the file. */
  owner: account,
  source,
  /** One deadline for the source and the delivery together. */
  timeoutSec: z.int().min(1).max(900).default(60),
});

/** All a delivery records: where, the digest of the bytes, how it ended. */
export const deliveryRecord = z.strictObject({
  path,
  sha256: hash.nullable(),
  outcome: z.enum(outcomes),
});
export type DeliveryRecord = z.infer<typeof deliveryRecord>;

export interface DeliverContext {
  /** swamp's vaults. Present where the method runs on the serve or locally. */
  vaultService?: { get(vault: string, key: string): Promise<string> };
  writeResource: (
    spec: string,
    name: string,
    data: DeliveryRecord,
  ) => Promise<{ name: string }>;
}

/** Read a vault value inside the method. It is never an argument. */
export async function vaultValue(
  context: Pick<DeliverContext, "vaultService">,
  ref: { vault: string; key: string },
  missing: Failure,
) {
  try {
    const value = await context.vaultService!.get(ref.vault, ref.key);
    if (typeof value !== "string" || value === "") throw new Error();
    return value;
  } catch {
    throw new DeliveryError(missing);
  }
}

/** The `deliverSecret` method of the serve behavior. */
export async function deliverSecret(
  input: unknown,
  context: DeliverContext,
  tools?: Partial<Tools>,
) {
  const parsed = deliverArguments.safeParse(input);
  // Nothing of a refused request is echoed: it may be a misplaced secret.
  if (!parsed.success) throw new DeliveryError("invalid");
  const args = parsed.data;
  const record: DeliveryRecord = {
    path: args.path,
    sha256: null,
    outcome: "failed",
  };
  let data: Uint8Array | undefined;
  try {
    const signal = deadline(args.timeoutSec * 1000);
    const from = args.source;
    if (from.kind === "vault") {
      data = encode(await vaultValue(context, from, "source-failed"));
    } else if (from.kind === "hub") {
      data = await capture({ argv: from.argv }, signal, tools);
    } else {
      const key = await vaultValue(context, from.target.key, "key");
      data = await capture(
        { argv: from.argv, target: from.target, key },
        signal,
        tools,
      );
    }
    const key = await vaultValue(context, args.target.key, "key");
    const done = await deliver({
      target: args.target,
      key,
      file: { path: args.path, mode: "0600", owner: args.owner },
      data,
      timeoutMs: args.timeoutSec * 1000,
      tools,
    }, signal);
    record.sha256 = done.sha256;
    record.outcome = "delivered";
  } catch (error) {
    record.outcome = error instanceof DeliveryError ? error.code : "failed";
  } finally {
    data?.fill(0);
  }
  const name = args.target.host + "-" +
    (await digest(encode(args.path))).slice(0, 16);
  const handle = await context.writeResource("delivery", name, record);
  // The record is written first, so a failure is on record too.
  if (record.outcome !== "delivered") {
    throw new DeliveryError(record.outcome);
  }
  return { dataHandles: [handle] };
}
