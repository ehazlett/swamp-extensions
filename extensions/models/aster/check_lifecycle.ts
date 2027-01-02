/**
 * The lifecycle rows of the revisions acceptance (check_revisions.ts): every
 * operation of a cluster through the shipped Aster workflows, as a person at
 * the CLI runs them, each with a refusal, a failure part way and its retry.
 *
 * - `nox: lifecycle`: the simulation: scale, repair, the fleet's refresh and
 *   the destroy's choices.
 * - `live: upgrade`, `live: data`: the cluster's live mode (a real Hub serve,
 *   a real member): upgrades and going back; backup, restore, rotation and a
 *   destroy with a final backup.
 */
import assert from "node:assert/strict";
import type { Fixture } from "../swamp/cluster/fixture.ts";
import type { LiveCase } from "../swamp/cluster/live_fixture.ts";
import { newest, release } from "../swamp/serve/state.ts";
import {
  type Driver,
  latest,
  propose,
  REVISIONS,
  workflow,
} from "./check_revisions.ts";
import type { ReviewRecord, RunRecord } from "./revision.ts";

interface Pool {
  name: string;
  replicas: number;
  labels: Record<string, string>;
}
/** The bed a row runs on: the simulation's fixture, or a live case. */
export interface Rowed {
  f?: Fixture;
  c?: LiveCase;
}
export interface LifecycleRow {
  title: string;
  pools: Pool[];
  upTo?: Record<string, number>;
  run(bed: Rowed & { d: Driver; spec(pools: Pool[]): unknown }): Promise<void>;
}

const equal: typeof assert.equal = assert.equal;
const STALE = "0".repeat(64);
const [OLD, NEW] = [release.version, newest.version];

interface Finding {
  subject: { kind: string; name?: string };
  cause: string;
}
interface Seen {
  runId: string;
  inspection: Record<string, unknown> | null;
  drift: {
    status: string;
    reason: string;
    repair: string;
    fingerprint: string;
    findings: Finding[];
    credentials: { of: string; kind: string }[];
  };
  backups: { backups: { id: string }[] };
}

/** What a person does with one cluster, and what the records say of it. */
function operator(d: Driver) {
  const input = { cluster: d.cluster };
  const record = <T>(name: string) =>
    latest(d, REVISIONS, name) as Promise<T | null>;
  return {
    desired: async () =>
      (await record<{ state: string; revision: number }>(
        "authoritative-" + d.cluster,
      ))!,
    /** One operation to its end: its run record, held to the workflow's end. */
    async run(name: string, inputs: Record<string, unknown> = {}) {
      const w = await workflow(d, "aster-cluster-" + name, {
        ...input,
        ...inputs,
      });
      const r = await record<RunRecord>(`run-${d.cluster}-${w.id}`);
      assert(r, name + " left no run record");
      equal(r.kind, name);
      assert(r.finishedAt, name + " is still running");
      equal(
        w.status,
        r.status === "verified" || name === "destroy" && r.status === "pending"
          ? "succeeded"
          : "failed",
        name + ": " + r.status + " " + r.reason,
      );
      return r;
    },
    async review(
      kind: "scale" | "upgrade" | "rotate",
      inputs: Record<string, unknown> = {},
    ) {
      const w = await workflow(d, `aster-cluster-${kind}-plan`, {
        ...input,
        ...inputs,
      });
      const r = await record<ReviewRecord>(`${kind}-plan-${d.cluster}`);
      assert(r, "no plan record");
      equal(r.runId, w.id);
      equal(
        w.status,
        ["planned", "nothing"].includes(r.status) ? "succeeded" : "failed",
        r.reason,
      );
      return r as ReviewRecord & { plan: Record<string, unknown> };
    },
    async refresh(inputs: Record<string, unknown> = {}) {
      const w = await workflow(d, "aster-cluster-refresh", {
        ...input,
        ...inputs,
      });
      equal(w.status, "succeeded");
      const o = await record<Seen>("observation-" + d.cluster);
      equal(o?.runId, w.id);
      return o!;
    },
    async destroyPlan(inputs: Record<string, unknown> = {}) {
      const w = await workflow(d, "aster-cluster-destroy-plan", {
        ...input,
        ...inputs,
      });
      equal(w.status, "succeeded");
      return (await record<{
        status: string;
        fingerprint: string;
        plan: {
          refusals: string[];
          retention: { finalBackup: boolean; backups: string };
          backups: { id: string; action: string }[];
        };
      }>("destroy-plan-" + d.cluster))!;
    },
    /** A workflow that stops before it records anything. */
    async stopped(name: string, inputs: Record<string, unknown>) {
      const w = await workflow(d, "aster-cluster-" + name, {
        ...input,
        ...inputs,
      });
      equal(w.status, "failed");
      equal(await record(`run-${d.cluster}-${w.id}`), null);
    },
  };
}

const ended = (r: RunRecord, status: string, outcome: string | null) =>
  assert.deepEqual(
    [r.status, r.outcome],
    [status, outcome],
    r.phase + ": " + r.reason,
  );

const build = (replicas: number): Pool => ({
  name: "build",
  replicas,
  labels: {},
});

export const lifecycleRows: Record<string, LifecycleRow> = {
  "nox: lifecycle": {
    title: "scale and repair from a reviewed plan, each refused when stale, " +
      "stopped part way and gone on with; the fleet's refresh; a destroy " +
      "the cluster refuses leaves its desired state as it was",
    pools: [build(1)],
    upTo: { build: 2 },
    async run({ d, f, spec }) {
      const o = operator(d);
      const fail = (what: Record<string, string>) =>
        Deno.writeTextFile(
          f!.workersDir + "/control.json",
          JSON.stringify({ fail: what }),
        );
      await propose(d, spec([build(1)]));
      await o.run("apply");
      const whole = await o.refresh();
      equal(whole.drift.status, "clean", JSON.stringify(whole.drift));
      assert(whole.drift.credentials.length > 0);
      assert(whole.inspection);
      assert.deepEqual(whole.backups.backups, []);

      // One worker more: the revision first, then its plan, then the scale.
      equal((await o.review("scale")).status, "nothing");
      await propose(d, spec([build(2)]));
      const plan = await o.review("scale");
      equal(plan.status, "planned");
      equal(plan.revision, 2);
      assert.deepEqual(
        (plan.plan.changes as { name: string; action: string }[]).map((w) => [
          w.name,
          w.action,
        ]),
        [["build-0", "keep"], ["build-1", "add"]],
      );
      const stale = await o.run("scale", { fingerprint: STALE });
      ended(stale, "refused", "blocked");
      equal(stale.reason, "stale plan");
      await fail({ "build-1:connect": "unit-failed" });
      const half = await o.run("scale", { fingerprint: plan.fingerprint });
      ended(half, "blocked", "blocked");
      assert.match(half.reason, /build-1/);
      equal(half.revision, 2);
      await fail({});
      const done = await o.run("scale", { fingerprint: plan.fingerprint });
      ended(done, "verified", "verified");
      equal((await o.review("scale")).status, "nothing");

      // A worker stops: the report says so, and a repair starts it again.
      await f!.editWorker("build-0", (w) => w.started = false);
      const drift = (await o.refresh()).drift;
      equal(drift.status, "drift");
      equal(drift.repair, "available");
      assert.deepEqual(drift.findings.map((x) => x.cause), ["stopped"]);
      const old = await o.run("repair", { fingerprint: STALE });
      ended(old, "refused", "blocked");
      equal(old.reason, "stale report");
      await fail({ "build-0:connect": "unit-failed" });
      const broken = await o.run("repair", { fingerprint: drift.fingerprint });
      // It may pass: tried three times, then left for the same command.
      ended(broken, "pending", "pending");
      await fail({});
      const mended = await o.run("repair", { fingerprint: drift.fingerprint });
      ended(mended, "verified", "verified");

      // Every present cluster, by one workflow without a schedule.
      const fleet = await workflow(d, "aster-fleet-refresh", {});
      equal(fleet.status, "succeeded");
      const after = await latest(
        d,
        REVISIONS,
        "observation-" + d.cluster,
      ) as unknown as Seen;
      equal(after.drift.status, "clean", JSON.stringify(after.drift));

      // What to keep reaches the cluster; left out, it is the cluster's own
      // default: a simulated member has nothing to back up.
      const chosen = await o.destroyPlan({
        finalBackup: true,
        backups: "delete",
      });
      assert.deepEqual(chosen.plan.retention, {
        finalBackup: true,
        backups: "delete",
      });
      const yes = await o.destroyPlan();
      assert.deepEqual(yes.plan.refusals, []);
      assert.deepEqual(yes.plan.retention, {
        finalBackup: false,
        backups: "keep",
      });
      // The cluster changed since: it refuses the destroy itself, and desired
      // state is put back.
      await f!.rig.lose(await f!.worker("build-1"));
      const late = await o.run("destroy", { fingerprint: yes.fingerprint });
      ended(late, "refused", "refused");
      equal(late.reason, "stale destroy plan");
      assert.deepEqual(
        [(await o.desired()).state, (await o.desired()).revision],
        ["present", 2],
      );
      const last = await o.destroyPlan();
      ended(
        await o.run("destroy", { fingerprint: last.fingerprint }),
        "verified",
        "destroyed",
      );
      equal((await o.desired()).state, "absent");
      equal(await d.rig.owned(), null);
      await o.stopped("backup", {});
    },
  },

  "live: upgrade": {
    title: "nothing to upgrade, a serve that fails goes back, a worker that " +
      "does not come back leaves it open: other operations are refused, then " +
      "back, and then upgraded",
    pools: [build(1)],
    async run({ d, c, spec }) {
      const o = operator(d);
      await propose(d, spec([build(1)]));
      ended(await o.run("apply"), "verified", "verified");
      // The cluster's own build: nothing to do.
      equal((await o.review("upgrade")).status, "nothing");
      const unknown = await o.review("upgrade", {
        build: "20270102.030405.0-sha.0123abcd",
      });
      equal(unknown.status, "refused");
      equal(unknown.reason, "unsupported pinned version");
      await c!.giveNext();
      const due = async () => {
        const p = await o.review("upgrade", { build: NEW });
        equal(p.status, "planned", p.reason);
        assert.deepEqual(p.plan.upgrade, { from: OLD, to: NEW });
        return { fingerprint: p.fingerprint! };
      };
      ended(
        await o.run("upgrade", { fingerprint: STALE }),
        "refused",
        "refused",
      );

      await c!.arm("no-start-new");
      const failed = await o.run("upgrade", await due());
      ended(failed, "failed", "rolled-back");
      assert.deepEqual(await c!.binaries(), [OLD, OLD]);

      const dir = await c!.workerDir("build-0");
      await Deno.writeTextFile(dir + "/systemd/no-start", "");
      const held = await due();
      const open = await o.run("upgrade", held);
      ended(open, "blocked", "blocked");
      assert.match(open.reason, /build-0/);
      equal(open.fingerprint, held.fingerprint);
      // Nothing else changes the cluster now, and each says why.
      const seen = await o.refresh();
      equal(seen.drift.status, "refused");
      equal(seen.drift.reason, "upgrade in progress");
      const scale = await o.review("scale");
      equal(scale.status, "refused");
      equal(scale.reason, "upgrade in progress");
      const backup = await o.run("backup");
      equal(backup.status, "failed");
      equal(backup.reason, "upgrade in progress");
      const doomed = await o.destroyPlan();
      assert.match(doomed.plan.refusals[0], /an upgrade is open/);
      await o.stopped("destroy", { fingerprint: doomed.fingerprint });
      equal((await o.desired()).state, "present");

      const back = await o.run("upgrade", { ...held, back: true });
      ended(back, "verified", "rolled-back");
      assert.deepEqual(back.request, { back: true });
      assert.deepEqual(await c!.binaries(), [OLD, OLD]);
      ended(await o.run("upgrade", await due()), "verified", "upgraded");
      assert.deepEqual(await c!.binaries(), [NEW, NEW]);
      // An apply, and a plan that names no build, leave the build alone.
      ended(await o.run("apply"), "verified", "verified");
      equal((await o.review("upgrade")).status, "nothing");
      const after = (await o.refresh({ expiresWithinDays: 0 })).drift;
      equal(after.status, "clean", JSON.stringify(after.findings));
    },
  },

  "live: data": {
    title:
      "backups listed and restored, one that fails put back; credentials " +
      "rotated from a reviewed plan; a destroy stops when its final backup " +
      "fails, and keeps it when it does not",
    pools: [build(1)],
    async run({ d, c, spec }) {
      const o = operator(d);
      await propose(d, spec([build(1)]));
      ended(await o.run("apply"), "verified", "verified");
      ended(await o.run("backup"), "verified", "stored");
      const [first] = (await o.refresh()).backups.backups;
      assert(first);
      const none = await o.run("restore", { backup: crypto.randomUUID() });
      equal(none.status, "refused");
      await c!.arm("no-start");
      const reverted = await o.run("restore", { backup: first.id });
      ended(reverted, "failed", "reverted");
      const restored = await o.run("restore", { backup: first.id });
      ended(restored, "verified", "restored");
      assert.deepEqual(restored.request, {
        backup: first.id,
        newMachine: false,
      });

      const kinds = ["member-tokens", "worker-tokens"];
      const none2 = await o.review("rotate", { kinds: ["certificate"] });
      equal(none2.status, "nothing");
      const plan = await o.review("rotate", { kinds });
      equal(plan.status, "planned");
      // Another choice than the one reviewed.
      ended(
        await o.run("rotate", { fingerprint: plan.fingerprint }),
        "refused",
        "refused",
      );
      const rotated = await o.run("rotate", {
        fingerprint: plan.fingerprint,
        kinds,
      });
      ended(rotated, "verified", "rotated");
      assert.deepEqual(rotated.request, { kinds });
      const seen = (await o.refresh({ expiresWithinDays: 0 })).drift;
      equal(seen.status, "clean", JSON.stringify(seen.findings));
      // This bed's certificates last two days: the default names them.
      assert.deepEqual(
        (await o.refresh()).drift.findings.map((
          x,
        ) => [x.subject.name, x.cause]),
        [
          ["serve tls-certificate", "expires-soon"],
          ["serve tls-ca", "expires-soon"],
        ],
      );

      // Kept unless told otherwise, and without the final backup nothing goes.
      const reviewed = await o.destroyPlan();
      assert.deepEqual(reviewed.plan.retention, {
        finalBackup: true,
        backups: "keep",
      });
      await c!.arm("disk-full");
      const stopped = await o.run("destroy", {
        fingerprint: reviewed.fingerprint,
      });
      ended(stopped, "blocked", "blocked");
      assert.match(stopped.reason, /final backup/);
      assert(await d.rig.owned());
      const again = await o.destroyPlan({ backups: "delete" });
      assert.deepEqual(
        again.plan.backups.filter((b) => b.id === first.id).map((b) =>
          b.action
        ),
        ["delete"],
      );
      const gone = await o.run("destroy", { fingerprint: again.fingerprint });
      ended(gone, "verified", "destroyed");
      equal(await d.rig.owned(), null);
      // The final one is what is left.
      const left = await latest(d, d.cluster, "destroy-" + gone.runId) as {
        finalBackup: { result: string; id: string };
      };
      equal(left.finalBackup.result, "taken");
      equal((await o.desired()).state, "absent");
    },
  },
};
