import assert from "node:assert/strict";
import { apply, Fixture } from "./fixture.ts";
import { plan, transition } from "./controller.ts";
import { load, locked, read, releaseReconciled } from "./state.ts";
import { verifyHistory } from "./smoke.ts";
import { model } from "../serve/measure.ts";
import { measureBehavior, smokeWorkflow } from "../serve/state.ts";

async function test(run: (f: Fixture) => Promise<void>) {
  const f = await Fixture.open();
  try {
    // Unit tests need no process permission. The separate CLI check runs the
    // measurement on the guest and reads the actual history.
    const workflowId = crypto.randomUUID();
    const workflowName = smokeWorkflow;
    let challenge = "";
    let id = "";
    f.memberCommand = (args) => {
      const info = { workflowId, workflowName };
      if (args[1] === "validate") {
        return Promise.resolve({
          ...info,
          passed: true,
          validations: [{ passed: true }],
        });
      }
      if (args[1] === "run") {
        challenge = args[4].slice("challenge=".length);
        id = crypto.randomUUID();
        return Promise.resolve({ ...info, runId: id, detached: true });
      }
      assert.equal(args[3], id);
      return Promise.resolve({
        ...info,
        id,
        inputs: { challenge },
        status: "succeeded",
        jobs: [{
          name: "main",
          status: "succeeded",
          steps: [{
            name: "measure",
            status: "succeeded",
            outputs: { marker: challenge, digest: "a".repeat(64) },
          }],
        }],
      });
    };
    f.measure = () => Promise.resolve({ digest: "a".repeat(64) });
    await run(f);
    const surfaces = [...f.guest.logs, ...f.calls];
    for (const dir of ["", "/serve", "/nox"]) {
      try {
        for await (const entry of Deno.readDir(f.root + dir)) {
          if (entry.isFile) {
            surfaces.push(
              await Deno.readTextFile(f.root + dir + "/" + entry.name),
            );
          }
        }
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
      }
    }
    for (const v of f.guest.secrets.values()) {
      assert(
        !surfaces.some((s) => s.includes(v)),
        "secret in observation, journal or logs",
      );
    }
  } finally {
    await f.close();
  }
}
Deno.test("standalone plan is read only and stale inputs cannot apply", () =>
  test(async (f) => {
    const before = await load(f.root);
    const p = await plan(f.root);
    assert.equal(p.action, "create");
    assert.equal(p.serve.cpus, 2);
    assert.deepEqual(await load(f.root), before);
    assert.equal((await apply(f, "f".repeat(64))).reason, "stale plan");
    assert.equal((await load(f.root)).owner, null);
    await Deno.writeTextFile(
      f.root + "/desired.json",
      JSON.stringify({ clusters: [] }),
    );
    assert.match((await apply(f)).reason, /one cluster/);
    assert.equal(f.guest.count("POST /vms"), 0);
  }));
Deno.test("run ID persisted before polling and one enrollment on repeat", () =>
  test(async (f) => {
    const first = await apply(f, (await plan(f.root)).fingerprint);
    assert.equal(first.status, "verified");
    assert.deepEqual(f.phases, ["intent", f.runId, f.runId]);
    assert(
      f.calls.indexOf("inspect") > f.calls.lastIndexOf("GET /runs/" + f.runId),
    );
    const again = await apply(f);
    assert.equal(again.status, "verified");
    for (
      const key of [
        "machineId",
        "memberId",
        "noxRunId",
        "providerBinding",
      ] as const
    ) assert.equal(again[key], first[key]);
    assert.notEqual(again.marker, first.marker);
    assert.notEqual(again.smokeRunId, first.smokeRunId);
    assert.equal(f.guest.count("POST /vms"), 1);
    assert.equal(f.guest.count("join"), 1);
    f.vm.simMachineId = crypto.randomUUID();
    const calls = f.guest.count("inspect");
    assert.equal((await apply(f)).status, "blocked");
    assert.equal(f.guest.count("inspect"), calls);
  }));
Deno.test("claim exclusion, stale generation for same run and stale release", () =>
  test(async (f) => {
    const run = crypto.randomUUID();
    const otherRun = crypto.randomUUID();
    const claim = await transition(f.root, "claim", { run });
    assert(claim.generation);
    assert.equal(
      (await transition(f.root, "claim", { run: otherRun })).reason,
      "controller busy",
    );
    await locked(f.root, async () => {
      assert.equal(
        (await transition(f.root, "claim", { run: otherRun })).reason,
        "controller busy",
      );
    });
    const old = {
      run,
      generation: claim.generation,
      fingerprint: "f".repeat(64),
    };
    await transition(f.root, "propose", old);
    await transition(f.root, "finalize", old);
    const newer = await transition(f.root, "claim", { run });
    assert(newer.generation && newer.generation !== old.generation);
    const active = { run, generation: newer.generation };
    assert.equal(
      (await transition(f.root, "propose", active)).status,
      "progress",
    );
    const snapshot = await load(f.root);
    const count = f.calls.length;
    for (const op of ["ensure", "bootstrap", "smoke", "finalize"] as const) {
      assert.equal((await transition(f.root, op, old)).reason, "stale claim");
    }
    assert.deepEqual(await load(f.root), snapshot);
    assert.equal(f.calls.length, count);
  }));
for (const status of ["failed", "missing", "cancelled", "drop"]) {
  Deno.test(
    "create " + status + " stops guest and never creates twice",
    () =>
      test(async (f) => {
        f.operation = status;
        f.dropCreate = status === "drop";
        for (let i = 0; i < 2; i++) {
          const o = await apply(f);
          assert.equal(o.status, "blocked");
          assert.equal(o.placement, "unchecked");
          if (f.dropCreate) {
            assert.equal(o.reason, "ambiguous create");
            f.visible = false;
          } else assert.equal(o.noxRunId, f.runId);
        }
        assert.equal(f.guest.count("inspect"), 0);
        assert.equal(f.guest.count("POST /vms"), 1);
      }),
  );
}
Deno.test("Hub outage before creation and after interrupted join", () =>
  test(async (f) => {
    f.down = true;
    assert.equal((await apply(f)).enrollment, "pending");
    assert.equal(f.guest.count("POST /vms"), 0);
    f.down = false;
    f.dropAfter = "start";
    assert.equal((await apply(f)).status, "blocked");
    assert(f.guest.accepted);
    assert.equal(f.guest.count("member"), 0);
    const retry = await apply(f);
    assert.equal(retry.status, "verified");
    f.down = true;
    const pending = await apply(f);
    assert.equal(pending.visibility, "pending");
    assert.equal(pending.memberId, retry.memberId);
    assert.equal(pending.smokeRunId, null);
    assert.equal((await load(f.root)).owner, null);
    f.down = false;
    assert.equal((await apply(f)).status, "verified");
    for (
      const op of ["join", "start", "POST /vms", "federation.token.create"]
    ) assert.equal(f.guest.count(op), 1);
  }));
Deno.test("late check-in delay prevents smoke submission", () =>
  test(async (f) => {
    f.guest.onCall = (op) => {
      if (op === "remove-join") f.guest.record.status = "stale";
    };
    const o = await apply(f);
    assert.equal(o.phase, "smoke");
    assert.equal(o.status, "pending");
    assert.equal(o.visibility, "pending");
    assert.equal(o.smoke, "unchecked");
    assert.equal(o.smokeRunId, null);
    assert.equal(f.guest.count("member"), 0);
  }));
Deno.test("Hub outage after submission preserves the pending smoke run", () =>
  test(async (f) => {
    const command = f.memberCommand;
    f.memberCommand = async (args) => {
      const result = await command(args);
      if (args[1] === "run") f.down = true;
      return result;
    };
    const o = await apply(f);
    assert.equal(o.status, "pending");
    assert.equal(o.visibility, "pending");
    assert.equal(o.smoke, "pending");
    assert(o.smokeRunId);
    assert.equal(o.placement, "unchecked");
    assert.equal((await load(f.root)).owner, null);
  }));
Deno.test("collision and tampered payloads stop before dispatch", () =>
  test(async (f) => {
    f.visible = true;
    assert.equal((await apply(f)).reason, "VM name collision");
    f.visible = false;
    await Deno.writeTextFile(f.root + "/behavior", "altered");
    assert.equal((await apply(f)).reason, "payload changed");
    assert.equal(f.guest.count("POST /vms"), 0);
  }));
Deno.test("refuse unknown initialization, corrupt or missing journals", () =>
  test(async (f) => {
    await Deno.mkdir(f.root + "/serve");
    assert.match((await apply(f)).reason, /refused/);
    assert.equal((await apply(f)).reason, "incomplete serve initialization");
    assert.equal(f.guest.count("inspect"), 0);
    const file = f.root + "/controller.json";
    const input = await read(file);
    await Deno.writeTextFile(
      file,
      JSON.stringify({ ...input as object, checksum: "f".repeat(64) }),
    );
    assert.equal((await apply(f)).reason, "corrupt controller checkpoint");
    await Deno.remove(file);
    assert.equal((await apply(f)).status, "blocked");
    assert.equal(f.guest.count("POST /vms"), 1);
  }));
Deno.test("independent measurement mismatch and validation refusal", () =>
  test(async (f) => {
    f.measure = () => Promise.resolve({ digest: "b".repeat(64) });
    const o = await apply(f);
    assert(o.smokeRunId);
    assert.equal(o.placement, "failed");
    assert.equal(o.status, "blocked");
    const methods: string[] = [];
    f.memberCommand = (args) => {
      methods.push(args[1]);
      return Promise.resolve({ passed: false });
    };
    const failed = await apply(f);
    assert.equal(failed.smoke, "failed");
    assert.equal(failed.smokeRunId, null);
    assert.deepEqual(methods, ["validate"]);
  }));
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
  await assert.rejects(() =>
    model.methods.measure.execute({ challenge, digest: challenge }, {
      writeResource: () => Promise.resolve(),
    })
  );
});
Deno.test("operator recovery releases only the reconciled generation and preserves the VM", () =>
  test(async (f) => {
    const run = crypto.randomUUID();
    const claim = await transition(f.root, "claim", { run });
    assert(claim.generation);
    const args = { run, generation: claim.generation };
    await transition(f.root, "propose", args);
    const ensured = await transition(f.root, "ensure", args);
    assert.equal(ensured.machineId, f.machineId);
    await assert.rejects(
      () => releaseReconciled(f.root, run, crypto.randomUUID()),
      /stale claim/,
    );
    assert.equal((await apply(f)).reason, "controller busy");
    await releaseReconciled(f.root, run, args.generation);
    const retry = await apply(f);
    assert.equal(retry.status, "verified");
    assert.equal(retry.machineId, f.machineId);
    assert.equal(f.guest.count("POST /vms"), 1);
  }));
Deno.test("guest readiness timeout keeps known VM and never starts bootstrap", () =>
  test(async (f) => {
    f.vm.agent.current = false;
    const pending = await apply(f);
    assert.equal(pending.guest, "pending");
    assert.equal(pending.noxRunId, f.runId);
    assert.equal(f.guest.count("inspect"), 0);
    f.vm.agent.current = true;
    assert.equal((await apply(f)).status, "verified");
    assert.equal(f.guest.count("POST /vms"), 1);
  }));
Deno.test("non-loopback and duplicate input fail closed", () =>
  test(async (f) => {
    const path = f.root + "/operator.json";
    const source = await Deno.readTextFile(path);
    await Deno.writeTextFile(
      path,
      source.replace(f.nox, "https://example.invalid"),
    );
    assert.equal((await apply(f)).reason, "loopback Nox required");
    await Deno.writeTextFile(path, '{"profiles":{},' + source.slice(1));
    assert.equal((await apply(f)).reason, "noncanonical state");
    assert.equal(f.calls.length, 0);
  }));
