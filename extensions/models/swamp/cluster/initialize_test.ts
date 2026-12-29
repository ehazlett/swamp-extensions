// `initialize`: a cluster's state directory from settings, a desired spec
// and an operator configuration, with the payloads the package carries. The
// same call again changes nothing; anything else at the directory is refused.
import assert from "node:assert/strict";
import { digest, release } from "../serve/state.ts";
import { model } from "./cluster.ts";
import { behaviorText, placedWorkflowText, workflowText } from "./payloads.ts";
import { carriedPayloads, current, initializeFrom, revise } from "./setup.ts";
import { load } from "./state.ts";

const here = (p: string) => new URL(p, import.meta.url);
const ref = (key: string) => ({ vault: "default", key });
const entry = {
  behavior: "lab-vms",
  baseUrl: "http://127.0.0.1:18080",
  project: "aster-test",
  network: "demo-lab",
  image: "debian-13",
  credentialRef: "vault:aster-test/api",
  limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
};
const desired = (workerPools: unknown[] = []) => ({
  name: "sandbox",
  provider: "lab-vms",
  swampProfile: "stable",
  clusters: [{
    name: "dev",
    serve: {
      execution: workerPools.length ? "remote-only" : "local",
      cpus: 2,
      memoryMb: 4096,
      diskGb: 40,
    },
    workerPools,
  }],
});
const operator = {
  profiles: { stable: release.version },
  providers: { "lab-vms": entry },
};
const settings = (extra: Record<string, unknown> = {}) => ({
  hub: "http://127.0.0.1:18081",
  hubName: "test-hub",
  member: "dev",
  sources: {
    club: ref("club"),
    signin: ref("signin"),
    key: ref("dev-key"),
    cert: ref("dev-cert"),
    ca: ref("dev-ca"),
  },
  ...extra,
});

Deno.test("the carried payloads are serve's files", async () => {
  assert.equal(
    workflowText,
    await Deno.readTextFile(here("../serve/workflows/serve-smoke.yaml")),
  );
  assert.equal(
    placedWorkflowText,
    await Deno.readTextFile(
      here("../serve/workflows/serve-smoke-placed.yaml"),
    ),
    "run gen_payloads.ts",
  );
  assert.equal(
    behaviorText,
    await Deno.readTextFile(here("../serve/measure.ts")),
    "run gen_payloads.ts",
  );
});

Deno.test("initialize creates a cluster once; the same call changes nothing", async () => {
  const dir = await Deno.makeTempDir();
  try {
    // The parent is made when missing.
    const root = dir + "/clusters/dev";
    const input = { settings: settings(), desired: desired(), operator };
    assert.equal(await initializeFrom(root, input), "created");
    const c = await current(root, (await load(root)).scope);
    assert.equal(c.member, "dev");
    assert.equal(c.workflowHash, await digest(carriedPayloads(false).workflow));
    assert.equal(c.placedWorkflowHash, undefined);
    assert.equal((await Deno.stat(dir + "/clusters")).mode! & 0o777, 0o700);
    const journal = await Deno.readTextFile(root + "/controller.json");
    assert.equal(await initializeFrom(root, input), "exists");
    assert.equal(await Deno.readTextFile(root + "/controller.json"), journal);
    // Anything else at the directory is refused.
    await assert.rejects(
      () =>
        initializeFrom(root, {
          ...input,
          settings: settings({ member: "other" }),
        }),
      /other settings \(member\)/,
    );
    await assert.rejects(
      () =>
        initializeFrom(root, {
          ...input,
          desired: { ...desired(), name: "elsewhere" },
        }),
      /a different cluster \(sandbox\/dev on lab-vms\).*another name/,
    );
    assert.equal(await Deno.readTextFile(root + "/controller.json"), journal);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("initialize: a changed spec of the same cluster is there already, for revise", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const root = dir + "/dev";
    const pool = (replicas: number) => [{
      name: "build",
      replicas,
      cpus: 2,
      memoryMb: 4096,
      diskGb: 40,
      labels: {},
    }];
    const input = {
      settings: settings({ workers: { behavior: "workers" } }),
      desired: desired(pool(1)),
      operator,
    };
    assert.equal(await initializeFrom(root, input), "created");
    const files = () =>
      Promise.all(
        ["desired", "operator", "config", "controller"].map((f) =>
          Deno.readTextFile(root + "/" + f + ".json")
        ),
      );
    const kept = await files();
    const changed = { ...input, desired: desired(pool(2)) };
    // Initialize stages nothing: revise does, with its own refusals.
    assert.equal(await initializeFrom(root, changed), "exists");
    assert.deepEqual(await files(), kept);
    await revise(root, changed.desired);
    assert.equal(await initializeFrom(root, changed), "exists");
    assert.equal(
      (await current(root, (await load(root)).scope)).plan.workerPools[0]
        .replicas,
      2,
    );
    // The build is an upgrade's to move: another stable one is no other cluster.
    assert.equal(
      await initializeFrom(root, {
        ...changed,
        operator: { ...operator, profiles: { stable: "20990101.000000.0" } },
      }),
      "exists",
    );
    // Another provider entry would be left out without a word: refused.
    await assert.rejects(
      () =>
        initializeFrom(root, {
          ...changed,
          operator: {
            ...operator,
            providers: { "lab-vms": { ...entry, network: "elsewhere" } },
          },
        }),
      /another provider entry/,
    );
    // A setup that stopped before its journal.
    await Deno.remove(root + "/controller.json");
    await assert.rejects(
      () => initializeFrom(root, changed),
      /no complete cluster.*move it away/,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("plan, scalePlan and rotatePlan record why they failed, for the run", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const written: { spec: string; name: string; data: unknown }[] = [];
    const ctx = {
      // No cluster there: every plan fails.
      globalArgs: { stateDir: dir + "/none" },
      readModelData: () => Promise.resolve([]),
      writeResource(spec: string, name: string, data: unknown) {
        model.resources[spec as "failure"].schema.parse(data);
        written.push({ spec, name, data });
        return Promise.resolve({ name });
      },
    };
    for (const m of ["plan", "scalePlan", "rotatePlan"] as const) {
      written.length = 0;
      let said = "";
      await assert.rejects(
        () => model.methods[m].execute({ run: "run-1" }, ctx),
        (e) => {
          said = (e as Error).message;
          return true;
        },
      );
      assert.equal(written.length, 1);
      const { spec, name, data } = written[0];
      const { failedAt: _, ...record } = data as Record<string, unknown>;
      assert.deepEqual([spec, name], ["failure", m + "-failure"]);
      assert.deepEqual(record, { method: m, run: "run-1", reason: said });
      // A record that cannot be written hides no reason.
      await assert.rejects(
        () =>
          model.methods[m].execute({}, {
            ...ctx,
            writeResource: () => Promise.reject(new Error("disk full")),
          }),
        (e) => (e as Error).message === said,
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("initialize with the workers setting carries the placed smoke", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const root = dir + "/dev";
    const pools = [{
      name: "build",
      replicas: 2,
      cpus: 2,
      memoryMb: 4096,
      diskGb: 40,
      labels: { role: "build" },
    }];
    assert.equal(
      await initializeFrom(root, {
        settings: settings({
          workers: { behavior: "workers" },
          listen: "127.0.0.2",
        }),
        desired: desired(pools),
        operator,
      }),
      "created",
    );
    const c = await current(root, (await load(root)).scope);
    assert.equal(
      c.placedWorkflowHash,
      await digest(carriedPayloads(true).placedWorkflow!),
    );
    assert.equal(c.plan.workerPools.length, 1);
    // Pools without the workers setting are refused, as initialize refuses.
    await assert.rejects(
      () =>
        initializeFrom(dir + "/other", {
          settings: settings(),
          desired: desired(pools),
          operator,
        }),
      /worker pools need the workers setting/,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("initialize refuses bad settings and specs with the reason", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await assert.rejects(
      () =>
        initializeFrom(dir + "/a", {
          settings: { ...settings(), hub: "https://hub.example" },
          desired: desired(),
          operator,
        }),
      /settings: live needs an HTTPS Hub|settings:/,
    );
    await assert.rejects(
      () =>
        initializeFrom(dir + "/b", {
          settings: { ...settings(), extra: true },
          desired: desired(),
          operator,
        }),
      /settings:/,
    );
    await assert.rejects(
      () =>
        initializeFrom(dir + "/c", {
          settings: settings(),
          desired: { ...desired(), provider: "nowhere" },
          operator,
        }),
    );
    // Nothing was left behind by a refusal.
    for (const name of ["a", "b", "c"]) {
      await assert.rejects(() => Deno.lstat(dir + "/" + name));
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the initialize method records a refusal, never throws one", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const written: { spec: string; data: Record<string, unknown> }[] = [];
    const ctx = {
      globalArgs: { stateDir: dir + "/dev" },
      readModelData: () => Promise.resolve([]),
      writeResource(spec: string, _name: string, data: unknown) {
        written.push({ spec, data: data as Record<string, unknown> });
        return Promise.resolve({ name: spec });
      },
    };
    const run = (s: Record<string, unknown>) =>
      model.methods.initialize.execute(
        { settings: s, desired: desired(), operator },
        ctx,
      );
    await run(settings());
    await run(settings());
    await run(settings({ member: "other" }));
    assert.deepEqual(
      written.map((w) => [w.spec, w.data.status]),
      [
        ["initialization", "created"],
        ["initialization", "exists"],
        ["initialization", "refused"],
      ],
    );
    assert.match(String(written[2].data.reason), /other settings \(member\)/);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
