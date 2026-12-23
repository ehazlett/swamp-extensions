/**
 * The file a member's backup is kept in on the Hub: one line of manifest,
 * then the archive in encrypted frames.
 *
 *     swamp-serve-backup 1 <manifest as JSON>\n
 *     <frame> <frame> ... <last frame>
 *
 * A frame is 1 MiB of the archive (the last one what is left) under
 * AES-256-GCM. Its key is derived (HKDF-SHA-256) from the Hub's vault key, a
 * salt of the file's own and the whole manifest line, so a changed manifest
 * opens nothing. Its nonce is its number and whether it is the last, so a
 * frame that was changed, moved, repeated or cut off is refused too.
 *
 * The manifest says what the backup holds, in the clear, and no secret.
 */
import { createHash } from "node:crypto";
import { z } from "npm:zod@4";
import { bytes, digest, hash, id } from "./state.ts";

const MAGIC = "swamp-serve-backup 1 ";
const FRAME = 1024 * 1024;
const TAG = 16;
const LINE = 65536;

export const manifest = z.strictObject({
  id,
  createdAt: z.iso.datetime(),
  /** The Hub and the member's name and ID there. */
  hub: z.string().max(300),
  member: z.string().max(64),
  memberId: id,
  /** The machine it was taken on, as the caller binds it. */
  machineId: id,
  /** The swamp build the state is of: the version and the binary's digest. */
  build: z.strictObject({ version: z.string().max(64), binary: hash }),
  /** The archive: its bytes, their digest, and the state's size unpacked. */
  size: z.int().positive(),
  sha256: hash,
  unpacked: z.int().positive(),
  /** Which vault key it is encrypted with: a digest that names the key. */
  keyId: z.string().regex(/^[0-9a-f]{16}$/),
  salt: hash,
  /** What the caller wants to know of it later. Never a secret. */
  about: z.record(
    z.string().max(64),
    z.union([z.string().max(128), z.array(z.string().max(128)).max(64)]),
  ),
});
export type Manifest = z.infer<typeof manifest>;

/** Why a backup file could not be written or read. */
export class SealError extends Error {
  constructor(
    readonly code: "damaged" | "wrong-key" | "hub-space" | "hub-write",
  ) {
    super("backup file: " + code);
  }
}

/** The name of a key: tells two apart, and says nothing of either. */
export const keyIdOf = async (secret: string) =>
  (await digest(bytes("swamp-serve-backup key\n" + secret))).slice(0, 16);

async function fileKey(secret: string, m: Manifest, line: string) {
  const base = await crypto.subtle.importKey(
    "raw",
    bytes(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: Uint8Array.fromHex(m.salt),
      info: Uint8Array.fromHex(await digest(bytes(line))),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}
function nonce(frame: number, last: boolean) {
  const n = new Uint8Array(12);
  n[0] = last ? 1 : 0;
  new DataView(n.buffer).setUint32(8, frame);
  return n;
}
const full = (error: unknown) =>
  /no space left|disk quota|os error (28|122)\b/i.test(String(error));
async function writeAll(file: Deno.FsFile, data: Uint8Array) {
  for (let at = 0; at < data.length;) {
    at += await file.write(data.subarray(at));
  }
}

/**
 * Write a backup file from the archive's bytes as they come. The bytes have
 * to be the ones the manifest describes. A file that could not be finished
 * is removed; one that was is on the disk (synced) when this returns.
 */
export async function seal(
  path: string,
  secret: string,
  input: Manifest,
  /** Hands every piece of the archive to `write`, in order. */
  fill: (write: (chunk: Uint8Array) => Promise<void>) => Promise<void>,
): Promise<void> {
  const m = manifest.parse(input);
  const line = MAGIC + JSON.stringify(m) + "\n";
  if (line.length > LINE) throw new SealError("damaged");
  const key = await fileKey(secret, m, line);
  const sum = createHash("sha256");
  let size = 0;
  let frame = 0;
  let held = 0;
  const buffer = new Uint8Array(FRAME);
  let file: Deno.FsFile | undefined;
  const put = async (data: Uint8Array) => {
    try {
      await writeAll(file!, data);
    } catch (error) {
      throw new SealError(full(error) ? "hub-space" : "hub-write");
    }
  };
  const flush = async (last: boolean) => {
    const sealed = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce(frame++, last) },
      key,
      buffer.subarray(0, held),
    );
    held = 0;
    await put(new Uint8Array(sealed));
  };
  try {
    try {
      file = await Deno.open(path, {
        write: true,
        createNew: true,
        mode: 0o600,
      });
    } catch (error) {
      throw new SealError(full(error) ? "hub-space" : "hub-write");
    }
    await put(bytes(line));
    await fill(async (chunk) => {
      size += chunk.length;
      if (size > m.size) throw new SealError("damaged");
      sum.update(chunk);
      for (let at = 0; at < chunk.length;) {
        // A full buffer is written once more follows: the last frame is
        // the one that says so.
        if (held === FRAME) await flush(false);
        const part = chunk.subarray(at, at + FRAME - held);
        buffer.set(part, held);
        held += part.length;
        at += part.length;
      }
    });
    if (size !== m.size || sum.digest("hex") !== m.sha256) {
      throw new SealError("damaged");
    }
    await flush(true);
    try {
      await file.sync();
    } catch (error) {
      throw new SealError(full(error) ? "hub-space" : "hub-write");
    }
    file.close();
    file = undefined;
  } catch (error) {
    file?.close();
    await Deno.remove(path).catch(() => {});
    throw error;
  } finally {
    buffer.fill(0);
  }
}

async function exactly(file: Deno.FsFile, buffer: Uint8Array) {
  let at = 0;
  while (at < buffer.length) {
    const n = await file.read(buffer.subarray(at));
    if (n === null) break;
    at += n;
  }
  return buffer.subarray(0, at);
}
async function head(file: Deno.FsFile) {
  const start = await exactly(file, new Uint8Array(LINE));
  const cut = start.indexOf(10);
  const line = new TextDecoder().decode(start.subarray(0, cut + 1));
  if (cut < 0 || !line.startsWith(MAGIC)) throw new SealError("damaged");
  try {
    return { line, m: manifest.parse(JSON.parse(line.slice(MAGIC.length))) };
  } catch {
    throw new SealError("damaged");
  }
}

/** What a backup file says it holds. Only {@link unseal} proves it. */
export async function readManifest(path: string): Promise<Manifest> {
  using file = await Deno.open(path, { read: true });
  return (await head(file)).m;
}

/**
 * The archive in a backup file, piece by piece. Every piece is proved before
 * it is handed on; the end, only once the size and the digest are the
 * manifest's.
 */
export async function* unseal(
  path: string,
  secret: string,
): AsyncGenerator<Uint8Array> {
  using file = await Deno.open(path, { read: true });
  const { line, m } = await head(file);
  if (await keyIdOf(secret) !== m.keyId) throw new SealError("wrong-key");
  const start = bytes(line).length;
  const frames = Math.ceil(m.size / FRAME);
  if ((await file.stat()).size !== start + m.size + frames * TAG) {
    throw new SealError("damaged");
  }
  await file.seek(start, Deno.SeekMode.Start);
  const key = await fileKey(secret, m, line);
  const sum = createHash("sha256");
  for (let frame = 0; frame < frames; frame++) {
    const sealed = await exactly(file, new Uint8Array(FRAME + TAG));
    let data: Uint8Array;
    try {
      data = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: nonce(frame, frame === frames - 1) },
          key,
          sealed as Uint8Array<ArrayBuffer>,
        ),
      );
    } catch {
      throw new SealError("damaged");
    }
    sum.update(data);
    if (frame === frames - 1 && sum.copy().digest("hex") !== m.sha256) {
      throw new SealError("damaged");
    }
    yield data;
  }
}

/** Read a whole backup file and prove it. Its manifest. */
export async function verifySeal(path: string, secret: string) {
  const m = await readManifest(path);
  for await (const piece of unseal(path, secret)) piece.fill(0);
  return m;
}
