/**
 * The SSH transport. Everything serve does on a member goes through a
 * {@link Channel}: the claim guard and the deadline wrap every dispatch, and
 * the work itself is one of three things.
 *
 * - `exec`: the fixed helper with fixed arguments, through `@swamp/ssh`.
 * - `put`: a file that holds no secret, through `@swamp/ssh` `copy`.
 * - `putSecret`: a secret file, through {@link DeliverSecret}: `ssh` itself,
 *   the bytes on standard input (deliver.ts). Never `@swamp/ssh`.
 *
 * `@swamp/ssh` records arguments and output verbatim in data, so no secret
 * may be in either. Nothing here knows a provider.
 */
import { z } from "npm:zod@4";
import {
  fingerprint,
  jumpProxyCommand,
  proxyCommandDigest,
  type RecordHandle,
  sshRun,
  type SshTarget,
  sshTarget,
  writtenRecords,
} from "../../provider/contract/contract.ts";
import { type Binding, check, Foreign, type Settings } from "./state.ts";

/**
 * Run through `@swamp/ssh` before the helper is known to be there: the
 * helper's SHA-256, or `none`. It makes the helper's directory when it is
 * missing (root:root 0755, as a system directory is), and writes nothing else.
 */
export const helperProbe = String.raw`set -eu
exec 2>/dev/null
h=$1
d=$(dirname -- "$h")
[ -d "$d" ] || mkdir -p -m 0755 -- "$d"
if [ -L "$h" ] || { [ -e "$h" ] && [ ! -f "$h" ]; }; then
  printf '{"helper":"other"}\n'
elif [ -f "$h" ]; then
  s=$(sha256sum < "$h"); printf '{"helper":"%s"}\n' "\${s%% *}"
else
  printf '{"helper":"none"}\n'
fi
`.replaceAll("\\${", "${");

/**
 * Run through `@swamp/ssh` under sudo, the helper's bytes on standard input:
 * puts a missing helper in place (root's, 0700) only when its SHA-256 is the
 * expected one. Anything already at the path is left alone, except, with a
 * third argument, a regular file with exactly that SHA-256: an earlier
 * helper of ours, replaced.
 */
export const helperInstall = String.raw`set -eu
exec 2>/dev/null
h=$1 want=$2 old=\${3:-}
d=$(dirname -- "$h")
[ -d "$d" ] || mkdir -p -m 0755 -- "$d"
if [ -n "$old" ]; then
  [ -f "$h" ] && [ ! -L "$h" ] || exit 3
  s=$(sha256sum < "$h"); [ "\${s%% *}" = "$old" ] || exit 3
elif [ -e "$h" ] || [ -L "$h" ]; then exit 3; fi
t=$(mktemp -- "$d/.swamp-serve-helper.XXXXXXXXXX")
trap 'rm -f -- "$t"' EXIT
cat > "$t"
chmod 0700 -- "$t"
s=$(sha256sum < "$t")
[ "\${s%% *}" = "$want" ] || exit 4
if [ -n "$old" ]; then mv -fT -- "$t" "$h"; else mv -nT -- "$t" "$h"; fi
trap - EXIT
`.replaceAll("\\${", "${");

export type Guard = <T>(
  expected: Readonly<Binding>,
  dispatch: () => Promise<T>,
) => Promise<T>;
export const maxPiece = 50 * 1024 * 1024;

/**
 * A private file on the member: 0600, owned by the service account. The
 * helper is the one exception: 0700, owned by the login user.
 */
export interface RemoteFile {
  path: string;
  mode: "0600" | "0700";
  owner: string;
}

/** How one command runs: under `sudo -n`, and with what on standard input. */
export interface ExecOptions {
  sudo?: boolean;
  /** Never a secret: `@swamp/ssh` records its arguments. */
  stdin?: string;
}

/** The SSH work that holds no secret. {@link sshRemote} is the real one. */
export interface Remote {
  /** Refuse a target its fleet does not reach as given, with a pinned key. */
  verify(target: SshTarget): Promise<void>;
  /** Run one command. Its standard output, only when it exited 0 cleanly. */
  exec(
    target: SshTarget,
    argv: string[],
    timeoutMs: number,
    options?: ExecOptions,
  ): Promise<string>;
  /** Put a file in place atomically, with its mode, owner and digest checked. */
  copy(
    target: SshTarget,
    file: RemoteFile,
    data: Uint8Array,
    timeoutMs: number,
  ): Promise<void>;
}

/**
 * How secret bytes reach the member: club, sign-in, key, cert, ca and join
 * files. `@swamp/ssh` must never carry them. `sshDeliverSecret` in deliver.ts
 * is the implementation: it streams `data` to the member and leaves `file` in
 * place atomically. It records and returns nothing of the content. With
 * `sudo` it runs as root and writes as the file's owner; `limit` raises the
 * size cap for a file that holds no secret.
 */
export type DeliverSecret = (
  target: SshTarget,
  file: RemoteFile,
  data: Uint8Array,
  timeoutMs: number,
  options?: DeliverOptions,
) => Promise<void>;
export interface DeliverOptions {
  sudo?: boolean;
  /** At most {@link maxPiece}. The secret cap when left out. */
  limit?: number;
}

interface SshContext {
  runModel?: Parameters<typeof sshRun>[0]["runModel"];
  readModelData: (
    behavior: string,
    spec?: string,
  ) => Promise<
    { name: string; version?: number; attributes: Record<string, unknown> }[]
  >;
  queryData?: (predicate: string) => Promise<unknown[]>;
}

const seconds = (ms: number) => {
  check(Number.isFinite(ms) && ms > 0);
  return Math.ceil(ms / 1000);
};
const ran = z.object({
  exitCode: z.literal(0),
  signal: z.null(),
  error: z.undefined().optional(),
  outputTruncated: z.literal(false).optional(),
  stdout: z.string().max(131072),
  stderr: z.literal(""),
  args: z.object({ argv: z.array(z.string()), sudo: z.boolean() }),
});

/** `@swamp/ssh`, on the target's fleet and host, through `context.runModel`. */
export function sshRemote(context: SshContext): Remote {
  async function record(target: SshTarget, spec: string, handle: RecordHandle) {
    const found = await writtenRecords(context, target.fleet, spec, [handle]);
    check(found.length === 1);
    return found[0].attributes;
  }
  async function run(
    target: SshTarget,
    method: string,
    args: Record<string, unknown>,
  ) {
    const handles = await sshRun(context, target, method, args);
    check(handles.length === 1);
    return handles[0];
  }
  return {
    async verify(target) {
      const t = sshTarget.parse(target);
      check(await fingerprint(t.hostKey) === t.hostKeyFingerprint);
      // resolve opens no connection. It reports what the fleet would use.
      const handle = await run(t, "resolve", {});
      check(handle.tags?.count === "1");
      if (t.jump) {
        check(await fingerprint(t.jump.hostKey) === t.jump.hostKeyFingerprint);
      }
      // Through the jump host exactly as the target says, or through none.
      const proxy = t.jump
        ? z.literal(await proxyCommandDigest(jumpProxyCommand(t.jump)))
        : z.undefined();
      const selection = z.object({
        count: z.literal(1),
        hosts: z.tuple([z.object({
          name: z.literal(t.host),
          address: z.literal(t.address),
          port: z.literal(t.port),
          user: z.literal(t.user),
          transport: z.literal("ssh"),
          hostKeyPolicy: z.literal("pinned"),
          proxyDigest: proxy.optional(),
        })]),
      });
      const seen = selection.parse(await record(t, "selection", handle));
      check((seen.hosts[0].proxyDigest === undefined) === !t.jump);
    },
    async exec(target, argv, timeoutMs, options = {}) {
      const sudo = options.sudo === true;
      const handle = await run(target, "exec", {
        argv,
        timeoutSec: seconds(timeoutMs),
        captureOutput: true,
        sudo,
        ...options.stdin === undefined ? {} : { stdin: options.stdin },
      });
      check(handle.tags?.exitCode === "0");
      const result = ran.parse(
        await record(target, "runResult", handle),
      );
      check(JSON.stringify(result.args.argv) === JSON.stringify(argv));
      check(result.args.sudo === sudo);
      return result.stdout;
    },
    async copy(target, file, data, timeoutMs) {
      const dir = await Deno.makeTempDir({ prefix: "swamp-serve-" });
      try {
        await Deno.chmod(dir, 0o700);
        const src = dir + "/payload";
        await Deno.writeFile(src, data, { mode: 0o600, createNew: true });
        const handle = await run(target, "copy", {
          src,
          dst: file.path,
          direction: "to",
          atomic: true,
          mode: file.mode,
          owner: file.owner,
          verifySha256: true,
          timeoutSec: seconds(timeoutMs),
        });
        check(handle.tags?.exitCode === "0");
      } finally {
        await Deno.remove(dir, { recursive: true }).catch(() => {});
      }
    },
  };
}

const metadata = z.object({
  regular: z.literal(true),
  links: z.literal(1),
  owner: z.string(),
  mode: z.literal("0600"),
  parentMode: z.literal("0700"),
  parentOwner: z.string(),
  scope: z.string(),
});

export class Channel {
  readonly #until: number;
  constructor(
    readonly config: Settings,
    readonly scope: string,
    readonly guard: Guard,
    readonly remote: Remote,
    readonly deliver: DeliverSecret,
    deadlineMs: number,
  ) {
    check(
      Number.isSafeInteger(deadlineMs) && deadlineMs > 0 &&
        deadlineMs <= 900000,
    );
    this.#until = performance.now() + deadlineMs;
  }
  hasTime(delay = 0) {
    return this.#until - performance.now() > delay;
  }
  remaining() {
    const ms = Math.ceil(this.#until - performance.now());
    check(ms > 0);
    return ms;
  }
  dispatch<T>(action: () => Promise<T>) {
    const expected = Object.freeze({ ...this.config.expected });
    this.remaining();
    return this.guard(expected, async () => {
      this.remaining();
      const result = await action();
      // A command that outlived the deadline is not a result.
      this.remaining();
      return result;
    });
  }
  path(name: string) {
    return this.config.layout.root + "/" + name;
  }
  /** Every command and file goes through `sudo -n`. */
  get sudo() {
    return this.config.layout.sudo === true;
  }
  private file(name: string): RemoteFile {
    check(/^[a-z0-9.-]+$/.test(name) && !name.startsWith("."));
    return {
      path: this.path(name),
      mode: "0600",
      owner: this.config.layout.owner,
    };
  }
  /** Before anything else: the fleet reaches this target with a pinned key. */
  async open() {
    await this.dispatch(() => this.remote.verify(this.config.target));
  }
  /**
   * The live setting: the helper at `layout.helper` is exactly `helper`. A
   * missing one is put there (0700, the login user's, or root's with sudo).
   * Another program at that path is someone else's: nothing is written over
   * it.
   */
  /**
   * The helper at the layout's path is this one: installed when there is
   * none, replaced when it is an earlier helper of ours (`previous`, by
   * digest), and anything else is someone else's.
   */
  async ensureHelper(
    helper: { data: Uint8Array; sha256: string },
    previous: string[] = [],
  ) {
    const path = this.config.layout.helper;
    const read = async () => {
      const stdout = await this.dispatch(() =>
        this.remote.exec(
          this.config.target,
          ["/bin/sh", "-c", helperProbe, "swamp-serve-helper", path],
          this.remaining(),
          { sudo: this.sudo },
        )
      );
      return z.object({ helper: z.string() }).parse(JSON.parse(stdout))
        .helper;
    };
    const found = await read();
    if (found === helper.sha256) return;
    const upgrade = previous.includes(found);
    if (found !== "none" && !upgrade) throw new Foreign();
    if (this.sudo) {
      // @swamp/ssh copies only as the login user: the bytes go on standard
      // input to a root shell. The helper is code, never a secret.
      await this.dispatch(() =>
        this.remote.exec(
          this.config.target,
          [
            "/bin/sh",
            "-c",
            helperInstall,
            "swamp-serve-helper",
            path,
            helper.sha256,
            ...upgrade ? [found] : [],
          ],
          this.remaining(),
          { sudo: true, stdin: new TextDecoder().decode(helper.data) },
        )
      );
      check(await read() === helper.sha256);
      return;
    }
    const file: RemoteFile = {
      path,
      mode: "0700",
      owner: this.config.target.user,
    };
    await this.dispatch(() =>
      this.remote.copy(this.config.target, file, helper.data, this.remaining())
    );
    check(await read() === helper.sha256);
  }
  async exec(...args: string[]): Promise<unknown> {
    const argv = [this.config.layout.helper, this.scope, ...args];
    const stdout = await this.dispatch(() =>
      this.remote.exec(this.config.target, argv, this.remaining(), {
        sudo: this.sudo,
      })
    );
    try {
      return JSON.parse(stdout);
    } catch {
      throw new Error("invalid member response");
    }
  }
  async apply(...args: string[]) {
    z.strictObject({ ok: z.literal(true) }).parse(await this.exec(...args));
  }
  async inspectFile(name: string) {
    const meta = metadata.parse(await this.exec("stat", this.path(name)));
    const owner = this.config.layout.owner;
    check(
      meta.scope === this.scope && meta.owner === owner &&
        meta.parentOwner === owner,
    );
  }
  /** A file that holds no secret. Its digest is checked on the member. */
  async put(name: string, data: Uint8Array) {
    check(data.length > 0 && data.length <= maxPiece);
    const file = this.file(name);
    // With sudo, @swamp/ssh cannot write as the owner: the bytes go the
    // way secrets do, under sudo, with the larger cap.
    await this.dispatch(() =>
      this.sudo
        ? this.deliver(this.config.target, file, data, this.remaining(), {
          sudo: true,
          limit: maxPiece,
        })
        : this.remote.copy(this.config.target, file, data, this.remaining())
    );
    // A finished copy cannot prove the directory's owner and mode.
    await this.inspectFile(name);
  }
  /** A secret file. It never goes through `@swamp/ssh`. */
  async putSecret(name: string, data: Uint8Array) {
    check(data.length > 0 && data.length <= 65536);
    const file = this.file(name);
    await this.dispatch(() =>
      this.deliver(
        this.config.target,
        file,
        data,
        this.remaining(),
        this.sudo ? { sudo: true } : undefined,
      )
    );
    await this.inspectFile(name);
  }
}

// The apply owns the claim and exclusion lifetime. Its callback supplies the
// revalidated target and an authoritative final check under that same claim.
interface Claim {
  planDigest: string;
  target: SshTarget;
  /** The provider's fresh view of the machine the target belongs to. */
  inspect(): Promise<unknown>;
  current(): Promise<boolean>;
}
const same = (a: SshTarget, b: SshTarget) =>
  JSON.stringify(sshTarget.parse(a)) === JSON.stringify(sshTarget.parse(b));
export function targetGuard(
  config: Settings,
  underClaim: <T>(fn: (claim: Claim) => Promise<T>) => Promise<T>,
): Guard {
  const { target } = config;
  return (expected, dispatch) =>
    underClaim(async (claim) => {
      check(
        same(claim.target, target) && claim.planDigest === expected.planDigest,
      );
      const seen = z.object({
        status: z.literal("owned"),
        state: z.literal("running"),
        planDigest: z.literal(expected.planDigest),
        providerBinding: z.literal(expected.providerBinding),
        machineId: z.literal(expected.machineId),
        ssh: sshTarget,
      }).parse(await claim.inspect());
      check(same(seen.ssh, target));
      check(await claim.current() === true);
      return await dispatch();
    });
}
