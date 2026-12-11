/**
 * ed25519 SSH keypairs in OpenSSH formats, made with WebCrypto (no ssh-keygen
 * needed on the host).
 *
 * @module
 */

export interface SshKeypair {
  /** `ssh-ed25519 AAAA… comment`, for authorized_keys. */
  publicKey: string;
  /** Unencrypted `-----BEGIN OPENSSH PRIVATE KEY-----` block. */
  privateKey: string;
  /** `SHA256:…`, as `ssh-keygen -l` prints it. */
  fingerprint: string;
}

const enc = new TextEncoder();
const TYPE = "ssh-ed25519";

function u32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
}

function cat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** SSH wire `string`: uint32 length + bytes. */
function str(b: Uint8Array | string): Uint8Array {
  const bytes = typeof b === "string" ? enc.encode(b) : b;
  return cat(u32(bytes.length), bytes);
}

function b64(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

/** The public key blob (`string type, string key`) that fingerprints hash. */
export function publicBlob(pub: Uint8Array): Uint8Array<ArrayBuffer> {
  return cat(str(TYPE), str(pub));
}

export async function fingerprintOf(pub: Uint8Array): Promise<string> {
  const h = new Uint8Array(
    await crypto.subtle.digest("SHA-256", publicBlob(pub)),
  );
  return `SHA256:${b64(h).replace(/=+$/, "")}`;
}

/** Fingerprint of an authorized_keys line (`type base64 [comment]`), or null if it isn't one. */
export async function fingerprintOfLine(line: string): Promise<string | null> {
  const blob = line.trim().split(/\s+/)[1];
  if (!blob) return null;
  try {
    const bin = atob(blob);
    const h = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        Uint8Array.from(bin, (c) => c.charCodeAt(0)),
      ),
    );
    return `SHA256:${b64(h).replace(/=+$/, "")}`;
  } catch {
    return null;
  }
}

/** Encode a raw ed25519 seed + public key as an OpenSSH private key. Exported for tests. */
export function openSshPrivateKey(
  seed: Uint8Array,
  pub: Uint8Array,
  comment: string,
  check: number,
): string {
  let priv = cat(
    u32(check),
    u32(check),
    str(TYPE),
    str(pub),
    str(cat(seed, pub)),
    str(comment),
  );
  const pad = (8 - (priv.length % 8)) % 8;
  priv = cat(priv, Uint8Array.from({ length: pad }, (_, i) => i + 1));
  const body = cat(
    enc.encode("openssh-key-v1\0"),
    str("none"),
    str("none"),
    str(new Uint8Array(0)),
    u32(1),
    str(publicBlob(pub)),
    str(priv),
  );
  const lines = b64(body).match(/.{1,70}/g) ?? [];
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${
    lines.join("\n")
  }\n-----END OPENSSH PRIVATE KEY-----\n`;
}

/** Make a new ed25519 keypair labelled `comment`. */
export async function generateSshKeypair(comment: string): Promise<SshKeypair> {
  if (!/^[\x21-\x7e]{1,128}$/.test(comment)) {
    throw new Error("key comment must be printable ASCII without spaces");
  }
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ]) as CryptoKeyPair;
  const pub = new Uint8Array(
    await crypto.subtle.exportKey("raw", kp.publicKey),
  );
  const pkcs8 = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", kp.privateKey),
  );
  // PKCS#8 for ed25519 is a fixed 16-byte header followed by the 32-byte seed.
  if (pub.length !== 32 || pkcs8.length !== 48) {
    throw new Error("unexpected ed25519 key encoding");
  }
  const seed = pkcs8.slice(16);
  const check = crypto.getRandomValues(new Uint32Array(1))[0];
  return {
    publicKey: `${TYPE} ${b64(publicBlob(pub))} ${comment}`,
    privateKey: openSshPrivateKey(seed, pub, comment, check),
    fingerprint: await fingerprintOf(pub),
  };
}
