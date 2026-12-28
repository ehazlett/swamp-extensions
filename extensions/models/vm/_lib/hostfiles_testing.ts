/**
 * A host's files in a temporary directory, for tests of code that uses fixed
 * host paths: while it is on, Deno's file functions reach `/opt`, `/etc`,
 * `/usr/local` and `/var/lib` there. Only tests import this (the name keeps it
 * out of `deno test`'s discovery).
 *
 * @module
 */

const ROOTS = /^\/(opt|etc|usr\/local|var\/lib)(\/|$)/;

/** The functions replaced, with how many of their first arguments are paths. */
const REPLACED = {
  chmod: 1,
  mkdir: 1,
  open: 1,
  readFile: 1,
  readTextFile: 1,
  remove: 1,
  rename: 2,
  stat: 1,
  statSync: 1,
  writeFile: 1,
  writeTextFile: 1,
} as const;

export interface HostFiles {
  /** Where a host path really is (anything else as it is): for commands' arguments. */
  real(path: string): string;
  /** Every file there now, by its host path, sorted. */
  list(): string[];
  /** Put Deno's functions back and remove the files. */
  restore(): Promise<void>;
}

/** Redirect the host's paths to a new temporary directory until `restore`. */
export async function hostFiles(): Promise<HostFiles> {
  const root = await Deno.makeTempDir({ prefix: "hostfiles" });
  // What every host has.
  for (const d of ["usr/local/bin", "etc/systemd/system"]) {
    await Deno.mkdir(`${root}/${d}`, { recursive: true });
  }
  const real = (p: string) => ROOTS.test(p) ? root + p : p;
  const deno = Deno as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const originals = Object.keys(REPLACED).map((k) => [k, deno[k]] as const);
  for (const [name, original] of originals) {
    const paths = REPLACED[name as keyof typeof REPLACED];
    deno[name] = (...args) =>
      original(
        ...args.map((a, i) => i < paths && typeof a === "string" ? real(a) : a),
      );
  }
  const list = () => {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const e of Deno.readDirSync(root + dir)) {
        if (e.isDirectory) walk(`${dir}/${e.name}`);
        else out.push(`${dir}/${e.name}`);
      }
    };
    walk("");
    return out.sort();
  };
  return {
    real,
    list,
    restore: async () => {
      for (const [name, original] of originals) deno[name] = original;
      await Deno.remove(root, { recursive: true });
    },
  };
}
