/**
 * `requireNew`: a create that refuses what already exists under its name
 * instead of adopting it.
 *
 * @module
 */

/**
 * Whether anything is at `path`, a dangling symlink included. Any failure to
 * look but "not found" throws: a create that must be new doesn't guess.
 */
export async function present(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    throw err;
  }
}

/** The refusal for a create that must be new and found something (null: it found nothing). */
export function notNew(what: string, found: string[]): string | null {
  return found.length
    ? `${what} already exists: ${
      found.join(", ")
    }. This create asked for a new one (requireNew). Nothing that exists was changed`
    : null;
}
