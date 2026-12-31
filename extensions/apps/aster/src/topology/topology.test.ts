import { describe, expect, test } from "bun:test";
import type { DataRecord } from "@swamp-club/app-sdk";
import { clusterModels } from "../clusters/clusters.ts";
import type { MemberRead } from "../clusters/members.ts";
import {
  apply,
  authoritative,
  inspection,
  member,
  observation,
  plan,
  revision,
  runRecord,
} from "../testing/fixtures.ts";
import {
  allRemoved,
  cellsOf,
  type ClusterNode,
  EXPAND_ALL,
  firstOf,
  isRemoved,
  layoutOf,
  machinesUp,
  POOL_CELLS,
  type PoolNode,
  shortName,
  topologyOf,
} from "./topology.ts";

const AT = "2026-12-18T01:00:00.000Z";
const up = (pool: string, ordinal: number) => ({
  pool,
  ordinal,
  state: "running",
});

/** A verified cluster of two build workers, seen as given. */
function cluster(
  name: string,
  workers: Parameters<typeof inspection>[2] = [up("build", 0), up("build", 1)],
  serve = "running",
): { clusters: DataRecord[]; revisions: DataRecord[] } {
  return {
    clusters: [
      apply(name, "finalize", "verified", "2026-12-18T00:30:00.000Z"),
    ],
    revisions: [
      revision(name, 1, "distributed", [{ name: "build", replicas: 2 }]),
      authoritative(name, 1),
      observation(name, inspection(name, serve, workers), AT),
    ],
  };
}

function topology(
  parts: { clusters?: DataRecord[]; revisions?: DataRecord[] }[],
  read: MemberRead = null,
) {
  return topologyOf(
    clusterModels(
      parts.flatMap((p) => p.clusters ?? []),
      parts.flatMap((p) => p.revisions ?? []),
    ),
    read,
  );
}
const only = (...a: Parameters<typeof topology>): ClusterNode =>
  topology(...a).clusters[0];
const states = (n: ClusterNode) =>
  n.pools.flatMap((p) => p.machines.map((m) => `${m.name} ${m.state}`));

describe("a cluster's machines and health", () => {
  test("all there: as desired, with sizes from its revision", () => {
    const n = only([cluster("ci")]);
    expect(states(n)).toEqual(["build-0 up", "build-1 up"]);
    expect(n.serve).toMatchObject({ state: "up", size: { cpus: 2 } });
    expect(n.environment).toBe("development");
    expect(n.health).toEqual({
      tone: "success",
      label: "Running",
      attention: false,
    });
    expect(machinesUp(n)).toEqual({ up: 3, wanted: 3 });
  });

  test("a worker the read does not name, or names as absent, is missing", () => {
    for (
      const workers of [
        [up("build", 0)],
        [up("build", 0), { ...up("build", 1), state: "absent" }],
      ]
    ) {
      const n = only([cluster("ci", workers)]);
      expect(states(n)).toEqual(["build-0 up", "build-1 missing"]);
      expect(n.health).toMatchObject({
        label: "1 worker missing",
        attention: true,
      });
    }
  });

  test("an unhealthy or stopped worker is down, not missing", () => {
    const n = only([cluster("ci", [
      { ...up("build", 0), healthy: false },
      { ...up("build", 1), state: "stopped" },
    ])]);
    expect(states(n)).toEqual(["build-0 down", "build-1 down"]);
    expect(n.health.label).toBe("2 workers down");
  });

  test("a worker beyond the desired ones is extra, and not counted as wanted", () => {
    const n = only([
      cluster("ci", [up("build", 0), up("build", 1), up("build", 2)]),
    ]);
    expect(states(n)).toContain("build-2 extra");
    expect(machinesUp(n)).toEqual({ up: 3, wanted: 3 });
    expect(n.health.label).toBe("1 worker not wanted");
  });

  test("a stopped serve comes before its workers", () => {
    expect(only([cluster("ci", [], "stopped")]).health.label)
      .toBe("Serve down");
    expect(only([cluster("ci", [], "absent")]).health.label)
      .toBe("Serve missing");
  });

  test("while an operation runs, what is not there is waited for", () => {
    const c = cluster("ci", [up("build", 0)]);
    c.revisions.push(runRecord("ci", "run2", "running", AT));
    const n = only([c]);
    expect(states(n)).toEqual(["build-0 up", "build-1 waiting"]);
    expect(n.health).toEqual({
      tone: "running",
      label: "Applying",
      attention: false,
    });
    expect(n.activeRunId).toBe("run2");
  });

  test("a machine on its way up is waited for, not down", () => {
    const n = only([
      cluster("ci", [up("build", 0), { ...up("build", 1), state: "pending" }]),
    ]);
    expect(states(n)).toEqual(["build-0 up", "build-1 waiting"]);
    expect(n.health.label).toBe("1 machine not up yet");
    const c = cluster("ci", [
      up("build", 0),
      { ...up("build", 1), state: "absent" },
    ]);
    c.revisions.push(runRecord("ci", "run2", "running", AT));
    expect(states(only([c]))).toEqual(["build-0 up", "build-1 waiting"]);
  });

  test("workers of an apply under way that nothing checked yet are waited for", () => {
    const n = only([{
      clusters: [
        apply("ci", "ensure", "progress", AT, {
          workers: ["unchecked", "failed"].map((status, i) => ({
            name: `build-${i}`,
            pool: "build",
            ordinal: i,
            status,
            reason: "",
          })),
        }),
      ],
      revisions: [
        revision("ci", 1, "distributed", [{ name: "build", replicas: 2 }]),
        authoritative("ci", 1),
        runRecord("ci", "run1", "running", AT),
      ],
    }]);
    expect(states(n)).toEqual(["build-0 waiting", "build-1 down"]);
    expect(n.health.label).toBe("Applying");
  });

  test("a cancelled run is not under way: a later one verified, or it ended", () => {
    const old = cluster("ci");
    old.revisions.push(
      runRecord("ci", "cut", "running", "2026-12-18T00:10:00.000Z"),
      runRecord("ci", "good", "verified", AT, 1, { startedAt: AT }),
    );
    expect(only([old])).toMatchObject({
      activeRunId: null,
      health: { label: "Running" },
    });
    const cut = cluster("ci");
    cut.revisions.push(runRecord("ci", "cut", "running", AT));
    const models = clusterModels(cut.clusters, cut.revisions);
    const end = { status: "cancelled", endedAt: AT, settled: false };
    const [n] = topologyOf(models, null, new Map([["cut", end]])).clusters;
    expect(n.activeRunId).toBeNull();
    expect(n.health).toMatchObject({
      label: "Stopped part way",
      attention: true,
    });
  });

  test("planned only: nothing looked, so nothing is missing", () => {
    const n = only([{
      clusters: [plan("new", [{ pool: "general", ordinal: 0 }])],
    }]);
    expect(states(n)).toEqual(["general-0 waiting"]);
    expect(n.serve.state).toBe("waiting");
    expect(n.environment).toBeNull();
    expect(n.health).toMatchObject({ label: "Planned", attention: false });
  });

  test("a member the Hub sees offline needs someone; an unread list does not", () => {
    const read: MemberRead = {
      reply: { members: [member("offline", AT)] },
    } as MemberRead;
    const t = topology([cluster("ci")], read);
    expect(t.clusters[0].health.label).toBe("Offline on the Hub");
    expect(t.members).toEqual({ online: 0, total: 1 });
    const failed = topology([cluster("ci")], { error: "not a hub" });
    expect(failed.clusters[0].health.attention).toBe(false);
    expect(failed.members).toBeNull();
  });
});

describe("the map", () => {
  const absent = (name: string) => ({
    revisions: [
      revision(name, 1, "standalone"),
      revision(name, 2, null, [], "absent"),
      authoritative(name, 2, "absent"),
    ],
  });

  test("leaves removed clusters out and counts them, not one being destroyed", () => {
    const going = absent("going");
    going.revisions.push(
      runRecord("going", "run9", "running", AT, 1, { kind: "destroy" }),
    );
    const t = topology([cluster("ci"), absent("old"), going]);
    expect(t.clusters.map((c) => c.name).sort()).toEqual(["ci", "going"]);
    expect(t.removed).toBe(1);
    expect(t.clusters.find((c) => c.name === "going")?.health.label)
      .toBe("Being destroyed");
  });

  test("a destroy cut off part way is not removed", () => {
    const cut = absent("cut");
    cut.revisions.push(
      runRecord("cut", "run9", "running", AT, 1, { kind: "destroy" }),
    );
    const model = clusterModels([], cut.revisions).get("cut")!;
    expect(isRemoved(model, new Map())).toBe(false);
    expect(isRemoved(
      model,
      new Map([["run9", { status: "cancelled", endedAt: AT }]]) as never,
    )).toBe(false);
    const old = clusterModels([], absent("old").revisions).get("old")!;
    expect(isRemoved(old, new Map())).toBe(true);
  });

  test("a destroy that stopped part way is not removed until one succeeds", () => {
    const later = AT.replace(/T.*/, "T23:59:00.000Z");
    for (const status of ["blocked", "pending", "failed"]) {
      const stopped = absent("stopped");
      stopped.revisions.push(
        runRecord("stopped", "run8", status, AT, 1, { kind: "destroy" }),
      );
      const t = topology([stopped]);
      expect(t.clusters.map((c) => c.name)).toEqual(["stopped"]);
      expect(t.removed).toBe(0);
      stopped.revisions.push(
        runRecord("stopped", "run9", "verified", later, 1, {
          kind: "destroy",
          startedAt: later,
        }),
      );
      expect(topology([stopped]).removed).toBe(1);
    }
  });

  test("removed clusters are history: only one that is there, or half gone, counts", () => {
    const of = (...parts: ReturnType<typeof absent>[]) =>
      allRemoved(clusterModels([], parts.flatMap((p) => p.revisions)));
    expect(of()).toBe(true);
    expect(of(absent("old"), absent("older"))).toBe(true);
    for (const status of ["running", "blocked"]) {
      const half = absent("half");
      half.revisions.push(
        runRecord("half", "run9", status, AT, 1, { kind: "destroy" }),
      );
      expect(of(absent("old"), half)).toBe(false);
    }
    const there = { revisions: [revision("there", 1, "standalone")] };
    expect(of(absent("old"), there as never)).toBe(false);
  });

  test("nothing to draw: no first cluster, and the Hub alone", () => {
    const t = topology([absent("old")]);
    expect(firstOf(t)).toBeNull();
    expect(layoutOf(t, null).lines).toEqual([]);
  });

  test("starts at the cluster that needs someone", () => {
    const t = topology([cluster("a"), cluster("b", [up("build", 0)])]);
    expect(firstOf(t)?.name).toBe("b");
  });

  test("no card overlaps another, and all are inside the map", () => {
    const t = topology([
      cluster("a"),
      cluster("b", [up("build", 0)]),
      {
        clusters: [plan("c", [
          { pool: "x", ordinal: 0 },
          { pool: "y", ordinal: 0 },
          { pool: "z", ordinal: 0 },
        ])],
      },
    ]);
    const l = layoutOf(t, "a");
    expect(l.bands.map((b) => b.environment)).toEqual(["development", null]);
    expect(l.pools).toHaveLength(5);
    const boxes = [l.hub, ...l.clusters, ...l.pools];
    for (const [i, a] of boxes.entries()) {
      expect(a.y).toBeGreaterThanOrEqual(0);
      expect(a.y + a.h).toBeLessThanOrEqual(l.height);
      expect(a.x + a.w).toBeLessThanOrEqual(l.width);
      for (const b of boxes.slice(i + 1)) {
        const apart = a.x + a.w <= b.x || b.x + b.w <= a.x ||
          a.y + a.h <= b.y || b.y + b.h <= a.y;
        expect(apart).toBe(true);
      }
    }
  });

  test("with many clusters, a healthy one shows its workers once selected", () => {
    const names = Array.from({ length: EXPAND_ALL + 1 }, (_, i) => `c${i}`);
    const t = topology(
      names.map((n) => cluster(n, n === "c3" ? [up("build", 0)] : undefined)),
    );
    const drawn = (selected: string | null) =>
      layoutOf(t, selected).pools.map((p) => p.cluster);
    expect(drawn(null)).toEqual(["c3"]);
    expect(drawn("c5")).toEqual(["c3", "c5"]);
  });

  test("a large pool draws the ones in trouble first, and counts the rest", () => {
    const pool: PoolNode = {
      name: "big",
      machines: Array.from({ length: 20 }, (_, i) => ({
        name: `big-${i}`,
        state: i === 17 ? "missing" : "up",
        size: null,
        reason: "",
      })),
    };
    const { machines, more } = cellsOf(pool);
    expect(machines).toHaveLength(POOL_CELLS - 1);
    expect(machines[0].name).toBe("big-17");
    expect(more).toBe(20 - POOL_CELLS + 1);
    expect(shortName("big", "big-17")).toBe("17");
    expect(shortName("big", "other")).toBe("other");
  });
});
