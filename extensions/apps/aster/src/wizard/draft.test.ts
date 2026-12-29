import { describe, expect, test } from "bun:test";
import type { DataRecord } from "@swamp-club/app-sdk";
import { clusterModels, isDestroyed } from "../clusters/clusters.ts";
import {
  apply,
  authoritative,
  plan,
  revision,
  runRecord,
} from "../testing/fixtures.ts";
import { layoutOf, topologyOf } from "../topology/topology.ts";
import {
  draftNode,
  nameTaken,
  overLimit,
  resolvedSize,
  startForm,
  totalsOf,
  withoutPool,
  withPool,
} from "./draft.ts";
import { formOf, type Options, specOf, type WizardForm } from "./wizard.ts";

const options: Options = {
  sizeClasses: [
    { name: "small", cpus: 2, memoryMb: 4096, diskGb: 40 },
    { name: "large", cpus: 8, memoryMb: 16384, diskGb: 160 },
  ],
  providers: [{
    name: "lab-vms",
    sizeClasses: [],
    limits: { cpus: 4, memoryMb: 8192, diskGb: 40 },
    publicAddress: true,
  }],
};
const states = (f: WizardForm, phase: "draft" | "checking" | "checked") => {
  const n = draftNode(f, options, phase);
  return [n.serve, ...n.pools.flatMap((p) => p.machines)]
    .map((m) => `${m.name} ${m.state}`);
};
const pooled = () => withPool(startForm(options, "ci"), options);

describe("a draft", () => {
  test("its address is on the map only when it is to get one", () => {
    const of = (open: boolean) =>
      draftNode(startForm(options, "ci"), options, "draft", null, open).address;
    expect(of(false)).toBeNull();
    expect(of(true)).toMatchObject({ state: "planned", hostname: null });
  });

  test("starts on the only provider, at its smallest size", () => {
    const f = startForm(options, "ci");
    expect(f.provider).toBe("lab-vms");
    expect(states(f, "draft")).toEqual(["serve planned"]);
    expect(startForm({ ...options, providers: [] }).provider).toBe("");
  });

  test("pools: the first makes it distributed, the last takes that back", () => {
    let f = withPool(pooled(), options);
    expect(f.topology).toBe("distributed");
    expect(f.pools.map((p) => p.name)).toEqual(["general", "pool-2"]);
    f = withPool(withoutPool(f, 0), options);
    expect(f.pools.map((p) => p.name)).toEqual(["pool-2", "pool-3"]);
    f = withoutPool(withoutPool(f, 0), 0);
    expect(f.topology).toBe("standalone");
    expect(specOf(f).workerPools).toBeUndefined();
  });

  test("a check goes over every machine", () => {
    expect(states(pooled(), "checking"))
      .toEqual(["serve checking", "general-0 checking"]);
    expect(states(pooled(), "checked"))
      .toEqual(["serve checked", "general-0 checked"]);
  });

  test("too large for the provider: said per machine, and what of it", () => {
    const f = pooled();
    f.pools[0].size = { mode: "class", sizeClass: "large" };
    expect(states(f, "draft")).toEqual(["serve planned", "general-0 over"]);
    expect(overLimit(resolvedSize(f.pools[0].size, f, options), f, options))
      .toBe(
        "8 CPU, limit 4; 16384 MB memory, limit 8192; 160 GB disk, limit 40",
      );
    // a check that passes knows better than the catalog
    expect(states(f, "checked")).toEqual([
      "serve checked",
      "general-0 checked",
    ]);
  });

  test("half-typed fields draw what they can", () => {
    const f = pooled();
    f.cluster = " ";
    f.pools[0] = {
      ...f.pools[0],
      name: "",
      replicas: "1x",
      size: { mode: "explicit", cpus: "2", memoryMb: "", diskGb: "10" },
    };
    const n = draftNode(f, options, "draft");
    expect(n.name).toBe("new cluster");
    expect(n.pools).toEqual([{ name: "pool", machines: [] }]);
    f.pools[0].replicas = "100000";
    const many = draftNode(f, options, "draft");
    expect(many.pools[0].machines.length).toBe(64);
    expect(totalsOf(many).cpus).toBeNull();
    const t = { clusters: [many], removed: 0, members: null };
    expect(layoutOf(t, null).height).toBeLessThan(400);
  });

  test("totals", () => {
    const f = pooled();
    f.pools[0].replicas = "3";
    expect(totalsOf(draftNode(f, options, "draft"))).toEqual({
      machines: 4,
      fresh: 4,
      cpus: 8,
      memoryMb: 16384,
      diskGb: 160,
    });
  });

  test("a change to a cluster: what stays, what is new, what goes", () => {
    const models = clusterModels([
      plan("ci", [{ pool: "general", ordinal: 0 }, {
        pool: "general",
        ordinal: 1,
      }]),
      apply("ci", "finalize", "verified", "2026-12-19T00:00:00.000Z", {
        workers: [0, 1].map((n) => ({
          name: `general-${n}`,
          pool: "general",
          status: "verified",
        })),
      }),
    ], [revision("ci", 1, "distributed", [{ name: "general", replicas: 2 }])]);
    const now = topologyOf(models, null).clusters[0];
    const f = formOf(models.get("ci"))!;
    const of = (g: WizardForm) =>
      draftNode(g, options, "draft", now).pools
        .flatMap((p) => p.machines).map((m) => `${m.name} ${m.state}`);
    const as = (replicas: string) => ({
      ...f,
      pools: [{ ...f.pools[0], replicas }],
    });
    expect(of(f)).toEqual(["general-0 up", "general-1 up"]);
    expect(of(as("3")).at(-1)).toBe("general-2 planned");
    expect(of(as("1"))).toEqual(["general-0 up", "general-1 extra"]);
    expect(totalsOf(draftNode(as("3"), options, "draft", now)).fresh).toBe(1);
    expect(nameTaken(models, " ci ")).toBe("exists");
    expect(nameTaken(models, "new")).toBe("free");
  });

  test("a destroyed cluster's name is free once its destroy has finished", () => {
    const gone = (status: string, more: DataRecord[] = []) =>
      clusterModels([
        plan("old"),
        apply("old", "finalize", "verified", "2026-12-18T00:00:00.000Z"),
      ], [
        revision("old", 1, "standalone"),
        revision("old", 2, null, [], "absent"),
        runRecord("old", "d1", status, "2026-12-20T00:00:00.000Z", 1, {
          kind: "destroy",
          revision: 2,
        }),
        ...more,
      ]);
    expect(nameTaken(gone("blocked"), "old")).toBe("destroying");
    expect(nameTaken(gone("verified"), "old")).toBe("free");
    // Used again: nothing read of the old one counts.
    const next = [revision("old", 3, "standalone"), authoritative("old", 3)];
    const again = gone("verified", next).get("old")!;
    expect([again.plan, again.apply]).toEqual([null, null]);
    expect(gone("blocked", next).get("old")!.apply).not.toBeNull();
    // Destroyed again, not finished: the first destroy does not free it.
    const second = [
      ...next,
      revision("old", 4, null, [], "absent"),
      authoritative("old", 4, "absent", 2),
    ];
    const newer = clusterModels(
      [plan("old", [], "2026-12-21T00:00:00.000Z")],
      [
        ...second,
        runRecord("old", "d1", "verified", "2026-12-20T00:00:00.000Z", 1, {
          kind: "destroy",
          revision: 2,
        }),
      ],
    );
    expect(isDestroyed(newer.get("old")!)).toBe(false);
  });

  test("one that was only planned is still a new cluster", () => {
    const models = clusterModels([plan("ci")], [
      revision("ci", 1, "standalone"),
    ]);
    expect(nameTaken(models, "ci")).toBe("free");
  });
});
