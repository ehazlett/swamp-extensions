// The controller scenarios, offline. They run in bubblewrap sandboxes, one
// for each provider, each a real behavior behind runModel: the fake Nox
// API for one, the harness sshd and an @swamp/ssh fleet for the other. See
// check_controller.ts, scenarios.ts, fixture.ts and rigs.ts.
// Set CLUSTER_SCENARIOS to a comma-separated list of scenario names (with or
// without the "<rig>: " prefix) to run only those. A fast run
// (SWAMP_TESTS=fast) runs the fast set below; see ../test_plan.ts.
import assert from "node:assert/strict";
import {
  allNames,
  caseName,
  hasOperation,
  kinds,
  type Line,
  runCases,
} from "./check_controller.ts";
import { transition } from "./controller.ts";
import { shipped } from "./fixture.ts";
import { noOperation } from "./rigs.ts";
import { scenarios } from "./scenarios.ts";
import { mine, select } from "../test_plan.ts";
import { initializeSimulation } from "./setup.ts";
import { verifyHistory } from "./smoke.ts";
import { model } from "../serve/measure.ts";
import {
  bytes,
  digest,
  measureBehavior,
  release,
  smokeWorkflow,
} from "../serve/state.ts";

/**
 * The fast run's: a cheap scenario that still logs in over SSH (the scan
 * at the end of each sandbox expects a login), on both providers.
 */
const fastSet = kinds.map((kind) =>
  caseName(
    kind,
    "a login user that cannot own the serve refuses before initialization",
  )
);
const names = mine(
  "controller",
  select(allNames, "CLUSTER_SCENARIOS", fastSet),
);
let started: ReturnType<typeof runCases> | undefined;
const sandboxed = () => started ??= runCases(names);

for (const kind of kinds) {
  for (const [scenario, { needs }] of Object.entries(scenarios)) {
    const name = caseName(kind, scenario);
    if (needs && !hasOperation[kind]) {
      // No form of this scenario exists for this provider. A claim that is
      // refused, or whose answer is lost, stands in its place: acceptance.ts
      // runs it ("lost create response").
      Deno.test({
        name: name + " [does not exist: " + noOperation + "]",
        ignore: true,
        fn() {},
      });
      continue;
    }
    Deno.test({
      name,
      ignore: !names.includes(name),
      async fn() {
        const run = await sandboxed();
        const line = run.lines.find((l): l is Line =>
          "name" in l && l.name === name
        );
        assert(line, "the scenario did not run:\n" + run.stderr.slice(-3000));
        assert(line.ok, line.error);
      },
    });
  }
}

Deno.test({
  name: "no secret is in swamp's data, logs or output after the scenarios",
  ignore: names.length === 0,
  async fn() {
    const run = await sandboxed();
    // The scan is the last thing each sandbox does, after every scenario.
    const scans = run.lines.filter((l) => "scan" in l);
    assert.equal(
      scans.length,
      run.sandboxes,
      "a secret scan did not finish:\n" + run.stderr.slice(-3000),
    );
    assert(scans.some((s) => s.logins > 0), "nothing logged in over SSH");
  },
});

Deno.test("every scenario runs against both providers, but the create operation ones", () => {
  // The 17 scenarios of the guest-agent suite, 16 here and the evidence one
  // below, the unknown provider behavior, the login user serve refuses and
  // the four worker pool scenarios, the eight destroy scenarios, the eight
  // scale scenarios and the eight drift scenarios.
  assert.equal(Object.keys(scenarios).length, 46);
  const missing = kinds.flatMap((kind) =>
    Object.keys(scenarios).filter((s) => !allNames.includes(caseName(kind, s)))
      .map((s) => caseName(kind, s))
  );
  // A provider over hosts that already exist starts no create operation:
  // there is no run that can fail, go missing or be cancelled, and no create
  // reply to lose. Everything else has one body for both.
  assert.deepEqual(missing, [
    "ssh: create failed stops the member and never creates twice",
    "ssh: create missing stops the member and never creates twice",
    "ssh: create cancelled stops the member and never creates twice",
    "ssh: create with a lost reply recovers the machine and never creates twice",
    "ssh: scale: a create and a delete still pending are gone on with",
    "ssh: destroy: a slow delete ends as pending and the next run ends it",
    "ssh: destroy: a worker whose create failed is left and named",
    // It sees no network, so nobody can change the paths behind it.
    "ssh: drift: network paths someone changed are set again",
  ]);
  assert.equal(allNames.length, 84);
});

Deno.test("no shipped file of the package names a provider package", async () => {
  // What the bundle is made of: the sources, the manifest and the workflow.
  const files = [
    ...shipped["swamp/cluster"],
    "manifest.yaml",
    "workflows/cluster-apply.yaml",
    "workflows/cluster-scale.yaml",
    "workflows/cluster-inspect.yaml",
    "workflows/cluster-repair.yaml",
    "workflows/cluster-destroy.yaml",
  ];
  assert(files.includes("controller.ts") && files.includes("setup.ts"));
  const named = /provider\/(nox|ssh)|@ehazlett\/provider|\bnox\b|\btart\b/i;
  for (const file of files) {
    const text = await Deno.readTextFile(new URL(file, import.meta.url));
    const hit = text.split("\n").find((line) => named.test(line));
    assert.equal(hit, undefined, file + " names a provider: " + hit);
    // The one provider import there may be is the shared contract.
    for (const [, path] of text.matchAll(/from "([^"]*provider\/[^"]*)"/g)) {
      assert.equal(path, "../../provider/contract/contract.ts", file);
    }
  }
  // The check does find a provider name where there is one.
  assert(
    named.test(await Deno.readTextFile(new URL("rigs.ts", import.meta.url))),
  );
});

Deno.test("no shipped file of the package can receive the Hub join token", async () => {
  // Serve asks the Hub for the token itself: the cluster names no Hub
  // transport, no token creation and no token field, and reads the Hub only
  // through serve's readHub.
  const banned =
    /hubTransport|\bhub:\s*hub\b|federation\.token\.create|joinToken|type Hub\b|node:http/;
  for (const file of shipped["swamp/cluster"]) {
    const text = await Deno.readTextFile(new URL(file, import.meta.url));
    const hit = text.split("\n").find((line) => banned.test(line));
    assert.equal(hit, undefined, file + " can reach the join token: " + hit);
  }
  const hub = await Deno.readTextFile(new URL("hub.ts", import.meta.url));
  assert(hub.includes("readHub("));
  // The check does find the transport where there is one.
  assert(
    banned.test(
      await Deno.readTextFile(
        new URL("../serve/federation.ts", import.meta.url),
      ),
    ),
  );
});

Deno.test("a provider that names an API origin must name a loopback one", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const root = dir + "/controller";
    const workflow = bytes("workflow");
    const behavior = bytes("behavior");
    const ref = { vault: "default", key: "x" };
    const entry = {
      baseUrl: "http://127.0.0.1:18080",
      project: "aster-test",
      network: "demo-lab",
      image: "debian-13",
      credentialRef: "vault:aster-test/api",
      limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
    };
    const input = async (baseUrl: string) => ({
      desired: {
        name: "sandbox",
        provider: "made",
        swampProfile: "stable",
        clusters: [{
          name: "dev",
          serve: { execution: "local", cpus: 2, memoryMb: 4096, diskGb: 40 },
        }],
      },
      operator: {
        profiles: { stable: release.version },
        providers: { made: { ...entry, baseUrl } },
      },
      hub: "http://127.0.0.1:18081",
      hubName: "test-hub",
      member: "demo",
      sources: { club: ref, signin: ref, key: ref, cert: ref, ca: ref },
      serviceRevision: "3".repeat(64),
      workflowHash: await digest(workflow),
      behaviorHash: await digest(behavior),
    });
    const payloads = { workflow, behavior };
    await assert.rejects(
      async () =>
        initializeSimulation(
          root,
          await input("https://example.invalid"),
          payloads,
        ),
      /loopback provider required/,
    );
    await assert.rejects(
      async () =>
        initializeSimulation(
          root,
          await input("http://127.0.0.1:18081"),
          payloads,
        ),
      /conflicting endpoints/,
    );
    await initializeSimulation(root, await input(entry.baseUrl), payloads);
    const path = root + "/operator.json";
    await Deno.writeTextFile(
      path,
      (await Deno.readTextFile(path)).replace(
        entry.baseUrl,
        "https://example.invalid",
      ),
    );
    // Refused before the provider is called: this context has no runModel.
    const o = await transition(root, "validate", {
      run: crypto.randomUUID(),
    }, { readModelData: () => Promise.reject(new Error("not reached")) });
    assert.equal(o.reason, "loopback provider required");
    assert.equal(o.status, "blocked");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a step placed on a worker is refused: provider calls need the orchestrator", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const root = dir + "/controller";
    const workflow = bytes("workflow");
    const behavior = bytes("behavior");
    const ref = { vault: "default", key: "x" };
    await initializeSimulation(root, {
      desired: {
        name: "sandbox",
        provider: "hosts",
        swampProfile: "stable",
        clusters: [{
          name: "dev",
          serve: { execution: "local", cpus: 1, memoryMb: 256, diskGb: 1 },
        }],
      },
      operator: {
        profiles: { stable: release.version },
        providers: {
          hosts: {
            hosts: "tag:small",
            sizeClass: "small",
            limits: { cpus: 1, memoryMb: 256, diskGb: 1 },
          },
        },
      },
      hub: "http://127.0.0.1:18081",
      hubName: "test-hub",
      member: "demo",
      sources: { club: ref, signin: ref, key: ref, cert: ref, ca: ref },
      serviceRevision: "3".repeat(64),
      workflowHash: await digest(workflow),
      behaviorHash: await digest(behavior),
    }, { workflow, behavior });
    const before = await Deno.readTextFile(root + "/controller.json");
    // A remote worker's context has no runModel.
    const context = { readModelData: () => Promise.resolve([]) };
    for (const op of ["validate", "claim"] as const) {
      const o = await transition(
        root,
        op,
        { run: crypto.randomUUID() },
        context,
      );
      assert.equal(o.status, "blocked");
      assert.match(o.reason, /provider calls need the orchestrator/);
    }
    assert.equal(await Deno.readTextFile(root + "/controller.json"), before);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("reject remote, replayed, partial, wrong or contradictory smoke evidence", async () => {
  const workflowId = crypto.randomUUID(),
    id = crypto.randomUUID(),
    challenge = "a".repeat(64);
  const outputs = { marker: challenge, digest: "b".repeat(64) };
  const artifact = {
    name: "measurement",
    attributes: outputs,
    tags: {
      type: "resource",
      workflowRunId: id,
      workflowId,
      workflow: smokeWorkflow,
      job: "main",
      step: "measure",
      modelName: measureBehavior,
      specName: "proof",
    },
  };
  const step = {
    name: "measure",
    status: "succeeded",
    outputs,
    dataArtifacts: [artifact, { tags: { type: "report" } }],
  };
  const history = {
    id,
    workflowId,
    workflowName: smokeWorkflow,
    inputs: { challenge },
    status: "succeeded",
  };
  const verify = (patch = {}, extra = {}) =>
    verifyHistory(
      {
        ...history,
        ...extra,
        jobs: [{
          name: "main",
          status: "succeeded",
          steps: [{ ...step, ...patch }],
        }],
      },
      workflowId,
      id,
      challenge,
    );
  assert.deepEqual(verify(), outputs);
  // Through a serve the history has no step outputs, only the resource.
  assert.deepEqual(verify({ outputs: undefined }), outputs);
  assert.throws(() => verify({ outputs: undefined, dataArtifacts: undefined }));
  assert.throws(() =>
    verify({
      outputs: undefined,
      dataArtifacts: [{
        ...artifact,
        attributes: { ...outputs, marker: "0".repeat(64) },
      }],
    })
  );
  for (
    const patch of [
      { worker: "remote" },
      { outputsPartial: true },
      { outputs: null },
      { status: "failed" },
      { outputs: { ...outputs, marker: "0".repeat(64) } },
      { dataArtifacts: [artifact, artifact] },
      { dataArtifacts: [{ ...artifact, attributesOmitted: true }] },
      {
        dataArtifacts: [{
          ...artifact,
          attributes: { ...outputs, digest: challenge },
        }],
      },
    ]
  ) assert.throws(() => verify(patch));
  for (
    const patch of [
      { id: crypto.randomUUID() },
      { workflowId: crypto.randomUUID() },
      { status: "failed" },
      { inputs: { challenge: "f".repeat(64) } },
    ]
  ) assert.throws(() => verify({}, patch));
  // A local run has no pool.
  assert.throws(() => verify({}, { inputs: { challenge, pool: "smoke" } }));
  // A placed run: its pool is the placement. swamp names no worker in it;
  // a later swamp's worker fields are allowed for a placed run only.
  const placed = (patch = {}, extra = {}, labels = { pool: "smoke" }) =>
    verifyHistory(
      {
        ...history,
        inputs: { challenge, pool: "smoke" },
        ...extra,
        jobs: [{
          name: "main",
          status: "succeeded",
          steps: [{ ...step, worker: "w-smoke", ...patch }],
        }],
      },
      workflowId,
      id,
      challenge,
      labels,
    );
  assert.deepEqual(placed(), outputs);
  assert.deepEqual(placed({ worker: undefined }), outputs);
  assert.throws(() => placed({}, {}, { pool: "build" }));
  assert.throws(() => placed({}, { inputs: { challenge } }));
  assert.throws(() => placed({ status: "failed" }));
  await assert.rejects(() =>
    model.methods.measure.execute({ challenge, digest: challenge }, {
      writeResource: () => Promise.resolve(),
    })
  );
});

Deno.test("every record of a live directory says live, a refusal included", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const root = dir + "/controller";
    const workflow = bytes("workflow");
    const behavior = bytes("behavior");
    const ref = { vault: "default", key: "x" };
    await initializeSimulation(root, {
      live: true,
      desired: {
        name: "sandbox",
        provider: "hosts",
        swampProfile: "stable",
        clusters: [{
          name: "dev",
          serve: { execution: "local", cpus: 1, memoryMb: 256, diskGb: 1 },
        }],
      },
      operator: {
        profiles: { stable: release.version },
        providers: {
          hosts: {
            hosts: "tag:small",
            sizeClass: "small",
            limits: { cpus: 1, memoryMb: 256, diskGb: 1 },
          },
        },
      },
      hub: "https://hub.example.com",
      hubName: "test-hub",
      member: "demo",
      federation: { behavior: "hub-federation", vault: "joins" },
      sources: { club: ref, signin: ref, key: ref, cert: ref, ca: ref },
      serviceRevision: "3".repeat(64),
      workflowHash: await digest(workflow),
      behaviorHash: await digest(behavior),
    }, { workflow, behavior });
    const context = { readModelData: () => Promise.resolve([]) };
    const records = [
      // Refused inside the claim, after the settings were read.
      await transition(root, "validate", { run: crypto.randomUUID() }, context),
      // A finalize without a claim.
      await transition(root, "finalize", { run: crypto.randomUUID() }, context),
      // A stale claim, refused before the settings were read.
      await transition(root, "bootstrap", {
        run: crypto.randomUUID(),
        generation: crypto.randomUUID(),
      }, context),
    ];
    for (const o of records) {
      assert.equal(o.status, "blocked");
      assert.equal(o.simulated, false, o.reason);
      assert.equal(o.synthetic, false, o.reason);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
