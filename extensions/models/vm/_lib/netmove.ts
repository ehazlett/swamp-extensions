/**
 * Moving a NAT network off the names it had before vm's own: the bridge
 * (`nox0` → `vm0`), its nft table (`nox_<net>` → `vm_<net>`) and its unit
 * (`nox-net@<net>` → `vm-net@<net>`), in place, with its VMs attached and
 * running.
 *
 * A rename keeps the bridge (its ifindex), so the VMs' taps stay on it; the
 * old name stays as an altname, so a VM spec, a lease or anything else that
 * names `nox0` still finds it. The new table goes in and the old one goes out
 * in one nft transaction. The old unit is retired without running its stop
 * (which would delete the bridge): its drop-in is first swapped for one with
 * nothing to stop. The new unit's start runs `nox-host nat up`, which finds
 * everything in place and changes nothing.
 *
 * Every step is undone, in reverse, when a later one fails. A host whose
 * kernel refuses altnames (before Linux 5.5) keeps the old names: renaming
 * would lose whatever names the old bridge.
 *
 * @module
 */
import type { Runner } from "../../_lib/host/exec.ts";
import { pathExists } from "../../_lib/host/exec.ts";
import { Systemd } from "../../_lib/host/systemd.ts";
import {
  NET_DROPIN,
  NET_TEMPLATE,
  NET_TEMPLATE_UNIT,
  OLD_NET_TEMPLATE,
  renderNetDropIn,
} from "./netunit.ts";

/** The bridge name networks had by default before vm's own names. */
export const OLD_BRIDGE = "nox0";
/** The default bridge name. */
export const DEFAULT_BRIDGE = "vm0";

/** A network's bridge as configured: the old default means the new one. */
export function bridgeFor(configured: string): string {
  return configured === OLD_BRIDGE ? DEFAULT_BRIDGE : configured;
}

/** A network's nft table. */
export function nftTableFor(network: string): string {
  return `vm_${network.replaceAll("-", "_")}`;
}

/** Its nft table before vm's own names. */
export function oldNftTableFor(network: string): string {
  return `nox_${network.replaceAll("-", "_")}`;
}

/** A network's host-side names. */
export interface NetNames {
  bridge: string;
  table: string;
  unit: string;
}

/** What to move, and what the network should have once moved. */
export interface NetMoveSpec {
  name: string;
  /** The network's dir (nat.json, nat.nft). */
  dir: string;
  from: NetNames;
  to: NetNames;
  /** Whether the network has NAT (its table is loaded only then). */
  nat: boolean;
  /** nat.json and nat.nft for the new names. */
  natJson: string;
  nft: string;
  hostBin: string;
}

/** The moves a network still needs, each `[old, new]`. */
export interface NetPending {
  bridge?: [string, string];
  table?: [string, string];
  unit?: [string, string];
  /** Both bridges exist: nothing renames the old one (a person has to look). */
  conflict?: string;
}

/** The names `pending` lists, as `old → new` lines (empty: nothing to move). */
export function describePending(p: NetPending): string[] {
  const out: string[] = [];
  if (p.bridge) out.push(`bridge ${p.bridge[0]} → ${p.bridge[1]}`);
  if (p.table) out.push(`nft table ${p.table[0]} → ${p.table[1]}`);
  if (p.unit) out.push(`unit ${p.unit[0]} → ${p.unit[1]}`);
  return out;
}

/** The real name of the link `name` finds (an altname finds its link), or null. */
export async function linkName(
  runner: Runner,
  name: string,
): Promise<string | null> {
  const r = await runner.run("ip", ["-j", "link", "show", "dev", name], {
    allowFailure: true,
  });
  if (r.code !== 0) return null;
  try {
    return (JSON.parse(r.stdout) as Array<{ ifname?: string }>)[0]?.ifname ??
      null;
  } catch {
    return null;
  }
}

async function tableExists(runner: Runner, table: string): Promise<boolean> {
  return (await runner.run("nft", ["list", "table", "ip", table], {
    allowFailure: true,
  })).code === 0;
}

/** What moving the network would change on this host (changes nothing). */
export async function pendingNetMove(
  runner: Runner,
  spec: Pick<NetMoveSpec, "from" | "to">,
  unitDir: string,
): Promise<NetPending> {
  const { from, to } = spec;
  const p: NetPending = {};
  if (
    from.bridge !== to.bridge &&
    (await linkName(runner, from.bridge)) === from.bridge
  ) {
    if ((await linkName(runner, to.bridge)) === null) {
      p.bridge = [from.bridge, to.bridge];
    } else {
      p.conflict =
        `both ${from.bridge} and ${to.bridge} exist; ${from.bridge} is left as it is`;
    }
  }
  if (from.table !== to.table && (await tableExists(runner, from.table))) {
    p.table = [from.table, to.table];
  }
  if (
    from.unit !== to.unit && (await pathExists(`${unitDir}/${from.unit}.d`))
  ) p.unit = [from.unit, to.unit];
  return p;
}

/** What {@link moveNetwork} did. */
export interface NetMoveResult {
  /** `old → new` for each name moved. */
  moved: string[];
  /** Why the network stayed on its old names, when it did (nothing changed). */
  stayed?: string;
  conflict?: string;
}

type Undo = () => Promise<unknown>;

/** Read a unit's drop-in dir: file name → text (empty when it has none). */
async function readDropIns(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    for await (const e of Deno.readDir(dir)) {
      if (e.isFile) {
        out.set(e.name, await Deno.readTextFile(`${dir}/${e.name}`));
      }
    }
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  return out;
}

/** A drop-in that leaves the unit nothing to stop (its ExecStop would delete the bridge). */
const RETIRE_DROPIN =
  `# Managed by @ehazlett/vm: retiring this unit without running its stop.
[Service]
ExecStart=
ExecStart=/bin/true
ExecStop=
`;

/**
 * Take a network unit away without its stop running: swap its drop-ins for
 * {@link RETIRE_DROPIN}, disable and stop it, then remove them.
 */
async function retireUnit(sd: Systemd, unit: string): Promise<void> {
  await sd.removeUnitPath(`${unit}.d`);
  await sd.writeUnit(`${unit}.d/${NET_DROPIN}`, RETIRE_DROPIN);
  await sd.daemonReload();
  await sd.systemctl("disable", "--quiet", unit);
  await sd.systemctl("stop", unit);
  await sd.systemctl("reset-failed", unit).catch(() => "");
  await sd.removeUnitPath(`${unit}.d`);
  await sd.daemonReload();
}

/** Put a unit's drop-ins back as they were. */
async function restoreDropIns(
  sd: Systemd,
  unit: string,
  files: Map<string, string>,
): Promise<void> {
  await sd.removeUnitPath(`${unit}.d`);
  for (const [f, text] of files) await sd.writeUnit(`${unit}.d/${f}`, text);
}

async function readOr(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return null;
    throw err;
  }
}

async function restoreFile(path: string, text: string | null): Promise<void> {
  if (text === null) await Deno.remove(path).catch(() => {});
  else await Deno.writeTextFile(path, text);
}

/** Routes on a link that aren't the kernel's own (those come back with its address). */
async function savedRoutes(runner: Runner, dev: string): Promise<string[][]> {
  const r = await runner.run("ip", ["-j", "-4", "route", "show", "dev", dev], {
    allowFailure: true,
  });
  if (r.code !== 0) return [];
  let routes: Array<
    { dst: string; gateway?: string; protocol?: string; prefsrc?: string }
  > = [];
  try {
    routes = JSON.parse(r.stdout || "[]");
  } catch {
    return [];
  }
  return routes.filter((x) => x.protocol !== "kernel").map((x) => [
    x.dst,
    ...(x.gateway ? ["via", x.gateway] : []),
    ...(x.protocol ? ["proto", x.protocol] : []),
    ...(x.prefsrc ? ["src", x.prefsrc] : []),
  ]);
}

async function putRoutes(runner: Runner, routes: string[][], dev: string) {
  for (const r of routes) {
    await runner.run("ip", [
      "route",
      "replace",
      r[0],
      "dev",
      dev,
      ...r.slice(1),
    ], {
      allowFailure: true,
    });
  }
}

/**
 * Move a network off its old names in place (nothing to move: a no-op). In
 * order: the new ruleset is checked (`nft -c`; a failure changes nothing);
 * the kernel must take altnames when the bridge is renamed (else the network
 * stays on its old names, unchanged); nat.json and nat.nft are rewritten; the
 * bridge goes down, is renamed and keeps its old name as an altname; the new
 * table is loaded and the old one deleted in one transaction; the bridge
 * comes up with its routes; the old unit is retired without its stop and the
 * new one enabled and, if the old one ran, started. A failure undoes every
 * step done so far, in reverse, and raises.
 */
export async function moveNetwork(
  runner: Runner,
  spec: NetMoveSpec,
  unitDir?: string,
): Promise<NetMoveResult> {
  const sd = new Systemd(runner, unitDir);
  const p = await pendingNetMove(runner, spec, sd.unitDir);
  const moved = describePending(p);
  if (!moved.length) return { moved, conflict: p.conflict };
  const { from, to } = spec;

  // The old table out and (with NAT) the new one in, as one transaction. Only a table the host has
  // is replaced: a network that isn't up gets its table when its unit starts.
  const swap = p.table
    ? (spec.nat ? spec.nft : "") +
      `table ip ${from.table} {}\ndelete table ip ${from.table}\n`
    : "";
  if (swap) {
    const c = await runner.run("nft", ["-c", "-f", "-"], {
      allowFailure: true,
      stdin: swap,
    });
    if (c.code !== 0) {
      throw new Error(
        `${spec.name}: the new firewall doesn't load (${
          c.stderr.trim() || `nft exit ${c.code}`
        }); nothing moved`,
      );
    }
  }
  if (p.bridge) {
    const probe = `vmt-${spec.name}`.slice(0, 15);
    await runner.run("ip", [
      "link",
      "property",
      "del",
      "dev",
      from.bridge,
      "altname",
      probe,
    ], {
      allowFailure: true,
    });
    const pr = await runner.run(
      "ip",
      ["link", "property", "add", "dev", from.bridge, "altname", probe],
      { allowFailure: true },
    );
    if (pr.code !== 0) {
      return {
        moved: [],
        stayed: `this host refuses altnames (${
          pr.stderr.trim() || `ip exit ${pr.code}`
        }; Linux 5.5+ has them), so whatever names ${from.bridge} would lose it; ${spec.name} stays on its old names`,
        conflict: p.conflict,
      };
    }
    await runner.run("ip", [
      "link",
      "property",
      "del",
      "dev",
      from.bridge,
      "altname",
      probe,
    ], {
      allowFailure: true,
    });
  }

  const undo: Undo[] = [], last: Undo[] = [];
  const natJsonPath = `${spec.dir}/nat.json`, nftPath = `${spec.dir}/nat.nft`;
  try {
    const oldJson = await readOr(natJsonPath), oldNft = await readOr(nftPath);
    await Deno.writeTextFile(nftPath, spec.nft);
    await Deno.writeTextFile(natJsonPath, spec.natJson);
    undo.push(async () => {
      await restoreFile(nftPath, oldNft);
      await restoreFile(natJsonPath, oldJson);
    });

    let routes: string[][] = [];
    if (p.bridge) {
      routes = await savedRoutes(runner, from.bridge);
      await runner.run("ip", ["link", "set", "dev", from.bridge, "down"]);
      undo.push(async () => {
        await runner.run("ip", ["link", "set", "dev", from.bridge, "up"], {
          allowFailure: true,
        });
        await putRoutes(runner, routes, from.bridge);
      });
      await runner.run("ip", [
        "link",
        "set",
        "dev",
        from.bridge,
        "name",
        to.bridge,
      ]);
      undo.push(async () => {
        await runner.run("ip", ["link", "set", "dev", to.bridge, "down"], {
          allowFailure: true,
        });
        await runner.run("ip", [
          "link",
          "property",
          "del",
          "dev",
          to.bridge,
          "altname",
          from.bridge,
        ], {
          allowFailure: true,
        });
        await runner.run("ip", [
          "link",
          "set",
          "dev",
          to.bridge,
          "name",
          from.bridge,
        ]);
      });
      await runner.run("ip", [
        "link",
        "property",
        "add",
        "dev",
        to.bridge,
        "altname",
        from.bridge,
      ]);
    }

    if (swap) {
      await runner.run("nft", ["-f", "-"], { stdin: swap });
      undo.push(async () => {
        // The old ruleset back (it replaces its own table), and the new table out.
        const back = `table ip ${to.table} {}\ndelete table ip ${to.table}\n` +
          (oldNft && spec.nat ? oldNft : `table ip ${from.table} {}\n`);
        await runner.run("nft", ["-f", "-"], { stdin: back });
      });
    }

    if (p.bridge) {
      await runner.run("ip", ["link", "set", "dev", to.bridge, "up"]);
      await putRoutes(runner, routes, to.bridge);
    }

    if (p.unit) {
      const before = await sd.show(from.unit);
      const wasActive = before.activeState === "active" ||
        before.activeState === "activating";
      const wasEnabled = before.unitFileState === "enabled";
      const oldFiles = await readDropIns(`${sd.unitDir}/${from.unit}.d`);
      const hadTemplate = await pathExists(`${sd.unitDir}/${NET_TEMPLATE}`);
      await sd.writeUnit(NET_TEMPLATE, NET_TEMPLATE_UNIT);
      await sd.writeUnit(
        `${to.unit}.d/${NET_DROPIN}`,
        renderNetDropIn(spec.dir, spec.hostBin),
      );
      await sd.daemonReload();
      undo.push(async () => {
        await retireUnit(sd, to.unit);
        if (!hadTemplate) await sd.removeUnitPath(NET_TEMPLATE);
        await sd.daemonReload();
      });
      // Undone from wherever retiring stopped. Its start waits until everything else is back
      // (nat.json, the bridge, the table): then nat up finds it all in place.
      undo.push(async () => {
        await restoreDropIns(sd, from.unit, oldFiles);
        await sd.daemonReload();
        if (wasEnabled) await sd.systemctl("enable", "--quiet", from.unit);
        if (wasActive) last.push(() => sd.systemctl("start", from.unit));
      });
      await retireUnit(sd, from.unit);
      if (wasEnabled) await sd.systemctl("enable", "--quiet", to.unit);
      if (wasActive) await sd.systemctl("start", to.unit);
      await dropOldNetTemplate(sd);
    }
  } catch (err) {
    const errs: string[] = [];
    for (const u of undo.reverse()) {
      await u().catch((e) => errs.push((e as Error).message));
    }
    for (const u of last) {
      await u().catch((e) => errs.push((e as Error).message));
    }
    throw new Error(
      `${spec.name}: moving ${moved.join(", ")} failed (${
        (err as Error).message
      }); undone${errs.length ? `, but: ${errs.join("; ")}` : ""}`,
    );
  }
  return { moved, conflict: p.conflict };
}

/** Remove the old network template once no network unit uses it. */
async function dropOldNetTemplate(sd: Systemd): Promise<void> {
  try {
    for await (const e of Deno.readDir(sd.unitDir)) {
      if (/^nox-net@.+\.service\.d$/.test(e.name)) return;
    }
  } catch {
    return;
  }
  if (await sd.removeUnitPath(OLD_NET_TEMPLATE)) await sd.daemonReload();
}

/**
 * A network's move worked out from what is on disk (its nat.json, from
 * before the move): the names it has now and the ones it moves to, with
 * nat.json and nat.nft rewritten for them. What `host install` moves each
 * network on a host by, without the network's behavior. Null for a dir
 * without a readable nat.json.
 */
export async function specFromDisk(
  name: string,
  dir: string,
  hostBin: string,
  units: { from: string; to: string },
): Promise<NetMoveSpec | null> {
  const text = await readOr(`${dir}/nat.json`);
  if (text === null) return null;
  let j: { bridge?: string; nftTable?: string; nat?: boolean };
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof j.bridge !== "string" || typeof j.nftTable !== "string") {
    return null;
  }
  const from: NetNames = {
    bridge: j.bridge,
    table: j.nftTable,
    unit: units.from,
  };
  const to: NetNames = {
    bridge: bridgeFor(j.bridge),
    table: j.nftTable.replace(/^nox_/, "vm_"),
    unit: units.to,
  };
  const nft = ((await readOr(`${dir}/nat.nft`)) ?? "")
    .replaceAll(from.table, to.table)
    .replaceAll(`"${from.bridge}"`, `"${to.bridge}"`)
    .replace("Managed by @ehazlett/nox", "Managed by @ehazlett/vm");
  return {
    name,
    dir,
    from,
    to,
    nat: j.nat !== false,
    natJson:
      JSON.stringify({ ...j, bridge: to.bridge, nftTable: to.table }, null, 2) +
      "\n",
    nft,
    hostBin,
  };
}
