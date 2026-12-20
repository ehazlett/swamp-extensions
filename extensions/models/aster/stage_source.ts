/**
 * Lay out swamp-extensions packages as one local extension source, as a pull
 * of each would install them: every model and report a manifest lists, with
 * the files they import (relative paths kept), every workflow it lists, the
 * built Aster app and the pinned `@swamp/ssh` pulled in a checkout.
 *
 * The aster acceptance stages its fresh swamp with it, and a Hub gets
 * `@ehazlett/aster` from local sources the same way, no registry involved:
 *
 *     deno run --allow-read --allow-write stage_source.ts <empty dir> [<package> ...]
 *
 * stages {@link hubPackages}, and the packages named after the directory
 * (`provider/nox` for a Hub that runs live clusters on Nox). Build the app first (`deno task test:aster`).
 */
import assert from "node:assert/strict";
import { repoRoot, SSH_EXTENSION } from "../provider/contract/ssh_harness.ts";

/** What a Hub needs for Aster: Aster and its dependencies. No provider. */
export const hubPackages = [
  "aster",
  "swamp/cluster",
  "swamp/serve",
  "swamp/worker",
  "swamp/federation",
];

const here = (path: string) => new URL(path, import.meta.url).pathname;

/** The relative imports of a TypeScript file. */
async function imports(file: string) {
  const source = await Deno.readTextFile(file);
  const found = new Set<string>();
  for (const m of source.matchAll(/from\s+"(\.{1,2}\/[^"]+\.ts)"/g)) {
    found.add(new URL(m[1], "file://" + file).pathname);
  }
  return [...found];
}

/** Copy a model file and every file it imports, keeping relative paths. */
async function copyModel(file: string, from: string, to: string) {
  const seen = new Set<string>();
  const queue = [file];
  while (queue.length) {
    const next = queue.pop()!;
    if (seen.has(next)) continue;
    seen.add(next);
    assert(next.startsWith(from + "/"), "import outside the source: " + next);
    const dest = to + next.slice(from.length);
    await Deno.mkdir(dest.slice(0, dest.lastIndexOf("/")), {
      recursive: true,
    });
    await Deno.copyFile(next, dest);
    queue.push(...await imports(next));
  }
}

async function copyTree(from: string, to: string) {
  await Deno.mkdir(to, { recursive: true });
  for await (const entry of Deno.readDir(from)) {
    if (entry.isDirectory) {
      await copyTree(from + "/" + entry.name, to + "/" + entry.name);
    } else await Deno.copyFile(from + "/" + entry.name, to + "/" + entry.name);
  }
}

/** The `models:`, `reports:` and `workflows:` lists of a manifest. */
async function manifestLists(dir: string) {
  const lines = (await Deno.readTextFile(dir + "/manifest.yaml")).split("\n");
  const lists: Record<string, string[]> = {};
  let current: string | null = null;
  for (const line of lines) {
    const head = /^([a-zA-Z]+):\s*$/.exec(line);
    if (head) {
      current = head[1];
      lists[current] = [];
      continue;
    }
    const item = /^\s+-\s+"?([^"]+)"?\s*$/.exec(line);
    if (item && current) lists[current].push(item[1]);
    else if (/^\S/.test(line)) current = null;
  }
  return lists;
}

/**
 * Lay out the packages as one local source: every model and report a
 * manifest lists, with the files they import, every workflow it lists, the
 * built app, and the pulled `@swamp/ssh`.
 */
export async function stageSource(
  stage: string,
  packages: string[] = hubPackages,
  extraModels: string[] = [],
) {
  const root = here("../../").replace(/\/$/, "");
  for (const pkg of packages) {
    const dir = root + "/models/" + pkg;
    const lists = await manifestLists(dir);
    const byManifest = /^\s+base:\s+manifest\s*$/m.test(
      await Deno.readTextFile(dir + "/manifest.yaml"),
    );
    // paths.base: manifest resolves from the manifest; otherwise each kind
    // resolves from its typed directory.
    const from = (kind: string, file: string) =>
      byManifest ? dir + "/" + file : root + "/" + kind + "/" + file;
    for (const kind of ["models", "reports"]) {
      for (const file of lists[kind] ?? []) {
        await copyModel(from(kind, file), root, stage + "/extensions");
      }
    }
    for (const file of lists.workflows ?? []) {
      await Deno.mkdir(stage + "/extensions/workflows", { recursive: true });
      await Deno.copyFile(
        from("workflows", file),
        stage + "/extensions/workflows/" +
          file.slice(file.lastIndexOf("/") + 1),
      );
    }
    // Workflow payloads beside the models, where the package's code finds
    // them (serve-smoke-placed.yaml, the placed smoke a cluster with worker
    // pools installs on its member). Docs, licenses and examples stay out.
    for (const file of lists.additionalFiles ?? []) {
      if (!byManifest || !/^workflows\/[^/]+\.yaml$/.test(file)) continue;
      const dest = stage + "/extensions/models/" + pkg + "/" + file;
      await Deno.mkdir(dest.slice(0, dest.lastIndexOf("/")), {
        recursive: true,
      });
      await Deno.copyFile(dir + "/" + file, dest);
    }
  }
  for (const file of extraModels) {
    await copyModel(root + "/models/" + file, root, stage + "/extensions");
  }
  // The app as a pull installs it: app.yaml and the built dist/.
  const app = here("../../apps/aster");
  try {
    await Deno.stat(app + "/dist/index.html");
  } catch {
    throw new Error("the app is not built: run `deno task test:aster` first");
  }
  await Deno.mkdir(stage + "/extensions/apps/aster", { recursive: true });
  await Deno.copyFile(
    app + "/app.yaml",
    stage + "/extensions/apps/aster/app.yaml",
  );
  await copyTree(app + "/dist", stage + "/extensions/apps/aster/dist");
  // The pinned @swamp/ssh, pulled once into a checkout.
  const roots = [repoRoot()];
  try {
    const link = Deno.readTextFileSync(repoRoot() + ".git");
    const main = /^gitdir: (.+)\/\.git\/worktrees\//.exec(link);
    if (main) roots.push(main[1] + "/");
  } catch { /* not a worktree */ }
  for (const root of roots) {
    const pulled = root + ".swamp/pulled-extensions/" + SSH_EXTENSION.name;
    try {
      const manifest = await Deno.readTextFile(pulled + "/manifest.yaml");
      assert(manifest.includes(SSH_EXTENSION.version));
      await copyTree(pulled + "/models", stage + "/extensions/models/ssh");
      return;
    } catch { /* next */ }
  }
  throw new Error(SSH_EXTENSION.name + " is not pulled in a checkout");
}

if (import.meta.main) {
  const [stage, ...extra] = Deno.args;
  assert(stage, "usage: stage_source.ts <empty dir> [<package> ...]");
  for await (const _ of Deno.readDir(stage)) {
    throw new Error(stage + " is not empty");
  }
  await stageSource(stage, [...hubPackages, ...extra]);
  console.log(stage);
}
