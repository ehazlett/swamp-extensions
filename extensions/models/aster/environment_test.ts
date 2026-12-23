// Unit tests of environments: proposing every spec or none, the derived
// membership, a reviewed plan holding each cluster on its own, and what
// settle says of each cluster and machine. The clusters' runs are records
// written here; revisions_acceptance_test.ts runs the workflows.
import assert from "node:assert/strict";
import { parse } from "jsr:@std/yaml@1.0.10";
import { machineName } from "../provider/contract/contract.ts";
import {
  type EnvironmentPlan,
  type EnvironmentRun,
  proposedClusters,
  proposeEnvironment,
  selectEnvironment,
  settleEnvironment,
} from "./environment.ts";
import { propose, recordApply, recordPlan, stage } from "./revisions.ts";
import { bench, type Store } from "./revisions_fixture.ts";

const ASTER = "aster-revisions";
const ENV = "demo";
const spec = (name: string, extra = {}) => ({
  name,
  topology: "distributed",
  provider: "lab-vms",
  serve: { sizeClass: "small" },
  workerPools: [{ name: "build", replicas: 2, sizeClass: "small" }],
  ...extra,
});
const three = ["a", "b", "c"].map((cluster) => ({
  cluster,
  spec: spec(cluster),
}));

async function environment() {
  const store = bench();
  await proposeEnvironment(
    { environment: ENV, clusters: three },
    store.context(),
  );
  return store;
}
const select = (
  store: Store,
  kind: "plan" | "apply",
  run: string,
  extra: {
    fingerprint?: string;
    refused?: { cluster: string; reason: string }[];
  } = {},
) =>
  selectEnvironment(
    { environment: ENV, run, kind, fingerprint: "", refused: [], ...extra },
    store.context(),
  );
const settle = (store: Store, kind: "plan" | "apply", run: string) =>
  settleEnvironment({ environment: ENV, run, kind }, store.context());
const planOf = (store: Store, run: string) =>
  store.latest(ASTER, `environment-plan-${ENV}-${run}`) as EnvironmentPlan;
const runOf = (store: Store, run: string) =>
  store.latest(ASTER, `environment-run-${ENV}-${run}`) as EnvironmentRun;
const vm = (cluster: string, name: string) =>
  machineName({
    environment: ENV,
    cluster,
    role: name === "serve" ? "serve" : "worker",
    pool: name === "serve" ? "serve" : "build",
    ordinal: name === "serve" ? 0 : Number(name.at(-1)),
  });
const MACHINES = ["serve", "build-0", "build-1"];
const by = <T extends { cluster: string }>(rows: T[], cluster: string) =>
  rows.find((c) => c.cluster === cluster)!;
const results = (r: EnvironmentRun, cluster: string) =>
  by(r.clusters, cluster).machines.map((m) => m.result);

/** What a cluster's plan leaves: its own record, then Aster's. */
async function planned(
  store: Store,
  cluster: string,
  environmentRun: string,
  fingerprint: string,
  actions: string[] = ["create", "create", "create"],
) {
  const ctx = store.context();
  const revision = store.latest(ASTER, "authoritative-" + cluster)!
    .revision as number;
  await stage({ cluster, revision, run: "" }, ctx);
  store.put(cluster, "plan", "proposal", {
    fingerprint,
    vmName: await vm(cluster, "serve"),
    action: actions[0],
    serve: { execution: "remote-only", cpus: 2, memoryMb: 4096, diskGb: 40 },
    workers: await Promise.all(["build-0", "build-1"].map(async (name, i) => ({
      name,
      vmName: await vm(cluster, name),
      action: actions[i + 1],
    }))),
  });
  await recordPlan({
    cluster,
    revision,
    run: "plan-" + cluster,
    environmentRun,
    reviseStatus: "staged",
    reviseReason: "",
    fingerprint,
  }, ctx);
}

/**
 * What a cluster's apply leaves. `machines`: each machine's provider ID
 * afterwards (null: none) and, for a worker, its action.
 */
async function applied(
  store: Store,
  cluster: string,
  environmentRun: string,
  outcome: { status: string; phase: string; reason?: string },
  machines: { id: string | null; action?: string }[],
  journal: { providerId?: string; operationId?: string } = {},
) {
  const ctx = store.context();
  const run = `${environmentRun}-${cluster}`;
  await stage({ cluster, revision: 0, run, environmentRun }, ctx);
  const phase = (name: string, extra: Record<string, unknown>) =>
    store.put(cluster, "apply", name + "-" + run, {
      applyRunId: run,
      status: "progress",
      phase: name,
      reason: "",
      fingerprint: "f".repeat(64),
      simulated: true,
      providerId: journal.providerId ?? null,
      operationId: journal.operationId ?? null,
      workers: [],
      ...extra,
    });
  phase("validate", {});
  phase("ensure", {});
  for (const [i, name] of MACHINES.entries()) {
    const vmName = await vm(cluster, name);
    store.put("lab-vms", "machine", vmName, {
      state: machines[i].id ? "running" : "absent",
      ...machines[i].id ? { providerId: machines[i].id } : {},
    });
  }
  phase("finalize", {
    ...outcome,
    reason: outcome.reason ?? "",
    providerId: machines[0].id,
    // Stopped before it planned: the cluster lists no worker yet.
    workers: machines.slice(1).flatMap((m, i) =>
      m.action
        ? [{ name: "build-" + i, action: m.action, providerId: m.id }]
        : []
    ),
  });
  await recordApply({
    cluster,
    revision: store.latest(ASTER, "authoritative-" + cluster)!
      .revision as number,
    run,
    reviseStatus: "staged",
    reviseReason: "",
  }, ctx);
  return run;
}
const fresh = (c: string) => [
  { id: c + "-serve" },
  { id: c + "-0", action: "create" },
  { id: c + "-1", action: "create" },
];

Deno.test("proposeEnvironment: every spec is checked before any is written", async () => {
  const store = bench();
  await assert.rejects(
    () =>
      proposeEnvironment({
        environment: ENV,
        clusters: [
          three[0],
          { cluster: "b", spec: spec("b", { serve: { sizeClass: "large" } }) },
          { cluster: "c", spec: spec("a") },
          { cluster: "d", spec: spec("d", { environment: "other" }) },
          three[0],
        ],
      }, store.context()),
    (e: Error) => {
      // Every refusal, each naming its cluster, in one line.
      assert.match(e.message, /^nothing was proposed\. cluster b: catalog: /);
      assert.match(e.message, /; cluster c: spec\.name is cluster a's/);
      assert.match(e.message, /; cluster d: spec\.environment is not demo/);
      assert.match(e.message, /; cluster a: is named twice/);
      assert.doesNotMatch(e.message, /\n/);
      return true;
    },
  );
  assert.equal(store.of(ASTER).length, 0);

  await proposeEnvironment(
    { environment: ENV, clusters: three },
    store.context(),
  );
  const proposal = () =>
    store.latest(ASTER, "environment-proposal-demo") as {
      clusters: { cluster: string; revision: number; changed: boolean }[];
    };
  assert.deepEqual(
    proposal().clusters,
    ["a", "b", "c"].map((cluster) => ({ cluster, revision: 1, changed: true })),
  );
  // One changed spec: one new revision.
  await proposeEnvironment({
    environment: ENV,
    clusters: [three[0], {
      cluster: "b",
      spec: spec("b", { execution: "local" }),
    }],
  }, store.context());
  assert.deepEqual(proposal().clusters, [
    { cluster: "a", revision: 1, changed: false },
    { cluster: "b", revision: 2, changed: true },
  ]);
});

Deno.test("selectEnvironment: the present clusters that name it, each revision pinned", async () => {
  const store = await environment();
  await propose({
    cluster: "elsewhere",
    spec: { ...spec("e"), environment: "other" },
  }, store.context());
  store.put(ASTER, "authoritative", "authoritative-c", {
    ...store.latest(ASTER, "authoritative-c"),
    state: "absent",
  });
  await select(store, "apply", "r1");
  const r = runOf(store, "r1");
  assert.equal(r.status, "running");
  assert.equal(r.fingerprint, null);
  assert.deepEqual(
    r.clusters.map((c) => [c.cluster, c.revision, c.status]),
    [["a", 1, "waiting"], ["b", 1, "waiting"]],
  );
  assert.deepEqual(r.clusters[0].machines.map((m) => m.name), MACHINES);
  await assert.rejects(
    () =>
      selectEnvironment({
        environment: "nowhere",
        run: "r2",
        kind: "plan",
        fingerprint: "",
        refused: [],
      }, store.context()),
    /environment nowhere has no cluster: propose one first/,
  );
  // A cluster the template refused is left out, with the reason.
  await select(store, "plan", "p1", {
    refused: [{ cluster: "b", reason: "the template did not make it" }],
  });
  const b = by(planOf(store, "p1").clusters, "b");
  assert.equal(b.status, "refused");
  assert.equal(b.reason, "the template did not make it");
});

Deno.test("the environment plan: each cluster's own plan, under one fingerprint", async () => {
  const store = await environment();
  const run = async (id: string, prints: string[]) => {
    await select(store, "plan", id);
    for (const [i, c] of ["a", "b", "c"].entries()) {
      if (prints[i]) await planned(store, c, id, prints[i].repeat(64));
    }
    await settle(store, "plan", id);
    return planOf(store, id);
  };
  const p = await run("p1", ["1", "2", "3"]);
  assert.equal(p.status, "planned");
  assert.match(p.fingerprint!, /^[0-9a-f]{64}$/);
  assert.equal(by(p.clusters, "a").runId, "plan-a");
  assert.deepEqual(
    by(p.clusters, "a").machines.map((m) => [m.name, m.action]),
    MACHINES.map((m) => [m, "create"]),
  );
  // Nothing changed: the same fingerprint. Something did: another.
  assert.equal(
    (await run("p2", ["1", "2", "3"])).fingerprint,
    p.fingerprint,
  );
  assert.notEqual(
    (await run("p3", ["1", "2", "4"])).fingerprint,
    p.fingerprint,
  );
  // A plan that never ran is not an earlier one's.
  const partial = await run("p4", ["1", "", "3"]);
  assert.equal(partial.status, "partial");
  assert.equal(by(partial.clusters, "b").status, "not_started");
  assert.equal(by(partial.clusters, "b").fingerprint, null);
  const none = await run("p5", ["", "", ""]);
  assert.equal(none.status, "failed");
  assert.equal(none.fingerprint, null);
});

Deno.test("a reviewed fingerprint: a cluster that changed since is refused alone", async () => {
  const store = await environment();
  await select(store, "plan", "p1");
  for (const c of ["a", "b"]) await planned(store, c, "p1", "1".repeat(64));
  await settle(store, "plan", "p1");
  const fingerprint = planOf(store, "p1").fingerprint!;
  await propose({
    cluster: "b",
    spec: { ...spec("b", { execution: "local" }), environment: ENV },
  }, store.context());
  await propose(
    { cluster: "d", spec: { ...spec("d"), environment: ENV } },
    store.context(),
  );
  await select(store, "apply", "r1", { fingerprint });
  const r = runOf(store, "r1");
  assert.equal(r.fingerprint, fingerprint);
  assert.equal(by(r.clusters, "a").status, "waiting");
  assert.equal(by(r.clusters, "a").planFingerprint, "1".repeat(64));
  for (
    const [c, reason] of [
      ["b", /reviewed plan is of revision 1, and 2 is authoritative/],
      ["c", /did not plan it/],
      ["d", /not in the reviewed plan/],
    ] as const
  ) {
    assert.equal(by(r.clusters, c).status, "refused");
    assert.match(by(r.clusters, c).reason, reason);
  }
  // One that left the environment is said to have, not passed over.
  store.put(ASTER, "authoritative", "authoritative-a", {
    ...store.latest(ASTER, "authoritative-a"),
    state: "absent",
  });
  await select(store, "apply", "r2", { fingerprint });
  const gone = by(runOf(store, "r2").clusters, "a");
  assert.equal(gone.status, "refused");
  assert.match(gone.reason, /no longer present in the environment/);
  await settle(store, "apply", "r2");
  assert.equal(runOf(store, "r2").status, "failed");
  // A fingerprint of no plan, or of another environment's, starts nothing.
  await assert.rejects(
    () => select(store, "apply", "r3", { fingerprint: "0".repeat(64) }),
    /no plan of environment demo has that fingerprint/,
  );
  assert.equal(runOf(store, "r3"), undefined);
});

Deno.test("settle: each cluster from its own run, one failure beside two verified", async () => {
  const store = await environment();
  await select(store, "apply", "r1");
  await applied(
    store,
    "a",
    "r1",
    { status: "verified", phase: "finalize" },
    fresh("a"),
  );
  await applied(store, "b", "r1", {
    status: "blocked",
    phase: "worker",
    reason: "worker build-1: machine failed",
  }, [{ id: "b-serve" }, { id: "b-0", action: "create" }, {
    id: null,
    action: "create",
  }]);
  // c never started. Another environment run's record of it is not this one's.
  await stage({
    cluster: "c",
    revision: 0,
    run: "x",
    environmentRun: "r0",
  }, store.context());
  await settle(store, "apply", "r1");
  const r = runOf(store, "r1");
  assert.equal(r.status, "partial");
  assert(r.finishedAt);
  const [a, b, c] = r.clusters;
  assert.deepEqual([a.status, a.runId, a.phase], [
    "verified",
    "r1-a",
    "finalize",
  ]);
  assert.deepEqual(results(r, "a"), ["created", "created", "created"]);
  assert.deepEqual([b.status, b.phase, b.reason], [
    "blocked",
    "worker",
    "worker build-1: machine failed",
  ]);
  assert.deepEqual(results(r, "b"), ["created", "created", "missing"]);
  assert.deepEqual([c.status, c.runId], ["not_started", null]);
  assert.deepEqual(results(r, "c"), ["missing", "missing", "missing"]);

  // The retry is the same call: what was there is reused, by provider ID.
  await select(store, "apply", "r2");
  await applied(
    store,
    "a",
    "r2",
    { status: "verified", phase: "finalize" },
    [{ id: "a-serve" }, { id: "a-0", action: "reuse" }, {
      id: "a-1",
      action: "reuse",
    }],
    { providerId: "a-serve" },
  );
  await applied(
    store,
    "b",
    "r2",
    { status: "verified", phase: "finalize" },
    [{ id: "b-serve" }, { id: "b-0", action: "reuse" }, {
      id: "b-1",
      action: "create",
    }],
    { providerId: "b-serve" },
  );
  await applied(
    store,
    "c",
    "r2",
    { status: "verified", phase: "finalize" },
    fresh("c"),
  );
  await settle(store, "apply", "r2");
  const second = runOf(store, "r2");
  assert.equal(second.status, "verified");
  assert.deepEqual(results(second, "a"), ["reused", "reused", "reused"]);
  assert.deepEqual(results(second, "b"), ["reused", "reused", "created"]);
  assert.deepEqual(results(second, "c"), ["created", "created", "created"]);
  assert.deepEqual(
    by(second.clusters, "b").machines.map((m) => [
      m.providerIdBefore,
      m.providerId,
    ]),
    [["b-serve", "b-serve"], ["b-0", "b-0"], [null, "b-1"]],
  );
});

Deno.test("settle: a serve an earlier run started, a machine replaced, a run cut short", async () => {
  const store = await environment();
  await select(store, "apply", "r1");
  // The journal had the create's operation; no machine record had its ID.
  await applied(
    store,
    "a",
    "r1",
    { status: "verified", phase: "finalize" },
    [{ id: "a-serve" }, { id: "a-0", action: "resume" }, {
      id: "a-1",
      action: "create",
    }],
    { operationId: "op-1" },
  );
  // Another machine stands where the cluster's was.
  await applied(store, "b", "r1", {
    status: "blocked",
    phase: "propose",
    reason: "machine binding changed",
  }, [{ id: "b-serve" }, { id: null }, { id: null }]);
  store.put("lab-vms", "machine", await vm("b", "serve"), {
    state: "running",
    providerId: "stranger",
  });
  // A cluster's run that recorded its start and nothing after.
  await stage({
    cluster: "c",
    revision: 0,
    run: "r1-c",
    environmentRun: "r1",
  }, store.context());
  await settle(store, "apply", "r1");
  const r = runOf(store, "r1");
  assert.deepEqual(results(r, "a"), ["reused", "reused", "created"]);
  assert.equal(results(r, "b")[0], "missing");
  const c = by(r.clusters, "c");
  assert.equal(c.status, "failed");
  assert.equal(c.runId, "r1-c");
  assert.match(c.reason, /recorded no outcome/);
  // It ends after the environment settled, as a cancelled run's can: the
  // environment's record follows, and a run that has not settled is left.
  const machine = await vm("c", "build-0");
  await applied(store, "c", "r1", {
    status: "blocked",
    phase: "worker",
    reason: "worker build-0: provider: stopped",
  }, [{ id: "c-serve" }, { id: null, action: "create" }, { id: null }]);
  const late = runOf(store, "r1");
  assert.deepEqual(
    [by(late.clusters, "c").status, by(late.clusters, "c").reason],
    ["blocked", "worker build-0: provider: stopped"],
  );
  assert.deepEqual(late.clusters.slice(0, 2), r.clusters.slice(0, 2));
  assert.equal(late.status, r.status);
  // A create that was accepted and not seen to end is not a missing machine.
  store.put("lab-vms", "machine", machine, {
    state: "pending",
    operation: { id: "op-2", kind: "ensure" },
  });
  await settle(store, "apply", "r1");
  assert.deepEqual(results(runOf(store, "r1"), "c"), [
    "created",
    "pending",
    "missing",
  ]);
});

Deno.test("settle: a revision replaced before its apply started is refused", async () => {
  const store = await environment();
  await select(store, "apply", "r1");
  await propose({
    cluster: "a",
    spec: { ...spec("a", { execution: "local" }), environment: ENV },
  }, store.context());
  await settle(store, "apply", "r1");
  const r = runOf(store, "r1");
  assert.equal(by(r.clusters, "a").status, "refused");
  assert.match(
    by(r.clusters, "a").reason,
    /revision 1 was no longer authoritative/,
  );
  assert.equal(by(r.clusters, "b").status, "not_started");
  assert.equal(r.status, "failed");
  await assert.rejects(() => settle(store, "apply", "r9"), /has no run r9/);
});

Deno.test("example: three serves with two workers each, nine machines", async () => {
  const example = parse(
    await Deno.readTextFile(
      new URL("./examples/environment.yaml", import.meta.url),
    ),
  ) as { environment: string; clusters: unknown };
  const store = bench();
  await proposeEnvironment({
    environment: example.environment,
    clusters: proposedClusters.parse(example.clusters),
  }, store.context());
  await selectEnvironment({
    environment: example.environment,
    run: "r1",
    kind: "apply",
    fingerprint: "",
    refused: [],
  }, store.context());
  const r = store.latest(
    ASTER,
    `environment-run-${example.environment}-r1`,
  ) as EnvironmentRun;
  assert.equal(r.clusters.length, 3);
  const machines = r.clusters.flatMap((c) => c.machines);
  assert.equal(machines.length, 9);
  assert.equal(new Set(machines.map((m) => m.vmName)).size, 9);
  assert.equal(machines.filter((m) => m.name === "serve").length, 3);
});
