// What of a restore needs no member: the workers it would stop at.
import assert from "node:assert/strict";
import { settleWorkers } from "./backup.ts";
import type { Controller } from "./setup.ts";
import type { State } from "./state.ts";

const size = { cpus: 1, memoryMb: 512, diskGb: 1 };
const labels = { pool: "build" };

Deno.test("restore: a new machine is refused while a worker needs a scale, before anything is claimed", () => {
  const c = {
    plan: {
      environment: "demo",
      cluster: "lab",
      workerPools: [{
        name: "build",
        ...size,
        labels,
        machines: [{ ordinal: 0, worker: "build-0", vmName: "vm-build-0" }],
      }],
    },
  } as unknown as Controller;
  const journal = (made: Record<string, unknown>) =>
    ({
      workers: {
        "build-0": { pool: "build", ordinal: 0, binding: {}, ...made },
      },
    }) as unknown as State;
  const check = (s: State) => settleWorkers(c, s, { image: "image-1" });

  check({} as State);
  check(journal({ size, labels }));
  assert.throws(
    () => check(journal({ size: { ...size, cpus: 2 }, labels })),
    /worker build-0: its size changed: put the spec back/,
  );
  assert.throws(
    () => check(journal({ size, labels: { pool: "build", role: "x" } })),
    /its labels changed/,
  );
  // One a scale had begun to take out stays, and is given tokens again.
  const s = journal({ size, labels, retired: true });
  check(s);
  assert.equal(s.workers!["build-0"].retired, undefined);
});
