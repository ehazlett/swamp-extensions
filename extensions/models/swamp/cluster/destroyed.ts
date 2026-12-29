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
