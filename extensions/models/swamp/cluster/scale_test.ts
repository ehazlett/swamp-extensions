// What of a scale needs no machine: when the same command goes on, which
// worker goes first, and what counts as a changed one.
import assert from "node:assert/strict";
import type { Context } from "./provider.ts";
import { continues, nextChange } from "./scale.ts";
import type { Controller } from "./setup.ts";
import {
  empty,
  type Observation,
  type ScaleChange,
  type ScaleStep,
  type State,
  type WorkerMachine,
} from "./state.ts";
import { reshaped } from "./workers.ts";

const size = { cpus: 1, memoryMb: 512, diskGb: 1 };
const labels = { pool: "build" };
const id = "vm-1";

function change(
  name: string,
  action: ScaleChange["action"],
  patch: Partial<ScaleChange> = {},
): ScaleChange {
  const [pool, ordinal] = name.split("-");
  return {
    name,
    pool,
    ordinal: Number(ordinal),
    vmName: "vm-" + name,
    action,
    machine: action === "add" ? "none" : "running",
    providerId: action === "add" ? null : id,
    from: action === "add" ? null : { size, labels },
    to: action === "remove" ? null : { size, labels },
    reason: "",
    ...patch,
  };
}

Deno.test("scale: the same command goes on only with its own plan, half done or done", () => {
  const keep = change("build-0", "keep");
  const plan = [
    keep,
    change("build-1", "replace"),
    change("build-2", "add"),
    change("old-0", "remove"),
  ];
  const [, replace, add, remove] = plan;
  const made = { providerId: "vm-2" };
  const none = () => false;
  const all = () => true;
  const gone = { machine: "gone", providerId: null } as const;
  // Nothing done; each part done; all of it done.
  assert(continues(plan, plan, none));
  assert(
    continues(plan, [
      keep,
      change("build-1", "add"),
      change("build-2", "keep", made),
      remove,
    ], none),
  );
  assert(
    continues(plan, [
      keep,
      change("build-1", "keep", made),
      change("build-2", "keep", made),
    ], none),
  );
  // Its tokens revoked, its machine may be gone since. Not before that: its
  // steps were to be drained.
  const lost = [keep, replace, add, change("old-0", "remove", gone)];
  assert(continues(plan, lost, all));
  assert(!continues(plan, lost, none));
  // Another machine in its place is not the one the plan takes out.
  const other = [keep, replace, add, change("old-0", "remove", made)];
  assert(!continues(plan, other, none));
  assert(!continues(plan, other, all));
  // More than the plan had, or something else done to a worker of it.
  assert(!continues(plan, [...plan, change("old-1", "remove")], all));
  assert(
    !continues(plan, [change("build-0", "replace"), ...plan.slice(1)], all),
  );
  assert(!continues(plan, [change("build-0", "add"), ...plan.slice(1)], all));
  assert(
    !continues(plan, [change("build-0", "keep", made), replace, add], all),
  );
  // A worker the plan wants is never just missing.
  assert(!continues(plan, [keep, add, remove], all));
});

/** A pool of two, both to be replaced, and what `health` says of each. */
function pair(health: Record<string, boolean>) {
  const asked: string[] = [];
  const target = { host: "h", address: "192.0.2.7" };
  const worker = (ordinal: number) => ({
    pool: "build",
    ordinal,
    target: {
      ...target,
      port: 22,
      user: "root",
      hostKey:
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFwoJqEX+UZOwlWOAVLsIOmK7W/7GW6ial4Ob2Xj245I",
      hostKeyFingerprint: "SHA256:0000000000000000000000000000000000000000000",
      key: { vault: "aster", key: "k" },
      fleet: "aster",
    },
  } as unknown as WorkerMachine);
  const s = {
    listen: "192.0.2.17",
    target: worker(0).target,
    workers: { "build-0": worker(0), "build-1": worker(1) },
  } as unknown as State;
  const c = {
    workers: { behavior: "workers" },
    layout: {},
    sources: {},
  } as unknown as Controller;
  const context: Context = {
    runModel: (o) => {
      const { name } = o.arguments as { name: string };
      asked.push(name);
      return Promise.resolve({ ok: true, resources: [{ name }] });
    },
    readModelData: () =>
      Promise.resolve([{
        name: asked.at(-1)!,
        attributes: {
          worker: asked.at(-1),
          host: "h",
          phase: "health",
          ok: true,
          machineId: null,
          summary: { healthy: health[asked.at(-1)!] },
        },
      }]),
  };
  const step = (name: string): ScaleStep => ({
    ...change(name, "replace"),
    out: "planned",
    tokens: "planned",
    drained: false,
  });
  const o: Observation = {
    ...empty(crypto.randomUUID()),
    workers: ["build-0", "build-1"].map((name) => ({
      name,
      status: "unchecked",
    })) as Observation["workers"],
    scale: {
      fingerprint: "a".repeat(64),
      serve: "b".repeat(64),
      resumed: false,
      steps: 4,
      pools: [],
      waiting: [],
      changes: [step("build-0"), step("build-1")],
    },
  };
  return { o, asked, next: () => nextChange(c, s, o, context) };
}
const taken = async (p: ReturnType<typeof pair>) => {
  const next = await p.next();
  return next &&
    ("out" in next ? "out " + next.out.name : "bring " + next.bring);
};

Deno.test("scale: the first of a pool goes while another serves, or the one that does not serve goes first", async () => {
  const fine = pair({ "build-1": true });
  assert.equal(await taken(fine), "out build-0");
  assert.deepEqual(fine.asked, ["build-1"]);
  // It is made again before the other goes.
  fine.o.scale!.changes[0].out = "done";
  assert.equal(await taken(fine), "bring 0");
  fine.o.workers[0].status = "verified";
  assert.equal(await taken(fine), "out build-1");
  assert.equal(fine.asked.length, 1);

  assert.equal(await taken(pair({ "build-1": false })), "out build-1");
  // One whose machine does not run serves nothing: it goes first, unasked.
  const lost = pair({});
  lost.o.scale!.changes[1].machine = "gone";
  assert.equal(await taken(lost), "out build-1");
  assert.deepEqual(lost.asked, []);
});

Deno.test("scale: a worker is changed when its size or labels are not what it was made with", () => {
  const w = {
    binding: {},
    size,
    labels: { pool: "build", tier: "a" },
  } as unknown as WorkerMachine;
  // The order of labels says nothing.
  assert.equal(reshaped(w, size, { tier: "a", pool: "build" }), null);
  assert.equal(reshaped(w, { ...size, cpus: 2 }, w.labels!), "size");
  assert.equal(reshaped(w, size, { pool: "build" }), "labels");
  assert.equal(
    reshaped(w, { ...size, diskGb: 2 }, { pool: "build" }),
    "size and labels",
  );
  // A journal from before the record, and a machine that is not made yet.
  const { size: _, labels: __, ...before } = w;
  assert.equal(reshaped(before, { ...size, cpus: 2 }, {}), null);
  assert.equal(reshaped({ ...w, binding: null }, size, {}), null);
  assert.equal(reshaped(undefined, size, {}), null);
});
