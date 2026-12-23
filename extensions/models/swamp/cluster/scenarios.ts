/**
 * The controller scenarios. `check_controller.ts` runs each of them in the
 * harness sandbox against every provider rig, with the provider and
 * `@swamp/ssh` as real behaviors behind `runModel`. One body per scenario: it
 * sees the rig's interface and never which provider is behind it.
 *
 * A scenario that `needs` a create operation has no form for a provider that
 * hands over hosts that already exist. controller_test.ts lists those, with
 * the reason.
 */
import assert from "node:assert/strict";
import { distributed, ownPaths } from "./acceptance.ts";
import { apply, type Fixture, scale } from "./fixture.ts";
import { inspect, plan, scalePlan } from "./controller.ts";
import {
  destroy,
  destroyFinish,
  destroyPlan,
  destroyWorker,
} from "./destroy.ts";
import { revise } from "./setup.ts";
import {
  load,
  locked,
  type Observation,
  read,
  releaseReconciled,
} from "./state.ts";

const equal: typeof assert.equal = assert.equal;
const exists = (path: string) => Deno.lstat(path).then(() => true, () => false);
type Entry = Record<string, unknown>;

export interface Scenario {
  /** What the provider must be able to do for the scenario to exist. */
  needs?: "operation";
  /** A change to the operator's provider entry before setup. */
  entry?: (entry: Entry) => Entry;
  /** The serve layout's owner, when not the member's login user. */
  owner?: string;
  /** Worker pools (Fixture.open). */
  workers?: Parameters<typeof Fixture.open>[4];
  /** Several clusters over one provider, fleet and worker behavior. */
  clusters?: string[];
  /** `f` is the first cluster; `all` has every one, in order. */
  run(f: Fixture, all: Fixture[]): Promise<void>;
}

/** Make the worker double fail `method` for `worker`, or clear it. */
async function failWorker(f: Fixture, fail: Record<string, string>) {
  await Deno.writeTextFile(
    f.workersDir + "/control.json",
    JSON.stringify({ fail }),
  );
}

/** Start an apply by hand and stop after `last`. */
async function through(f: Fixture, last: "propose" | "ensure" | "bootstrap") {
  const run = crypto.randomUUID();
  equal((await f.step("validate", { run })).status, "progress");
  const claim = await f.step("claim", { run });
  assert(claim.generation);
  const args = { run, generation: claim.generation };
  let result = claim;
  for (const phase of ["propose", "ensure", "bootstrap"] as const) {
    result = await f.step(phase, args);
    equal(result.status, "progress", phase + ": " + result.reason);
    if (phase === last) break;
  }
  return { args, result };
}

/** A destroy as cluster-destroy.yaml runs it: begin, each worker, finish. */
async function destroyed(f: Fixture, fingerprint: string) {
  const run = crypto.randomUUID();
  const begin = await destroy(f.root, { run, fingerprint }, f.context);
  if (begin.status !== "progress") return begin;
  const workers = begin.machines.filter((m) => m.role === "worker").length;
  for (let slot = 0; slot < workers; slot++) {
    await destroyWorker(f.root, { run, slot }, f.context);
  }
  return await destroyFinish(f.root, { run }, f.context);
}

function create(status: "failed" | "missing" | "cancelled"): Scenario {
  return {
    needs: "operation",
    async run(f) {
      const operation = f.rig.operation!;
      operation.end(status);
      for (let i = 0; i < 2; i++) {
        const o = await apply(f);
        equal(o.status, "blocked", o.reason);
        equal(o.placement, "unchecked");
        equal(o.operationId, operation.id);
        assert.match(o.reason, /provider operation failed/);
      }
      equal(f.count("inspect"), 0);
      equal(await f.rig.made(), 1);
    },
  };
}

export const scenarios: Record<string, Scenario> = {
  "standalone plan is read only and stale inputs cannot apply": {
    async run(f) {
      const before = await load(f.root);
      const p = await plan(f.root, f.context);
      equal(p.action, "create");
      equal(p.serve.cpus, f.rig.serve.cpus);
      assert.deepEqual(await load(f.root), before);
      equal((await apply(f, "f".repeat(64))).reason, "stale plan");
      equal((await load(f.root)).owner, null);
      await Deno.writeTextFile(
        f.root + "/desired.json",
        JSON.stringify({ clusters: [] }),
      );
      assert.match((await apply(f)).reason, /one cluster/);
      equal(await f.rig.made(), 0);
    },
  },

  "operation saved before polling and one enrollment on repeat": {
    async run(f) {
      const first = await apply(f, (await plan(f.root, f.context)).fingerprint);
      equal(first.status, "verified", first.phase + ": " + first.reason);
      assert(first.simulated && first.synthetic);
      // The fixture checks the journal before each poll of an operation.
      equal(first.operationId, f.rig.operation?.id ?? null);
      assert(first.providerId && first.machineId);
      // Nothing ran on the member before the provider handed it over.
      assert(
        f.calls.indexOf("inspect") > f.calls.lastIndexOf(
          "provider:ensureMachine",
        ),
      );
      const again = await apply(f);
      equal(again.status, "verified", again.phase + ": " + again.reason);
      for (
        const key of [
          "machineId",
          "providerId",
          "memberId",
          "operationId",
          "providerBinding",
        ] as const
      ) equal(again[key], first[key]);
      assert.notEqual(again.marker, first.marker);
      assert.notEqual(again.smokeRunId, first.smokeRunId);
      equal(await f.rig.made(), 1);
      equal(f.count("join"), 1);
      await f.rig.replace();
      const calls = f.count("inspect");
      equal((await apply(f)).status, "blocked");
      equal(f.count("inspect"), calls);
    },
  },

  "claim exclusion, stale generation for same run and stale release": {
    async run(f) {
      const run = crypto.randomUUID();
      const otherRun = crypto.randomUUID();
      const claim = await f.step("claim", { run });
      assert(claim.generation, claim.reason);
      equal(
        (await f.step("claim", { run: otherRun })).reason,
        "controller busy",
      );
      await locked(f.root, async () => {
        equal(
          (await f.step("claim", { run: otherRun })).reason,
          "controller busy",
        );
      });
      const old = {
        run,
        generation: claim.generation,
        fingerprint: "f".repeat(64),
      };
      await f.step("propose", old);
      await f.step("finalize", old);
      const newer = await f.step("claim", { run });
      assert(newer.generation && newer.generation !== old.generation);
      const active = { run, generation: newer.generation };
      equal((await f.step("propose", active)).status, "progress");
      const snapshot = await load(f.root);
      const count = f.calls.length;
      for (const op of ["ensure", "bootstrap", "smoke", "finalize"] as const) {
        equal((await f.step(op, old)).reason, "stale claim");
      }
      assert.deepEqual(await load(f.root), snapshot);
      equal(f.calls.length, count);
    },
  },

  "create failed stops the member and never creates twice": create("failed"),
  "create missing stops the member and never creates twice": create("missing"),
  "create cancelled stops the member and never creates twice": create(
    "cancelled",
  ),
  "create with a lost reply recovers the machine and never creates twice": {
    needs: "operation",
    async run(f) {
      const operation = f.rig.operation!;
      // The create is accepted and every reply to it is lost.
      operation.loseReply(true);
      for (let i = 0; i < 2; i++) {
        const o = await apply(f);
        equal(o.status, "blocked", o.reason);
        equal(o.placement, "unchecked");
        assert.match(o.reason, /create reply lost/);
        equal(o.operationId, null);
      }
      equal(f.count("inspect"), 0);
      equal(await f.rig.made(), 1);
      // The same request, sent again, gets the create's own answer.
      operation.loseReply(false);
      const o = await apply(f);
      equal(o.status, "verified", o.phase + ": " + o.reason);
      equal(o.operationId, operation.id);
      equal(o.providerId, await f.rig.owned());
      equal(await f.rig.made(), 1);
    },
  },

  "Hub outage before creation and after interrupted join": {
    async run(f) {
      f.down = true;
      equal((await apply(f)).enrollment, "pending");
      equal(await f.rig.made(), 0);
      f.down = false;
      f.dropAfter = "start";
      equal((await apply(f)).status, "blocked");
      assert((await f.memberState()).accepted);
      equal(f.count("member"), 0);
      const retry = await apply(f);
      equal(retry.status, "verified", retry.phase + ": " + retry.reason);
      f.down = true;
      const pending = await apply(f);
      equal(pending.visibility, "pending");
      equal(pending.memberId, retry.memberId);
      equal(pending.smokeRunId, null);
      equal((await load(f.root)).owner, null);
      f.down = false;
      equal((await apply(f)).status, "verified");
      for (const op of ["join", "start", "federation.token.create"]) {
        equal(f.count(op), 1, op);
      }
      equal(await f.rig.made(), 1);
    },
  },

  "late check-in delay prevents smoke submission": {
    async run(f) {
      const { args } = await through(f, "bootstrap");
      // The member's check-in goes stale once it is enrolled.
      f.hubStatus = "stale";
      await f.step("smoke", args);
      const o = await f.step("finalize", args);
      equal(o.phase, "smoke");
      equal(o.status, "pending");
      equal(o.visibility, "pending");
      equal(o.smoke, "unchecked");
      equal(o.smokeRunId, null);
      equal(f.count("member"), 0);
    },
  },

  "Hub outage after submission preserves the pending smoke run": {
    async run(f) {
      f.downAfterSubmit = true;
      const o = await apply(f);
      equal(o.status, "pending", o.phase + ": " + o.reason);
      equal(o.visibility, "pending");
      equal(o.smoke, "pending");
      assert(o.smokeRunId);
      equal(o.placement, "unchecked");
      equal((await load(f.root)).owner, null);
    },
  },

  "collision and tampered payloads stop before dispatch": {
    async run(f) {
      await f.rig.occupy(true);
      const taken = await apply(f);
      equal(taken.status, "blocked");
      assert.match(taken.reason, f.rig.occupied);
      await f.rig.occupy(false);
      await Deno.writeTextFile(f.root + "/behavior", "altered");
      equal((await apply(f)).reason, "payload changed");
      equal(await f.rig.made(), 0);
      equal(f.count("inspect"), 0);
    },
  },

  "refuse unknown initialization, corrupt or missing journals": {
    async run(f) {
      await Deno.mkdir(f.root + "/serve");
      assert.match((await apply(f)).reason, /refused/);
      equal((await apply(f)).reason, "incomplete serve initialization");
      equal(f.count("inspect"), 0);
      const file = f.root + "/controller.json";
      const input = await read(file);
      await Deno.writeTextFile(
        file,
        JSON.stringify({ ...input as object, checksum: "f".repeat(64) }),
      );
      equal((await apply(f)).reason, "corrupt controller checkpoint");
      await Deno.remove(file);
      equal((await apply(f)).status, "blocked");
      equal(await f.rig.made(), 1);
    },
  },

  "independent measurement mismatch and validation refusal": {
    async run(f) {
      await f.editSmoke((c) => c.measure = "b".repeat(64));
      const o = await apply(f);
      assert(o.smokeRunId, o.phase + ": " + o.reason);
      equal(o.placement, "failed");
      equal(o.status, "blocked");
      await f.editSmoke((c) => {
        delete c.measure;
        c.validate = { passed: false };
      });
      const commands = f.count("member");
      const runs = Object.keys((await f.smoke()).runs).length;
      const failed = await apply(f);
      equal(failed.smoke, "failed");
      equal(failed.smokeRunId, null);
      // Only the validation ran: nothing was submitted.
      equal(f.count("member"), commands + 1);
      equal(Object.keys((await f.smoke()).runs).length, runs);
    },
  },

  "operator recovery releases only the reconciled generation and preserves the machine":
    {
      async run(f) {
        const { args, result: ensured } = await through(f, "ensure");
        assert(ensured.machineId);
        await assert.rejects(
          () => releaseReconciled(f.root, args.run, crypto.randomUUID()),
          /stale claim/,
        );
        equal((await apply(f)).reason, "controller busy");
        await releaseReconciled(f.root, args.run, args.generation);
        const retry = await apply(f);
        equal(retry.status, "verified", retry.phase + ": " + retry.reason);
        equal(retry.machineId, ensured.machineId);
        equal(await f.rig.made(), 1);
      },
    },

  "SSH readiness timeout keeps the known machine and never starts bootstrap": {
    async run(f) {
      // The machine is there and does not let the controller in yet.
      await f.bench.ssh(false);
      const pending = await apply(f);
      equal(pending.guest, "pending", pending.phase + ": " + pending.reason);
      equal(pending.status, "pending");
      equal(pending.reason, "SSH readiness pending");
      equal(pending.operationId, f.rig.operation?.id ?? null);
      equal(f.count("inspect"), 0);
      await f.bench.ssh(true);
      const ready = await apply(f);
      equal(ready.status, "verified", ready.phase + ": " + ready.reason);
      equal(await f.rig.made(), 1);
    },
  },

  "a login user that cannot own the serve refuses before initialization": {
    // The provider hands over a login user that is neither root nor the
    // layout's owner, as Nox's debian images do with an owner of "swamp".
    owner: "swamp-elsewhere",
    async run(f) {
      for (let i = 0; i < 2; i++) {
        const o = await apply(f);
        equal(o.status, "blocked");
        equal(o.phase, "bootstrap");
        assert.match(o.reason, /^serve login user /);
        // Initialization never started: no serve directory, still "new".
        equal(await exists(f.root + "/serve"), false);
        equal((await load(f.root)).initialization, "new");
      }
      equal(f.count("member"), 0);
      equal(await f.rig.made(), 1);
      // Plan is still answered: nothing is stuck.
      await plan(f.root, f.context);
    },
  },

  "edited and duplicate operator input fail closed": {
    async run(f) {
      const path = f.root + "/operator.json";
      const source = await Deno.readTextFile(path);
      await Deno.writeTextFile(
        path,
        source.replace('"' + f.rig.behavior + '"', '"elsewhere"'),
      );
      equal((await apply(f)).reason, "stale configuration");
      await Deno.writeTextFile(path, '{"profiles":{},' + source.slice(1));
      equal((await apply(f)).reason, "noncanonical state");
      equal(f.calls.length, 0);
    },
  },

  "an unknown provider behavior is refused before any write": {
    // The operator names a behavior that no one created.
    entry: (entry) => ({ ...entry, behavior: "no-such-provider" }),
    async run(f) {
      const before = await load(f.root);
      const o = await apply(f);
      equal(o.status, "blocked");
      equal(o.phase, "validate");
      assert.match(o.reason, /^provider: .*no-such-provider.*not found/);
      // Not even the claim was written, and the provider made nothing.
      assert.deepEqual(await load(f.root), before);
      equal(await f.rig.made(), 0);
      equal(f.count("federation.member.get"), 0);
      await assert.rejects(() => plan(f.root, f.context), /^Error: provider: /);
    },
  },

  "worker pools: a failed worker method blocks the apply and the next resumes it without minting again":
    {
      workers: distributed,
      async run(f) {
        await failWorker(f, { "build-1:connect": "unit-failed" });
        const first = await apply(
          f,
          (await plan(f.root, f.context)).fingerprint,
        );
        equal(first.status, "blocked", first.phase + ": " + first.reason);
        equal(first.phase, "worker");
        assert.match(first.reason ?? "", /connect/);
        const failed = first.workers.find((w) => w.name === "build-1")!;
        equal(failed.status, "failed");
        // Nothing placed while a worker is not there.
        assert(first.placements.every((p) => p.status === "unchecked"));
        await failWorker(f, {});
        const before = await f.workerState("build-1");
        assert(before.token && before.serverToken && !before.started);
        const again = await apply(f);
        equal(again.status, "verified", again.phase + ": " + again.reason);
        const resumed = again.workers.find((w) => w.name === "build-1")!;
        equal(resumed.token, "kept");
        equal(resumed.serverToken, "kept");
        equal(resumed.start, "started");
        // One machine per replica and the serve's, made once.
        equal((await f.rig.creates()).length, 5);
        for (const w of again.workers) {
          equal((await f.workerState(w.name)).starts, 1, w.name);
        }
      },
    },

  "worker pools: clusters over one worker behavior each read their own worker's result":
    {
      workers: {
        execution: "remote-only",
        pools: [{ name: "general", replicas: 1, labels: {} }],
      },
      clusters: ["alpha", "beta"],
      async run(f, all) {
        // Both have a general-0. After each worker method, no cluster reads
        // its result before the other's method has ended too: the newest
        // record is then one cluster's, for both.
        const ended = new Map<string, number>();
        for (const c of all) {
          const waited = new Set<string>();
          c.beforeRead = async (behavior, call) => {
            if (behavior !== c.workers || waited.has(call)) return;
            waited.add(call);
            ended.set(call, (ended.get(call) ?? 0) + 1);
            for (let i = 0; ended.get(call)! < all.length; i++) {
              assert(i < 1200, "the other cluster never came to " + call);
              await new Promise((r) => setTimeout(r, 100));
            }
          };
        }
        const applied = await Promise.all(all.map((c) => apply(c)));
        assert(ended.size >= 4, "every worker method was held");
        for (const [i, o] of applied.entries()) {
          const c = all[i];
          const at = c.environment.cluster + ": ";
          equal(o.status, "verified", at + o.phase + ": " + o.reason);
          equal(o.providerId, await c.rig.owned());
          const [w] = o.workers;
          equal(w.providerId, await c.rig.owned(w.vmName), at + "machine");
          equal(w.machineId, (await c.workerState(w.name)).machineId, at);
        }
        const ids = applied.flatMap((o) => [
          o.providerId,
          o.workers[0].providerId,
          o.workers[0].machineId,
        ]);
        assert(ids.every(Boolean));
        equal(new Set(ids).size, ids.length, "a machine in two clusters");
        equal((await f.rig.creates()).length, 4);
      },
    },

  "worker pools: a standalone member gains pools and remote-only in place": {
    workers: { ...distributed, later: true },
    async run(f) {
      const first = await apply(f);
      equal(first.status, "verified", first.phase + ": " + first.reason);
      equal(first.workers.length, 0);
      // Without workers there is no path to ask for.
      equal(f.count("provider:setNetworkPaths"), 0);
      await f.addPools();
      // The same reconfigure again changes nothing.
      const journal0 = await read(f.root + "/controller.json");
      await f.addPools();
      assert.deepEqual(await read(f.root + "/controller.json"), journal0);
      const proposal = await plan(f.root, f.context);
      equal(proposal.action, "reuse");
      equal(proposal.serve.execution, "remote-only");
      equal(proposal.workers.length, 4);
      const again = await apply(f, proposal.fingerprint);
      equal(again.status, "verified", again.phase + ": " + again.reason);
      // The same machine, binding and member: the serve's identity held.
      for (
        const key of ["machineId", "providerId", "providerBinding", "memberId"]
      ) {
        equal(
          again[key as keyof typeof again],
          first[key as keyof typeof first],
          key,
        );
      }
      equal(f.count("join"), 1);
      equal(again.workers.length, 4);
      await ownPaths(f, ["general-0", "build-0", "build-1", "deploy-0"]);
      for (const p of again.placements) equal(p.status, "verified", p.pool);
      const unit = await Deno.readTextFile(f.memberRoot + "/unit");
      assert(unit.includes(" --remote-only"), "not remote-only");
      // What inspect reads, and that it writes nothing.
      const journal = await read(f.root + "/controller.json");
      const seen = await inspect(f.root, f.context);
      assert.deepEqual(await read(f.root + "/controller.json"), journal);
      equal(seen.execution, "remote-only");
      equal(seen.listen, "127.0.0.2");
      assert(seen.serve.bound);
      assert.deepEqual(seen.workers.map((w) => [w.name, w.bound, w.healthy]), [
        ["general-0", true, true],
        ["build-0", true, true],
        ["build-1", true, true],
        ["deploy-0", true, true],
      ]);
      assert.deepEqual(seen.extra, []);
      // Another size for the pools: another plan, though the machines are the
      // same. It takes a scale. More than a machine has is refused by the plan, not by an apply.
      const { name: _, ...size } = f.rig.poolClass;
      const settled = await plan(f.root, f.context);
      for (const w of settled.workers) assert.deepEqual(w.size, size, w.name);
      await f.addPools({ ...size, memoryMb: size.memoryMb / 2 });
      await assert.rejects(() => plan(f.root, f.context), {
        message: "worker general-0: its size changed, run cluster-scale",
      });
      const larger = { ...size, memoryMb: size.memoryMb * 2 };
      if (f.rig.kind === "nox") {
        await f.addPools(larger);
        await assert.rejects(() => plan(f.root, f.context), {
          message: "machine below the requested size: general-0",
        });
      } else {
        // The operator's limit there is the worker hosts' own size.
        await assert.rejects(() => f.addPools(larger), {
          message: "workerPools[0].memoryMb exceeds provider limit",
        });
      }
      await f.addPools();
      equal((await plan(f.root, f.context)).fingerprint, settled.fingerprint);
    },
  },

  "destroy: a reviewed plan removes only owned machines and revokes the member and worker tokens; a repeat changes nothing":
    {
      workers: distributed,
      async run(f) {
        const applied = await apply(f);
        equal(
          applied.status,
          "verified",
          applied.phase + ": " + applied.reason,
        );
        const reviewed = await destroyPlan(f.root, f.context);
        equal(reviewed.status, "planned");
        equal(reviewed.destroyed, false);
        // The serve's machine and every replica's, each the one it binds.
        equal(reviewed.machines.length, 5);
        for (const m of reviewed.machines) {
          equal(m.action, "delete", m.vmName + ": " + m.reason);
          equal(m.revokeTokens, m.role === "worker", m.vmName);
        }
        equal(reviewed.member.action, "remove");
        equal(reviewed.member.memberId, applied.memberId);
        assert(reviewed.kept.length > 0);
        // A plan changes nothing.
        const journal = await read(f.root + "/controller.json");
        equal(f.count("provider:deleteMachine"), 0);

        // A fingerprint that is not the plan's is refused before anything.
        const stale = await destroyed(f, "0".repeat(64));
        equal(stale.status, "refused");
        equal(stale.reason, "stale destroy plan");
        assert.deepEqual(await read(f.root + "/controller.json"), journal);
        equal(f.count("provider:deleteMachine"), 0);

        await ownPaths(f, ["general-0", "build-0", "build-1", "deploy-0"]);
        const done = await destroyed(f, reviewed.fingerprint);
        equal(done.status, "destroyed", done.phase + ": " + done.reason);
        equal(done.member.result, "removed");
        for (const m of done.machines) {
          equal(m.result, "removed", m.vmName + ": " + m.reason);
          if (m.role === "worker") equal(m.tokens, "revoked", m.vmName);
        }
        assert(f.memberRemoved, "the member was not removed at the Hub");
        for (const m of done.machines.filter((m) => m.role === "worker")) {
          const w = await f.workerState(m.worker!);
          equal(w.removed, 1, m.worker!);
          assert(!w.token && !w.serverToken, m.worker! + " kept a token");
        }
        // Its network rules are gone, and asked to go once.
        await ownPaths(f, []);
        equal(f.count("provider:setNetworkPaths"), 2);
        equal((await load(f.root)).networkPaths, undefined);
        // The state directory is kept, and says destroyed.
        assert(await exists(f.root + "/desired.json"));
        equal((await load(f.root)).destroyed, true);

        // Nothing is left: the next plan has nothing to remove, and its
        // destroy changes nothing, the journal included.
        const deletes = f.count("provider:deleteMachine");
        const again = await destroyPlan(f.root, f.context);
        equal(again.status, "nothing");
        equal(again.destroyed, true);
        for (const m of again.machines) equal(m.action, "gone", m.vmName);
        equal(again.member.action, "none");
        const after = await read(f.root + "/controller.json");
        const repeat = await destroyed(f, again.fingerprint);
        equal(repeat.status, "nothing", repeat.reason);
        assert.deepEqual(await read(f.root + "/controller.json"), after);
        equal(f.count("provider:deleteMachine"), deletes);
        assert.notEqual(f.calls.at(-1), "federation.member.remove");

        // An apply of a destroyed cluster is refused.
        const refused = await apply(f);
        equal(refused.status, "blocked");
        equal(refused.reason, "cluster destroyed");
      },
    },

  "worker pools: the network paths follow the replicas and are gone before the serve":
    {
      workers: {
        execution: "remote-only",
        pools: [{ name: "build", replicas: 2, labels: {} }],
      },
      async run(f) {
        const first = await apply(f);
        equal(first.status, "verified", first.phase + ": " + first.reason);
        await ownPaths(f, ["build-0", "build-1"]);
        // One replica less: an apply leaves its machine and its path alone.
        const desired = await read(f.root + "/desired.json") as {
          clusters: { workerPools: { replicas: number }[] }[];
        };
        desired.clusters[0].workerPools[0].replicas = 1;
        await revise(f.root, desired);
        const smaller = await apply(f);
        equal(smaller.status, "verified", smaller.phase + smaller.reason);
        await ownPaths(f, ["build-0", "build-1"]);
        assert.deepEqual((await inspect(f.root, f.context)).extra, ["build-1"]);

        const { network } = f.rig;
        if (network) {
          network.old(true);
          const reviewed = await destroyPlan(f.root, f.context);
          const stopped = await destroyed(f, reviewed.fingerprint);
          equal(stopped.status, "blocked", stopped.reason);
          assert.match(stopped.reason, /^provider: .*update Nox/);
          await ownPaths(f, ["build-0", "build-1"]);
          // A worker that had left the plan had its tokens revoked too.
          const extra = stopped.machines.find((m) => m.worker === "build-1")!;
          equal(extra.tokens, "revoked");
          // Its workers and member are gone; the serve is still to do.
          equal((await load(f.root)).destroyed, undefined);
          network.old(false);
        }
        const plan = await destroyPlan(f.root, f.context);
        equal(plan.status, "planned");
        const done = await destroyed(f, plan.fingerprint);
        equal(done.status, "destroyed", done.reason);
        await ownPaths(f, []);
        equal(await f.rig.owned(), null);
        equal((await destroyPlan(f.root, f.context)).status, "nothing");
      },
    },

  "destroy: refused while an apply holds the claim": {
    async run(f) {
      const first = await apply(f);
      equal(first.status, "verified", first.phase + ": " + first.reason);
      const reviewed = await destroyPlan(f.root, f.context);
      equal(reviewed.status, "planned");
      equal(reviewed.machines.length, 1);
      const run = crypto.randomUUID();
      equal((await f.step("validate", { run })).status, "progress");
      const claim = await f.step("claim", { run });
      assert(claim.generation);
      const journal = await read(f.root + "/controller.json");
      const busy = await destroyed(f, reviewed.fingerprint);
      equal(busy.status, "refused");
      equal(busy.reason, "controller busy");
      assert.deepEqual(await read(f.root + "/controller.json"), journal);
      equal(f.count("provider:deleteMachine"), 0);
      assert(!f.memberRemoved);
    },
  },
};

/** A pool of `build` workers, with machines for up to `upTo` of them. */
const building = (replicas: number, upTo: number): Scenario["workers"] => ({
  execution: "remote-only",
  pools: [{ name: "build", replicas, labels: {} }],
  upTo: { build: upTo },
});
const did = (p: { changes: { name: string; action: string }[] }) =>
  p.changes.map((w) => w.name + " " + w.action);
/** The machines the provider holds for these workers: an ID each, or null. */
const held = async (f: Fixture, names: string[]) =>
  Object.fromEntries(
    await Promise.all(
      names.map(async (n) => [n, await f.rig.owned(await f.worker(n))]),
    ),
  ) as Record<string, string | null>;
const verified = (o: Observation) =>
  equal(o.status, "verified", o.phase + ": " + o.reason);

const scaling: Record<string, Scenario> = {
  "scale: more workers and fewer in place; an apply leaves the extra ones alone":
    {
      workers: building(1, 3),
      async run(f) {
        const all = ["build-0", "build-1", "build-2"];
        verified(await apply(f));
        const was = await held(f, all);
        await f.respec([{ name: "build", replicas: 3 }]);
        const journal = await read(f.root + "/controller.json");
        const up = await scalePlan(f.root, f.context);
        assert.deepEqual(did(up), [
          "build-0 keep",
          "build-1 add",
          "build-2 add",
        ]);
        equal(up.status, "planned");
        assert.deepEqual(up.pools.map((p) => [p.pool, p.gap]), [[
          "build",
          false,
        ]]);
        // The plan reads only, and a scale takes no other.
        assert.deepEqual(await read(f.root + "/controller.json"), journal);
        const stale = await scale(f, "0".repeat(64));
        equal(stale.status, "blocked");
        equal(stale.reason, "stale plan");
        equal((await f.rig.creates()).length, 2);
        const more = await scale(f, up.fingerprint);
        verified(more);
        equal(more.scale!.resumed, false);
        const grown = await held(f, all);
        equal(grown["build-0"], was["build-0"]);
        assert(grown["build-1"] && grown["build-2"]);
        await ownPaths(f, all);

        // Fewer: a plain apply says nothing of the two, and leaves them and
        // their paths as they are.
        await f.respec([{ name: "build", replicas: 1 }]);
        verified(await apply(f));
        assert.deepEqual(await held(f, all), grown);
        await ownPaths(f, all);
        assert.deepEqual((await inspect(f.root, f.context)).extra, [
          "build-1",
          "build-2",
        ]);
        const down = await scalePlan(f.root, f.context);
        assert.deepEqual(did(down), [
          "build-0 keep",
          "build-1 remove",
          "build-2 remove",
        ]);
        // The plan of before is not this one.
        equal((await scale(f, up.fingerprint)).reason, "stale plan");
        equal(f.count("provider:deleteMachine"), 0);
        // Nor does a scale start under someone else's claim.
        const run = crypto.randomUUID();
        const claim = await f.step("claim", { run });
        equal((await scale(f, down.fingerprint)).reason, "controller busy");
        await releaseReconciled(f.root, run, claim.generation!);

        const less = await scale(f, down.fingerprint);
        verified(less);
        assert.deepEqual(await held(f, all), {
          ...grown,
          "build-1": null,
          "build-2": null,
        });
        await ownPaths(f, ["build-0"]);
        for (const w of less.scale!.changes.slice(1)) {
          assert.deepEqual([w.out, w.tokens, w.drained], [
            "done",
            "revoked",
            true,
          ]);
          const state = await f.workerState(w.name);
          equal(state.removed, 1);
          assert(!state.token && !state.serverToken);
        }
        assert.deepEqual((await inspect(f.root, f.context)).extra, []);
        // The same command once more: verified again, nothing done twice.
        const creates = await f.rig.creates();
        const deletes = f.count("provider:deleteMachine");
        const again = await scale(f, down.fingerprint);
        verified(again);
        assert(again.scale!.resumed);
        assert.deepEqual(await f.rig.creates(), creates);
        equal(f.count("provider:deleteMachine"), deletes);
        equal((await scalePlan(f.root, f.context)).status, "nothing");
      },
    },

  "scale: changed labels and sizes replace one worker at a time": {
    workers: {
      execution: "remote-only",
      pools: [
        { name: "build", replicas: 2, labels: {} },
        { name: "general", replicas: 1, labels: {} },
      ],
    },
    async run(f) {
      const all = ["build-0", "build-1", "general-0"];
      verified(await apply(f));
      const was = await held(f, all);
      const labels = { tier: "new" };
      const sized = f.rig.kind === "nox"
        ? { cpus: 1, memoryMb: 4096, diskGb: 40 }
        : {};
      await f.respec([
        { name: "build", replicas: 2, labels, ...sized },
        { name: "general", replicas: 1, labels },
      ]);
      // An apply does not do it halfway: it says what does.
      const refused = await apply(f);
      equal(refused.status, "blocked");
      equal(refused.phase, "propose");
      assert.match(
        refused.reason,
        /^worker build-0: its (size and )?labels changed, run cluster-scale$/,
      );
      const plan = await scalePlan(f.root, f.context);
      assert.deepEqual(did(plan), all.map((n) => n + " replace"));
      assert.deepEqual(plan.pools.map((p) => [p.pool, p.gap, p.reason]), [
        ["build", false, ""],
        ["general", true, "without a worker while its only one is replaced"],
      ]);
      assert.deepEqual(plan.changes[0].from!.labels, { pool: "build" });
      assert.deepEqual(plan.changes[0].to!.labels, {
        tier: "new",
        pool: "build",
      });
      const before = (await f.workerCalls()).length;
      const o = await scale(f, plan.fingerprint);
      verified(o);
      // One of the two always served: the calls, in order.
      const serving = new Set(["build-0", "build-1"]);
      for (const line of (await f.workerCalls()).slice(before)) {
        const [, name, method] = /^(.*)@\S+ (\w+)$/.exec(line)!;
        if (!name.startsWith("build")) continue;
        if (method === "remove") serving.delete(name);
        if (method === "connect") serving.add(name);
        assert(serving.size >= 1, "no build worker served at: " + line);
      }
      for (const name of all) {
        const state = await f.workerState(name);
        equal(state.labels!.tier, "new", name);
        equal(state.starts >= 1, true);
      }
      const now = await held(f, all);
      for (const n of all) assert(now[n], n);
      if (f.rig.backend) {
        for (const n of all) assert.notEqual(now[n], was[n], n);
        equal(f.rig.backend(await f.worker("build-1"))!.cpus, 1);
        equal(f.rig.backend(await f.worker("general-0"))!.cpus, 2);
      }
      await ownPaths(f, all);
      // An apply agrees with what it left.
      verified(await apply(f));
    },
  },

  "scale: a worker still draining stops it and the same command goes on": {
    workers: building(2, 2),
    async run(f) {
      verified(await apply(f));
      await f.respec([{ name: "build", replicas: 1 }]);
      const { fingerprint } = await scalePlan(f.root, f.context);
      await failWorker(f, { "build-1:remove": "still-draining" });
      const slow = await scale(f, fingerprint);
      equal(slow.status, "pending", slow.reason);
      equal(
        slow.reason,
        "worker build-1: still draining: its steps did not end in time",
      );
      // It has its machine, its path and its tokens for as long as it drains.
      equal(f.count("provider:deleteMachine"), 0);
      assert((await f.workerState("build-1")).token);
      await ownPaths(f, ["build-0", "build-1"]);
      equal((await load(f.root)).owner, null);
      await failWorker(f, {});
      const o = await scale(f, fingerprint);
      verified(o);
      assert(o.scale!.resumed);
      equal((await f.workerState("build-1")).removed, 1);
      equal(await f.rig.owned(await f.worker("build-1")), null);
      await ownPaths(f, ["build-0"]);
    },
  },

  "scale: a create or delete that fails or is not answered is done once in the end":
    {
      workers: building(1, 2),
      async run(f) {
        verified(await apply(f));
        await f.respec([{ name: "build", replicas: 2 }]);
        const up = await scalePlan(f.root, f.context);
        // No room for the machine, then the answer to its create is lost.
        await f.rig.limit(2);
        const full = await scale(f, up.fingerprint);
        equal(full.status, "blocked");
        assert.match(full.reason, f.rig.limited);
        equal((await f.rig.creates()).length, 2);
        await f.rig.limit(null);
        verified(await scale(f, up.fingerprint));
        equal((await f.rig.creates()).length, 3);

        await f.respec([{ name: "build", replicas: 1 }]);
        const down = await scalePlan(f.root, f.context);
        f.refuse = "provider:deleteMachine";
        const failed = await scale(f, down.fingerprint);
        equal(failed.status, "blocked");
        assert.match(failed.reason, /^worker build-1: provider: refused/);
        equal(failed.scale!.changes[1].tokens, "revoked");
        assert(await f.rig.owned(await f.worker("build-1")));
        // Its tokens are gone and its machine is not: an apply still leaves
        // it alone, and a pool that has it back is for a scale.
        verified(await apply(f));
        await f.respec([{ name: "build", replicas: 2 }]);
        assert.match(
          (await apply(f)).reason,
          /^worker build-1: a scale began to replace it, run cluster-scale$/,
        );
        await f.respec([{ name: "build", replicas: 1 }]);
        // This time the delete takes effect and its answer is lost.
        f.dropAfter = "provider:deleteMachine";
        const lost = await scale(f, down.fingerprint);
        equal(lost.status, "blocked");
        const o = await scale(f, down.fingerprint);
        verified(o);
        equal(await f.rig.owned(await f.worker("build-1")), null);
        // Drained once, in the first of the three.
        equal((await f.workerState("build-1")).removed, 1);
        equal((await f.workerState("build-1")).revoked, undefined);
        await ownPaths(f, ["build-0"]);
        equal((await f.rig.creates()).length, f.rig.kind === "nox" ? 3 : 2);
      },
    },

  "scale: a create and a delete still pending are gone on with": {
    needs: "operation",
    workers: building(1, 2),
    async run(f) {
      verified(await apply(f));
      const vm = await f.worker("build-1");
      const pending = async (fingerprint: string, reason: string) => {
        for (let i = 0; i < 2; i++) {
          const o = await scale(f, fingerprint);
          equal(o.status, "pending", o.reason);
          equal(o.reason, "worker build-1: " + reason);
        }
      };
      await f.respec([{ name: "build", replicas: 2 }]);
      const up = await scalePlan(f.root, f.context);
      f.rig.operations!(vm, "running");
      await pending(up.fingerprint, "machine creation pending");
      f.rig.operations!(vm, "succeeded");
      verified(await scale(f, up.fingerprint));
      equal((await f.rig.creates()).length, 3);

      await f.respec([{ name: "build", replicas: 1 }]);
      const down = await scalePlan(f.root, f.context);
      f.rig.operations!(vm, "running");
      await pending(down.fingerprint, "machine deletion still running");
      f.rig.operations!(vm, "failed");
      const failed = await scale(f, down.fingerprint);
      equal(failed.status, "blocked");
      assert.match(failed.reason, /delete/);
      f.rig.operations!(vm, "succeeded");
      verified(await scale(f, down.fingerprint));
      equal(await f.rig.owned(vm), null);
      equal((await f.workerState("build-1")).removed, 1);

      // Wanted no more while it is being made: what the create the journal
      // holds makes is this cluster's, and goes.
      await f.respec([{ name: "build", replicas: 2 }]);
      f.rig.operations!(vm, "running");
      const again = await scalePlan(f.root, f.context);
      await pending(again.fingerprint, "machine creation pending");
      await f.respec([{ name: "build", replicas: 1 }]);
      const back = await scalePlan(f.root, f.context);
      equal(back.changes[1].machine, "making");
      await pending(back.fingerprint, "machine creation pending");
      f.rig.operations!(vm, "succeeded");
      verified(await scale(f, back.fingerprint));
      equal(await f.rig.owned(vm), null);
      equal((await load(f.root)).workers!["build-1"], undefined);
    },
  },

  "scale: a worker whose machine is already gone": {
    workers: building(3, 3),
    async run(f) {
      verified(await apply(f));
      await f.respec([{ name: "build", replicas: 2 }]);
      const seen = await scalePlan(f.root, f.context);
      equal(seen.changes[2].machine, "running");
      await f.rig.lose(await f.worker("build-2"));
      // It ran when the plan was made: that plan drains it.
      equal((await scale(f, seen.fingerprint)).reason, "stale plan");
      const plan = await scalePlan(f.root, f.context);
      equal(plan.changes[2].machine, f.rig.lost);
      const o = await scale(f, plan.fingerprint);
      verified(o);
      const [, , w] = o.scale!.changes;
      assert.deepEqual([w.out, w.tokens, w.drained], [
        "done",
        "revoked",
        false,
      ]);
      const state = await f.workerState("build-2");
      assert.deepEqual([state.removed, state.revoked], [undefined, 1]);
      equal(await f.rig.owned(await f.worker("build-2")), null);
      await ownPaths(f, ["build-0", "build-1"]);

      // One the plan keeps: made again where the provider knows it is gone.
      await f.rig.lose(await f.worker("build-1"));
      const refused = await apply(f);
      equal(refused.status, "blocked");
      assert.match(refused.reason, /^worker build-1: machine /);
      if (f.rig.lost === "unreachable") {
        await assert.rejects(
          () => scalePlan(f.root, f.context),
          /^Error: worker build-1: machine failed/,
        );
        return;
      }
      const repair = await scalePlan(f.root, f.context);
      assert.deepEqual(did(repair), ["build-0 keep", "build-1 replace"]);
      equal(repair.changes[1].reason, "its machine is gone");
      verified(await scale(f, repair.fingerprint));
      assert(await f.rig.owned(await f.worker("build-1")));
      equal((await f.workerState("build-1")).revoked, 1);
    },
  },

  "scale: a run killed at any change goes on with the same command": {
    workers: building(2, 3),
    async run(f) {
      verified(await apply(f));
      const labels = { tier: "new" };
      await f.respec([{ name: "build", replicas: 3, labels }]);
      const { fingerprint } = await scalePlan(f.root, f.context);
      // The new one made; the first taken out, then made again: a kill after
      // each, and the operator's release of its claim.
      for (const steps of [1, 2, 3]) {
        const cut = await scale(f, fingerprint, steps);
        equal(cut.status, "progress", cut.reason);
        equal((await scale(f, fingerprint)).reason, "controller busy");
        await releaseReconciled(f.root, cut.applyRunId, cut.generation!);
      }
      const o = await scale(f, fingerprint);
      verified(o);
      assert(o.scale!.resumed);
      for (const name of ["build-0", "build-1"]) {
        equal((await f.workerState(name)).removed, 1, name);
      }
      if (f.rig.kind === "nox") equal((await f.rig.creates()).length, 6);
      await ownPaths(f, ["build-0", "build-1", "build-2"]);
    },
  },

  "scale: to no workers needs a serve that runs steps itself": {
    workers: building(1, 1),
    async run(f) {
      verified(await apply(f));
      const files = await read(f.root + "/desired.json");
      await assert.rejects(
        () => f.respec([]),
        /remote-only needs a worker pool/,
      );
      assert.deepEqual(await read(f.root + "/desired.json"), files);
      // The serve takes steps itself first: an apply, then the last worker.
      await f.respec([{ name: "build", replicas: 1 }], "local");
      verified(await apply(f));
      const unit = () => Deno.readTextFile(f.memberRoot + "/unit");
      const listening = await unit();
      await f.respec([], "local");
      const plan = await scalePlan(f.root, f.context);
      assert.deepEqual(did(plan), ["build-0 remove"]);
      assert.deepEqual(plan.pools.map((p) => [p.pool, p.replicas, p.gap]), [
        ["build", 0, true],
      ]);
      // While it drains the serve is not restarted under its steps.
      await failWorker(f, { "build-0:remove": "still-draining" });
      equal((await scale(f, plan.fingerprint)).status, "pending");
      equal(await unit(), listening);
      await failWorker(f, {});
      const o = await scale(f, plan.fingerprint);
      verified(o);
      equal(o.placements.length, 0);
      assert(o.smokeRunId);
      assert.notEqual(await unit(), listening);
      equal(await f.rig.owned(await f.worker("build-0")), null);
      await ownPaths(f, []);
      equal((await load(f.root)).networkPaths, undefined);
      verified(await apply(f));
    },
  },
};
Object.assign(scenarios, scaling);
