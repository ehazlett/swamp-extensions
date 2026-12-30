/** What the cluster takes from a worker behavior that clusters share. */
import assert from "node:assert/strict";
import type { Context } from "./provider.ts";
import type { Controller } from "./setup.ts";
import { current } from "./setup.ts";
import { load, save, type WorkerCheck } from "./state.ts";
import {
  replicas,
  runWorker,
  startWorkers,
  type workerSettings,
} from "./workers.ts";

const record = (host: string) => ({
  worker: "general-0",
  host,
  phase: "health",
  ok: true,
  machineId: null,
  summary: {},
});
const controller = { workers: { behavior: "workers" } } as Controller;
const settings = {
  name: "general-0",
  target: { host: "alpha-general-0" },
} as ReturnType<typeof workerSettings>;

/** Another caller wrote version 2 of the name before this one read it. */
function shared(history: unknown[]): Context {
  return {
    runModel: () =>
      Promise.resolve({
        ok: true,
        resources: [{ name: "health", version: 1 }],
      }),
    readModelData: () =>
      Promise.resolve([{
        name: "health",
        version: 2,
        attributes: record("beta-general-0"),
      }]),
    queryData: () => Promise.resolve(history),
  };
}

Deno.test("a worker's result is the one its call wrote, not a newer one", async () => {
  const mine = {
    name: "health",
    version: 1,
    attributes: record("alpha-general-0"),
  };
  const got = await runWorker(controller, shared([mine]), "health", settings);
  assert.equal(got.host, "alpha-general-0");
  await assert.rejects(
    runWorker(controller, shared([]), "health", settings),
    /was replaced before it was read/,
  );
});

Deno.test("a record of another machine's worker of the same name is refused", async () => {
  const context: Context = {
    ...shared([]),
    // No version to go by: only the machine tells them apart.
    runModel: () =>
      Promise.resolve({ ok: true, resources: [{ name: "health" }] }),
  };
  await assert.rejects(
    runWorker(controller, context, "health", settings),
    /worker broke the contract: health/,
  );
});

Deno.test("an apply's new machines are asked for at once, each in the journal first", async () => {
  const old = JSON.parse(
    await Deno.readTextFile(
      new URL("testdata/state_before_upgrades.json", import.meta.url),
    ),
  );
  const dir = await Deno.makeTempDir();
  const root = dir + "/controller";
  try {
    await Deno.mkdir(root + "/serve", { recursive: true });
    for (const d of [root, root + "/serve"]) await Deno.chmod(d, 0o700);
    for (const [name, text] of Object.entries(old.files)) {
      await Deno.writeTextFile(root + "/" + name, text as string, {
        mode: 0o600,
      });
    }
    const s = await load(root);
    const c = await current(root, s.scope);
    // As before its first apply.
    delete s.workers;
    await save(root, s);
    const calls: string[] = [];
    let last: Record<string, unknown> = {};
    let refuse = "";
    const context: Context = {
      runModel: async ({ method, arguments: args }) => {
        if (method === "setNetworkPaths") {
          const { cluster, paths } = args as {
            cluster: unknown;
            paths: unknown[];
          };
          calls.push("paths " + paths.length);
          last = { cluster, status: "set", paths };
        } else {
          const { machine, size, image } = args as {
            machine: { ordinal: number };
            size: unknown;
            image: string;
          };
          const w = replicas(c).find((r) =>
            JSON.stringify(r.identity) === JSON.stringify(machine)
          )!;
          assert.equal(method, "ensureMachine");
          assert.equal(image, "debian-13");
          // A destroy finds it, whatever comes of the call.
          assert.deepEqual((await load(root)).workers![w.name].size, size);
          calls.push("make " + w.name);
          if (w.name === refuse) {
            return { ok: false, error: { message: "no room" } };
          }
          last = {
            identity: machine,
            name: w.vmName,
            state: "pending",
            addresses: [],
            operation: { id: "op-" + w.name, kind: "ensure", machine },
          };
        }
        return { ok: true, resources: [{ name: "it" }] };
      },
      readModelData: () => Promise.resolve([{ name: "it", attributes: last }]),
    };
    const rows = (action: string) =>
      replicas(c).map((w) => ({ ...w, action })) as unknown as WorkerCheck[];
    const names = replicas(c).map((w) => w.name);
    assert.equal(names.length, 2);
    const start = (action: string) =>
      startWorkers(c, s, rows(action), { image: "debian-13" }, context);

    // One that is there, or on its way, is its own step's.
    for (const action of ["reuse", "resume"]) {
      assert.equal(await start(action), false);
    }
    assert.deepEqual(calls, []);

    // One refused stops the rest, and not the apply: its step asks again.
    refuse = names[0];
    assert.equal(await start("create"), true);
    assert.deepEqual(calls.splice(0), ["paths 2", "make " + names[0]]);

    refuse = "";
    assert.equal(await start("create"), true);
    assert.deepEqual(calls, ["paths 2", ...names.map((n) => "make " + n)]);
    const { workers } = await load(root);
    assert.deepEqual(
      names.map((n) => workers![n].operation?.id),
      names.map((n) => "op-" + n),
    );
    assert(names.every((n) => !workers![n].binding));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
