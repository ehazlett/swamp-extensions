/** What the cluster takes from a worker behavior that clusters share. */
import assert from "node:assert/strict";
import type { Context } from "./provider.ts";
import type { Controller } from "./setup.ts";
import { runWorker, type workerSettings } from "./workers.ts";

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
