/**
 * Test helper: the secret scan of the offline checks. It is told every secret
 * of a run and finds each one in text, as it is and in the forms a secret
 * takes when something stores or prints it:
 *
 * - the whole value;
 * - each long line of it, so a key that was JSON-escaped or cut up is still
 *   found, and the lines of its body joined into one, looked for in the text
 *   with its line breaks taken out, so a key wrapped at another width is too;
 * - its base64 and base64url, at each of the three byte offsets, so it is
 *   also found inside a larger encoded block.
 *
 * It has no dependency and decides nothing about what may hold a secret: the
 * caller says which files and which text to read.
 */

/** Needles shorter than this would match by chance. */
const SHORTEST = 16;

const latin1 = new TextDecoder("latin1");

function base64(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * The base64 text that every encoding of a block holding `value` contains:
 * one for each offset of the value in its block. The characters that depend
 * on the neighbouring bytes are left out.
 */
export function encodedForms(value: string): string[] {
  const bytes = new TextEncoder().encode(value);
  const forms: string[] = [];
  for (let lead = 0; lead < 3; lead++) {
    const padded = new Uint8Array(lead + bytes.length);
    padded.set(bytes, lead);
    let text = base64(padded).replace(/=+$/, "");
    // The last character holds bits of the byte that follows.
    if (padded.length % 3 !== 0) text = text.slice(0, -1);
    // So do the first ones, of the bytes before.
    text = text.slice([0, 2, 3][lead]);
    forms.push(text, text.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return [...new Set(forms)];
}

export interface Hit {
  /** The name the secret was added under. Never its value. */
  secret: string;
  form: string;
}

export class Audit {
  #needles = new Map<string, Hit>();
  /** Looked for in the text without its line breaks. */
  #joined = new Map<string, Hit>();
  #names = new Set<string>();

  /** The names of the secrets it looks for. */
  get names() {
    return [...this.#names];
  }
  /** How many distinct strings it looks for. */
  get size() {
    return this.#needles.size + this.#joined.size;
  }

  /** Look for this value from now on. */
  add(secret: string, value: string) {
    const put = (needle: string, form: string) => {
      if (needle.length >= SHORTEST && !this.#needles.has(needle)) {
        this.#needles.set(needle, { secret, form });
      }
    };
    if (value.trim().length < SHORTEST) {
      throw new Error("the secret " + secret + " is too short to look for");
    }
    this.#names.add(secret);
    put(value, "raw");
    put(value.trim(), "raw");
    const lines = value.split(/\r?\n/).map((line) => line.trim());
    const body = lines.filter((line) => line && !line.startsWith("-----"));
    if (lines.length > 1) {
      for (const line of body) put(line, "one line");
      const joined = body.join("");
      if (joined.length >= SHORTEST) {
        this.#joined.set(joined, { secret, form: "lines joined" });
      }
    }
    for (const form of encodedForms(value)) put(form, "base64");
    for (const form of encodedForms(value.trim())) put(form, "base64");
  }

  /** The first secret in the text, or null. */
  find(text: string): Hit | null {
    for (const [needle, hit] of this.#needles) {
      if (text.includes(needle)) return hit;
    }
    if (this.#joined.size) {
      const unwrapped = text.replace(/\\[rn]|\s+/g, "");
      for (const [needle, hit] of this.#joined) {
        if (unwrapped.includes(needle)) return hit;
      }
    }
    return null;
  }

  /** Fail when the text holds a secret. The message names it, not its value. */
  check(text: string, where: string) {
    const hit = this.find(text);
    if (hit) {
      throw new Error(
        "secret audit: " + hit.secret + " (" + hit.form + ") is in " + where,
      );
    }
  }

  /** Read one file, whatever it holds, and fail when a secret is in it. */
  async checkFile(path: string) {
    this.check(latin1.decode(await Deno.readFile(path)), path);
  }

  /**
   * Read every file under `root` but those `skip` names. Returns how many it
   * read.
   */
  async checkTree(root: string, skip: (path: string) => boolean = () => false) {
    let files = 0;
    for await (const path of walk(root)) {
      if (skip(path)) continue;
      await this.checkFile(path);
      files++;
    }
    return files;
  }
}

export async function* walk(dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = dir + "/" + entry.name;
    if (entry.isDirectory) yield* walk(path);
    else if (entry.isFile) yield path;
  }
}

/**
 * A whole private key, as a file would hold it: the armour line, or the
 * base64 that starts every OpenSSH private key, followed by at least 120
 * characters of key text, wrapped or JSON-escaped. A source file that names
 * the armour line, or that holds the public preamble of a key as a sample,
 * does not match.
 */
const KEY_TEXT = "(?:[A-Za-z0-9+/=]|\\\\r|\\\\n|[\\r\\n]){120}";
export const WHOLE_KEY = new RegExp(
  "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----" + KEY_TEXT + "|" +
    "b3BlbnNzaC1rZXktdjE" + KEY_TEXT,
);

/** A PKCS#8 private key made now, as PEM: what a TLS key file holds. */
export async function generateTlsKey() {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const der = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  const lines = base64(der).match(/.{1,64}/g)!;
  return [
    "-----BEGIN PRIVATE KEY-----",
    ...lines,
    "-----END PRIVATE KEY-----",
    "",
  ].join("\n");
}
