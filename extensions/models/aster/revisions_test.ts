// Unit tests of the revisions behavior: the spec rules, the catalog check,
// revision numbering, the one authoritative revision, refresh leaving
// desired state alone, and plan and apply recorded by revision. The method
// context is an in-memory data store. revisions_acceptance_test.ts runs the
// real thing through swamp.
import assert from "node:assert/strict";
import { bench, LAB } from "./revisions_fixture.ts";
import {
  canonical,
  checkCatalog,
  desiredOf,
  parseSpec,
  resolve,
  SpecError,
} from "./revision.ts";
import {
  model,
  observe,
  propose,
  recordApply,
  recordPlan,
  stage,
} from "./revisions.ts";
import { spelled } from "../swamp/cluster/setup.ts";
import { planCluster } from "../swamp/cluster/validation.ts";

const standalone = {
  environment: "development",
  name: "ci",
  topology: "standalone",
  provider: "lab-vms",
  serve: { sizeClass: "small" },
};
const distributed = {
  environment: "development",
  name: "ci",
  topology: "distributed",
  provider: "lab-vms",
  serve: { cpus: 2, memoryMb: 4096, diskGb: 40 },
  workerPools: [
    { name: "general", replicas: 1, sizeClass: "small" },
    {
      name: "build",
      replicas: 2,
      sizeClass: "small",
      labels: { role: "build" },
    },
    {
      name: "deploy",
      replicas: 1,
      cpus: 2,
      memoryMb: 2048,
      diskGb: 20,
      labels: { role: "deploy" },
    },
  ],
};

async function refused(fn: () => Promise<unknown>, pattern: RegExp) {
  await assert.rejects(fn, (e: Error) => {
    assert.match(e.message, pattern);
    return true;
  });
}

Deno.test("spec: shape and topology rules", async () => {
  const bad: [unknown, RegExp][] = [
    [{ ...standalone, extra: 1 }, /spec/],
    [{ ...standalone, environment: "Dev" }, /spec\.environment .*lowercase/],
    [{ ...standalone, topology: "mesh" }, /spec\.topology/],
    [{ ...standalone, serve: {} }, /spec\.serve needs a sizeClass/],
    [
      { ...standalone, serve: { sizeClass: "small", cpus: 2 } },
      /spec\.serve takes a size class or sizes, not both/,
    ],
    [
      { ...standalone, serve: { cpus: 2, memoryMb: 4096 } },
      /spec\.serve needs/,
    ],
    [
      { ...standalone, workerPools: distributed.workerPools },
      /standalone cluster has no worker pools/,
    ],
    [{ ...standalone, execution: "local" }, /standalone .*no execution/],
    [
      { ...distributed, workerPools: [] },
      /distributed cluster needs a worker pool/,
    ],
    [
      {
        ...distributed,
        workerPools: [distributed.workerPools[0], distributed.workerPools[0]],
      },
      /names must be unique/,
    ],
    [
      {
        ...distributed,
        workerPools: [{ name: "big", replicas: 9, sizeClass: "small" }],
      },
      /spec\.workerPools\[0\]\.replicas/,
    ],
    [
      {
        ...distributed,
        workerPools: [
          { name: "a", replicas: 5, sizeClass: "small" },
          { name: "b", replicas: 4, sizeClass: "small" },
        ],
      },
      /at most 8 replicas in all/,
    ],
    [
      {
        ...distributed,
        workerPools: [{
          name: "a",
          replicas: 1,
          sizeClass: "small",
          labels: { pool: "x" },
        }],
      },
      /may not set pool/,
    ],
    [
      {
        ...distributed,
        workerPools: [{
          name: "a",
          replicas: 1,
          sizeClass: "small",
          labels: { "bad key": "x" },
        }],
      },
      /label keys to label values/,
    ],
    [
      {
        ...distributed,
        workerPools: [{
          name: "a",
          replicas: 1,
          sizeClass: "small",
          labels: Object.fromEntries(
            Array.from({ length: 16 }, (_, i) => ["k" + i, "v"]),
          ),
        }],
      },
      /more than 15 labels/,
    ],
    [
      {
        ...distributed,
        workerPools: [{
          name: "a".repeat(31),
          replicas: 1,
          sizeClass: "small",
        }],
      },
      /exceeds 30 characters/,
    ],
  ];
  for (const [spec, pattern] of bad) {
    const store = bench();
    await refused(
      () => propose({ cluster: "ci", spec }, store.context()),
      pattern,
    );
    assert.equal(store.of("aster-revisions").length, 0, String(pattern));
  }
});

Deno.test("spec: size classes resolve; an unknown one is refused", async () => {
  const s = parseSpec(distributed);
  const classes = new Map([["small", { cpus: 2, memoryMb: 4096, diskGb: 40 }]]);
  const r = resolve(s, classes);
  assert.deepEqual(r.serve, {
    cpus: 2,
    memoryMb: 4096,
    diskGb: 40,
    execution: "remote-only",
  });
  assert.equal(r.workerPools[1].sizeClass, "small");
  assert.equal(r.workerPools[2].sizeClass, undefined);
  assert.deepEqual(r.workerPools[1].labels, { role: "build" });
  assert.equal(
    resolve(parseSpec({ ...distributed, execution: "local" }), classes).serve
      .execution,
    "local",
  );
  assert.throws(
    () =>
      resolve(
        parseSpec({ ...standalone, serve: { sizeClass: "huge" } }),
        classes,
      ),
    /spec\.serve\.sizeClass is not an Aster size class/,
  );
  await refused(
    () =>
      propose(
        {
          cluster: "ci",
          spec: { ...standalone, serve: { sizeClass: "medium" } },
        },
        bench().context(),
      ),
    /not an Aster size class/,
  );
});

Deno.test("catalog: limits and size classes refuse what the provider cannot make", async () => {
  // Over a limit: the large class on lab-vms (4 CPUs at most).
  const store = bench();
  await refused(
    () =>
      propose({
        cluster: "ci",
        spec: { ...standalone, serve: { sizeClass: "large" } },
      }, store.context()),
    /^catalog: spec\.serve needs 8 CPUs, 16384 MB memory and 160 GB disk; provider lab-vms makes at most 4 CPUs/,
  );
  // A pool no size class of the hosts covers (3 GB disk over worker's 20? no:
  // 3 CPUs over every class).
  await refused(
    () =>
      propose({
        cluster: "ci",
        spec: {
          ...distributed,
          provider: "racks",
          serve: { cpus: 2, memoryMb: 4096, diskGb: 40 },
          workerPools: [{
            name: "a",
            replicas: 1,
            cpus: 1,
            memoryMb: 4096,
            diskGb: 41,
          }],
        },
      }, store.context()),
    /^catalog: spec\.workerPools\[0\] needs 1 CPUs, 4096 MB memory and 41 GB disk; provider racks makes at most/,
  );
  // Within the limits, but between classes: still covered by `box`.
  checkCatalog(
    resolve(
      parseSpec({
        ...distributed,
        provider: "racks",
        workerPools: [{
          name: "a",
          replicas: 1,
          cpus: 1,
          memoryMb: 3000,
          diskGb: 30,
        }],
      }),
      new Map(),
    ),
    "racks",
    {
      sizeClasses: [
        { name: "box", cpus: 2, memoryMb: 4096, diskGb: 40 },
      ],
      limits: { cpus: 2, memoryMb: 4096, diskGb: 40 },
    },
  );
  // Within limits, no class covers: refused.
  assert.throws(
    () =>
      checkCatalog(
        resolve(
          parseSpec({
            ...distributed,
            provider: "racks",
            serve: { cpus: 1, memoryMb: 1024, diskGb: 10 },
            workerPools: [{
              name: "a",
              replicas: 1,
              cpus: 2,
              memoryMb: 512,
              diskGb: 40,
            }],
          }),
          new Map(),
        ),
        "racks",
        {
          sizeClasses: [
            { name: "cpu", cpus: 2, memoryMb: 512, diskGb: 10 },
            { name: "disk", cpus: 1, memoryMb: 512, diskGb: 40 },
          ],
          limits: { cpus: 2, memoryMb: 4096, diskGb: 40 },
        },
      ),
    /no size class of provider racks covers it/,
  );
  // A provider with no catalog on record.
  await refused(
    () =>
      propose(
        { cluster: "ci", spec: { ...standalone, provider: "nowhere" } },
        store.context(),
      ),
    /catalog: provider nowhere has no capabilities record/,
  );
  assert.equal(store.of("aster-revisions").length, 0);
});

Deno.test("revisions: numbered per cluster, newest authoritative, equal spec is no revision", async () => {
  const store = bench();
  const ctx = store.context();
  await propose({ cluster: "ci", spec: standalone }, ctx);
  let auth = store.latest("aster-revisions", "authoritative-ci")!;
  assert.equal(auth.revision, 1);
  assert.equal(auth.state, "present");
  const r1 = store.latest("aster-revisions", "revision-ci-1")!;
  assert.equal(r1.previous, null);
  assert.deepEqual(r1.catalog, {
    provider: "lab-vms",
    limits: LAB,
    sizeClasses: [],
  });
  // The cluster's spelling: the behavior as provider, sizes resolved.
  assert.deepEqual(r1.desired, {
    name: "development",
    provider: "lab-vms",
    swampProfile: "stable",
    clusters: [{
      name: "ci",
      serve: { execution: "local", cpus: 2, memoryMb: 4096, diskGb: 40 },
      workerPools: [],
    }],
  });
  // The same spec, keys in another order: no new revision.
  await propose({
    cluster: "ci",
    spec: Object.fromEntries(Object.entries(standalone).reverse()),
  }, ctx);
  assert.equal(store.of("aster-revisions", "revision").length, 1);
  assert.equal(
    store.latest("aster-revisions", "authoritative-ci")!.revision,
    1,
  );
  // A change: revision 2, authoritative, pointing back at 1.
  await propose({ cluster: "ci", spec: distributed }, ctx);
  auth = store.latest("aster-revisions", "authoritative-ci")!;
  assert.equal(auth.revision, 2);
  assert.equal(store.latest("aster-revisions", "revision-ci-2")!.previous, 1);
  // Revision 1 is as it was written.
  assert.deepEqual(store.latest("aster-revisions", "revision-ci-1"), r1);
  assert.equal(
    store.of("aster-revisions").filter((r) => r.name === "revision-ci-1")
      .length,
    1,
  );
  // Another cluster counts from 1.
  await propose({
    cluster: "other",
    spec: { ...standalone, name: "other" },
  }, ctx);
  assert.equal(
    store.latest("aster-revisions", "authoritative-other")!.revision,
    1,
  );
  // Back to the first spec: a new revision (3), not a rewind.
  await propose({ cluster: "ci", spec: standalone }, ctx);
  assert.equal(
    store.latest("aster-revisions", "authoritative-ci")!.revision,
    3,
  );
});

Deno.test("revisions: environment, name and provider are fixed", async () => {
  const store = bench();
  const ctx = store.context();
  await propose({ cluster: "ci", spec: standalone }, ctx);
  for (
    const [field, value] of [
      ["environment", "production"],
      ["name", "other"],
      ["provider", "racks"],
    ]
  ) {
    await refused(
      () =>
        propose(
          { cluster: "ci", spec: { ...standalone, [field]: value } },
          ctx,
        ),
      new RegExp(`spec\\.${field} cannot change: revision 1 of cluster ci`),
    );
  }
  assert.equal(store.of("aster-revisions", "revision").length, 1);
});

Deno.test("revisions: a destroyed cluster's name takes another environment once its destroy finished", async () => {
  const store = bench();
  const ctx = store.context();
  await propose({ cluster: "ci", spec: standalone }, ctx);
  const first = store.latest("aster-revisions", "revision-ci-1")!;
  store.put("aster-revisions", "revision", "revision-ci-2", {
    ...first,
    revision: 2,
    state: "absent",
    spec: null,
    resolved: null,
    desired: null,
    catalog: null,
    previous: 1,
  });
  const elsewhere = { ...standalone, environment: "production" };
  const destroy = (status: string) =>
    store.put("aster-revisions", "run", "run-ci-d1", {
      cluster: "ci",
      revision: 2,
      digest: first.digest,
      runId: "0b6f1c1e-5a1b-4f7e-9d1a-2f0e7f6c9a11",
      kind: "destroy",
      status,
      phase: null,
      reason: "",
      fingerprint: null,
      simulated: true,
      startedAt: "2026-12-20T00:00:00.000Z",
      finishedAt: null,
    });
  destroy("blocked");
  await refused(
    () => propose({ cluster: "ci", spec: elsewhere }, ctx),
    /spec\.environment cannot change/,
  );
  destroy("verified");
  await propose({ cluster: "ci", spec: elsewhere }, ctx);
  assert.equal(
    store.latest("aster-revisions", "authoritative-ci")!.revision,
    3,
  );
});

Deno.test("revisions: a first revision of a cluster that planned keeps its identity", async () => {
  const store = bench();
  const ctx = store.context();
  const { vmName } = await planCluster(
    desiredOf(
      parseSpec({ ...standalone, serve: LAB }),
      resolve(parseSpec({ ...standalone, serve: LAB }), new Map()),
    ),
    {
      profiles: { stable: "20261213.225510.0-sha.9320de7f" },
      providers: {
        "lab-vms": {
          behavior: "lab-vms",
          baseUrl: "https://vms.example.test",
          project: "aster",
          network: "lab",
          image: "debian-13",
          credentialRef: "vault:aster/lab-api",
          limits: LAB,
        },
      },
    },
  );
  store.put("ci", "plan", "proposal", { vmName });
  for (const field of ["environment", "name"]) {
    await refused(
      () =>
        propose(
          { cluster: "ci", spec: { ...standalone, [field]: "other" } },
          ctx,
        ),
      /are not cluster ci's: its serve is machine development-ci-serve-/,
    );
  }
  assert.equal(store.of("aster-revisions").length, 0);
  await propose({ cluster: "ci", spec: standalone }, ctx);
  assert.equal(store.of("aster-revisions", "revision").length, 1);
});

Deno.test("desired: the cluster's revise reads it as the operator's own spec", async () => {
  const operator = {
    profiles: { stable: "20261213.225510.0-sha.9320de7f" },
    providers: {
      "nox-01": {
        behavior: "lab-vms",
        baseUrl: "https://nox.example.internal",
        project: "aster",
        network: "demo-lab",
        image: "debian-13",
        credentialRef: "vault:aster/nox-token",
        limits: LAB,
      },
    },
    sizeClasses: { small: { cpus: 2, memoryMb: 4096, diskGb: 40 } },
  };
  const small = { cpus: 2, memoryMb: 4096, diskGb: 40 };
  const s = parseSpec(distributed);
  const r = resolve(s, new Map([["small", small]]));
  const desired = desiredOf(s, r);
  const plan = await planCluster(spelled(desired, operator), operator);
  assert.equal(plan.provider, "nox-01");
  assert.equal(plan.serve.execution, "remote-only");
  // Schedules and the audit log: off is the spec and the plan there were.
  assert.deepEqual(
    parseSpec({ ...distributed, schedules: false, activity: false }),
    s,
  );
  assert(!("schedules" in plan.serve) && !("activity" in plan.serve));
  const both = parseSpec({ ...distributed, schedules: true, activity: true });
  const switched = await planCluster(
    spelled(
      desiredOf(both, resolve(both, new Map([["small", small]]))),
      operator,
    ),
    operator,
  );
  assert(switched.serve.schedules && switched.serve.activity);
  // The same serve, in another plan.
  assert.equal(switched.digest, plan.digest);
  assert.notEqual(switched.workersDigest, plan.workersDigest);
  // The class is kept where the operator has it with the same sizes.
  assert.deepEqual(
    plan.workerPools.map((p) => [p.name, p.sizeClass ?? null, p.memoryMb]),
    [["general", "small", 4096], ["build", "small", 4096], [
      "deploy",
      null,
      2048,
    ]],
  );
  // The same plan as the operator's own spec of it.
  const own = {
    name: "development",
    provider: "nox-01",
    swampProfile: "stable",
    clusters: [{
      name: "ci",
      serve: { execution: "remote-only", cpus: 2, memoryMb: 4096, diskGb: 40 },
      workerPools: [
        { name: "general", replicas: 1, sizeClass: "small", labels: {} },
        {
          name: "build",
          replicas: 2,
          sizeClass: "small",
          labels: { role: "build" },
        },
        {
          name: "deploy",
          replicas: 1,
          cpus: 2,
          memoryMb: 2048,
          diskGb: 20,
          labels: { role: "deploy" },
        },
      ],
    }],
  };
  const theirs = await planCluster(own, operator);
  assert.equal(plan.digest, theirs.digest);
  assert.equal(plan.workersDigest, theirs.workersDigest);
  // A class the operator sizes differently: the sizes win.
  const other = {
    ...operator,
    sizeClasses: { small: { cpus: 1, memoryMb: 4096, diskGb: 40 } },
  };
  const differs = await planCluster(spelled(desired, other), other);
  assert.equal(differs.workerPools[0].sizeClass, undefined);
  assert.equal(differs.workerPools[0].cpus, 2);
  // No entry for the behavior, or two.
  assert.throws(
    () => spelled({ ...desired, provider: "racks" }, operator),
    /no operator entry for this provider behavior/,
  );
  assert.throws(
    () =>
      spelled(desired, {
        ...operator,
        providers: {
          a: operator.providers["nox-01"],
          b: operator.providers["nox-01"],
        },
      }),
    /more than one operator entry/,
  );
});

/** A cluster's records, as its methods write them. */
const CLUSTER = "ci";
function proposal(
  fingerprint: string,
  serve = { execution: "local", cpus: 2, memoryMb: 4096, diskGb: 40 },
  workers: string[] = [],
) {
  return {
    simulated: true,
    synthetic: true,
    provider: "nox-01",
    vmName: "vm-1",
    serve,
    action: "create",
    workers: workers.map((name) => ({
      name,
      pool: name.split("-")[0],
      ordinal: Number(name.split("-")[1]),
      vmName: "vm-" + name,
      action: "create",
    })),
    fingerprint,
  };
}

Deno.test("stage: only the authoritative, present revision", async () => {
  const store = bench();
  const ctx = store.context();
  await refused(
    () => stage({ cluster: CLUSTER, revision: 0, run: "" }, ctx),
    /cluster ci has no revision: propose one first/,
  );
  await propose({ cluster: CLUSTER, spec: standalone }, ctx);
  await propose({ cluster: CLUSTER, spec: distributed }, ctx);
  await refused(
    () => stage({ cluster: CLUSTER, revision: 1, run: "" }, ctx),
    /revision 1 of cluster ci is not authoritative \(2 is\)/,
  );
  await stage({ cluster: CLUSTER, revision: 2, run: "" }, ctx);
  const staged = store.latest("aster-revisions", "staged-ci")!;
  assert.equal(staged.revision, 2);
  assert.equal(staged.runId, null);
  assert.deepEqual(
    staged.desired,
    store.latest("aster-revisions", "revision-ci-2")!.desired,
  );
  // A plan stage writes no run record; an apply stage writes one, running.
  assert.equal(store.of("aster-revisions", "run").length, 0);
  await stage({ cluster: CLUSTER, revision: 0, run: "run-1" }, ctx);
  const run = store.latest("aster-revisions", "run-ci-run-1")!;
  assert.equal(run.status, "running");
  assert.equal(run.revision, 2);
  assert.equal(run.finishedAt, null);
  // An absent revision (the destroy's) is not planned or applied.
  store.put("aster-revisions", "revision", "revision-ci-3", {
    ...store.latest("aster-revisions", "revision-ci-2"),
    revision: 3,
    state: "absent",
    spec: null,
    resolved: null,
    desired: null,
    catalog: null,
    previous: 2,
  });
  store.put("aster-revisions", "authoritative", "authoritative-ci", {
    ...store.latest("aster-revisions", "authoritative-ci"),
    revision: 3,
    state: "absent",
  });
  await refused(
    () => stage({ cluster: CLUSTER, revision: 0, run: "" }, ctx),
    /revision 3 of cluster ci says it is absent/,
  );
});

Deno.test("recordPlan: by revision, held to the revision", async () => {
  const store = bench();
  const ctx = store.context();
  await propose({ cluster: CLUSTER, spec: standalone }, ctx);
  const fp = "a".repeat(64);
  store.put(CLUSTER, "plan", "proposal", proposal(fp));
  await recordPlan({
    cluster: CLUSTER,
    revision: 1,
    run: "r1",
    reviseStatus: "staged",
    reviseReason: "",
    fingerprint: fp,
  }, ctx);
  let p = store.latest("aster-revisions", "plan-ci-1")!;
  assert.equal(p.status, "planned");
  assert.equal(p.fingerprint, fp);
  assert.equal(p.runId, "r1");
  assert.equal((p.proposal as { vmName: string }).vmName, "vm-1");
  // Refused by the cluster's revise: the reason is kept.
  await recordPlan({
    cluster: CLUSTER,
    revision: 1,
    run: "r2",
    reviseStatus: "refused",
    reviseReason: "the serve's identity changed",
    fingerprint: "",
  }, ctx);
  p = store.latest("aster-revisions", "plan-ci-1")!;
  assert.equal(p.status, "refused");
  assert.equal(p.reason, "the serve's identity changed");
  assert.equal(p.proposal, null);
  // The plan step failed: no fingerprint.
  await recordPlan({
    cluster: CLUSTER,
    revision: 1,
    run: "r3",
    reviseStatus: "staged",
    reviseReason: "",
    fingerprint: "",
  }, ctx);
  p = store.latest("aster-revisions", "plan-ci-1")!;
  assert.equal(p.status, "failed");
  assert.match(String(p.reason), /read the run's plan step/);
  // The cluster said why: that run's reason, and never another run's.
  const failure = (run: string, reason: string, method = "plan") =>
    store.put(CLUSTER, "failure", method + "-failure", {
      method,
      run,
      reason,
      failedAt: "2026-12-28T00:00:00.000Z",
    });
  failure("r3a", "machine below the requested size: build-0");
  failure("r3b", "controller busy");
  failure("r3a", "no scale to plan", "scalePlan");
  const why = async (run: string) => {
    await recordPlan({
      cluster: CLUSTER,
      revision: 1,
      run,
      reviseStatus: "staged",
      reviseReason: "",
      fingerprint: "",
    }, ctx);
    const own = store.latest("aster-revisions", "plan-ci-1")!;
    assert.equal(own.status, "failed");
    return String(own.reason);
  };
  assert.equal(await why("r3a"), "machine below the requested size: build-0");
  assert.match(await why("r3c"), /read the run's plan step/);
  // A plan that is not this revision's (another size).
  const other = "b".repeat(64);
  store.put(
    CLUSTER,
    "plan",
    "proposal",
    proposal(other, {
      execution: "local",
      cpus: 1,
      memoryMb: 4096,
      diskGb: 40,
    }),
  );
  await recordPlan({
    cluster: CLUSTER,
    revision: 1,
    run: "r4",
    reviseStatus: "staged",
    reviseReason: "",
    fingerprint: other,
  }, ctx);
  p = store.latest("aster-revisions", "plan-ci-1")!;
  assert.equal(p.status, "failed");
  assert.match(String(p.reason), /not this revision's/);
  // A version of one record for every plan of revision 1.
  assert.equal(store.of("aster-revisions", "plan").length, 6);
  // The distributed revision: its workers by name.
  await propose({ cluster: CLUSTER, spec: distributed }, ctx);
  const dfp = "c".repeat(64);
  store.put(
    CLUSTER,
    "plan",
    "proposal",
    proposal(
      dfp,
      { execution: "remote-only", cpus: 2, memoryMb: 4096, diskGb: 40 },
      ["general-0", "build-0", "build-1", "deploy-0"],
    ),
  );
  await recordPlan({
    cluster: CLUSTER,
    revision: 2,
    run: "r5",
    reviseStatus: "staged",
    reviseReason: "",
    fingerprint: dfp,
  }, ctx);
  assert.equal(store.latest("aster-revisions", "plan-ci-2")!.status, "planned");
  assert.equal(store.latest("aster-revisions", "plan-ci-1")!.status, "failed");
});

Deno.test("recordApply: the run's outcome by revision", async () => {
  const store = bench();
  const ctx = store.context();
  await propose({ cluster: CLUSTER, spec: standalone }, ctx);
  await stage({ cluster: CLUSTER, revision: 0, run: "run-a" }, ctx);
  const started = store.latest("aster-revisions", "run-ci-run-a")!.startedAt;
  const phase = (op: string, run: string, status: string, reason = "") => ({
    applyRunId: run,
    status,
    phase: op,
    reason,
    fingerprint: "d".repeat(64),
    simulated: true,
  });
  store.put(
    CLUSTER,
    "apply",
    "validate-run-a",
    phase("validate", "run-a", "progress"),
  );
  store.put(
    CLUSTER,
    "apply",
    "smoke-run-a",
    phase("smoke", "run-a", "progress"),
  );
  store.put(
    CLUSTER,
    "apply",
    "finalize-run-a",
    phase("finalize", "run-a", "verified", "verified"),
  );
  // Another run's records are not this one's.
  store.put(
    CLUSTER,
    "apply",
    "finalize-run-b",
    phase("finalize", "run-b", "blocked", "x"),
  );
  await recordApply({
    cluster: CLUSTER,
    revision: 1,
    run: "run-a",
    reviseStatus: "staged",
    reviseReason: "",
  }, ctx);
  const run = store.latest("aster-revisions", "run-ci-run-a")!;
  assert.equal(run.status, "verified");
  assert.equal(run.phase, "finalize");
  assert.equal(run.startedAt, started);
  assert.equal(run.fingerprint, "d".repeat(64));
  assert.equal(run.simulated, true);
  assert.notEqual(run.finishedAt, null);
  // A blocked apply keeps the cluster's reason.
  await stage({ cluster: CLUSTER, revision: 0, run: "run-c" }, ctx);
  store.put(
    CLUSTER,
    "apply",
    "ensure-run-c",
    phase("ensure", "run-c", "blocked", "machine failed"),
  );
  await recordApply({
    cluster: CLUSTER,
    revision: 1,
    run: "run-c",
    reviseStatus: "staged",
    reviseReason: "",
  }, ctx);
  assert.equal(
    store.latest("aster-revisions", "run-ci-run-c")!.status,
    "blocked",
  );
  assert.equal(
    store.latest("aster-revisions", "run-ci-run-c")!.reason,
    "machine failed",
  );
  // Refused by revise: nothing ran.
  await recordApply({
    cluster: CLUSTER,
    revision: 1,
    run: "run-d",
    reviseStatus: "refused",
    reviseReason: "controller busy",
  }, ctx);
  const d = store.latest("aster-revisions", "run-ci-run-d")!;
  assert.equal(d.status, "refused");
  assert.equal(d.reason, "controller busy");
  // No phase recorded at all.
  await recordApply({
    cluster: CLUSTER,
    revision: 1,
    run: "run-e",
    reviseStatus: "staged",
    reviseReason: "",
  }, ctx);
  assert.equal(
    store.latest("aster-revisions", "run-ci-run-e")!.status,
    "failed",
  );
});

Deno.test("refresh: an observation, and desired state as it was", async () => {
  const store = bench();
  const ctx = store.context();
  await refused(
    () => observe({ cluster: CLUSTER }, ctx),
    /cluster ci has no inspect record/,
  );
  await propose({ cluster: CLUSTER, spec: distributed }, ctx);
  await stage({ cluster: CLUSTER, revision: 0, run: "" }, ctx);
  const desired = () =>
    canonical(
      store.of("aster-revisions").filter((r) =>
        ["revision", "authoritative", "staged", "plan", "run"].includes(r.spec)
      ),
    );
  const before = desired();
  const inspection = {
    simulated: true,
    vmName: "vm-1",
    execution: "local",
    memberId: null,
    listen: null,
    serve: { state: "absent", providerId: null, bound: false },
    workers: [],
    extra: [],
  };
  store.put(CLUSTER, "inspect", "cluster", inspection);
  await observe({ cluster: CLUSTER }, ctx);
  store.put(CLUSTER, "inspect", "cluster", {
    ...inspection,
    serve: { state: "running", providerId: "p", bound: true },
  });
  await observe({ cluster: CLUSTER }, ctx);
  assert.equal(desired(), before);
  const o = store.latest("aster-revisions", "observation-ci")!;
  assert.equal(o.revision, 1);
  assert.equal((o.inspection as typeof inspection).serve.state, "running");
  // Only observation records were written by refresh.
  assert.deepEqual(
    [...new Set(store.of("aster-revisions").slice(-2).map((r) => r.spec))],
    ["observation"],
  );
});

Deno.test("propose: an environment and name are one cluster's", async () => {
  const store = bench();
  const ctx = store.context();
  await propose({ cluster: "ci", spec: standalone }, ctx);
  const before = store.rows.length;
  await refused(
    () => propose({ cluster: "other", spec: standalone }, ctx),
    /are cluster ci's: two clusters of one name would claim the same machines/,
  );
  assert.equal(store.rows.length, before);
  // The cluster itself, another name and another environment are fine.
  await propose({ cluster: "ci", spec: standalone }, ctx);
  await propose({ cluster: "b", spec: { ...standalone, name: "b" } }, ctx);
  await propose({
    cluster: "c",
    spec: { ...standalone, environment: "staging" },
  }, ctx);
  // A cluster that is absent holds no name.
  store.put("aster-revisions", "authoritative", "authoritative-ci", {
    ...store.latest("aster-revisions", "authoritative-ci"),
    state: "absent",
  });
  await propose({ cluster: "other", spec: standalone }, ctx);
});

Deno.test("model: methods, records and the shapes refusal messages take", () => {
  assert.deepEqual(Object.keys(model.methods).toSorted(), [
    "begin",
    "certify",
    "findTarget",
    "observe",
    "propose",
    "proposeEnvironment",
    "purge",
    "recordApply",
    "recordDestroy",
    "recordDestroyPlan",
    "recordPlan",
    "recordReview",
    "recordRun",
    "retire",
    "selectEnvironment",
    "settleEnvironment",
    "stage",
    "summary",
  ]);
  assert.deepEqual(Object.keys(model.resources).toSorted(), [
    "authoritative",
    "certify",
    "destroyPlan",
    "environmentPlan",
    "environmentProposal",
    "environmentRun",
    "observation",
    "plan",
    "purged",
    "review",
    "revision",
    "run",
    "staged",
    "summary",
    "target",
  ]);
  // A refusal is a SpecError: one line, the field it is about.
  assert.throws(() => parseSpec({}), SpecError);
  try {
    parseSpec({ ...standalone, serve: { sizeClass: "small", cpus: 1 } });
  } catch (e) {
    assert.doesNotMatch((e as Error).message, /\n/);
  }
});
