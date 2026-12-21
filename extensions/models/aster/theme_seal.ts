/**
 * The mark on every theme file Aster writes: its first line names Aster and
 * its last line is the SHA-256 of everything above it. A file that still
 * matches is Aster's to replace; any edit makes it someone else's.
 */

/** The last line of every theme file Aster writes. */
export const HASH_PREFIX = "# aster-sha256: ";

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The file and its last line, the hash of everything above it. */
export async function seal(body: string): Promise<string> {
  return body + HASH_PREFIX + (await sha256(body)) + "\n";
}

/** Whether text is a theme file Aster wrote and nobody changed since. */
export async function isSealed(text: string): Promise<boolean> {
  const at = text.lastIndexOf("\n" + HASH_PREFIX);
  if (at < 0 || !text.startsWith("# @ehazlett/aster")) return false;
  const body = text.slice(0, at + 1);
  const rest = text.slice(at + 1);
  return rest === HASH_PREFIX + (await sha256(body)) + "\n";
}
