/**
 * vm's managed section of a guest's `~/.ssh/authorized_keys`.
 *
 * vm owns the lines between its two markers and rewrites them wholesale.
 * Lines outside the markers are left alone, except copies of keys vm now
 * manages (for example the keys cloud-init wrote at first boot), which are
 * moved into the section so that removing one through vm really removes it.
 *
 * The marker lines still say "nox": they are what guests already have, and
 * splitSection finds the section by them, so they must not change.
 *
 * @module
 */
import { fingerprintOfLine } from "../../_lib/host/sshkey.ts";

export const BEGIN =
  "# --- nox managed keys: edits between these markers are replaced ---";
export const END = "# --- end nox managed keys ---";

/** One labelled user key. */
export interface ManagedKey {
  label: string;
  publicKey: string;
  fingerprint: string;
}

/** Split a file into the managed section's lines (null if there is none) and the rest. */
export function splitSection(
  text: string,
): { managed: string[] | null; outside: string[] } {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const b = lines.indexOf(BEGIN);
  const e = b >= 0 ? lines.indexOf(END, b + 1) : -1;
  if (b < 0 || e < 0) {
    return {
      managed: null,
      outside: lines.filter((l) => l !== BEGIN && l !== END),
    };
  }
  return {
    managed: lines.slice(b + 1, e),
    outside: [...lines.slice(0, b), ...lines.slice(e + 1)],
  };
}

/** Normalise a key to `type base64 comment` with the comment replaced, for the managed section. */
export function keyLine(k: ManagedKey): string {
  const [type, blob] = k.publicKey.trim().split(/\s+/);
  return `${type} ${blob} ${k.label}`;
}

/**
 * The new authorized_keys contents: the lines outside the section (minus
 * copies of managed keys), then the section holding the console key and the
 * user keys. `fingerprints` are those of every line in `managedLines`.
 */
export async function renderAuthorizedKeys(
  current: string,
  consoleKey: string,
  keys: ManagedKey[],
): Promise<string> {
  const managedLines = [consoleKey.trim(), ...keys.map(keyLine)];
  const wanted = new Set<string>();
  for (const l of managedLines) {
    const fp = await fingerprintOfLine(l);
    if (fp) wanted.add(fp);
  }
  const { outside } = splitSection(current);
  const kept: string[] = [];
  for (const l of outside) {
    const fp = l.trim() && !l.trim().startsWith("#")
      ? await fingerprintOfLine(l)
      : null;
    if (fp && wanted.has(fp)) continue;
    kept.push(l);
  }
  while (kept.length && kept.at(-1)!.trim() === "") kept.pop();
  return [...kept, BEGIN, ...managedLines, END].join("\n") + "\n";
}

/** Keys found outside the managed section (not touched by vm), as fingerprints. */
export async function unmanagedKeys(current: string): Promise<string[]> {
  const out: string[] = [];
  for (const l of splitSection(current).outside) {
    if (!l.trim() || l.trim().startsWith("#")) continue;
    const fp = await fingerprintOfLine(l);
    if (fp) out.push(fp);
  }
  return out;
}

/** Validate and fingerprint a user-supplied public key. Throws on anything that isn't one SSH public key. */
export async function parsePublicKey(
  line: string,
): Promise<{ publicKey: string; fingerprint: string }> {
  const t = line.trim();
  if (t.includes("\n")) throw new Error("expected exactly one public key line");
  const m =
    /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+([A-Za-z0-9+/]+={0,3})(?:\s+.*)?$/
      .exec(t);
  if (!m) {
    throw new Error(
      "not an SSH public key (expected e.g. `ssh-ed25519 AAAA… comment`)",
    );
  }
  let bin: string;
  try {
    bin = atob(m[2]);
  } catch {
    throw new Error("public key is not valid base64");
  }
  // The blob starts with the key type as an SSH string; it must match the line's type.
  const n = bin.length >= 4
    ? (bin.charCodeAt(0) << 24 | bin.charCodeAt(1) << 16 |
      bin.charCodeAt(2) << 8 | bin.charCodeAt(3))
    : -1;
  if (n <= 0 || bin.slice(4, 4 + n) !== m[1]) {
    throw new Error("public key blob does not match its type");
  }
  const fingerprint = await fingerprintOfLine(t);
  if (!fingerprint) throw new Error("could not fingerprint the key");
  return { publicKey: `${m[1]} ${m[2]}`, fingerprint };
}

/** Labels end up as the key comment; keep them to one printable word. */
export const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,63}$/;
