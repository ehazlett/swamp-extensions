// Unit tests of the lifecycle operations' records: a run at its start and at
// its end, for every way the cluster may say it ended, the reviewed plans, a
// destroy that is refused, and what a refresh observes. The cluster's records
// are made here; revisions_acceptance_test.ts runs the real ones.
import assert from "node:assert/strict";
import { bench, type Store } from "./revisions_fixture.ts";
import { type Begin, begin, recordReview, recordRun } from "./lifecycle.ts";
import {
  observe,
  propose,
  recordDestroy,
  recordDestroyPlan,
  retire,
  stage,
} from "./revisions.ts";
import { io } from "./template.ts";
import { runRecord } from "./revision.ts";

const CLUSTER = "ci";
const fp = "a".repeat(64);
const spec = {
  environment: "development",
  name: "ci",
  topology: "standalone",
  provider: "lab-vms",
  serve: { sizeClass: "small" },
};
const ask = (kind: Begin["kind"], run: string, more: Partial<Begin> = {}) => ({
  cluster: CLUSTER,
  run,
  kind,
  fingerprint: "",
  back: false,
  backup: "",
  newMachine: false,
  kinds: [],
  admins: [],
  collectives: [],
  ...more,
});
async function present() {
  const store = bench();
  const ctx = store.context();
  await propose({ cluster: CLUSTER, spec }, ctx);
  return { store, ctx };
}
const run = (store: Store, id: string) =>
  runRecord.parse(store.latest("aster-revisions", "run-ci-" + id));
const end = (
  ctx: ReturnType<Store["context"]>,
  kind: Parameters<typeof recordRun>[0]["kind"],
  id: string,
  refusal: string | null = null,
) => recordRun({ cluster: CLUSTER, run: id, kind, refusal }, ctx);

Deno.test("begin: only a present cluster, with what was asked", async () => {
  const empty = bench();
  await assert.rejects(
    () => begin(ask("backup", "r"), empty.context()),
    /no revision: propose one first/,
  );
  const { store, ctx } = await present();
  await begin(
    ask("restore", "r1", { backup: "b-1", newMachine: true, back: true }),
    ctx,
  );
  const r = run(store, "r1");
  assert.equal(r.status, "running");
  assert.equal(r.kind, "restore");
  assert.equal(r.revision, 1);
  // Only what a restore takes.
  assert.deepEqual(r.request, { backup: "b-1", newMachine: true });
  await begin(
    ask("rotate", "r2", { kinds: ["ssh-keys"], fingerprint: fp }),
    ctx,
  );
  assert.deepEqual(run(store, "r2").request, { kinds: ["ssh-keys"] });
  assert.equal(run(store, "r2").fingerprint, fp);
  await begin(ask("backup", "r3"), ctx);
  assert.equal(run(store, "r3").request, null);
  // Not on one that is to be gone.
  store.put("aster-revisions", "destroyPlan", "destroy-plan-ci", {
    cluster: CLUSTER,
    runId: null,
    status: "planned",
    fingerprint: fp,
    plan: {},
    plannedAt: "x",
  });
  await retire({ cluster: CLUSTER, fingerprint: fp, run: "d" }, ctx);
  await assert.rejects(
    () => begin(ask("backup", "r4"), ctx),
    /says it is absent: a backup runs only on a present cluster/,
  );
});

Deno.test("recordRun: how a public address opens and closes", async () => {
  const { store, ctx } = await present();
  const people = { admins: ["alice"], collectives: ["example-team"] };
  const cases: [
    "public" | "private",
    string,
    string,
    string,
    string | RegExp,
  ][] = [
    ["public", "open", "", "verified", ""],
    ["public", "closed", "nobody approved", "failed", "nobody approved"],
    ["public", "kept", "no answer", "failed", "no answer"],
    ["public", "stopped", "ssh", "blocked", "ssh"],
    ["public", "waiting", "", "blocked", "it stopped part way"],
    ["private", "closed", "", "verified", ""],
    ["private", "stopped", "provider", "blocked", "provider"],
  ];
  for (const [i, [kind, status, reason, ends, says]] of cases.entries()) {
    const id = "p" + i;
    await begin(ask(kind, id, people), ctx);
    // Another run's record says nothing about this one.
    store.put(CLUSTER, "public", "public", {
      run: "other",
      status: "open",
      phase: "finish",
      reason: "",
      simulated: true,
      at: "2026-12-24T00:00:00.000Z",
    });
    await end(ctx, kind, id);
    assert.match(run(store, id).reason, new RegExp("no " + kind));
    store.put(CLUSTER, "public", "public", {
      run: id,
      status,
      phase: "finish",
      reason,
      simulated: true,
      at: "2026-12-24T00:00:01.000Z",
    });
    await end(ctx, kind, id);
    const r = run(store, id);
    assert.equal(r.status, ends, status);
    assert.equal(r.reason, says);
    assert.equal(r.outcome, status);
    assert.deepEqual(r.request, kind === "public" ? people : null);
  }
  // A refusal is beside the address's own record, which stays.
  await begin(ask("public", "busy", people), ctx);
  store.put(CLUSTER, "public", "refused", {
    run: "busy",
    status: "refused",
    phase: "address",
    reason: "controller busy",
    simulated: true,
    at: "2026-12-24T00:00:02.000Z",
  });
  await end(ctx, "public", "busy");
  assert.equal(run(store, "busy").status, "refused");
  assert.equal(run(store, "busy").reason, "controller busy");
});

Deno.test("recordRun: every way an operation ends", async () => {
  const { store, ctx } = await present();
  const cases: [
    Begin["kind"],
    Partial<Begin>,
    string,
    Record<string, unknown> | null,
    string,
    string | null,
    RegExp,
  ][] = [
    [
      "restore",
      {},
      "restore",
      { status: "restored" },
      "verified",
      "restored",
      /^$/,
    ],
    [
      "restore",
      {},
      "restore",
      { status: "reverted", reason: "no smoke" },
      "failed",
      "reverted",
      /no smoke/,
    ],
    [
      "restore",
      {},
      "restore",
      { status: "unchanged", reason: "full" },
      "failed",
      "unchanged",
      /full/,
    ],
    [
      "restore",
      {},
      "restore",
      { status: "pending" },
      "pending",
      "pending",
      /^$/,
    ],
    [
      "restore",
      {},
      "restore",
      { status: "progress", phase: "state" },
      "failed",
      "progress",
      /the restore stopped after state/,
    ],
    [
      "upgrade",
      {},
      "upgrade",
      { status: "upgraded" },
      "verified",
      "upgraded",
      /^$/,
    ],
    // Gone back by itself is no upgrade; gone back as asked is what was asked.
    [
      "upgrade",
      {},
      "upgrade",
      { status: "rolled-back", reason: "not ready" },
      "failed",
      "rolled-back",
      /not ready/,
    ],
    [
      "upgrade",
      { back: true },
      "upgrade",
      { status: "rolled-back" },
      "verified",
      "rolled-back",
      /^$/,
    ],
    [
      "upgrade",
      { back: true },
      "upgrade",
      { status: "upgraded" },
      "failed",
      "upgraded",
      /^$/,
    ],
    [
      "upgrade",
      {},
      "upgrade",
      { status: "blocked", reason: "build-1" },
      "blocked",
      "blocked",
      /build-1/,
    ],
    [
      "upgrade",
      {},
      "upgrade",
      { status: "refused", reason: "stale plan" },
      "refused",
      "refused",
      /stale plan/,
    ],
    [
      "upgrade",
      {},
      "upgrade",
      null,
      "failed",
      null,
      /recorded no upgrade of this run/,
    ],
    [
      "rotate",
      {},
      "rotation",
      { status: "rotated" },
      "verified",
      "rotated",
      /^$/,
    ],
    [
      "rotate",
      {},
      "rotation",
      { status: "partly", reason: "a worker is offline" },
      "failed",
      "partly",
      /offline/,
    ],
    [
      "backup",
      {},
      "backup",
      { status: "stored", serve: "running" },
      "verified",
      "stored",
      /^$/,
    ],
    [
      "backup",
      {},
      "backup",
      { status: "stored", serve: "down" },
      "failed",
      "stored",
      /did not come back/,
    ],
    [
      "backup",
      {},
      "backup",
      { status: "refused", serve: "unknown", reason: "busy" },
      "refused",
      "refused",
      /busy/,
    ],
    [
      "backup",
      {},
      "backup",
      null,
      "failed",
      null,
      /recorded no backup of this run/,
    ],
  ];
  for (
    const [i, [kind, more, spec, made, status, outcome, why]] of cases.entries()
  ) {
    const id = "c" + i;
    const what = kind + " " + JSON.stringify(made);
    await begin(ask(kind, id, more), ctx);
    if (made) {
      store.put(CLUSTER, spec, spec + "-" + id, {
        phase: "finish",
        reason: "",
        simulated: true,
        ...made,
      });
    }
    await end(ctx, kind, id);
    const r = run(store, id);
    assert.equal(r.status, status, what);
    assert.equal(r.outcome, outcome, what);
    assert.match(r.reason, why, what);
    assert(r.finishedAt, what);
    assert.equal(r.simulated, made ? true : null, what);
  }
});

Deno.test("recordRun: a scale and a repair by their last phase, a refused revise by its reason", async () => {
  const { store, ctx } = await present();
  const phase = (id: string, op: string, status: string, reason = "") =>
    store.put(CLUSTER, "apply", op + "-" + id, {
      applyRunId: id,
      status,
      phase: op,
      reason,
      fingerprint: null,
      simulated: true,
    });
  await stage({
    cluster: CLUSTER,
    revision: 0,
    run: "s1",
    kind: "scale",
    fingerprint: fp,
  }, ctx);
  assert.equal(run(store, "s1").kind, "scale");
  // Stopped where the plan is accepted: nothing was changed.
  phase("s1", "scale", "blocked", "stale plan");
  await end(ctx, "scale", "s1");
  assert.equal(run(store, "s1").status, "refused");
  assert.equal(run(store, "s1").outcome, "blocked");
  assert.equal(run(store, "s1").reason, "stale plan");
  // The plan it was held to, not the phase's.
  assert.equal(run(store, "s1").fingerprint, fp);
  await stage({ cluster: CLUSTER, revision: 0, run: "s2", kind: "scale" }, ctx);
  await end(ctx, "scale", "s2", "controller busy");
  assert.equal(run(store, "s2").status, "refused");
  // Without a claim the phase before finalize says why.
  await stage({ cluster: CLUSTER, revision: 0, run: "s4", kind: "scale" }, ctx);
  phase("s4", "validate", "blocked", "rotation in progress");
  phase("s4", "finalize", "blocked", "claim unavailable");
  await end(ctx, "scale", "s4");
  assert.equal(run(store, "s4").status, "refused");
  assert.equal(run(store, "s4").reason, "rotation in progress");
  // Further on it is open: the same request goes on with it.
  await stage({ cluster: CLUSTER, revision: 0, run: "s3", kind: "scale" }, ctx);
  phase("s3", "change", "blocked", "worker build-1 connect: unit-failed");
  await end(ctx, "scale", "s3");
  assert.equal(run(store, "s3").status, "blocked");
  await begin(ask("repair", "p1", { fingerprint: fp }), ctx);
  phase("p1", "finalize", "verified");
  await end(ctx, "repair", "p1");
  assert.equal(run(store, "p1").status, "verified");
  // A run of another kind is not ended by this one.
  await assert.rejects(() => end(ctx, "backup", "p1"), /has no backup run p1/);
  await assert.rejects(
    () =>
      stage({ cluster: CLUSTER, revision: 0, run: "u", kind: "upgrade" }, ctx),
    /begins with begin/,
  );
});

Deno.test("recordReview: the plan of that fingerprint, never an older one", async () => {
  const { store, ctx } = await present();
  const review = async (
    kind: "scale" | "upgrade" | "rotate",
    fingerprint: string,
    refusal: string | null = null,
  ) => {
    await recordReview(
      { cluster: CLUSTER, kind, run: "r", fingerprint, refusal },
      ctx,
    );
    return store.latest("aster-revisions", `${kind}-plan-ci`)!;
  };
  store.put(CLUSTER, "scalePlan", "scale-plan", {
    status: "planned",
    fingerprint: fp,
  });
  const scale = await review("scale", fp);
  assert.equal(scale.status, "planned");
  assert.equal(scale.fingerprint, fp);
  assert.equal(scale.revision, 1);
  const none = await review("scale", "b".repeat(64));
  assert.equal(none.status, "failed");
  assert.equal(none.fingerprint, null);
  assert.match(
    String((await review("scale", "")).reason),
    /read the run's plan step/,
  );
  store.put(CLUSTER, "failure", "scalePlan-failure", {
    method: "scalePlan",
    run: "r",
    reason: "VM name collision",
    failedAt: "2026-12-28T00:00:00.000Z",
  });
  const said = await review("scale", "");
  assert.equal(said.status, "failed");
  assert.equal(said.reason, "VM name collision");
  assert.match(
    String((await review("rotate", "")).reason),
    /read the run's plan step/,
  );
  const no = await review("scale", "", "upgrade in progress");
  assert.equal(no.status, "refused");
  assert.equal(no.reason, "upgrade in progress");
  store.put(CLUSTER, "scalePlan", "scale-plan", {
    status: "nothing",
    fingerprint: fp,
  });
  assert.equal((await review("scale", fp)).status, "nothing");

  const builds = [
    "20261213.225510.0-sha.9320de7f",
    "20261223.042051.0-sha.880b5727",
  ];
  const upgrade = async (upgrade: unknown) => {
    store.put(CLUSTER, "plan", "proposal", { fingerprint: fp, upgrade });
    return await review("upgrade", fp);
  };
  assert.equal((await upgrade(null)).status, "nothing");
  assert.equal(
    (await upgrade({ from: builds[0], to: builds[1] })).status,
    "planned",
  );
  const down = await upgrade({ from: builds[1], to: builds[0] });
  assert.equal(down.status, "nothing");
  assert.match(String(down.reason), /older than the one it runs/);

  for (const rotates of [true, false]) {
    store.put(CLUSTER, "rotatePlan", "rotate-plan", {
      fingerprint: fp,
      rotates,
    });
    assert.equal(
      (await review("rotate", fp)).status,
      rotates ? "planned" : "nothing",
    );
  }
});

Deno.test("stage: an upgrade's build is the one given, else the template's for its own clusters", async () => {
  const { store, ctx } = await present();
  const kept = io.runner;
  const stable = "20261223.042051.0-sha.880b5727";
  let asked = 0;
  io.runner = (args) => {
    asked++;
    assert.deepEqual(args.slice(0, 3), [
      "behavior",
      "get",
      "aster-cluster-template",
    ]);
    return Promise.resolve({
      code: 0,
      stdout: new TextEncoder().encode(JSON.stringify({
        type: "@ehazlett/aster/cluster-template",
        globalArguments: { profiles: { stable } },
      })),
    });
  };
  const build = async (kind: "apply" | "upgrade", given = "") => {
    await stage(
      { cluster: CLUSTER, revision: 0, run: "", kind, build: given },
      { ...ctx, repoDir: "/repo" },
    );
    return store.latest("aster-revisions", "staged-ci")!.build;
  };
  try {
    // Not made by the template: its own operator says it.
    assert.equal(await build("upgrade"), "");
    assert.equal(asked, 0);
    store.put("aster-cluster-template", "cluster", "cluster-ci", {
      cluster: CLUSTER,
      stateDir: "/x/ci",
      member: CLUSTER,
      revision: 1,
      provider: "lab-vms",
      status: "created",
      tls: { vault: "aster", action: "created" },
      createdAt: "x",
    });
    assert.equal(await build("upgrade"), stable);
    assert.equal(await build("upgrade", "another"), "another");
    // A plan or an apply never moves the build.
    assert.equal(await build("apply", "another"), "");
    assert.equal(asked, 1);
    io.runner = () => Promise.resolve({ code: 1, stdout: new Uint8Array() });
    await assert.rejects(() => build("upgrade"), /names no stable build/);
  } finally {
    io.runner = kept;
  }
});

Deno.test("a refused destroy: before desired state changes, or put back after", async () => {
  const kept = io.runner;
  io.runner = () =>
    Promise.resolve({
      code: 0,
      stdout: new TextEncoder().encode(
        JSON.stringify({ type: "@ehazlett/swamp/cluster" }),
      ),
    });
  try {
    await refusedDestroy();
  } finally {
    io.runner = kept;
  }
});

async function refusedDestroy() {
  const { store, ctx } = await present();
  const planned = async (refusals: string[]) => {
    store.put(CLUSTER, "destroyPlan", "destroy-plan", {
      status: "planned",
      fingerprint: fp,
      refusals,
    });
    await recordDestroyPlan({ cluster: CLUSTER, run: "p" }, ctx);
  };
  const desired = () => store.latest("aster-revisions", "authoritative-ci")!;
  await planned(["an upgrade is open, finish it or go back"]);
  await assert.rejects(
    () => retire({ cluster: CLUSTER, fingerprint: fp, run: "d0" }, ctx),
    /cannot be carried out: an upgrade is open/,
  );
  assert.equal(desired().state, "present");
  assert.equal(store.latest("aster-revisions", "run-ci-d0"), undefined);

  const destroy = (id: string, status: string, reason = "") =>
    store.put(CLUSTER, "destroy", "destroy-" + id, {
      status,
      reason,
      phase: "destroy",
      simulated: true,
    });
  await planned([]);
  await retire({ cluster: CLUSTER, fingerprint: fp, run: "d1" }, ctx);
  assert.equal(desired().state, "absent");
  destroy("d1", "refused", "stale plan");
  await recordDestroy({ cluster: CLUSTER, run: "d1" }, ctx);
  assert.equal(run(store, "d1").status, "refused");
  assert.equal(desired().state, "present");
  assert.equal(desired().revision, 1);

  // One that is under way keeps its decision, and so does a later refusal.
  await retire({ cluster: CLUSTER, fingerprint: fp, run: "d2" }, ctx);
  destroy("d2", "pending");
  await recordDestroy({ cluster: CLUSTER, run: "d2" }, ctx);
  assert.equal(run(store, "d2").status, "pending");
  assert.equal(desired().state, "absent");
  await retire({ cluster: CLUSTER, fingerprint: fp, run: "d3" }, ctx);
  destroy("d3", "refused", "controller busy");
  await recordDestroy({ cluster: CLUSTER, run: "d3" }, ctx);
  assert.equal(desired().state, "absent");
  // The cluster comes back as a new revision after all of them.
  await propose({ cluster: CLUSTER, spec }, ctx);
  assert.equal(desired().revision, 4);
}

Deno.test("observe: this refresh's drift and backups, never older ones", async () => {
  const { store, ctx } = await present();
  const seen = () => store.latest("aster-revisions", "observation-ci")!;
  store.put(CLUSTER, "inspect", "cluster", { simulated: true });
  store.put(CLUSTER, "drift", "drift", { run: "r1", status: "clean" });
  store.put(CLUSTER, "backups", "backups", { backups: [] });
  await observe(
    { cluster: CLUSTER, run: "r1", inspected: true, listed: true },
    ctx,
  );
  assert.deepEqual(seen().drift, { run: "r1", status: "clean" });
  assert.deepEqual(seen().backups, { backups: [] });
  assert.equal(seen().runId, "r1");
  // The provider did not answer, nor was there a report: only the backups.
  await observe(
    { cluster: CLUSTER, run: "r2", inspected: false, listed: true },
    ctx,
  );
  assert.equal(seen().inspection, null);
  assert.equal(seen().drift, null);
  assert.deepEqual(seen().backups, { backups: [] });
  await assert.rejects(
    () =>
      observe(
        { cluster: CLUSTER, run: "r3", inspected: false, listed: false },
        ctx,
      ),
    /no inspect record/,
  );
});

Deno.test("a run record from before the lifecycle operations still reads", () => {
  const old = runRecord.parse({
    cluster: CLUSTER,
    revision: 1,
    digest: fp,
    runId: "old",
    environmentRunId: null,
    kind: "apply",
    status: "verified",
    phase: "finalize",
    reason: "",
    fingerprint: null,
    simulated: true,
    startedAt: "x",
    finishedAt: "y",
  });
  assert.equal(old.outcome, null);
  assert.equal(old.request, null);
});
