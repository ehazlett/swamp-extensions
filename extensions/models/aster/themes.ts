/**
 * Write Aster's packaged dashboard themes into a swamp repo's
 * `dashboard-themes/`, the only place swamp reads themes from.
 *
 * A theme folder is written when it is missing, and rewritten only when its
 * theme.yaml is one Aster wrote and nobody changed since (its last line holds
 * the hash of the rest). Anything else under that id is someone's own and is
 * kept. No theme is written with `default` or `locked`, and no other file in a
 * folder is touched. swamp serves at most 12 themes, by id: a theme that would
 * push the repo past 12 is not written, so none of the repo's own themes stops
 * being served.
 */
import { z } from "npm:zod@4";
import { PACKAGED_THEMES, type PackagedTheme } from "./themes_packaged.ts";
import { isSealed } from "./theme_seal.ts";

/** swamp's limits (src/serve/dashboard_theme.ts). */
export const MAX_THEMES = 12;
const THEME_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const themeItem = z.object({
  id: z.string(),
  label: z.string(),
  action: z.enum(["installed", "updated", "current", "kept", "skipped"]),
  detail: z.string().optional(),
});
export type ThemeItem = z.infer<typeof themeItem>;

export const themesRecord = z.object({
  dir: z.string(),
  items: z.array(themeItem),
  installedAt: z.string(),
});
export type ThemesRecord = z.infer<typeof themesRecord>;

async function lstat(path: string): Promise<Deno.FileInfo | null> {
  try {
    return await Deno.lstat(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
}

/** The theme ids swamp would serve from this repo now. */
async function servedIds(repoDir: string, root: string): Promise<Set<string>> {
  const ids = new Set<string>();
  if ((await lstat(root))?.isDirectory) {
    for await (const e of Deno.readDir(root)) {
      if (e.isDirectory && THEME_ID.test(e.name)) ids.add(e.name);
    }
  }
  // The older single folder is listed as `default`.
  if (!ids.has("default")) {
    const legacy = await lstat(repoDir + "/dashboard-theme");
    if (legacy?.isDirectory) ids.add("default");
  }
  return ids;
}

/** Write a file by renaming a sibling into place, so swamp never reads half. */
async function writeAtomic(path: string, text: string) {
  const tmp = path + ".aster-tmp";
  await Deno.writeTextFile(tmp, text);
  await Deno.rename(tmp, path);
}

export async function installThemes(
  repoDir: string,
  themes: PackagedTheme[] = PACKAGED_THEMES,
): Promise<ThemesRecord> {
  const root = repoDir + "/dashboard-themes";
  const items: ThemeItem[] = [];
  const done = (
    t: PackagedTheme,
    action: ThemeItem["action"],
    detail?: string,
  ) =>
    items.push({
      id: t.id,
      label: t.label,
      action,
      ...(detail ? { detail } : {}),
    });

  const rootInfo = await lstat(root);
  if (rootInfo && (!rootInfo.isDirectory || rootInfo.isSymlink)) {
    for (const t of themes) {
      done(t, "skipped", "dashboard-themes is not a folder; swamp reads none");
    }
    return themesRecord.parse({
      dir: root,
      items,
      installedAt: new Date().toISOString(),
    });
  }
  await Deno.mkdir(root, { recursive: true });
  const served = await servedIds(repoDir, root);

  for (const t of themes) {
    const dir = root + "/" + t.id;
    const file = dir + "/theme.yaml";
    const info = await lstat(dir);
    if (info === null) {
      if (served.size >= MAX_THEMES) {
        done(
          t,
          "skipped",
          `the repo has ${served.size} themes; swamp serves ${MAX_THEMES}`,
        );
        continue;
      }
      // Built aside and renamed in, so swamp never sees an empty folder.
      const tmp = root + "/.aster-new-" + t.id;
      await Deno.remove(tmp, { recursive: true }).catch(() => {});
      await Deno.mkdir(tmp);
      await Deno.writeTextFile(tmp + "/theme.yaml", t.yaml);
      await Deno.rename(tmp, dir);
      served.add(t.id);
      done(t, "installed");
      continue;
    }
    if (!info.isDirectory || info.isSymlink) {
      done(t, "kept", "dashboard-themes/" + t.id + " is not Aster's folder");
      continue;
    }
    const text = await readText(file);
    if (text === t.yaml) {
      done(t, "current");
    } else if (
      text !== null && (await lstat(file))?.isFile && await isSealed(text)
    ) {
      await writeAtomic(file, t.yaml);
      done(t, "updated");
    } else {
      done(
        t,
        "kept",
        text === null
          ? "dashboard-themes/" + t.id + " has no theme.yaml Aster wrote"
          : "dashboard-themes/" + t.id +
            "/theme.yaml was written or edited by someone else",
      );
    }
  }
  return themesRecord.parse({
    dir: root,
    items,
    installedAt: new Date().toISOString(),
  });
}
