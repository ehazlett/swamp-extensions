// A destroyed cluster's state directory stays as `<root>.destroyed-<n>` when
// its name is used again (`initialize`).

/** The number of the last destroyed cluster kept beside `root`, 0 for none. */
export async function destroyedBefore(root: string): Promise<number> {
  const at = root.lastIndexOf("/");
  const prefix = root.slice(at + 1) + ".destroyed-";
  let last = 0;
  try {
    for await (const e of Deno.readDir(root.slice(0, at) || "/")) {
      const n = e.name.startsWith(prefix) ? e.name.slice(prefix.length) : "";
      if (/^[1-9]\d{0,5}$/.test(n)) last = Math.max(last, Number(n));
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return last;
}

/** What is left on disk of a name's destroyed clusters. */
export interface Remains {
  /** Each one's member name: what its vault keys are called by. */
  members: string[];
  /** The backups that were kept. */
  backups: number;
}

const there = (error: unknown) => {
  if (!(error instanceof Deno.errors.NotFound)) throw error;
};

/** The directories of a name's destroyed clusters, oldest first. */
async function kept(root: string): Promise<string[]> {
  const found: string[] = [];
  for (let n = 1, last = await destroyedBefore(root); n <= last; n++) {
    const dir = `${root}.destroyed-${n}`;
    await Deno.lstat(dir).then((i) => i.isDirectory && found.push(dir), there);
  }
  return found;
}

/**
 * Whether a cluster was never more than its plan: it asked for no machine and
 * no member. Its destroy has nothing to remove, and leaves the journal as it is.
 */
const neverMade = (s: Record<string, unknown>) =>
  !s.owner && !s.destroying && !s.providerId && !s.operation && !s.memberId &&
  !s.networkPaths && !s.public &&
  Object.keys(s.workers ?? {}).length === 0;

/**
 * Refuse a state directory unless its journal says `destroyed`, or that there
 * was never anything to destroy. False when there is none: nothing is left of
 * the cluster there.
 */
export async function requireDestroyed(root: string): Promise<boolean> {
  try {
    await Deno.lstat(root);
  } catch (error) {
    there(error);
    return false;
  }
  let destroyed = false;
  try {
    const journal = JSON.parse(
      await Deno.readTextFile(root + "/controller.json"),
    );
    destroyed = journal.data.destroyed === true || neverMade(journal.data);
  } catch {
    throw new Error("its journal cannot be read");
  }
  if (!destroyed) throw new Error("its journal does not say destroyed");
  return true;
}

/**
 * What the destroyed clusters at this state directory left. Changes nothing.
 * One whose journal does not say `destroyed` is refused.
 */
export async function remainsOf(root: string): Promise<Remains> {
  const dirs = await kept(root);
  if (await requireDestroyed(root)) dirs.push(root);
  const members = new Set<string>();
  let backups = 0;
  for (const dir of dirs) {
    try {
      const config = JSON.parse(await Deno.readTextFile(dir + "/config.json"));
      if (typeof config?.member === "string") members.add(config.member);
    } catch (error) {
      there(error);
    }
    try {
      for await (const e of Deno.readDir(dir + "/backups")) {
        if (e.name.endsWith(".backup")) backups++;
      }
    } catch (error) {
      there(error);
    }
  }
  return { members: [...members], backups };
}

/**
 * Remove what the destroyed clusters at this state directory left, backups
 * too. One empty directory stays, `<root>.destroyed-<n>` with the highest n:
 * it counts the members this name had, and the Hub takes none of theirs again.
 */
export async function clearRemains(root: string): Promise<void> {
  if (await requireDestroyed(root)) {
    using lock = await Deno.open(root + "/lock", { read: true });
    if (!lock.tryLockSync(true)) throw new Error("its controller is busy");
    await requireDestroyed(root);
    await Deno.rename(
      root,
      `${root}.destroyed-${await destroyedBefore(root) + 1}`,
    );
  }
  const dirs = await kept(root);
  const last = dirs.pop();
  for (const dir of dirs) await Deno.remove(dir, { recursive: true });
  if (!last) return;
  for await (const e of Deno.readDir(last)) {
    await Deno.remove(last + "/" + e.name, { recursive: true });
  }
}
