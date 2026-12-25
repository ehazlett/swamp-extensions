/**
 * Taking turns. A session is one of `maxSessions` file locks in a directory
 * every user of the machine shares. The kernel drops a lock when its process
 * ends, however it ends, so a crashed holder never blocks the next run.
 *
 * @module
 */
import { isRunId, MAX_SESSIONS, Project, refuse } from "./args.ts";
import type { Logger } from "./tools.ts";

export const LOCK_DIR = "/Users/Shared/dev.ehazlett.xcode";
/** How often a waiting run looks again. */
export const poll = { ms: 3_000 };

export type Holder = {
  slot: number;
  project: string;
  runId: string;
  since: string;
};

const slotFile = (dir: string, slot: number) => `${dir}/session-${slot}.lock`;

/** Open a lock file, which its maker may be about to open to every user. */
async function openShared(path: string): Promise<Deno.FsFile> {
  for (let i = 0;; i++) {
    try {
      return await Deno.open(path, { read: true, write: true });
    } catch (e) {
      if (!(e instanceof Deno.errors.PermissionDenied) || i === 10) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/** Take a file's lock if it is free. Null when someone has it. */
export async function tryLock(
  path: string,
  create: boolean,
): Promise<Deno.FsFile | null> {
  // Users who don't trust each other share the directory: never follow a link
  // one of them put there.
  try {
    if (!(await Deno.lstat(path)).isFile) refuse(`${path} is not a plain file`);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
    if (!create) return null;
    try {
      const f = await Deno.open(path, { createNew: true, write: true });
      f.close();
      // Whatever the umask: every user must be able to lock it.
      await Deno.chmod(path, 0o666);
    } catch (e) {
      if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
    }
  }
  const f = await openShared(path);
  try {
    const [opened, named] = [await f.stat(), await Deno.lstat(path)];
    if (!named.isFile || opened.ino !== named.ino) {
      refuse(`${path} changed while it was opened`);
    }
    if (await f.tryLock(true)) return f;
  } catch (e) {
    f.close();
    throw e;
  }
  f.close();
  return null;
}

async function lockDir(dir: string): Promise<void> {
  try {
    await Deno.mkdir(dir);
    // As /tmp: everyone may add a file, no one may remove another's.
    await Deno.chmod(dir, 0o1777);
  } catch (e) {
    if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
    if (!(await Deno.lstat(dir)).isDirectory) {
      refuse(`${dir} is not a directory`);
    }
  }
}

/** Who has a slot, as its file says. Another user wrote it: check it all. */
async function readHolder(dir: string, slot: number): Promise<Holder> {
  const unknown = { slot, project: "unknown", runId: "", since: "" };
  try {
    const path = slotFile(dir, slot);
    const st = await Deno.lstat(path);
    if (!st.isFile || st.size > 1024) return unknown;
    const v = JSON.parse(await Deno.readTextFile(path));
    if (
      !Project.safeParse(v.project).success || !isRunId(v.runId) ||
      Number.isNaN(Date.parse(v.since))
    ) return unknown;
    const since = new Date(v.since).toISOString();
    return { slot, project: v.project, runId: v.runId, since };
  } catch {
    return unknown;
  }
}

/** Every session running on the machine now. */
export async function holders(dir: string): Promise<Holder[]> {
  const held: Holder[] = [];
  for (let slot = 0; slot < MAX_SESSIONS; slot++) {
    let f: Deno.FsFile | null;
    try {
      await Deno.lstat(slotFile(dir, slot));
      f = await tryLock(slotFile(dir, slot), false);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) continue;
      throw e;
    }
    if (f) f.close();
    else held.push(await readHolder(dir, slot));
  }
  return held;
}

const say = (h: Holder) =>
  h.runId ? `${h.project} (run ${h.runId}, since ${h.since})` : h.project;

/**
 * Wait for a session. Says who it waits for, and again when that changes.
 * Returns what gives the session back.
 */
export async function takeSession(p: {
  dir: string;
  max: number;
  project: string;
  runId: string;
  waitMinutes: number;
  signal?: AbortSignal;
  log: Logger;
}): Promise<() => void> {
  if (p.max === 0) return () => {};
  await lockDir(p.dir);
  const until = Date.now() + p.waitMinutes * 60_000;
  let said = "";
  while (true) {
    if (p.signal?.aborted) refuse("cancelled while waiting for a session");
    for (let slot = 0; slot < p.max; slot++) {
      const f = await tryLock(slotFile(p.dir, slot), true);
      if (!f) continue;
      const me = {
        project: p.project,
        runId: p.runId,
        since: new Date().toISOString(),
      };
      await f.truncate(0);
      await f.write(new TextEncoder().encode(JSON.stringify(me) + "\n"));
      p.log.info("session {slot} of {max} is this run's", {
        slot: slot + 1,
        max: p.max,
      });
      return () => f.close();
    }
    const now = (await Promise.all(
      Array.from({ length: p.max }, (_, slot) => readHolder(p.dir, slot)),
    )).map(say).join(", ");
    if (now !== said) {
      p.log.info("waiting for a session, held by {holders}", { holders: now });
      said = now;
    }
    if (Date.now() >= until) {
      refuse(
        `no session came free in ${p.waitMinutes} minutes; held by ${now}`,
      );
    }
    await new Promise((r) => setTimeout(r, poll.ms));
  }
}
