/**
 * The machine's SSH key: made in memory, its private half kept by a key
 * store, its public half registered in the Nox key library under the
 * machine's name.
 */
import { z } from "npm:zod@4";
import { fingerprint, publicKeyLine } from "../contract/contract.ts";
import { type Client, refusedCredential } from "./client.ts";
import { type LibraryKey, ProviderError, requireSafe } from "./state.ts";

export interface KeyPair {
  /** An OpenSSH private key, armored. */
  privateKey: string;
  /** Its public key line, without a comment. */
  publicKey: string;
}

/** Where the private half waits until the machine's host record holds it. */
export interface Keys {
  load(): Promise<KeyPair | null>;
  save(pair: KeyPair): Promise<void>;
  /** Remove the private half. Returns the vault keys it could not remove. */
  discard(): Promise<string[]>;
}

/** Where a machine's private keys are. */
export interface Stores {
  /** The first key, until the machine's host record holds it. */
  own: Keys;
  /** A rotation's new key, until it takes the old one's place. */
  next: Keys;
  /** A rotation's old key, until it is shown to be refused. */
  old: Keys;
}

const MAGIC = new TextEncoder().encode("openssh-key-v1\0");
const TYPE = "ssh-ed25519";
const ARMOR = ["-----BEGIN OPENSSH PRIVATE", " KEY-----"].join("");
const ARMOR_END = ["-----END OPENSSH PRIVATE", " KEY-----"].join("");

function concat(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
function uint32(value: number) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}
function field(value: Uint8Array | string) {
  const bytes = typeof value === "string"
    ? new TextEncoder().encode(value)
    : value;
  return concat([uint32(bytes.length), bytes]);
}

/** Make an Ed25519 key pair in OpenSSH form without touching disk. */
export async function generateKey(): Promise<KeyPair> {
  const pair = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]) as CryptoKeyPair;
  const point = new Uint8Array(
    await crypto.subtle.exportKey("raw", pair.publicKey),
  );
  // PKCS#8 of an Ed25519 key ends with its 32-byte seed.
  const seed = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  ).slice(-32);
  const blob = concat([field(TYPE), field(point)]);
  const check = crypto.getRandomValues(new Uint8Array(4));
  const secret = [
    check,
    check,
    field(TYPE),
    field(point),
    field(concat([seed, point])),
    field(""),
  ];
  const length = secret.reduce((n, p) => n + p.length, 0);
  const padding = Uint8Array.from(
    { length: (8 - length % 8) % 8 },
    (_, i) => i + 1,
  );
  const body = concat([
    MAGIC,
    field("none"),
    field("none"),
    field(""),
    uint32(1),
    field(blob),
    field(concat([...secret, padding])),
  ]).toBase64();
  seed.fill(0);
  return {
    privateKey: [ARMOR, ...body.match(/.{1,70}/g)!, ARMOR_END, ""].join("\n"),
    publicKey: TYPE + " " + blob.toBase64(),
  };
}

/** The public key line inside an unencrypted OpenSSH private key. */
export function publicKeyOf(privateKey: string) {
  try {
    const lines = privateKey.trim().split("\n");
    requireSafe(lines[0] === ARMOR && lines.at(-1) === ARMOR_END, "armor");
    const bytes = Uint8Array.fromBase64(lines.slice(1, -1).join(""));
    const view = new DataView(bytes.buffer);
    requireSafe(MAGIC.every((b, i) => bytes[i] === b), "magic");
    let offset = MAGIC.length;
    const next = () => {
      const length = view.getUint32(offset);
      const value = bytes.subarray(offset + 4, offset + 4 + length);
      requireSafe(value.length === length, "length");
      offset += 4 + length;
      return value;
    };
    next();
    next();
    next();
    requireSafe(view.getUint32(offset) === 1, "count");
    offset += 4;
    return publicKeyLine.parse(TYPE + " " + next().toBase64());
  } catch {
    throw new ProviderError("invalid stored SSH key");
  }
}

/** The parts of swamp's vault service a key store uses. */
export interface Vaults {
  get(vault: string, key: string): Promise<string>;
  put(vault: string, key: string, value: string): Promise<void>;
  /** Missing where the method runs on a worker. */
  delete?(vault: string, key: string): Promise<void>;
}

/** The key is not there. A vault that is not found is not this. */
export const absent = (e: unknown) =>
  e instanceof Error &&
  (e.name === "SecretNotFoundError" ||
    /^Secret '.*' not found/.test(e.message));

/**
 * Delete one vault key. Returns it as `vault/key` when it is still there:
 * a worker's vault service cannot delete.
 */
export async function deleteSecret(
  vaults: Vaults | undefined,
  vault: string,
  key: string,
): Promise<string[]> {
  if (typeof vaults?.delete !== "function") return [vault + "/" + key];
  try {
    await vaults.delete(vault, key);
  } catch (e) {
    if (!absent(e)) throw new ProviderError("vault delete failed");
  }
  return [];
}

/** A key store on one vault key: the private half is only ever there. */
export function vaultKeys(
  vaults: Vaults | undefined,
  vault: string,
  key: string,
): Keys {
  const service = () => {
    requireSafe(
      typeof vaults?.get === "function" && typeof vaults.put === "function",
      "vault unavailable",
    );
    return vaults;
  };
  const load = async () => {
    let privateKey: string;
    try {
      privateKey = await service().get(vault, key);
    } catch (e) {
      if (absent(e)) return null;
      if (e instanceof ProviderError) throw e;
      throw new ProviderError("vault read failed");
    }
    return { privateKey, publicKey: publicKeyOf(privateKey) };
  };
  return {
    load,
    async save(pair) {
      try {
        await service().put(vault, key, pair.privateKey);
      } catch (e) {
        if (e instanceof ProviderError) throw e;
        throw new ProviderError("vault write failed");
      }
      // The key is registered with Nox only once the vault gives it back.
      requireSafe(
        (await load())?.privateKey === pair.privateKey,
        "vault write failed",
      );
    },
    async discard() {
      if (!await load()) return [];
      return await deleteSecret(vaults, vault, key);
    },
  };
}

const library = z.object({
  keys: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      fingerprint: z.string(),
      vms: z.array(z.string()),
    }),
  ),
});
type Entry = z.infer<typeof library>["keys"][number];

async function listed(client: Client) {
  const keys = library.safeParse((await client.get("/keys")).body);
  requireSafe(keys.success, "invalid key library");
  return keys.data.keys;
}

/**
 * The name of a machine's key in the Nox library, which takes 32 characters
 * at most: the machine's name, or its start and its 16-digit digest.
 */
export function keyName(machine: string) {
  if (machine.length <= 32) return machine;
  return machine.slice(0, 15).replace(/-+$/, "") + "-" + machine.slice(-16);
}

/** The name the machine's next key takes, while its present one has `used`. */
export function otherName(machine: string, used: string | undefined) {
  const first = keyName(machine);
  if (used !== undefined && used !== first) return first;
  return machine.slice(0, 13).replace(/-+$/, "") + "-" + machine.slice(-16) +
    "-2";
}

/**
 * The library entry of this machine's key, or null when there is none. An
 * entry that has the key's name or fingerprint but is not exactly this key,
 * alone and unused by another VM, is refused.
 */
function claim(
  entries: Entry[],
  machine: string,
  print: string | null,
  name = keyName(machine),
) {
  const candidates = entries.filter((k) =>
    k.name === name || k.fingerprint === print
  );
  if (!candidates.length) return null;
  const [entry] = candidates;
  const parsed = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).safeParse(entry.id);
  requireSafe(
    candidates.length === 1 && parsed.success && entry.name === name &&
      entry.fingerprint === print &&
      entry.vms.every((vm) => vm === machine),
    "unverified SSH key",
  );
  return { id: parsed.data, fingerprint: entry.fingerprint, vms: entry.vms };
}

/** Read-only: fail when the library already holds a key this one collides with. */
export async function checkKey(client: Client, name: string, keys: Keys) {
  const pair = await keys.load();
  const print = pair ? await fingerprint(pair.publicKey) : null;
  claim(await listed(client), name, print);
}

/**
 * The machine's key, made and registered at most once. The private half is
 * stored before the public half is sent, so Nox never has a key whose private
 * half is lost. Nox is asked what it holds before and after the one write, so
 * a lost reply is found by fingerprint and never leads to a second key.
 */
export async function ensureKey(
  client: Client,
  name: string,
  keys: Keys,
): Promise<LibraryKey> {
  let pair = await keys.load();
  if (!pair) {
    pair = await generateKey();
    await keys.save(pair);
  }
  return await register(client, name, pair, keyName(name));
}

/** Put a stored key into the library under `label`, at most once. */
export async function register(
  client: Client,
  machine: string,
  pair: KeyPair,
  label: string,
): Promise<LibraryKey> {
  const print = await fingerprint(pair.publicKey);
  let entry = claim(await listed(client), machine, print, label);
  if (!entry) {
    const reply = await client.send("POST", "/keys", {
      name: label,
      publicKey: pair.publicKey,
    });
    const refused = refusedCredential(reply);
    if (refused) throw new ProviderError(refused);
    entry = claim(await listed(client), machine, print, label);
  }
  requireSafe(entry && !entry.vms.length, "unverified SSH key");
  return { id: entry.id, fingerprint: entry.fingerprint };
}

/**
 * Remove the machine's key from the library. `key` is the checkpoint's; for
 * a machine that was never submitted it is found by the stored private half.
 * A key that is not provably this machine's is left alone.
 */
export async function removeKey(
  client: Client,
  name: string,
  key: Omit<LibraryKey, "id"> & { id: string | null } | null,
  keys: Keys,
) {
  let print = key?.fingerprint ?? null;
  if (!print) {
    const pair = await keys.load();
    if (!pair) return;
    print = await fingerprint(pair.publicKey);
  }
  const label = key?.name;
  const entry = claim(await listed(client), name, print, label);
  if (!entry) return;
  requireSafe(!key?.id || entry.id === key.id, "unverified SSH key");
  const refused = refusedCredential(
    await client.send("DELETE", "/keys/" + entry.id),
  );
  if (refused) throw new ProviderError(refused);
  requireSafe(
    !claim(await listed(client), name, print, label),
    "SSH key removal failed",
  );
}
