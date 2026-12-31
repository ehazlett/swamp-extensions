// The topology map, without React: what each cluster is made of, how it is
// doing in one phrase, and where every card and line goes.
import {
  activeRunOf,
  type ClusterModel,
  clusterRow,
  desiredOf,
  formatSize,
  memberIdOf,
  observedOf,
  type Size,
  type Tone,
} from "../clusters/clusters.ts";
import { type Address, addressOf } from "../clusters/address.ts";
import { type MemberRead, memberStatus } from "../clusters/members.ts";
import { count, list, object, text } from "../clusters/records.ts";
import { environmentOf } from "../environments/environments.ts";
import { driftOf, openOperation } from "../lifecycle/lifecycle.ts";
import type { RunEnd } from "../runs/operation.ts";

/**
 * `up`: running and not unhealthy. `down`: seen, and not up. `missing`: wanted,
 * and not there. `waiting`: wanted, and not made yet, or nothing has looked.
 * `extra`: there, and not wanted. `working`: an operation is at it now, which
 * only the run itself tells (runs/progress.ts). The others are of a cluster
 * being planned (wizard/draft.ts), and none is there yet: `planned`, `over` the
 * provider's limit, `checking` and `checked`. `going` and `gone` are of one
 * being destroyed (wizard/going.ts).
 */
export type MachineState =
  | "up"
  | "down"
  | "missing"
  | "waiting"
  | "extra"
  | "working"
  | "planned"
  | "over"
  | "checking"
  | "checked"
  | "going"
  | "gone";

/** Whether there is a machine, in whatever shape. */
export const isThere = (s: MachineState) =>
  s === "up" || s === "down" || s === "extra" || s === "working" ||
  s === "going";

export interface Machine {
  name: string;
  state: MachineState;
  size: Size | null;
  reason: string;
}

export interface PoolNode {
  name: string;
  machines: Machine[];
}

export interface Health {
  tone: Tone;
  /** One phrase: what the card says. */
  label: string;
  /** Someone should look. */
  attention: boolean;
}

export interface ClusterNode {
  name: string;
  /** Null for a cluster that no present revision puts in one. */
  environment: string | null;
  provider: string | null;
  simulated: boolean;
  serve: Machine;
  pools: PoolNode[];
  /** Its address on the internet, or null without one. */
  address: Address | null;
  health: Health;
  /** The operation under way, to follow. */
  activeRunId: string | null;
  observedAt: string | null;
}

export interface TopologyModel {
  clusters: ClusterNode[];
  /** Clusters whose desired state is absent: the table lists them. */
  removed: number;
  /** The Hub's members among these clusters, or null when they were not read. */
  members: { online: number; total: number } | null;
}

const size = (v: unknown): Size | null => {
  const s = object(v);
  const cpus = count(s?.cpus);
  const memoryMb = count(s?.memoryMb);
  const diskGb = count(s?.diskGb);
  return cpus === null || memoryMb === null || diskGb === null
    ? null
    : { cpus, memoryMb, diskGb };
};

/** The words for an operation under way. */
const DOING: Record<string, string> = {
  apply: "Applying",
  scale: "Scaling",
  repair: "Repairing",
  backup: "Backing up",
  restore: "Restoring",
  upgrade: "Upgrading",
  rotate: "Rotating credentials",
  public: "Setting up its address",
  private: "Removing its address",
  destroy: "Being destroyed",
};

/** How runs ended whose record still says `running`. */
export type Ends = ReadonlyMap<string, RunEnd>;

/** Whether the newest operation ended without writing how, as a cancelled one. */
function cutOff(m: ClusterModel, ends: Ends): boolean {
  const last = m.runs.find((r) =>
    r.status === "verified" || r.status === "running"
  );
  return last?.status === "running" && ends.has(last.runId);
}

/** Whether the newest destroy ended without destroying the cluster. */
const destroyStopped = (m: ClusterModel): boolean => {
  const last = m.runs.find((r) => r.kind === "destroy");
  return last !== undefined && last.status !== "verified";
};

/**
 * Whether a cluster is gone, for the map and the table. One being destroyed is
 * absent already, and still there; so may one be whose destroy stopped part way.
 */
export const isRemoved = (m: ClusterModel, ends: Ends): boolean =>
  desiredOf(m).state === "absent" && !activeRunOf(m, ends) &&
  !destroyStopped(m) && !openOperation(m, ends) && !cutOff(m, ends);

/** Whether there is no cluster, but for removed ones. */
export const allRemoved = (models: Map<string, ClusterModel>): boolean =>
  [...models.values()].every((m) => isRemoved(m, new Map()));

/** Per worker: what was last seen of it, by whichever read is the newest. */
function seenWorkers(m: ClusterModel) {
  const source = observedOf(m).source;
  const seen = new Map<
    string,
    { pool: string; state: MachineState; reason: string }
  >();
  const body = source === "observation"
    ? m.observation?.body
    : source === "inspect"
    ? m.inspect?.body
    : null;
  const workers = body ? list(body.workers) : list(m.apply?.workers);
  if (source === null) return seen;
  for (const w of workers) {
    const pool = text(w.pool);
    const name = text(w.name);
    if (!pool || !name) continue;
    const state: MachineState = body
      ? w.state === "running"
        ? w.healthy === false ? "down" : "up"
        : w.state === "absent"
        ? "missing"
        : w.state === "pending"
        ? "waiting"
        : "down"
      : w.status === "verified"
      ? "up"
      : w.status === "failed"
      ? "down"
      : "waiting";
    seen.set(name, { pool, state, reason: text(w.reason) ?? "" });
  }
  return seen;
}

function poolsOf(m: ClusterModel, active: boolean): PoolNode[] {
  const desired = desiredOf(m);
  const observed = observedOf(m);
  const seen = seenWorkers(m);
  // Only a read of the machines says that one is not there.
  const looked = observed.source === "observation" ||
    observed.source === "inspect";
  const sizes = new Map<string, Size | null>();
  for (const p of list(object(m.revision?.resolved)?.workerPools)) {
    sizes.set(text(p.name) ?? "", size(p));
  }
  for (const w of list(m.plan?.workers)) {
    const pool = text(w.pool) ?? "";
    if (!sizes.has(pool)) sizes.set(pool, size(w.size));
  }
  const wanted = new Set<string>();
  const pools: PoolNode[] = desired.pools.map((p) => ({
    name: p.name,
    machines: Array.from({ length: p.replicas }, (_, i) => {
      const name = `${p.name}-${i}`;
      wanted.add(name);
      const s = seen.get(name);
      return {
        name,
        // An operation may be about to make it.
        state: active && (!s || s.state === "missing")
          ? "waiting"
          : s?.state ?? (looked ? "missing" : "waiting"),
        size: sizes.get(p.name) ?? null,
        reason: s?.reason ?? "",
      };
    }),
  }));
  for (const [name, s] of seen) {
    if (wanted.has(name) || s.state === "missing") continue;
    let pool = pools.find((p) => p.name === s.pool);
    if (!pool) pools.push(pool = { name: s.pool, machines: [] });
    pool.machines.push({
      name,
      state: "extra",
      size: sizes.get(s.pool) ?? null,
      reason: s.reason,
    });
  }
  return pools;
}

function serveOf(m: ClusterModel, active: boolean): Machine {
  const observed = observedOf(m);
  const state: MachineState = observed.source === null
    ? "waiting"
    : observed.serve
    ? "up"
    : active || observed.source === "apply" ||
        observed.serveState === "pending"
    ? "waiting"
    : observed.serveState === "absent"
    ? "missing"
    : "down";
  return {
    name: "serve",
    state,
    size: size(object(m.revision?.resolved)?.serve) ?? size(m.plan?.serve),
    reason: "",
  };
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

function healthOf(
  m: ClusterModel,
  serve: Machine,
  pools: PoolNode[],
  read: MemberRead,
  ends: Ends,
): Health {
  const bad = (label: string, tone: Tone = "danger"): Health => ({
    tone,
    label,
    attention: true,
  });
  const run = activeRunOf(m, ends);
  const address = addressOf(m, ends);
  if (address?.state === "waiting") {
    return bad("Waiting for your approval", "warning");
  }
  if (run) {
    return {
      tone: "running",
      label: DOING[run.kind] ?? run.kind,
      attention: false,
    };
  }
  if (serve.state === "missing") return bad("Serve missing");
  if (serve.state === "down") return bad("Serve down");
  if (cutOff(m, ends)) return bad("Stopped part way", "warning");
  const row = clusterRow(m);
  if (row.status === "failed") return bad("Last operation failed");
  if (row.status === "blocked") return bad("Blocked");
  if (row.status === "refused") return bad("Plan refused", "warning");
  const workers = pools.flatMap((p) => p.machines);
  const of = (s: MachineState) => workers.filter((w) => w.state === s).length;
  if (of("missing")) {
    return bad(`${plural(of("missing"), "worker")} missing`, "warning");
  }
  if (of("down")) return bad(`${plural(of("down"), "worker")} down`, "warning");
  const member = memberStatus(memberIdOf(m), read);
  if (
    member?.state === "offline" || member?.state === "missing" ||
    member?.state === "removed"
  ) return bad("Offline on the Hub");
  if (member?.state === "stale") return bad("No recent check-in", "warning");
  if (row.status === "pending" || row.status === "progress") {
    return bad("Not finished", "warning");
  }
  if (of("extra")) {
    return bad(`${plural(of("extra"), "worker")} not wanted`, "warning");
  }
  if (address?.state === "stopped") {
    return bad("Public address half done", "warning");
  }
  const drift = driftOf(m);
  if (drift?.status === "drift" && !drift.stale) {
    return bad("Differs from its plan", "warning");
  }
  if (row.status === "planned") {
    return { tone: "info", label: "Planned", attention: false };
  }
  if (row.status === "proposed") {
    return { tone: "info", label: "Not planned yet", attention: false };
  }
  const starting = of("waiting") + (serve.state === "waiting" ? 1 : 0);
  if (starting) {
    return {
      tone: "running",
      label: `${plural(starting, "machine")} not up yet`,
      attention: false,
    };
  }
  return { tone: "success", label: "Running", attention: false };
}

/** By environment, those in none last, and then by name. */
const inOrder = (a: ClusterNode, b: ClusterNode) =>
  Number(a.environment === null) - Number(b.environment === null) ||
  (a.environment ?? "").localeCompare(b.environment ?? "") ||
  a.name.localeCompare(b.name);

/** The map with this cluster on it, in place of the one of its name. */
export const withNode = (t: TopologyModel, node: ClusterNode) => ({
  ...t,
  clusters: [...t.clusters.filter((c) => c.name !== node.name), node]
    .sort(inOrder),
});

/** Every cluster that is, or is to be, by environment and then by name. */
export function topologyOf(
  models: Map<string, ClusterModel>,
  read: MemberRead,
  ends: Ends = new Map(),
): TopologyModel {
  const clusters: ClusterNode[] = [];
  let removed = 0;
  let online = 0;
  let total = 0;
  for (const m of models.values()) {
    const run = activeRunOf(m, ends);
    if (isRemoved(m, ends)) {
      removed++;
      continue;
    }
    const row = clusterRow(m);
    const pools = poolsOf(m, run !== null);
    const serve = serveOf(m, run !== null);
    const member = memberStatus(memberIdOf(m), read);
    if (member?.memberId) {
      total++;
      if (member.state === "online") online++;
    }
    clusters.push({
      name: m.name,
      environment: environmentOf(m),
      provider: row.provider,
      simulated: row.simulated,
      serve,
      pools,
      address: addressOf(m, ends),
      health: healthOf(m, serve, pools, read, ends),
      activeRunId: run?.runId ?? null,
      observedAt: observedOf(m).at,
    });
  }
  clusters.sort(inOrder);
  return {
    clusters,
    removed,
    members: read?.reply ? { online, total } : null,
  };
}

/** With more clusters than this, a healthy one is drawn without its workers. */
export const EXPAND_ALL = 6;

/** Whether a cluster's pools are drawn: always for the one that is selected. */
export const expanded = (
  t: TopologyModel,
  c: ClusterNode,
  selected: string | null,
) =>
  t.clusters.length <= EXPAND_ALL || c.health.attention ||
  c.activeRunId !== null || c.name === selected;

/** The cluster shown first: one that needs someone, else one under way. */
export const firstOf = (t: TopologyModel): ClusterNode | null =>
  t.clusters.find((c) => c.health.attention) ??
    t.clusters.find((c) => c.activeRunId !== null) ?? t.clusters[0] ?? null;

/** Most machines one pool draws; the last place then counts the rest. */
export const POOL_CELLS = 12;
/** The map's measures, in px. `columns`: the workers side by side in a pool. */
export interface Measures {
  hub: number;
  trunk: number;
  band: number;
  serve: { x: number; w: number };
  pool: { x: number; w: number };
  columns: number;
}
export const WIDE: Measures = {
  hub: 152,
  trunk: 216,
  band: 248,
  serve: { x: 264, w: 272 },
  pool: { x: 600, w: 372 },
  columns: 4,
};
/** Beside a panel of steps. */
export const NARROW: Measures = {
  hub: 128,
  trunk: 148,
  band: 164,
  serve: { x: 176, w: 216 },
  pool: { x: 424, w: 316 },
  columns: 3,
};
const URGENT: Record<MachineState, number> = {
  missing: 0,
  down: 1,
  over: 1,
  working: 2,
  extra: 3,
  waiting: 4,
  planned: 4,
  checking: 4,
  checked: 4,
  going: 2,
  gone: 4,
  up: 5,
};

/** What a pool draws: all of it, or those that matter most and a count. */
export function cellsOf(p: PoolNode): { machines: Machine[]; more: number } {
  if (p.machines.length <= POOL_CELLS) return { machines: p.machines, more: 0 };
  const machines = [...p.machines]
    .sort((a, b) => URGENT[a.state] - URGENT[b.state])
    .slice(0, POOL_CELLS - 1);
  return { machines, more: p.machines.length - machines.length };
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Line {
  d: string;
  tone: Tone | null;
  dashed: boolean;
}
export interface Layout {
  width: number;
  height: number;
  hub: Box;
  bands: (Box & { environment: string | null })[];
  clusters: (Box & { node: ClusterNode })[];
  addresses: (Box & { cluster: string; address: Address })[];
  pools: (Box & { cluster: string; pool: PoolNode })[];
  lines: Line[];
}

const PAD = 16;
const HUB_HEIGHT = 84;
const SERVE_HEIGHT = 68;
/** The address, above its cluster: people come in from there. */
const ADDRESS = { h: 34, gap: 16 };
const BAND_HEAD = 36;
const BAND_GAP = 16;
const CELL = 30;
const GAP = { cell: 6, pool: 10, cluster: 20 };

/** How wide the whole map is. */
export const widthOf = (by: Measures) => by.pool.x + by.pool.w + PAD;

export const poolHeight = (p: PoolNode, columns = WIDE.columns) => {
  const { machines, more } = cellsOf(p);
  const rows = Math.max(
    1,
    Math.ceil((machines.length + (more ? 1 : 0)) / columns),
  );
  return 20 + rows * CELL + (rows - 1) * GAP.cell;
};

/** Places everything, in px: the Hub, a band per environment, its clusters. */
export function layoutOf(
  t: TopologyModel,
  selected: string | null,
  by: Measures = WIDE,
): Layout {
  const HUB = { w: by.hub, h: HUB_HEIGHT };
  const SERVE = { ...by.serve, h: SERVE_HEIGHT };
  const POOL = by.pool;
  const BAND = {
    x: by.band,
    w: widthOf(by) - by.band,
    head: BAND_HEAD,
    gap: BAND_GAP,
  };
  const TRUNK = by.trunk;
  const out: Layout = {
    width: BAND.x + BAND.w,
    height: 0,
    hub: { x: 0, y: 0, ...HUB },
    bands: [],
    clusters: [],
    addresses: [],
    pools: [],
    lines: [],
  };
  let y = 0;
  let band: Layout["bands"][number] | null = null;
  const middles: number[] = [];
  for (const node of t.clusters) {
    if (!band || band.environment !== node.environment) {
      if (band) y += BAND.gap;
      band = {
        x: BAND.x,
        y,
        w: BAND.w,
        h: 0,
        environment: node.environment,
      };
      out.bands.push(band);
      y += BAND.head;
    }
    const pools = expanded(t, node, selected) ? node.pools : [];
    const heights = pools.map((p) => poolHeight(p, by.columns));
    const stack = heights.reduce((a, h) => a + h, 0) +
      Math.max(0, pools.length - 1) * GAP.pool;
    const above = node.address ? ADDRESS.h + ADDRESS.gap : 0;
    // The pools are level with their serve, whatever is above it.
    const mid = y + Math.max(above + SERVE.h / 2, stack / 2);
    const h = mid - y + Math.max(SERVE.h, stack) / 2;
    middles.push(mid);
    out.clusters.push({
      node,
      x: SERVE.x,
      y: mid - SERVE.h / 2,
      w: SERVE.w,
      h: SERVE.h,
    });
    if (node.address) {
      const { state } = node.address;
      const top = mid - SERVE.h / 2 - above;
      out.addresses.push({
        cluster: node.name,
        address: node.address,
        x: SERVE.x,
        y: top,
        w: SERVE.w,
        h: ADDRESS.h,
      });
      out.lines.push({
        d: `M ${SERVE.x + SERVE.w / 2} ${top + ADDRESS.h} V ${
          mid - SERVE.h / 2
        }`,
        tone: state === "open"
          ? "success"
          : state === "working"
          ? "running"
          : state === "planned"
          ? null
          : "warning",
        dashed: state !== "open",
      });
    }
    out.lines.push({
      d: `M ${TRUNK} ${mid} H ${SERVE.x}`,
      tone: null,
      dashed: node.serve.state !== "up",
    });
    let top = mid - stack / 2;
    const right = SERVE.x + SERVE.w;
    const bus = right + (POOL.x - right) / 2;
    pools.forEach((pool, i) => {
      const at = top + heights[i] / 2;
      const states = new Set(pool.machines.map((m) => m.state));
      const broken = states.has("missing") || states.has("down");
      out.pools.push({
        cluster: node.name,
        pool,
        x: POOL.x,
        y: top,
        w: POOL.w,
        h: heights[i],
      });
      out.lines.push({
        d: `M ${right} ${mid} H ${bus} V ${at} H ${POOL.x}`,
        tone: broken ? "warning" : node.activeRunId ? "running" : null,
        dashed: broken || pool.machines.some((m) => !isThere(m.state)),
      });
      top += heights[i] + GAP.pool;
    });
    y += h + GAP.cluster;
    band.h = y - band.y;
  }
  out.height = Math.max(y, HUB.h);
  if (middles.length) {
    const first = middles[0];
    const last = middles[middles.length - 1];
    // Beside the first clusters: in the middle of a long map it is off screen.
    const hub = Math.max(HUB.h / 2, Math.min((first + last) / 2, 300));
    out.hub.y = hub - HUB.h / 2;
    out.lines.unshift({
      d: `M ${HUB.w} ${hub} H ${TRUNK} M ${TRUNK} ${Math.min(first, hub)} V ${
        Math.max(last, hub)
      }`,
      tone: null,
      dashed: false,
    });
  }
  return out;
}

/** A worker beside its pool's name: `general-0` is `0`. */
export const shortName = (pool: string, name: string) =>
  name.startsWith(`${pool}-`) ? name.slice(pool.length + 1) : name;

/** "8 CPU · 16 GiB": what a machine is, without its disk. */
export const shortSize = (s: Size | null) =>
  s ? formatSize(s).split(" · ").slice(0, 2).join(" · ") : "";

/** "serve and 3 workers": what a cluster has up of what it should have. */
export function machinesUp(c: ClusterNode): { up: number; wanted: number } {
  const all = [c.serve, ...c.pools.flatMap((p) => p.machines)];
  return {
    up: all.filter((m) => m.state === "up" || m.state === "going").length,
    wanted: all.filter((m) => m.state !== "extra").length,
  };
}
