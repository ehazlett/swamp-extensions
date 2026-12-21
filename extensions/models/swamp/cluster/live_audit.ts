/**
 * The secret audit of a live run (step S8 of the live-run checklist). It runs
 * where the secrets are, on the Hub as root, reads every value of every vault
 * of the Hub repo and the secret files it is told about in its own process,
 * and scans directories for them with the forms of audit.ts. It prints one
 * JSON line of counts, names and paths: never a value.
 *
 *     deno run --allow-read --allow-write=/tmp --allow-run live_audit.ts spec.json
 *
 * The spec:
 *
 * - `swamp`: the command that runs swamp as the Hub's account, as argv;
 * - `repoDir`: the Hub repo (`--repo-dir`);
 * - `files`: secret files by name (the jump key), read whole;
 * - `joinDigests`: the SHA-256 of each join token the Hub minted, from the
 *   federation records. A used token's vault key is gone, so a token is
 *   found by the digest of each token-like word of the text;
 * - `roots`: the directories (or files) to read;
 * - `skip`: regular expressions of paths left out (the files a secret is
 *   meant to be in);
 * - `selfTest`: first plant each value in each form in a scratch file and
 *   expect the scan to find it.
 *
 * Exit 0: nothing found. Exit 1: a hit, a whole private key, or a failed
 * self test.
 */
import { Audit, walk, WHOLE_KEY } from "./audit.ts";

export interface Spec {
  swamp: string[];
  repoDir: string;
  files?: { name: string; path: string }[];
  joinDigests?: string[];
  roots: string[];
  skip?: string[];
  selfTest?: boolean;
}

export interface Report {
  secrets: string[];
  joinDigests: number;
  files: number;
  hits: { secret: string; form: string; path: string }[];
  wholeKeys: string[];
  planted?: { tried: number; found: number };
}

const latin1 = new TextDecoder("latin1");
/** A word that could be a token: what a join token is made of. */
const WORD = /[A-Za-z0-9_.~+\/=-]{16,512}/g;

async function sha256(text: string) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function swampJson(spec: Spec, args: string[]) {
  const out = await new Deno.Command(spec.swamp[0], {
    args: [...spec.swamp.slice(1), ...args, "--repo-dir", spec.repoDir],
    stdout: "piped",
    stderr: "null",
    stdin: "null",
  }).output();
  // The output of read-secret holds a value: never print it, not even in an
  // error.
  if (!out.success) throw new Error("swamp " + args.slice(0, 2).join(" "));
  return JSON.parse(new TextDecoder().decode(out.stdout));
}

/** Every value of every vault of the repo, by `vault <vault>/<key>`. */
export async function vaultValues(spec: Spec) {
  const values = new Map<string, string>();
  const vaults = await swampJson(spec, ["vault", "list", "--json"]);
  for (const { name } of vaults.results as { name: string }[]) {
    const keys = await swampJson(spec, ["vault", "list-keys", name, "--json"]);
    for (const key of keys.secretKeys as string[]) {
      const read = await swampJson(spec, [
        "vault",
        "read-secret",
        name,
        key,
        "--force",
        "--json",
      ]);
      values.set("vault " + name + "/" + key, String(read.value));
    }
  }
  return values;
}

/** The join token whose digest is in `digests`, among the words of text. */
async function joinIn(text: string, digests: Set<string>) {
  if (!digests.size) return false;
  const seen = new Set<string>();
  for (const [word] of text.matchAll(WORD)) {
    for (const w of [word, word.replace(/^[=.~+\/-]+|[=.~+\/-]+$/g, "")]) {
      if (seen.has(w)) continue;
      seen.add(w);
      if (digests.has(await sha256(w))) return true;
    }
  }
  return false;
}

export async function scan(
  spec: Spec,
  audit: Audit,
  digests: Set<string>,
): Promise<Omit<Report, "secrets" | "joinDigests">> {
  const skip = (spec.skip ?? []).map((s) => new RegExp(s));
  const hits: Report["hits"] = [];
  const wholeKeys: string[] = [];
  let files = 0;
  const one = async (path: string) => {
    if (skip.some((r) => r.test(path))) return;
    let text: string;
    try {
      text = latin1.decode(await Deno.readFile(path));
    } catch {
      return; // a socket, a file gone since the walk
    }
    files++;
    const hit = audit.find(text);
    if (hit) hits.push({ ...hit, path });
    else if (await joinIn(text, digests)) {
      hits.push({ secret: "join token", form: "raw", path });
    }
    if (WHOLE_KEY.test(text)) wholeKeys.push(path);
  };
  for (const root of spec.roots) {
    const info = await Deno.lstat(root).catch(() => null);
    if (!info) continue;
    if (info.isFile) await one(root);
    else if (info.isDirectory) {
      for await (const p of walk(root)) await one(p);
    }
  }
  return { files, hits, wholeKeys };
}

/** Plant each value in each form, and count what the scan finds. */
async function selfTest(
  values: Map<string, string>,
  audit: Audit,
  digests: Set<string>,
  joins: string[],
) {
  const forms: ((v: string) => string)[] = [
    (v) => v,
    (v) => JSON.stringify({ stdout: v }),
    (v) => btoa("x" + v + "yz"),
    (v) => btoa("xy" + v).replaceAll("+", "-").replaceAll("/", "_"),
  ];
  const dir = await Deno.makeTempDir({ prefix: "live-audit-" });
  let tried = 0;
  let found = 0;
  try {
    const place = dir + "/planted";
    const spec: Spec = { swamp: [], repoDir: "", roots: [place] };
    for (const value of values.values()) {
      for (const form of forms) {
        tried++;
        await Deno.writeTextFile(place, "before " + form(value) + " after", {
          mode: 0o600,
        });
        if ((await scan(spec, audit, digests)).hits.length) found++;
      }
    }
    for (const token of joins) {
      tried++;
      await Deno.writeTextFile(place, '{"t":"' + token + '"}', { mode: 0o600 });
      if ((await scan(spec, new Audit(), digests)).hits.length) found++;
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
  return { tried, found };
}

export async function liveAudit(spec: Spec): Promise<Report> {
  const values = await vaultValues(spec);
  for (const f of spec.files ?? []) {
    values.set("file " + f.name, await Deno.readTextFile(f.path));
  }
  const audit = new Audit();
  const digests = new Set(spec.joinDigests ?? []);
  // The join tokens still in a vault are known whole; the used ones only by
  // their digest.
  const joins: string[] = [];
  for (const [name, value] of values) {
    if (digests.has(await sha256(value))) joins.push(value);
    if (value.trim().length >= 16) audit.add(name, value);
  }
  const planted = spec.selfTest
    ? await selfTest(values, audit, digests, joins)
    : undefined;
  const result = await scan(spec, audit, digests);
  return {
    secrets: audit.names,
    joinDigests: digests.size,
    ...result,
    ...planted ? { planted } : {},
  };
}

if (import.meta.main) {
  const spec: Spec = JSON.parse(await Deno.readTextFile(Deno.args[0]));
  const report = await liveAudit(spec);
  console.log(JSON.stringify(report));
  const failed = report.hits.length > 0 || report.wholeKeys.length > 0 ||
    (report.planted !== undefined &&
      report.planted.found !== report.planted.tried);
  Deno.exit(failed ? 1 : 0);
}
