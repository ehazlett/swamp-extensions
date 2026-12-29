/**
 * A project's directory: `<root>/<project>/runs/<runId>` for each run, removed
 * when the run ends, and `<root>/<project>/cache`, the downloaded packages.
 *
 * A run holds the lock on its `run.lock` for as long as it lives, so what a
 * crashed one left can be told from what a live one is using.
 *
 * @module
 */
import { isRunId, refuse } from "./args.ts";
import { tryLock } from "./session.ts";
import { bin, forCleanup, run, runJson, type Tools } from "./tools.ts";

/** A checkout no run ever started on is removed once this old. */
const UNUSED_MS = 12 * 60 * 60 * 1000;

export type Places = {
  /** The project's directory. */
  base: string;
  runs: string;
  cache: string;
};
export type RunPlaces = {
  dir: string;
  lock: string;
  started: string;
  checkout: string;
  work: string;
};

export function places(root: string, project: string): Places {
  let top = root;
  if (!top) {
    const home = Deno.env.get("HOME");
    if (!home) refuse("HOME is not set: give root");
    top = `${home}/Library/Caches/dev.ehazlett.xcode`;
  }
  const base = `${top.replace(/\/+$/, "")}/${project}`;
  return { base, runs: `${base}/runs`, cache: `${base}/cache` };
}

export function runPlaces(p: Places, runId: string): RunPlaces {
  const dir = `${p.runs}/${runId}`;
  return {
    dir,
    lock: `${dir}/run.lock`,
    started: `${dir}/started`,
    checkout: `${dir}/src`,
    work: `${dir}/work`,
  };
}

export async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return false;
    throw e;
  }
}

/** The directories in a directory, sorted; none if it isn't there. */
export async function subdirs(dir: string): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const e of Deno.readDir(dir)) {
      if (e.isDirectory) names.push(e.name);
    }
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  return names.sort();
}

/** Mark a run as alive until its process ends. */
export async function claimRun(r: RunPlaces): Promise<Deno.FsFile> {
  // Another run's sweep may have the lock for a moment, to see if it is free.
  for (let i = 0; i < 20; i++) {
    const f = await tryLock(r.lock, true);
    if (f) {
      await Deno.writeTextFile(r.started, "");
      return f;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  refuse(`${r.dir} is in use by another run with the same id`);
}

/**
 * Whether a run is alive, or being removed by another sweep. If not, and it
 * has a lock, that is taken, so no other sweep removes it at the same time.
 */
async function takeDead(
  r: RunPlaces,
): Promise<{ alive: boolean; lock?: Deno.FsFile }> {
  if (!(await exists(r.lock))) return { alive: false };
  const lock = await tryLock(r.lock, false);
  return lock ? { alive: false, lock } : { alive: await exists(r.lock) };
}

async function alive(r: RunPlaces): Promise<boolean> {
  const got = await takeDead(r);
  got.lock?.close();
  return got.alive;
}

/** The project's runs that are alive. */
export async function liveRuns(p: Places): Promise<string[]> {
  const live: string[] = [];
  for (const id of (await subdirs(p.runs)).filter(isRunId)) {
    if (await alive(runPlaces(p, id))) live.push(id);
  }
  return live;
}

const gb = (kb: number) => Math.round(kb / 1024 / 1024 * 10) / 10;

/** Free space on a directory's volume, in GB. */
export async function freeGb(dir: string, t: Tools): Promise<number> {
  const out = await run("df", bin.df, ["-Pk", dir], t, { capture: true });
  const kb = Number(out.trim().split("\n").at(-1)?.split(/\s+/)[3]);
  if (!Number.isFinite(kb)) refuse(`df said nothing about ${dir}`);
  return gb(kb);
}

/** The project's largest directories: what removing them would free. */
export async function largest(
  p: Places,
  t: Tools,
): Promise<{ path: string; gb: number }[]> {
  const dirs = (await subdirs(p.runs)).map((d) => `${p.runs}/${d}`);
  if (await exists(p.cache)) dirs.push(p.cache);
  if (dirs.length === 0) return [];
  const out = await run("du", bin.du, ["-sk", ...dirs], t, { capture: true });
  return out.trim().split("\n").map((line) => {
    const [kb, path] = line.split("\t");
    return { path, gb: gb(Number(kb)) };
  }).sort((a, b) => b.gb - a.gb).slice(0, 10);
}

/** A run's simulator's name. */
export const simulatorName = (project: string, runId: string) =>
  `swamp-xcode-${project}-${runId}`;

export type Simulator = { name: string; udid: string };

/** The project's simulators, each with the run that made it. */
export async function simulators(
  project: string,
  t: Tools,
): Promise<(Simulator & { runId: string })[]> {
  const list = await runJson<
    { devices?: Record<string, { name?: string; udid?: string }[]> }
  >("simctl list", bin.xcrun, ["simctl", "list", "devices", "-j"], t);
  const prefix = simulatorName(project, "");
  return Object.values(list.devices ?? {}).flat().flatMap((d) => {
    const runId = d.name?.startsWith(prefix) ? d.name.slice(prefix.length) : "";
    return isRunId(runId) && d.udid
      ? [{ name: d.name!, udid: d.udid, runId }]
      : [];
  });
}

/**
 * End the tools a killed run left behind and the apps under test: each has
 * the run's own directory in its command line. SIGKILL, since on SIGTERM
 * xcodebuild first collects a report, into that directory. Says whether there
 * were any.
 */
async function killStrays(dir: string): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    // swamp-quality-ignore deno-command: no swamp primitive signals processes
    const out = await new Deno.Command(bin.pkill, {
      args: ["-KILL", "-U", String(Deno.uid()), "-f", `${dir}/`],
      stdout: "null",
      stderr: "null",
    }).output();
    if (out.code !== 0) return i > 0; // 1: none left
    await new Promise((done) => setTimeout(done, 200));
  }
  return true;
}

/**
 * Remove one run's processes, simulators and files. Each part is tried
 * whatever became of the others; returns what could not be removed.
 */
export async function removeRun(
  project: string,
  runId: string,
  r: RunPlaces,
  sims: Simulator[],
  tools: Tools,
): Promise<string[]> {
  const t = forCleanup(tools);
  const problems: string[] = [];
  const attempt = async (what: string, f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      const why = t.redact((e as Error).message);
      problems.push(`${what}: ${why}`);
      t.log.warning("cleanup: {what}: {why}", { what, why });
    }
  };
  await killStrays(r.dir);
  for (const s of sims) {
    await attempt(`simulator ${s.name}`, async () => {
      try {
        await run("simctl delete", bin.xcrun, ["simctl", "delete", s.udid], t);
      } catch (e) {
        // Another sweep may have been first: gone is what counts.
        const left = await simulators(project, t);
        if (left.some((x) => x.udid === s.udid)) throw e;
      }
      t.log.info("removed the simulator {name}", { name: s.name });
    });
  }
  await attempt(r.dir, async () => {
    // A tool that is ending can still write its report, and make the
    // directory again: look once more after removing it.
    for (let i = 0; i < 5; i++) {
      await Deno.remove(r.dir, { recursive: true }).catch((e) => {
        // Not empty: something was added while it was removed.
        if (!(e instanceof Deno.errors.NotFound) && i === 4) throw e;
      });
      const strays = await killStrays(r.dir);
      if (strays) await new Promise((done) => setTimeout(done, 500));
      if (!strays && !(await exists(r.dir))) {
        t.log.info("removed {dir}", { dir: r.dir });
        return;
      }
    }
    refuse("it keeps coming back");
  });
  if (problems.length > 0) {
    t.log.warning("run {runId} of {project} is not all removed", {
      runId,
      project,
    });
  }
  return problems;
}

/**
 * Remove what runs that are over left behind: only this project's, never a
 * live run's. `only` names one run, removed even if it never started.
 */
export async function sweep(
  project: string,
  p: Places,
  t: Tools,
  only?: string,
): Promise<{ removed: string[]; live: string[]; problems: string[] }> {
  const removed: string[] = [], live: string[] = [], problems: string[] = [];
  let sims: (Simulator & { runId: string })[] = [];
  try {
    sims = await simulators(project, forCleanup(t));
  } catch (e) {
    problems.push(`simulators: ${t.redact((e as Error).message)}`);
  }
  const ids = new Set([
    ...(await subdirs(p.runs)).filter(isRunId),
    ...sims.map((s) => s.runId),
  ]);
  for (const id of ids) {
    if (only !== undefined && id !== only) continue;
    const r = runPlaces(p, id);
    const got = await takeDead(r);
    if (got.alive) {
      live.push(id);
      continue;
    }
    try {
      if (only === undefined && !(await exists(r.started))) {
        // Checked out, or about to be, and waiting for its turn.
        const st = await Deno.lstat(r.dir).catch(() => null);
        if (st && Date.now() - (st.mtime?.getTime() ?? 0) < UNUSED_MS) continue;
      }
      const mine = sims.filter((s) => s.runId === id);
      problems.push(...await removeRun(project, id, r, mine, t));
      removed.push(id);
    } finally {
      got.lock?.close();
    }
  }
  return { removed, live, problems };
}
