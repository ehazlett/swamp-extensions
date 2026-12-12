/**
 * Moving a host off the names it had before vm's own, in place: what `host
 * install` (and `upgrade`) does first, and what `sync` and `check` report as
 * still to do (host data's `layout`).
 *
 * | Before                        | After                         |
 * |-------------------------------|-------------------------------|
 * | /var/lib/nox                  | /var/lib/vm                   |
 * | /opt/nox                      | /opt/vm                       |
 * | /etc/sysctl.d/90-nox.conf     | /etc/sysctl.d/90-vm.conf      |
 * | nox-net@<net>, nox0, nox_<net>| vm-net@<net>, vm0, vm_<net>   |
 * | nox-vm@<vm>                   | vm@<vm>                       |
 *
 * Each step is whole on its own and undone when it fails, so a host can be
 * part way (a later install carries on), and every behavior works at every
 * point: the old dirs stay as symlinks to the new ones, an old bridge name
 * stays as an altname, and a VM running on its old unit is found there (it
 * moves when it next starts, or at the next boot).
 *
 * @module
 */
import type { Runner } from "../../_lib/host/exec.ts";
import { pathExists } from "../../_lib/host/exec.ts";
import {
  DEFAULT_DATA_DIR,
  OLD_DATA_DIR,
  OLD_OPT_DIR,
  OPT_DIR,
} from "../../_lib/host/paths.ts";
import {
  describePending,
  moveNetwork,
  pendingNetMove,
  specFromDisk,
} from "./netmove.ts";
import { netUnitName, oldNetUnitName } from "./netunit.ts";
import type { SystemdSupervisor } from "./supervisor/systemd.ts";

/** A directory that moves: `from` becomes `to`, and stays as a symlink to it. */
export interface DirMove {
  from: string;
  to: string;
}

/** The dirs a host moves (the data dir only when it is the default one). */
export function dirMoves(dataDir: string): DirMove[] {
  const d = dataDir.replace(/\/+$/, "");
  return [
    ...(d === DEFAULT_DATA_DIR || d === OLD_DATA_DIR
      ? [{ from: OLD_DATA_DIR, to: DEFAULT_DATA_DIR }]
      : []),
    { from: OLD_OPT_DIR, to: OPT_DIR },
  ];
}

/** The sysctl file install writes (forwarding for VM networks), and its old name. */
export const SYSCTL_FILE = "/etc/sysctl.d/90-vm.conf";
export const OLD_SYSCTL_FILE = "/etc/sysctl.d/90-nox.conf";

async function lstatOr(path: string): Promise<Deno.FileInfo | null> {
  try {
    return await Deno.lstat(path);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return null;
    throw err;
  }
}

/** Whether a dir still needs its move: `from` is a real dir and `to` isn't there. */
export async function dirPending(
  m: DirMove,
): Promise<"move" | "conflict" | null> {
  const f = await lstatOr(m.from);
  if (!f || f.isSymlink || !f.isDirectory) return null;
  return (await lstatOr(m.to)) ? "conflict" : "move";
}

/** What {@link moveDir} did. */
export interface DirMoveResult {
  /** `from → to` when it moved (or linked), else null. */
  moved: string | null;
  /** How: renamed (old path now a symlink), or linked (the new path is a symlink to the old, which couldn't be renamed: a mount point). */
  how?: "renamed" | "linked";
  conflict?: string;
}

/**
 * Move a dir: rename `from` to `to` and leave `from` as a symlink to `to`
 * (running VMs keep their open files; whatever names the old path still finds
 * it). A dir that can't be renamed (a mount point) stays, and `to` becomes a
 * symlink to it. A failure after the rename renames it back.
 */
export async function moveDir(m: DirMove): Promise<DirMoveResult> {
  const p = await dirPending(m);
  if (p === null) return { moved: null };
  if (p === "conflict") {
    return {
      moved: null,
      conflict: `both ${m.from} and ${m.to} exist; ${m.from} is left as it is`,
    };
  }
  await Deno.mkdir(m.to.replace(/\/[^/]+$/, "") || "/", { recursive: true });
  try {
    await Deno.rename(m.from, m.to);
  } catch (err) {
    // A mount point (EBUSY) or another filesystem: the data stays put, the new name points at it.
    await Deno.symlink(m.from, m.to).catch((e) => {
      throw new Error(
        `can't rename ${m.from} (${
          (err as Error).message
        }) or link ${m.to} to it (${(e as Error).message})`,
      );
    });
    return { moved: `${m.from} → ${m.to}`, how: "linked" };
  }
  try {
    await Deno.symlink(m.to, m.from);
  } catch (err) {
    await Deno.rename(m.to, m.from).catch(() => {});
    throw new Error(
      `moved ${m.from} to ${m.to} but couldn't leave a symlink at ${m.from} (${
        (err as Error).message
      }); renamed back`,
    );
  }
  return { moved: `${m.from} → ${m.to}`, how: "renamed" };
}

/**
 * A path that is a moved dir's old path, as its new one (null: not one, or
 * that dir hasn't moved). For host.json's storageDir, whose default was the
 * old data dir.
 */
export async function movedPath(
  path: string,
  moves: DirMove[],
): Promise<string | null> {
  const p = path.replace(/\/+$/, "");
  for (const m of moves) {
    if (p !== m.from) continue;
    const from = await lstatOr(m.from), to = await lstatOr(m.to);
    // Renamed (the old path a symlink now) or linked (the new path a symlink to the old).
    if (to && from && (from.isSymlink || to.isSymlink)) return m.to;
  }
  return null;
}

/** Undo {@link moveDir}. */
export async function unmoveDir(m: DirMove, how: "renamed" | "linked") {
  if (how === "linked") {
    await Deno.remove(m.to);
    return;
  }
  await Deno.remove(m.from);
  await Deno.rename(m.to, m.from);
}

/** What a host move needs. */
export interface HostMoveEnv {
  runner: Runner;
  /** The host behavior's dataDir. */
  dataDir: string;
  /** The networks dir once the dirs moved (layout(dataDir).networks). */
  networksDir: () => string;
  hostBin: string;
  /** Can nox-host apply NAT networks here (`nox-host caps`)? */
  hostCanNat: () => Promise<boolean>;
  supervisor: SystemdSupervisor;
  unitDir: string;
  /** For tests: the dirs to move instead of {@link dirMoves}' and the sysctl file pair. */
  dirs?: DirMove[];
  sysctl?: { from: string; to: string };
}

async function networkNames(dir: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for await (const e of Deno.readDir(dir)) {
      if (e.isDirectory && !e.name.startsWith(".")) out.push(e.name);
    }
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  return out.sort();
}

/** The networks dir to read before the dirs moved: the new one if it's there, else the old one. */
async function netsDirNow(env: HostMoveEnv): Promise<string> {
  const now = env.networksDir();
  if (await pathExists(now)) return now;
  for (const m of env.dirs ?? dirMoves(env.dataDir)) {
    if (now.startsWith(`${m.to}/`)) {
      const old = m.from + now.slice(m.to.length);
      if (await pathExists(old)) return old;
    }
  }
  return now;
}

/** What is left of a host's move. */
export interface HostMovePlan {
  /** What install would still move, one line each. */
  pending: string[];
  /**
   * VMs running on their old unit with their new one in place: install has
   * nothing more to do for them, and they move when they next start (or at
   * the next boot).
   */
  staged: string[];
}

/**
 * What moving this host would change, one line each (empty: on vm's names,
 * apart from running VMs already staged). Changes nothing.
 */
export async function planHostMove(env: HostMoveEnv): Promise<string[]> {
  return (await hostMovePlan(env)).pending;
}

/** {@link planHostMove}, with the staged VMs apart. Changes nothing. */
export async function hostMovePlan(env: HostMoveEnv): Promise<HostMovePlan> {
  const out: string[] = [], staged: string[] = [];
  for (const m of env.dirs ?? dirMoves(env.dataDir)) {
    const p = await dirPending(m);
    if (p === "move") {
      out.push(`${m.from} → ${m.to} (the old path stays as a symlink)`);
    }
    if (p === "conflict") {
      out.push(`${m.from}: ${m.to} exists too; left as it is`);
    }
  }
  const sc = env.sysctl ?? { from: OLD_SYSCTL_FILE, to: SYSCTL_FILE };
  if (await pathExists(sc.from)) out.push(`${sc.from} → ${sc.to}`);
  const nets = await netsDirNow(env);
  for (const n of await networkNames(nets)) {
    const spec = await specFromDisk(n, `${nets}/${n}`, env.hostBin, {
      from: oldNetUnitName(n),
      to: netUnitName(n),
    });
    if (!spec) continue;
    const p = await pendingNetMove(env.runner, spec, env.unitDir);
    const lines = describePending(p);
    if (lines.length) out.push(`network ${n}: ${lines.join(", ")}`);
    if (p.conflict) out.push(`network ${n}: ${p.conflict}`);
  }
  for (const vm of await env.supervisor.oldUnits()) {
    if (await env.supervisor.staged(vm)) {
      staged.push(vm);
      continue;
    }
    out.push(
      `VM ${vm}: unit nox-vm@${vm} → vm@${vm} (a running VM: at its next start or boot)`,
    );
  }
  return { pending: out, staged };
}

/** What {@link moveHostDirs} and {@link moveHostRest} did. */
export interface HostMoveResult {
  moved: string[];
  warnings: string[];
}

/**
 * The dirs first (before install puts anything in them): each moved, and on
 * a failure every dir moved so far is moved back before the error is raised.
 */
export async function moveHostDirs(env: HostMoveEnv): Promise<HostMoveResult> {
  const moved: string[] = [], warnings: string[] = [];
  const done: Array<[DirMove, "renamed" | "linked"]> = [];
  try {
    for (const m of env.dirs ?? dirMoves(env.dataDir)) {
      const r = await moveDir(m);
      if (r.conflict) warnings.push(r.conflict);
      if (r.moved && r.how) {
        done.push([m, r.how]);
        moved.push(
          r.how === "linked"
            ? `${r.moved} (${m.from} couldn't be renamed, e.g. a mount point: ${m.to} links to it)`
            : r.moved,
        );
      }
    }
  } catch (err) {
    const errs: string[] = [];
    for (const [m, how] of done.reverse()) {
      await unmoveDir(m, how).catch((e) => errs.push((e as Error).message));
    }
    throw new Error(
      `moving the host's dirs failed (${(err as Error).message}); undone${
        errs.length ? `, but: ${errs.join("; ")}` : ""
      }`,
    );
  }
  return { moved, warnings };
}

/**
 * The rest, once install has its helpers in place: the sysctl file, each
 * network (in place, see netmove.ts) and each VM's unit (see
 * SystemdSupervisor.moveUnit). Each is undone on its own failure; the first
 * failure stops the move and is raised, after what came before it stands.
 */
export async function moveHostRest(env: HostMoveEnv): Promise<HostMoveResult> {
  const moved: string[] = [], warnings: string[] = [];
  const sc = env.sysctl ?? { from: OLD_SYSCTL_FILE, to: SYSCTL_FILE };
  if ((await pathExists(sc.from)) && (await pathExists(sc.to))) {
    await Deno.remove(sc.from);
    moved.push(`${sc.from} → ${sc.to}`);
  }
  const nets = env.networksDir();
  const names = await networkNames(nets);
  let canNat: boolean | null = null;
  for (const n of names) {
    const spec = await specFromDisk(n, `${nets}/${n}`, env.hostBin, {
      from: oldNetUnitName(n),
      to: netUnitName(n),
    });
    if (!spec) continue;
    const p = await pendingNetMove(env.runner, spec, env.unitDir);
    if (!describePending(p).length) {
      if (p.conflict) warnings.push(`network ${n}: ${p.conflict}`);
      continue;
    }
    canNat ??= await env.hostCanNat();
    if (!canNat) {
      warnings.push(
        `network ${n} not moved: nox-host can't apply NAT networks here yet (install its helpers, then install again)`,
      );
      continue;
    }
    const r = await moveNetwork(env.runner, spec, env.unitDir);
    if (r.stayed) warnings.push(`network ${n}: ${r.stayed}`);
    if (r.conflict) warnings.push(`network ${n}: ${r.conflict}`);
    if (r.moved.length) moved.push(`network ${n}: ${r.moved.join(", ")}`);
  }
  for (const vm of await env.supervisor.oldUnits()) {
    // Staged already: it moves when it next starts.
    if (await env.supervisor.staged(vm)) continue;
    const r = await env.supervisor.moveUnit(vm);
    if (r.action === "moved") moved.push(`VM ${vm}: nox-vm@${vm} → vm@${vm}`);
    if (r.action === "staged") {
      moved.push(
        `VM ${vm}: runs on nox-vm@${vm} until it stops; vm@${vm} starts it from now on`,
      );
    }
  }
  return { moved, warnings };
}
