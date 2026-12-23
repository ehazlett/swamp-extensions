/**
 * A member's state to the Hub and back, over SSH, with any provider.
 *
 * - {@link takeBackup}: the member helper stops the serve, writes one archive
 *   of its state on the member and starts the serve again; then the archive
 *   comes over into an encrypted file (seal.ts), read back before it counts.
 *   The serve is down only for the copy on its own disk, and the helper
 *   starts it again by itself, so a lost connection leaves none stopped.
 * - {@link restoreMember}: the archive goes over and is checked and unpacked
 *   beside the running serve, then takes the state's place. What it replaces
 *   stays on the member, under the run's ID, until the caller has verified
 *   the restored serve (`bootstrap`, then a smoke) and calls
 *   {@link acceptRestore}, or {@link revertRestore} to put it back.
 *
 * The archive holds every secret of the member. Its bytes go through `ssh`
 * itself, as secrets do (deliver.ts), never through `@swamp/ssh`, which
 * records what a command prints. What goes through `@swamp/ssh` here is
 * fixed arguments, sizes, digests and one-word refusals.
 */
import { z } from "npm:zod@4";
import {
  collect,
  defaultTools,
  DeliveryError,
  ended,
  quote,
  session,
} from "./deliver.ts";
import { binary, deliverFiles, execution, files, service } from "./install.ts";
import { helperPayload } from "./member_helper.ts";
import { previousHelperDigests } from "./member_helper_previous.ts";
import type { Channel } from "./remote.ts";
import { channel, type Runtime, validate } from "./runtime.ts";
import {
  keyIdOf,
  type Manifest,
  readManifest,
  seal,
  SealError,
  unseal,
  verifySeal,
} from "./seal.ts";
import {
  bytes,
  check,
  digest,
  Foreign,
  hash,
  id,
  locked,
  pinOf,
  rebind,
  unit,
} from "./state.ts";
export { keyIdOf, type Manifest, readManifest, SealError, verifySeal };

/**
 * Why a backup or a restore did not happen: the helper's word, or ours. It
 * holds nothing the member printed but that word.
 */
export class BackupError extends Error {
  constructor(readonly code: string) {
    super("member backup: " + code);
  }
}

const refusal = z.strictObject({ error: z.string().regex(/^[a-z-]{1,40}$/) });
/** One helper operation that answers its refusals. */
export async function ask<T>(
  c: Channel,
  schema: z.ZodType<T>,
  ...args: string[]
) {
  const reply = await c.exec(...args);
  const refused = refusal.safeParse(reply);
  if (refused.success) throw new BackupError(refused.data.error);
  return schema.parse(reply);
}
export const done = z.strictObject({ ok: z.literal(true) });
const size = z.int().positive();
const snapshot = z.strictObject({
  size,
  sha256: hash,
  unpacked: size,
  /** How long the serve was down, about. */
  seconds: z.int().min(0),
  /** A serve that was stopped for the copy is up again, and answers. */
  back: z.boolean(),
  running: z.boolean(),
});
const reverted = z.strictObject({
  reverted: z.boolean(),
  running: z.boolean(),
});

/** What a restore needs to know of a machine, whatever state it is in. */
const glance = z.object({
  arch: z.literal("x86_64"),
  os: z.literal("linux"),
  scope: hash.nullable(),
  binary: hash.nullable(),
  version: z.string().nullable(),
  service: hash.nullable(),
});
export async function look(c: Channel) {
  const g = glance.parse(await c.exec("inspect"));
  if (g.scope !== null && g.scope !== c.scope) throw new Foreign();
  return g;
}

/** The member, reached with the current helper, under its journal's lock. */
export function reach<T>(
  input: unknown,
  r: Runtime,
  use: (c: Channel, member: string) => Promise<T>,
): Promise<T> {
  const config = validate(input, r);
  return locked(r.dir, config, async (j) => {
    check(j.state.phase === "confirmed");
    const c = await channel(r, config, j.scope);
    if (!config.simulated) {
      await c.ensureHelper(
        await helperPayload(config.layout),
        await previousHelperDigests(config.layout),
      );
    }
    return await use(c, j.state.memberId!);
  });
}

/** Run one helper operation over `ssh` itself: its streams are ours alone. */
export async function stream<T>(
  c: Channel,
  r: Runtime,
  op: string[],
  stdin: "piped" | "null",
  use: (child: Deno.ChildProcess) => Promise<T>,
): Promise<T> {
  check(r.sshKey);
  const { target, layout } = c.config;
  const argv = [
    ...c.sudo ? ["sudo", "-n", "--"] : [],
    layout.helper,
    c.scope,
    ...op,
  ];
  let key: string;
  try {
    key = await r.sshKey();
  } catch {
    throw new BackupError("key");
  }
  return await c.dispatch(async () => {
    const signal = AbortSignal.timeout(c.remaining());
    const tools = { ...defaultTools, ...r.tools };
    try {
      return await session(target, key, signal, tools, async (ssh) => {
        const child = ssh(argv.map(quote).join(" "), stdin);
        const words = collect(child.stderr, 8192);
        let result: T;
        try {
          result = await use(child);
        } catch (error) {
          try {
            child.kill("SIGTERM");
          } catch { /* gone */ }
          await child.stdout.cancel().catch(() => {});
          const cause = await ended(child, words, signal);
          // A pipe that broke under us: ssh is gone, and says why.
          throw error instanceof BackupError || error instanceof SealError
            ? error
            : new BackupError(cause === "failed" ? "interrupted" : cause);
        }
        const [status] = await Promise.all([child.status, words]);
        if (!status.success) throw new BackupError("interrupted");
        return result;
      });
    } catch (error) {
      if (error instanceof DeliveryError) throw new BackupError(error.code);
      throw error;
    }
  });
}

export interface TakeBackup {
  /** The backup's own ID, a UUID. */
  id: string;
  /**
   * The caller knows that no restore is open: a replaced state that is still
   * on the member is what an accepted one could not delete, and goes.
   */
  settled?: true;
  /** Where the file goes: a path nothing is at yet. */
  path: string;
  /** The key it is encrypted with, from the Hub's vault. */
  secret: string;
  about?: Manifest["about"];
}
export interface TakenBackup {
  manifest: Manifest;
  /** The serve runs now. */
  running: boolean;
  /** A serve that was stopped for the copy did not answer again. */
  down: boolean;
  /** Seconds the serve was down for it. */
  seconds: number;
}

/** Back up one confirmed member into an encrypted file. */
export function takeBackup(
  input: unknown,
  r: Runtime,
  options: TakeBackup,
): Promise<TakenBackup> {
  return reach(input, r, async (c, memberId) => {
    const g = await look(c);
    if (!g.scope || !g.binary || !g.version || !g.service) {
      throw new BackupError("not-installed");
    }
    // The helper starts the serve again itself. When it could not, or its
    // answer was lost, it is asked once more.
    const resume = () =>
      ask(c, z.strictObject({ running: z.boolean() }), "resume");
    if (options.settled) await ask(c, done, "clear");
    let s: z.infer<typeof snapshot>;
    try {
      s = await ask(c, snapshot, "snapshot");
    } catch (error) {
      const up = await resume().then(() => true, () => false);
      if (error instanceof BackupError) {
        throw up && error.code === "copy-and-start"
          ? new BackupError("copy")
          : error;
      }
      throw new BackupError(up ? "interrupted" : "interrupted-and-stopped");
    }
    let running = s.running;
    let back = s.back;
    if (!back) {
      back = running = await resume().then((x) => x.running, () => false);
    }
    const m: Manifest = {
      id: options.id,
      createdAt: new Date().toISOString(),
      hub: c.config.hub,
      member: c.config.member,
      memberId,
      machineId: c.config.expected.machineId,
      build: { version: g.version, binary: g.binary },
      size: s.size,
      sha256: s.sha256,
      unpacked: s.unpacked,
      keyId: await keyIdOf(options.secret),
      salt: crypto.getRandomValues(new Uint8Array(32)).toHex(),
      about: options.about ?? {},
    };
    const part = options.path + ".part";
    try {
      await seal(
        part,
        options.secret,
        m,
        (write) =>
          stream(c, r, ["send"], "null", async (child) => {
            for await (const chunk of child.stdout) {
              await write(chunk);
              chunk.fill(0);
            }
          }),
      );
      // Read back from the disk before it counts as a backup.
      await verifySeal(part, options.secret);
      await Deno.rename(part, options.path);
    } catch (error) {
      await Deno.remove(part).catch(() => {});
      throw error;
    } finally {
      await ask(c, done, "clear").catch(() => {});
    }
    return { manifest: m, running, down: !back, seconds: s.seconds };
  });
}

export interface RestoreMember {
  path: string;
  secret: string;
  /** The restore's run: what the replaced state is kept under. */
  run: string;
  /** An earlier restore whose replaced state may still wait there. */
  unfinished?: string | null;
  /** Called before the state is replaced: from then on it can be reverted. */
  replacing: () => Promise<void>;
}

/**
 * Put a backup in place of a member's state, on its machine or on a new one
 * the caller has bound. The serve is left stopped, with its secret files as
 * the Hub's vaults have them now: `bootstrap` starts and verifies it.
 */
export async function restoreMember(
  input: unknown,
  r: Runtime,
  options: RestoreMember,
): Promise<Manifest> {
  const { path, secret, run } = options;
  id.parse(run);
  const config = validate(input, r);
  // Everything about the file is proved before the member is touched.
  const m = await verifySeal(path, secret);
  const pin = pinOf(config);
  if (m.hub !== config.hub || m.member !== config.member) {
    throw new BackupError("another-member");
  }
  if (m.build.version !== pin.version || m.build.binary !== pin.binary) {
    throw new BackupError("another-build");
  }
  await rebind(r.dir, config, m.memberId);
  return await reach(input, r, async (c) => {
    let g = await look(c);
    if (g.scope && options.unfinished) {
      await ask(c, reverted, "revert", options.unfinished);
      g = await look(c);
    }
    if (!g.scope) await c.apply("prepare", config.layout.owner, "0700");
    await ask(c, done, "clear");
    if (g.binary !== pin.binary) await binary(c, config, r.sources);
    const reply = await stream(
      c,
      r,
      ["receive", String(m.size), String(m.unpacked), m.sha256],
      "piped",
      (child) => upload(child, unseal(path, secret)),
    );
    if (reply !== null) throw new BackupError(reply);
    await options.replacing();
    await ask(c, done, "swap", run);
    // The Hub's vaults are where these come from: a certificate or a key
    // that was replaced since the backup does not come back with it.
    await deliverFiles(c, r.sources, files);
    if (!g.service) {
      const text = bytes(service(config.layout, execution(config)));
      await c.put("unit", text);
      await c.apply("reconfigure", unit, await digest(text));
    }
    return m;
  });
}

/** The archive to `receive`, once it says it is ready. Its refusal, or null. */
async function upload(
  child: Deno.ChildProcess,
  pieces: AsyncIterable<Uint8Array>,
): Promise<string | null> {
  const reader = child.stdout.getReader();
  const writer = child.stdin.getWriter();
  let text = "";
  const line = async () => {
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done || text.length > 1024) return null;
      text += new TextDecoder().decode(value);
    }
    const cut = text.indexOf("\n");
    const found = text.slice(0, cut);
    text = text.slice(cut + 1);
    return found;
  };
  const verdict = (reply: string | null) => {
    if (reply === null) throw new BackupError("interrupted");
    const parsed: unknown = JSON.parse(reply);
    const refused = refusal.safeParse(parsed);
    if (refused.success) return refused.data.error;
    done.parse(parsed);
    return null;
  };
  try {
    const first = await line();
    if (first !== "ready") {
      const refused = verdict(first);
      if (refused === null) throw new BackupError("interrupted");
      return refused;
    }
    // Only now, with a pinned host that passed its checks, does a byte go.
    try {
      for await (const piece of pieces) {
        await writer.write(piece);
        piece.fill(0);
      }
    } catch (error) {
      if (error instanceof SealError) throw error;
      // The member stopped reading: it says why, if it still can.
      const refused = verdict(await line());
      if (refused === null) throw new BackupError("interrupted");
      return refused;
    }
    await writer.close();
    return verdict(await line());
  } finally {
    await writer.abort().catch(() => {});
    reader.releaseLock();
    await child.stdout.cancel().catch(() => {});
  }
}

/** The state a restore replaced, back in place and running. */
export function revertRestore(input: unknown, r: Runtime, run: string) {
  return reach(
    input,
    r,
    (c) => ask(c, reverted, "revert", id.parse(run)),
  );
}
/** The restored state stays: what it replaced is deleted. */
export async function acceptRestore(input: unknown, r: Runtime, run: string) {
  await reach(input, r, (c) => ask(c, done, "accept", id.parse(run)));
}
