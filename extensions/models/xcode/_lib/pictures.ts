/**
 * The screenshots tests attached: exporting them from a result bundle, naming
 * them, and finding the bundles and exports a path holds.
 *
 * @module
 */
import { refuse } from "./args.ts";
import { exists, subdirs } from "./files.ts";
import { pictureName } from "./results.ts";
import { bin, forCleanup, type Redact, run, type Tools } from "./tools.ts";

/** Most pictures one method call keeps. */
export const PICTURES_MAX = 200;

/** The pictures kept so far: a name is used once across all of them. */
export type Kept = { names: string[]; leftOut: number };

/** Export a bundle's attachments to `dir`. This writes into the bundle too. */
export async function exportAttachments(
  bundle: string,
  dir: string,
  t: Tools,
): Promise<void> {
  await Deno.mkdir(dir, { recursive: true });
  await run(
    "xcresulttool export",
    bin.xcrun,
    [
      "xcresulttool",
      "export",
      "attachments",
      "--path",
      bundle,
      "--output-path",
      dir,
    ],
    t,
    { capture: true },
  );
}

type Manifest = {
  attachments?: {
    exportedFileName?: string;
    suggestedHumanReadableName?: string;
  }[];
}[];

/** Save each PNG that a directory of exported attachments lists. */
export async function keepPictures(
  dir: string,
  kept: Kept,
  redact: Redact,
  save: (name: string, bytes: Uint8Array) => Promise<void>,
): Promise<void> {
  const manifest = `${dir}/manifest.json`;
  if (!(await exists(manifest))) return;
  let listed: Manifest | null = null;
  try {
    listed = JSON.parse(await Deno.readTextFile(manifest));
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  if (!Array.isArray(listed)) {
    refuse(`${manifest} is not a list of attachments from xcresulttool`);
  }
  for (const at of listed.flatMap((l) => l?.attachments ?? [])) {
    const file = at.exportedFileName ?? "";
    if (!/\.png$/i.test(file) || file.includes("/")) continue;
    if (kept.names.length >= PICTURES_MAX) {
      kept.leftOut++;
      continue;
    }
    const base = "picture-" + (pictureName(
      redact(at.suggestedHumanReadableName ?? ""),
    ) || "unnamed");
    let name = base;
    for (let n = 2; kept.names.includes(name); n++) name = `${base}-${n}`;
    await save(name, await Deno.readFile(`${dir}/${file}`));
    kept.names.push(name);
  }
}

/** A result bundle, or a directory xcresulttool exported attachments to. */
export type Source = { path: string; bundle: boolean; made: Date };

const isBundle = (path: string) => path.endsWith(".xcresult");

/**
 * What is at a path, if it is complete. Its age is that of the file written
 * last: a bundle's own directory changes whenever xcresulttool reads it.
 */
async function sourceAt(path: string): Promise<Source | null> {
  const bundle = isBundle(path);
  try {
    const st = await Deno.stat(
      `${path}/${bundle ? "Info.plist" : "manifest.json"}`,
    );
    return { path, bundle, made: st.mtime ?? new Date() };
  } catch (e) {
    if (
      e instanceof Deno.errors.NotFound ||
      e instanceof Deno.errors.NotADirectory
    ) return null;
    throw e;
  }
}

/**
 * The bundles and exports the paths name, or hold directly. Refuses, naming
 * every path at fault, when one has none.
 */
export async function findSources(
  paths: string[],
  t: Tools,
): Promise<Source[]> {
  const found = new Map<string, Source>();
  const bad: string[] = [];
  for (const given of paths) {
    const path = given.replace(/\/+$/, "");
    if (!(await exists(path))) {
      bad.push(`there is nothing at ${path}`);
      continue;
    }
    const it = await sourceAt(path);
    if (it) {
      found.set(path, it);
      continue;
    }
    if (isBundle(path)) {
      bad.push(
        `${path} is not a complete result bundle: it has no Info.plist, which Xcode writes last`,
      );
      continue;
    }
    let any = false;
    for (const name of await subdirs(path)) {
      const child = await sourceAt(`${path}/${name}`);
      if (child) {
        found.set(child.path, child);
        any = true;
      } else if (isBundle(name)) {
        t.log.warning("{path} is not a complete result bundle: left out", {
          path: `${path}/${name}`,
        });
      }
    }
    if (!any) {
      bad.push(
        `${path} is not a result bundle (.xcresult) or a directory of exported attachments (with manifest.json), and holds none`,
      );
    }
  }
  if (bad.length > 0) refuse(bad.join("; "));
  return [...found.values()];
}

/** Save one source's pictures, changing nothing of it. */
export async function keepSource(
  s: Source,
  kept: Kept,
  t: Tools,
  save: (name: string, bytes: Uint8Array) => Promise<void>,
): Promise<void> {
  if (t.signal?.aborted) refuse("cancelled");
  if (!s.bundle) return await keepPictures(s.path, kept, t.redact, save);
  const tmp = await Deno.makeTempDir({ prefix: "swamp-xcode-pictures-" });
  // A read-only bundle's copy is read-only too: it could not be read or removed.
  const writable = (t: Tools) => run("chmod", bin.chmod, ["-R", "u+w", tmp], t);
  try {
    // xcresulttool adds a database to a bundle it reads: give it a copy. On
    // APFS that is a clone, which takes no time and no space.
    const copy = `${tmp}/copy.xcresult`;
    await run("cp", bin.cp, ["-Rc", await Deno.realPath(s.path), copy], t);
    await writable(t);
    await exportAttachments(copy, `${tmp}/attachments`, t);
    await keepPictures(`${tmp}/attachments`, kept, t.redact, save);
  } finally {
    // Again, for a copy that was cut short. Removing it says what is wrong.
    await writable(forCleanup(t)).catch(() => {});
    await Deno.remove(tmp, { recursive: true });
  }
}
