// `revise`: a desired spec from outside the cluster (Aster's revisions),
// staged on a state directory that exists, with the cluster's own settings,
// operator configuration and payloads. Every refusal of reconfigure holds.
import assert from "node:assert/strict";
import { builds, bytes, digest, release } from "../serve/state.ts";
import { current, initializeSimulation, revise } from "./setup.ts";
import { load, save } from "./state.ts";

const ref = { vault: "default", key: "x" };
const entry = {
  behavior: "lab-vms",
  baseUrl: "http://127.0.0.1:18080",
  project: "aster-test",
  network: "demo-lab",
  image: "debian-13",
  credentialRef: "vault:aster-test/api",
  limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
};
const small = { cpus: 2, memoryMb: 4096, diskGb: 40 };
const desired = (
  serve: Record<string, unknown> = { execution: "local", ...small },
  workerPools: unknown[] = [],
  provider = "lab-vms",
) => ({
  name: "sandbox",
  provider,
  swampProfile: "stable",
  clusters: [{ name: "dev", serve, workerPools }],
});

async function cluster(pooled: boolean) {
  const dir = await Deno.makeTempDir();
  const root = dir + "/controller";
  const workflow = bytes("workflow");
  const behavior = bytes("behavior");
  const placedWorkflow = bytes("placed");
  await initializeSimulation(root, {
    desired: {
      ...desired(),
      provider: "nox-01",
    },
    operator: {
      profiles: { stable: release.version },
      providers: { "nox-01": entry },
      sizeClasses: { small },
    },
    hub: "http://127.0.0.1:18081",
    hubName: "test-hub",
    member: "demo",
    sources: { club: ref, signin: ref, key: ref, cert: ref, ca: ref },
    serviceRevision: "3".repeat(64),
    workflowHash: await digest(workflow),
    behaviorHash: await digest(behavior),
    ...pooled
      ? {
        workers: { behavior: "workers" },
        placedWorkflowHash: await digest(placedWorkflow),
        listen: "127.0.0.2",
      }
      : {},
  }, { workflow, behavior, ...pooled ? { placedWorkflow } : {} });
  return { dir, root };
}

const pools = [
  { name: "build", replicas: 2, sizeClass: "small", ...small, labels: {} },
  {
    name: "deploy",
    replicas: 1,
    sizeClass: "small",
    cpus: 1,
    memoryMb: 2048,
    diskGb: 20,
    labels: { role: "deploy" },
  },
];

Deno.test("revise: stages a spec named by provider behavior, keeps the identity", async () => {
  const { dir, root } = await cluster(true);
  try {
    const before = await current(root, (await load(root)).scope);
    const staged = await revise(
      root,
      desired({ execution: "remote-only", ...small }, pools),
    );
    const after = await current(root, (await load(root)).scope);
    // The serve's identity, and so the journal's scope, are what they were.
    assert.equal(staged.digest, before.plan.digest);
    assert.equal(after.scope, before.scope);
    assert.equal(after.plan.provider, "nox-01");
    assert.equal(after.plan.serve.execution, "remote-only");
    assert.notEqual(staged.workersDigest, before.plan.workersDigest);
    // The operator's class where it has the same sizes, sizes otherwise.
    assert.deepEqual(
      after.plan.workerPools.map((p) => [p.name, p.sizeClass ?? null, p.cpus]),
      [["build", "small", 2], ["deploy", null, 1]],
    );
    // The same spec again changes nothing.
    const again = await revise(
      root,
      desired({ execution: "remote-only", ...small }, pools),
    );
    assert.deepEqual(again, staged);
    // The operator entry's own name works too.
    await revise(root, desired(undefined, [], "nox-01"));
    assert.equal(
      (await current(root, (await load(root)).scope)).plan.workerPools.length,
      0,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("revise: refuses what reconfigure refuses, and leaves the files", async () => {
  const { dir, root } = await cluster(false);
  try {
    const files = async () =>
      await Promise.all(
        ["desired.json", "operator.json", "config.json", "controller.json"]
          .map((f) => Deno.readTextFile(root + "/" + f)),
      );
    const kept = await files();
    const refusals: [unknown, RegExp][] = [
      [
        desired({ execution: "local", cpus: 4, memoryMb: 4096, diskGb: 40 }),
        /the serve's identity changed/,
      ],
      [
        desired(undefined, [], "racks"),
        /no operator entry for this provider behavior/,
      ],
      [
        desired({ execution: "remote-only", ...small }, pools),
        /worker pools need the workers setting/,
      ],
      [
        desired({ execution: "local", cpus: 9, memoryMb: 4096, diskGb: 40 }),
        /exceeds provider limit/,
      ],
      [{ ...desired(), swampProfile: "edge" }, /swampProfile must be stable/],
      [{ name: "sandbox" }, /clusters must contain exactly one cluster/],
    ];
    for (const [spec, pattern] of refusals) {
      await assert.rejects(() => revise(root, spec), pattern);
      assert.deepEqual(await files(), kept, String(pattern));
    }
    // Not while an apply holds the claim.
    const s = await load(root);
    s.owner = { run: crypto.randomUUID(), generation: crypto.randomUUID() };
    await save(root, s);
    await assert.rejects(() => revise(root, desired()), /controller busy/);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("revise: a journal from before cluster-scale learns what its workers were made with", async () => {
  const { dir, root } = await cluster(true);
  try {
    await revise(root, desired({ execution: "local", ...small }, pools));
    const s = await load(root);
    const machine = (pool: string, ordinal: number) => ({
      pool,
      ordinal,
      binding: null,
      providerId: null,
      operation: null,
      target: null,
    });
    const known = { cpus: 4, memoryMb: 8192, diskGb: 40 };
    s.workers = {
      "build-0": machine("build", 0),
      "build-1": { ...machine("build", 1), size: known },
      "old-0": machine("old", 0),
    };
    await save(root, s);
    // Larger workers and other labels: what they are is what the plan of
    // until now says.
    await revise(
      root,
      desired({ execution: "local", ...small }, [
        { ...pools[1], name: "build", replicas: 1 },
      ]),
    );
    const { workers } = await load(root);
    assert.deepEqual(workers!["build-0"].size, small);
    assert.deepEqual(workers!["build-0"].labels, { pool: "build" });
    assert.deepEqual(workers!["build-1"].size, known);
    // One that had left the plan before that: nobody knows.
    assert.equal(workers!["old-0"].size, undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("revise: another build is the operator's, and the identity stays", async () => {
  const { dir, root } = await cluster(false);
  try {
    const stable = async () =>
      JSON.parse(await Deno.readTextFile(root + "/operator.json")).profiles;
    const before = await current(root, (await load(root)).scope);
    const next = builds[1].version;
    const staged = await revise(root, desired(), next);
    const after = await current(root, (await load(root)).scope);
    assert.equal(staged.digest, before.plan.digest);
    assert.equal(after.scope, before.scope);
    assert.deepEqual(await stable(), { stable: next });
    // Without one the operator's stays what it is.
    await revise(root, desired());
    assert.deepEqual(await stable(), { stable: next });
    await assert.rejects(
      () => revise(root, desired(), "latest"),
      /must pin an exact Swamp build/,
    );
    await assert.rejects(
      () => revise(root, desired(), "20270102.030405.0-sha.0123abcd"),
      /unsupported pinned version/,
    );
    assert.deepEqual(await stable(), { stable: next });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
