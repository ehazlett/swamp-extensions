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
import { apply, type Fixture, repair, scale } from "./fixture.ts";
import { inspect, plan, scalePlan } from "./controller.ts";
import {
  destroy,
  destroyBackup,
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
import type { Drift } from "./finding.ts";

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

/**
 * A destroy as cluster-destroy.yaml runs it: begin, the final backup, each
 * worker, finish. `stop` ends it before that step, as a killed run leaves it.
 */
async function destroyed(f: Fixture, fingerprint: string, stop?: string) {
  const run = crypto.randomUUID();
  const { root, context } = f;
  const begin = await f.counted(() =>
    destroy(root, { run, fingerprint }, context)
  );
  if (begin.status !== "progress" || stop === "backup") return begin;
  if (begin.finalBackup.result === "planned") {
    await f.counted(() => destroyBackup(root, { run }, context));
  }
  const workers = begin.machines.filter((m) => m.role === "worker").length;
  let last = begin;
  for (let slot = 0; slot < workers; slot++) {
    if (stop === "worker" + slot) return last;
    last = await f.counted(() => destroyWorker(root, { run, slot }, context));
  }
  if (stop === "finish") return last;
  return await f.counted(() => destroyFinish(root, { run }, context));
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
        f.said.length = 0;
        const done = await destroyed(f, reviewed.fingerprint);
        equal(done.status, "destroyed", done.phase + ": " + done.reason);
        for (
          const line of [
            "Letting {name} finish its steps, then revoking its tokens",
            "Deleting the machine of {name}",
            "Taking the serve out of the Hub",
            "Deleting the serve's machine",
          ]
        ) assert(f.said.includes(line), "the destroy did not say: " + line);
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
        // The provider says how far it is, and it is waited for.
        verified(await scale(f, down.fingerprint));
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

/** Every finding, in short. */
const found = (d: Drift) =>
  d.findings.map((f) =>
    [f.subject.name, f.cause, f.lasting, f.action].join(" ")
  );
const pair: Scenario["workers"] = {
  execution: "remote-only",
  pools: [
    { name: "build", replicas: 2, labels: {} },
    { name: "general", replicas: 1, labels: {} },
  ],
};
const calls = (f: Fixture, ...methods: string[]) =>
  methods.reduce((n, m) => n + f.count("provider:" + m), 0);
/** A repair makes the cluster whole: the next report has nothing. */
async function whole(f: Fixture) {
  const d = await f.drift();
  equal(d.status, "clean", JSON.stringify(d.findings));
  equal(d.repair, "nothing");
  return d;
}

const drifting: Record<string, Scenario> = {
  "drift: a report reads only and refuses while the cluster is changed": {
    workers: pair,
    async run(f) {
      const none = await f.drift();
      equal(none.status, "drift");
      assert(
        none.findings.every((x) =>
          x.cause === "not-applied" || x.cause === "not-made" ||
          x.subject.kind === "worker"
        ),
      );
      equal(none.repair, "blocked");
      verified(await apply(f));
      const journal = await read(f.root + "/controller.json");
      const starts = await f.workerCalls();
      const d = await f.drift();
      equal(d.status, "clean", JSON.stringify(d.findings));
      equal(d.reason, "");
      assert.deepEqual(
        d.machines.map((m) => [m.name, m.machine, m.healthy]),
        ["serve", "build-0", "build-1", "general-0"].map((
          n,
        ) => [n, "running", true]),
      );
      // Dates, and never a value.
      const token = d.credentials.find((k) =>
        k.of === "build-0" && k.kind === "enrollment-token"
      )!;
      equal(token.state, "ok");
      assert(Date.parse(token.expiresAt!) > Date.now());
      const text = JSON.stringify(d) +
        await Deno.readTextFile(f.root + "/drift.json");
      for (
        const secret of [
          ...Object.values(f.bench.secrets),
          ...Object.values(await f.workerTokens()),
        ]
      ) assert(!text.includes(secret), "a secret in the report");
      assert.deepEqual(await read(f.root + "/controller.json"), journal);
      assert.deepEqual(
        (await f.workerCalls()).slice(starts.length).map((l) =>
          l.split(" ")[1]
        ),
        ["health", "health", "health"],
      );
      // Tokens that end soon are told, and are no reason for a repair.
      const soon = await f.drift(3650);
      assert(
        found(soon).includes(
          "build-0 enrollment-token expires-soon permanent rotate",
        ),
      );
      equal(soon.repair, "nothing");
      equal(soon.fingerprint, d.fingerprint);
      equal(
        (await repair(f, d.fingerprint!)).reason,
        "nothing to repair",
      );

      // One the plan has no more is told, and is a scale's.
      await f.respec([
        { name: "build", replicas: 1 },
        { name: "general", replicas: 1 },
      ]);
      const extra = await f.drift();
      assert.deepEqual(found(extra), ["build-1 extra permanent scale"]);
      equal(extra.repair, "nothing");

      const run = crypto.randomUUID();
      equal((await f.step("validate", { run })).status, "progress");
      assert((await f.step("claim", { run })).generation);
      const busy = await f.drift();
      equal(busy.status, "refused");
      equal(busy.reason, "controller busy");
      equal(busy.fingerprint, null);
    },
  },

  "drift: a stopped serve is started again; a stale check-in replaces nothing":
    {
      async run(f) {
        verified(await apply(f));
        const made = await f.rig.creates();
        const id = await f.rig.owned();
        f.hubStatus = "stale";
        const stale = await f.drift();
        assert.deepEqual(found(stale), [
          "check-in check-in-stale transient wait",
        ]);
        equal(stale.repair, "wait");
        const ensures = calls(f, "ensureMachine", "deleteMachine");
        const none = await repair(f, stale.fingerprint!);
        equal(none.status, "pending", none.reason);
        equal(none.phase, "repair");
        assert.match(none.reason, /nothing is replaced for it/);
        equal(calls(f, "ensureMachine", "deleteMachine"), ensures);

        await f.editMember((s) => {
          s.guest.running = false;
          s.stopped = true;
        });
        const down = await f.drift();
        assert.deepEqual(found(down), [
          "serve stopped permanent restart",
          "check-in check-in-stale transient wait",
        ]);
        equal(down.repair, "available");
        equal(
          (await repair(f, "f".repeat(64))).reason,
          "stale report",
        );
        assert(!(await f.memberState()).guest.running);
        f.hubStatus = "online";
        const o = await repair(f, down.fingerprint!);
        verified(o);
        equal(o.repair!.serve.action, "restart");
        assert((await f.memberState()).guest.running);
        await whole(f);
        // The same command again verifies, and starts nothing again.
        const { restarts } = await f.memberState();
        const again = await repair(f, down.fingerprint!);
        verified(again);
        assert(again.repair!.resumed);
        equal((await f.memberState()).restarts, restarts);
        assert.deepEqual(await f.rig.creates(), made);
        equal(await f.rig.owned(), id);
        equal(calls(f, "deleteMachine"), 0);
      },
    },

  "drift: a serve with missing files is reinstalled; one without its repo is not":
    {
      workers: building(1, 1),
      async run(f) {
        verified(await apply(f));
        await f.editMember((s) => {
          s.guest.binary = s.guest.version = null;
          s.guest.client = "absent";
          s.guest.workflow = "0".repeat(64);
          s.guest.running = false;
          s.stopped = true;
        });
        await Deno.remove(f.memberRoot + "/cert");
        await Deno.remove(f.memberRoot + "/access");
        const d = await f.drift();
        assert.deepEqual(found(d), [
          "serve files-changed permanent reinstall",
        ]);
        equal(
          d.findings[0].reason,
          "missing or changed: binary, secret files, smoke, client",
        );
        // The vault cannot be read: that is for a person, and is no loop.
        const { sources } = JSON.parse(
          await Deno.readTextFile(f.root + "/config.json"),
        );
        const { vaultService } = f.context;
        f.context.vaultService = {
          get: (vault, key) =>
            key === sources.cert.key
              ? Promise.reject(new Error("no such key"))
              : vaultService!.get(vault, key),
        };
        const blind = await repair(f, d.fingerprint!);
        equal(blind.status, "blocked");
        equal(
          blind.reason,
          "serve: delivering its secret files failed: the vault has no such value",
        );
        equal(blind.repair!.serve.tries, 1);
        f.context.vaultService = vaultService;
        // Half done now: the same command goes on.
        const o = await repair(f, d.fingerprint!);
        verified(o);
        assert(o.repair!.resumed);
        await whole(f);

        // One others can read is a person's to look at.
        await Deno.chmod(f.memberRoot + "/key", 0o644);
        const exposed = await f.drift();
        assert.deepEqual(found(exposed), [
          "serve files-exposed permanent person",
        ]);
        equal(exposed.repair, "blocked");
        await Deno.chmod(f.memberRoot + "/key", 0o600);
        // A user's own workflows are counted, and are nothing to repair. One
        // in the place of the smoke is a person's to move.
        const theirs = { workflows: 2, definitions: 1 };
        const plain = await f.drift();
        await f.editMember((s) => s.guest.userContent = theirs);
        const kept = await whole(f);
        assert.deepEqual(kept.machines[0].userContent, theirs);
        equal(kept.fingerprint, plain.fingerprint);
        await f.editMember((s) => s.guest.shadow = "workflows/workflow-0.yaml");
        const shadowed = await f.drift();
        assert.deepEqual(found(shadowed), [
          "serve files-shadowed permanent person",
        ]);
        assert.match(
          shadowed.findings[0].reason,
          /remove: workflows\/workflow-0\.yaml$/,
        );
        equal(shadowed.repair, "blocked");
        const inPlace = await apply(f);
        equal(inPlace.status, "blocked");
        equal(inPlace.reason, "install unverified");
        await f.editMember((s) => s.guest.shadow = null);
        verified(await apply(f));
        // It runs and does not answer.
        await f.editMember((s) => s.probePatch = { ready: false });
        assert.deepEqual(found(await f.drift()), [
          "serve not-answering permanent reinstall",
        ]);
        await f.editMember((s) => s.probePatch = {});
        await whole(f);

        await f.editMember((s) => s.guest.repo = false);
        const lost = await f.drift();
        assert.deepEqual(found(lost), ["serve state-lost permanent restore"]);
        equal(lost.repair, "blocked");
        const refused = await repair(f, lost.fingerprint!);
        equal(refused.status, "blocked");
        assert.match(refused.reason, /cluster-restore/);
        equal(calls(f, "deleteMachine"), 0);
      },
    },

  "drift: workers stopped or without files or with an expired token": {
    workers: pair,
    async run(f) {
      verified(await apply(f));
      const all = ["build-0", "build-1", "general-0"];
      const was = await held(f, all);
      await f.editWorker("build-0", (w) => w.started = false);
      await f.editWorker(
        "build-1",
        (w) => w.ends = new Date(Date.now() - 1000).toISOString(),
      );
      await f.editWorker("general-0", (w) => w.installed = false);
      const d = await f.drift();
      assert.deepEqual(found(d), [
        "build-0 stopped permanent restart",
        "build-1 token-ended permanent enroll",
        "general-0 files-changed permanent reinstall",
      ]);
      equal(
        d.credentials.find((k) =>
          k.of === "build-1" && k.kind === "enrollment-token"
        )!.state,
        "expired",
      );
      // What may pass is tried three times, then left for the same command.
      await failWorker(f, { "build-1:connect": "timeout" });
      const slow = await repair(f, d.fingerprint!);
      equal(slow.status, "pending", slow.reason);
      assert.match(slow.reason, /^worker build-1.*timeout.*, 3 tries$/);
      equal((await load(f.root)).owner, null);
      equal((await f.workerState("build-0")).starts, 2);
      await failWorker(f, { "build-1:deliverToken": "labels-changed" });
      const stopped = await repair(f, d.fingerprint!);
      equal(stopped.status, "blocked");
      equal(
        stopped.repair!.workers.find((w) => w.name === "build-1")!.tries,
        1,
      );
      await failWorker(f, {});
      const o = await repair(f, d.fingerprint!);
      verified(o);
      assert(o.repair!.resumed);
      await whole(f);
      // The one that was done first is not started again.
      equal((await f.workerState("build-0")).starts, 2);
      assert(
        Date.parse(
          String((await f.workerState("build-1") as Entry).ends),
        ) > Date.now(),
      );
      assert.deepEqual(await held(f, all), was);
    },
  },

  "drift: a worker whose machine is gone": {
    workers: building(2, 2),
    async run(f) {
      verified(await apply(f));
      await f.editWorker("build-0", (w) => w.started = false);
      const vm = await f.worker("build-1");
      await f.rig.lose(vm);
      const d = await f.drift();
      equal(d.repair, "available");
      const serve = await f.rig.owned();
      if (f.rig.lost === "unreachable") {
        // The provider cannot say it is gone: nothing replaces it.
        assert.equal(d.findings[1].action === "replace", false);
        const o = await repair(f, d.fingerprint!);
        assert.notEqual(o.status, "verified");
        assert.match(o.reason, /^left as it is: build-1: /);
        equal((await f.workerState("build-0")).starts, 2);
        equal(calls(f, "deleteMachine"), 0);
        return;
      }
      assert.deepEqual(found(d), [
        "build-0 stopped permanent restart",
        "build-1 machine-gone permanent replace",
      ]);
      // Killed after it was taken out, and again after its create.
      const cut = await repair(f, d.fingerprint!, "change2");
      equal(cut.status, "progress", cut.reason);
      equal((await repair(f, d.fingerprint!)).reason, "controller busy");
      await releaseReconciled(f.root, cut.applyRunId, cut.generation!);
      equal((await load(f.root)).workers!["build-1"], undefined);
      f.rig.operations!(vm, "running");
      const making = await repair(f, d.fingerprint!);
      equal(making.status, "pending", making.reason);
      assert.match(making.reason, /machine creation pending/);
      f.rig.operations!(vm, "succeeded");
      const o = await repair(f, d.fingerprint!);
      verified(o);
      assert(await f.rig.owned(vm));
      equal((await f.workerState("build-1")).revoked, 1);
      equal((await f.workerState("build-0")).starts, 2);
      equal(await f.rig.owned(), serve);
      await ownPaths(f, ["build-0", "build-1"]);
      await whole(f);
    },
  },

  "drift: the Hub or the provider does not answer": {
    workers: building(1, 1),
    async run(f) {
      verified(await apply(f));
      await f.editWorker("build-0", (w) => w.started = false);
      const whenUp = await f.drift();
      equal(whenUp.repair, "available");
      f.down = true;
      const hub = await f.drift();
      assert.deepEqual(found(hub), [
        "check-in hub-unreachable transient wait",
        "build-0 stopped permanent restart",
      ]);
      equal(hub.repair, "wait");
      const o = await repair(f, whenUp.fingerprint!);
      equal(o.status, "pending", o.reason);
      assert(!(await f.workerState("build-0")).started);
      f.down = false;

      f.providerDown = true;
      const provider = await f.drift();
      assert.deepEqual(found(provider), [
        "serve provider-unreachable transient wait",
        "build-0 provider-unreachable transient wait",
      ]);
      equal(provider.repair, "wait");
      assert.notEqual(
        (await repair(f, whenUp.fingerprint!)).status,
        "verified",
      );
      f.providerDown = false;
      equal((await load(f.root)).owner, null);
      verified(await repair(f, whenUp.fingerprint!));
      await whole(f);
    },
  },

  "drift: an unknown machine in the way is a person's": {
    workers: building(1, 1),
    async run(f) {
      verified(await apply(f));
      if (f.rig.foreign) {
        const vm = await f.worker("build-0");
        await f.rig.lose(vm);
        const id = f.rig.foreign(vm);
        // The provider says of the bound machine that it is gone. What has
        // its name now is found by the create, which takes nothing over.
        const d = await f.drift();
        assert.deepEqual(found(d), [
          "build-0 machine-gone permanent replace",
        ]);
        const deletes = calls(f, "deleteMachine");
        for (let i = 0; i < 2; i++) {
          const o = await repair(f, d.fingerprint!);
          equal(o.status, "blocked");
          assert.match(o.reason, /build-0: .*VM name collision/);
          equal(f.rig.backend!(vm)!.id, id);
        }
        assert(calls(f, "deleteMachine") - deletes <= 1);
      }
      await f.rig.replace();
      const d = await f.drift();
      const at = d.findings.find((x) => x.subject.kind === "serve")!;
      assert(
        ["person", "wait", "restore"].includes(at.action),
        found(d).join("; "),
      );
      const ensures = calls(f, "ensureMachine", "deleteMachine");
      assert.notEqual((await repair(f, d.fingerprint!)).status, "verified");
      equal(calls(f, "ensureMachine", "deleteMachine"), ensures);
    },
  },

  "drift: network paths someone changed are set again": {
    needs: "operation",
    workers: building(1, 1),
    async run(f) {
      verified(await apply(f));
      const owned = f.rig.network!.owned();
      const [owner] = Object.keys(owned);
      owned[owner].pop();
      const d = await f.drift();
      assert.deepEqual(found(d), ["paths paths-differ permanent paths"]);
      const writes = f.rig.network!.writes();
      equal((await f.drift()).fingerprint, d.fingerprint);
      equal(f.rig.network!.writes(), writes);
      verified(await repair(f, d.fingerprint!));
      await ownPaths(f, ["build-0"]);
      await whole(f);
    },
  },
};
Object.assign(scenarios, drifting);

/** What a destroy may not have touched yet, or has to have removed. */
const deletes = (f: Fixture) => f.count("provider:deleteMachine");
/** Give a machine the identity of the one the controller runs on. */
async function asHub(f: Fixture, address: string) {
  const m = [f.bench.sshd, ...f.bench.machines].find((m) =>
    m.address === address
  )!;
  const file = m.dir + "/machine-id";
  const own = await Deno.readTextFile(file);
  await Deno.writeTextFile(file, await Deno.readTextFile("/etc/machine-id"));
  return () => Deno.writeTextFile(file, own);
}

const leaving: Record<string, Scenario> = {
  "destroy: stopped or failed at each step and gone on with by the next run": {
    workers: building(2, 2),
    async run(f) {
      verified(await apply(f));
      // One of the two leaves the plan: it is this cluster's all the same.
      await f.respec([{ name: "build", replicas: 1 }]);
      const plan = () => f.counted(() => destroyPlan(f.root, f.context));
      const first = await plan();
      assert.deepEqual(first.refusals, []);
      assert.deepEqual(
        first.machines.map((m) => [m.worker, m.inPlan, m.revokeTokens]),
        [["build-0", true, true], ["build-1", false, true], [
          null,
          true,
          false,
        ]],
      );
      assert.deepEqual(first.networkPaths, {
        action: "remove",
        from: ["build-0", "build-1"],
      });
      assert.deepEqual(first.notRevoked, []);
      equal(first.finalBackup.action, "none");

      // Killed before it did anything: the same plan is still the plan, and
      // the killed run's own steps are refused from then on.
      const killed = await destroyed(f, first.fingerprint, "backup");
      equal(killed.status, "progress");
      equal((await apply(f)).reason, "destroy in progress");
      const second = await destroyed(f, first.fingerprint, "worker1");
      equal(second.machines[0].result, "removed", second.reason);
      await assert.rejects(
        () => destroyWorker(f.root, { run: killed.run, slot: 1 }, f.context),
        { message: "no such destroy" },
      );
      await assert.rejects(
        () => destroyFinish(f.root, { run: killed.run }, f.context),
        { message: "no such destroy" },
      );
      equal(
        (await destroyed(f, first.fingerprint)).reason,
        "stale destroy plan",
      );

      // The end of a run whose worker steps did not come to pass removes
      // neither the member nor the serve's machine.
      const run = crypto.randomUUID();
      const { fingerprint } = await plan();
      await destroy(f.root, { run, fingerprint }, f.context);
      const early = await destroyFinish(f.root, { run }, f.context);
      equal(early.status, "pending");
      equal(early.reason, "1 workers are still to be removed");
      assert(!f.memberRemoved);
      assert(await f.rig.owned());

      // A worker that takes no login while the member runs: not drained, and
      // its tokens end all the same. Its delete is refused, and the next run
      // does not ask for them again.
      const target = (await load(f.root)).workers!["build-1"].target!;
      const machine = f.bench.machines.find((m) =>
        m.address === target.address
      )!;
      await Deno.writeTextFile(machine.authorizedKeysFile, "");
      const silent = (await plan()).machines[0];
      equal(silent.worker, "build-1");
      equal(silent.revokeTokens, true);
      assert.match(silent.reason, /does not answer over SSH|cannot reach it/);
      f.refuse = "provider:deleteMachine";
      const refused = await destroyed(f, (await plan()).fingerprint);
      equal(refused.status, "blocked");
      assert.match(refused.reason, /^worker build-1: provider: refused/);
      assert(!f.memberRemoved);
      // Then its delete takes effect, and the answer is lost.
      f.dropAfter = "provider:deleteMachine";
      const lost = await destroyed(f, (await plan()).fingerprint, "finish");
      const row = lost.machines.find((m) => m.worker === "build-1")!;
      equal(row.result, "removed", row.reason);
      const gone = await f.workerState("build-1");
      equal(gone.revoked, 1);
      equal(gone.removed, undefined);

      // The Hub does not answer: no plan. It goes away under a destroy: the
      // member stays, and so does the serve.
      const ready = await plan();
      f.down = true;
      await assert.rejects(plan);
      equal(
        (await destroyed(f, ready.fingerprint)).reason,
        "Hub unavailable",
      );
      f.down = false;
      const id = crypto.randomUUID();
      const begun = await destroy(
        f.root,
        { run: id, fingerprint: ready.fingerprint },
        f.context,
      );
      equal(begun.status, "progress", begun.reason);
      const rows = begun.machines.filter((m) => m.role === "worker");
      for (let slot = 0; slot < rows.length; slot++) {
        await destroyWorker(f.root, { run: id, slot }, f.context);
      }
      f.down = true;
      const cut = await destroyFinish(f.root, { run: id }, f.context);
      equal(cut.status, "blocked");
      equal(cut.reason, "Hub unavailable");
      equal(cut.member.result, "failed");
      assert(await f.rig.owned());
      f.down = false;

      // The member goes, then each of the two last parts fails once.
      f.refuse = "provider:setNetworkPaths";
      const paths = await destroyed(f, (await plan()).fingerprint);
      equal(paths.status, "blocked");
      equal(paths.member.result, "removed");
      equal(paths.networkPaths, "planned");
      assert(f.memberRemoved && await f.rig.owned());
      f.refuse = "provider:deleteMachine";
      const serve = await destroyed(f, (await plan()).fingerprint);
      equal(serve.status, "blocked");
      equal(serve.networkPaths, "removed");
      equal(serve.machines.at(-1)!.result, "failed");
      await ownPaths(f, []);

      const last = await plan();
      equal(last.member.action, "none");
      equal(last.networkPaths.action, "none");
      const done = await destroyed(f, last.fingerprint);
      equal(done.status, "destroyed", done.reason);
      equal(await f.rig.owned(), null);
      equal((await load(f.root)).destroyed, true);
      equal((await plan()).status, "nothing");
      equal(f.count("federation.member.remove"), 1);
    },
  },

  "destroy: a slow delete ends as pending and the next run ends it": {
    needs: "operation",
    workers: building(1, 2),
    async run(f) {
      verified(await apply(f));
      // A worker still being made when the destroy comes.
      const vm = await f.worker("build-1");
      await f.respec([{ name: "build", replicas: 2 }]);
      f.rig.operations!(vm, "running");
      equal(
        (await scale(f, (await scalePlan(f.root, f.context)).fingerprint))
          .status,
        "pending",
      );
      const plan = () => destroyPlan(f.root, f.context);
      const making = await plan();
      equal(making.machines[1].action, "delete");
      assert.match(making.machines[1].reason, /create is still running/);
      const slow = await destroyed(f, making.fingerprint, "finish");
      equal(slow.machines[1].result, "planned");
      equal(slow.machines[1].reason, "its create is still running");
      // The member stays while a worker of it may still come up.
      const early = await destroyFinish(
        f.root,
        { run: slow.run },
        f.context,
      );
      equal(early.status, "pending");
      equal(early.reason, "worker build-1: its create is still running");
      assert(!f.memberRemoved && await f.rig.owned());
      f.rig.operations!(vm, "succeeded");

      // Every delete of the serve outlasts the wait, or its answer does.
      const serve = f.vmName;
      f.rig.operations!(serve, "running");
      const first = await destroyed(f, (await plan()).fingerprint);
      equal(first.status, "pending", first.reason);
      equal(first.machines[0].worker, "build-1");
      equal(first.machines[0].result, "removed", first.machines[0].reason);
      equal(await f.rig.owned(vm), null);
      equal(first.machines.at(-1)!.result, "pending");
      assert(f.memberRemoved);
      equal((await load(f.root)).destroyed, undefined);
      const next = await plan();
      equal(next.machines.at(-1)!.action, "delete");
      assert.match(next.machines.at(-1)!.reason, /deletion is already running/);
      f.refuse = "provider:inspectOperation";
      const late = await destroyed(f, next.fingerprint);
      equal(late.status, "pending", late.reason);

      // One the provider says failed is a failure.
      f.rig.operations!(serve, "failed");
      const failed = await destroyed(f, (await plan()).fingerprint);
      equal(failed.status, "blocked");
      assert.match(failed.reason, /provider delete failed/);
      f.rig.operations!(serve, "succeeded");
      const done = await destroyed(f, (await plan()).fingerprint);
      equal(done.status, "destroyed", done.reason);
      equal(await f.rig.owned(), null);
      equal((await plan()).status, "nothing");
    },
  },

  "destroy: a worker whose create failed is left and named": {
    needs: "operation",
    workers: building(1, 2),
    async run(f) {
      verified(await apply(f));
      const vm = await f.worker("build-1");
      await f.respec([{ name: "build", replicas: 2 }]);
      f.rig.operations!(vm, "running");
      await scale(f, (await scalePlan(f.root, f.context)).fingerprint);
      f.rig.operations!(vm, "failed");
      const plan = () => destroyPlan(f.root, f.context);
      const slot = await destroyed(f, (await plan()).fingerprint, "finish");
      const row = slot.machines[1];
      equal(row.result, "left");
      assert.match(row.reason, /^its create failed/);
      // The next plan promises no delete of it.
      equal((await plan()).machines[0].action, "left");
      const done = await destroyed(f, (await plan()).fingerprint);
      equal(done.status, "destroyed", done.reason);
      equal((await plan()).status, "nothing");
    },
  },

  "destroy: a member that does not answer; the plan says what stays valid": {
    workers: building(1, 1),
    async run(f) {
      verified(await apply(f));
      // Its serve is down: nothing can be revoked there.
      await f.editMember((s) => {
        s.guest.running = false;
        s.stopped = true;
      });
      const stopped = await destroyPlan(f.root, f.context);
      assert.deepEqual(stopped.refusals, []);
      assert.deepEqual(
        stopped.notRevoked.map((r) => r.split(":")[0]),
        ["worker build-0", "the member's access and admin tokens"],
      );
      equal(stopped.machines[0].revokeTokens, false);
      // Its machine takes no login either.
      await f.bench.ssh(false);
      const wanted = await destroyPlan(f.root, f.context, {
        finalBackup: true,
      });
      assert.match(wanted.refusals[0], /^no final backup: the member does not/);
      const refused = await destroyed(f, wanted.fingerprint);
      equal(refused.status, "refused");
      equal(refused.reason, wanted.refusals[0]);
      equal(deletes(f), 0);

      const plan = await destroyPlan(f.root, f.context);
      assert.deepEqual(plan.refusals, []);
      equal(plan.notRevoked.length, 2);
      const done = await destroyed(f, plan.fingerprint);
      equal(done.status, "destroyed", done.phase + ": " + done.reason);
      assert.deepEqual(done.notRevoked, plan.notRevoked);
      equal(done.machines[0].tokens, "skipped");
      equal((await f.workerState("build-0")).removed, undefined);
      assert(f.memberRemoved);
      equal(await f.rig.owned(), null);
      equal(await f.rig.owned(await f.worker("build-0")), null);
    },
  },

  "destroy: the Hub's own machine and member are refused in the plan and before each delete":
    {
      workers: building(1, 1),
      async run(f) {
        verified(await apply(f));
        const serve = f.bench.sshd.address;
        const worker = (await load(f.root)).workers!["build-0"].target!.address;
        const plan = () => destroyPlan(f.root, f.context);
        const whole = async () => {
          equal(deletes(f), 0);
          assert(!f.memberRemoved);
          assert(await f.rig.owned());
          assert(await f.rig.owned(await f.worker("build-0")));
          equal((await f.workerState("build-0")).removed, undefined);
        };
        for (const address of [serve, worker]) {
          const back = await asHub(f, address);
          const p = await plan();
          equal(p.refusals.length, 1);
          assert.match(p.refusals[0], /the machine this Hub runs on/);
          const o = await destroyed(f, p.fingerprint);
          equal(o.status, "refused");
          equal(o.reason, p.refusals[0]);
          await whole();
          await back();
        }
        f.hubRole = "hub";
        const own = await plan();
        assert.match(own.refusals[0], /the Hub's own member/);
        equal((await destroyed(f, own.fingerprint)).status, "refused");
        f.hubRole = "member";

        // It turns out only after the plan was accepted.
        const start = async () => {
          const run = crypto.randomUUID();
          const { fingerprint } = await plan();
          const o = await destroy(f.root, { run, fingerprint }, f.context);
          equal(o.status, "progress", o.reason);
          return { run, slot: 0 };
        };
        let run = await start();
        let back = await asHub(f, worker);
        const kept = await destroyWorker(f.root, run, f.context);
        equal(kept.status, "blocked");
        assert.match(kept.reason, /the machine this Hub runs on/);
        equal(
          (await destroyFinish(f.root, run, f.context)).status,
          "blocked",
        );
        await whole();
        await back();

        run = await start();
        const gone = await destroyWorker(f.root, run, f.context);
        equal(gone.machines[0].result, "removed", gone.reason);
        back = await asHub(f, serve);
        const held = await destroyFinish(f.root, run, f.context);
        equal(held.status, "blocked");
        assert.match(held.reason, /the machine this Hub runs on/);
        await back();
        run = await start();
        f.hubRole = "hub";
        const listed = await destroyFinish(f.root, run, f.context);
        equal(listed.status, "blocked");
        assert.match(listed.reason, /the Hub's own member/);
        equal(deletes(f), 1);
        assert(!f.memberRemoved && await f.rig.owned());
        f.hubRole = "member";
        const done = await destroyed(f, (await plan()).fingerprint);
        equal(done.status, "destroyed", done.reason);
      },
    },

  "destroy: a final backup that fails removes nothing; backups go only when chosen":
    {
      async run(f) {
        verified(await apply(f));
        const dir = f.root + "/backups";
        await Deno.mkdir(dir, { mode: 0o700 });
        const files = ["damaged.backup", "half.backup.part"];
        for (const name of files) {
          await Deno.writeTextFile(dir + "/" + name, "x", { mode: 0o600 });
        }
        await Deno.writeTextFile(dir + "/notes", "not a backup");
        const plan = (choice = {}) => destroyPlan(f.root, f.context, choice);
        const keep = await plan();
        assert.deepEqual(
          keep.backups.map((b) => [b.file, b.action]),
          files.map((name) => [name, "keep"]),
        );
        const last = await plan({ finalBackup: true });
        equal(last.finalBackup.action, "take");
        assert.notEqual(last.fingerprint, keep.fingerprint);
        // This member can make none, whichever step comes to it first.
        for (const step of [destroyBackup, destroyFinish]) {
          const run = crypto.randomUUID();
          const { fingerprint } = await plan({ finalBackup: true });
          const o = await destroy(f.root, { run, fingerprint }, f.context);
          equal(o.finalBackup.result, "planned", o.reason);
          await step(f.root, { run }, f.context);
          const end = step === destroyFinish
            ? null
            : await destroyFinish(f.root, { run }, f.context);
          if (end) {
            equal(end.status, "blocked");
            equal(end.finalBackup.result, "failed");
            assert.match(end.reason, /^final backup: /);
          }
          equal((await load(f.root)).destroying, undefined);
          equal(deletes(f), 0);
          assert(!f.memberRemoved && await f.rig.owned());
        }
        const done = await destroyed(f, (await plan()).fingerprint);
        equal(done.status, "destroyed", done.reason);
        for (const name of files) assert(await exists(dir + "/" + name));
        equal((await plan()).status, "nothing");
        // They can go later, by a plan that says so.
        const purge = await plan({ backups: "delete" });
        equal(purge.status, "planned");
        assert(purge.backups.every((b) => b.action === "delete"));
        const purged = await destroyed(f, purge.fingerprint);
        equal(purged.status, "destroyed", purged.reason);
        for (const name of files) assert(!await exists(dir + "/" + name));
        assert(await exists(dir + "/notes"));
        equal((await plan({ backups: "delete" })).status, "nothing");
      },
    },
};
Object.assign(scenarios, leaving);
