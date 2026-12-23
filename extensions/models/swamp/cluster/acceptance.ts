/**
 * The eight first-milestone acceptance scenarios. `check_acceptance.ts` runs each of them in the
 * harness sandbox, through the swamp CLI and the shipped `cluster-apply`
 * workflow, once for every provider rig.
 *
 * One body per row. A body sees a {@link Bed}: the cluster behavior of one
 * provider behavior, what the Hub, the member and the sshd saw, and the
 * provider's backend behind the rig's interface (rigs.ts). It never reads
 * which provider that is.
 */
import type { Drift } from "./finding.ts";
import assert from "node:assert/strict";
import {
  clusterName,
  machineName,
  networkPathsRecord,
} from "../../provider/contract/contract.ts";
import type { Fixture } from "./fixture.ts";
import {
  load,
  type Observation,
  releaseReconciled,
  type ScalePlan,
} from "./state.ts";
import { workerIdentity } from "./validation.ts";

const equal: typeof assert.equal = assert.equal;

/** The member operations that change nothing on the machine. */
const READS = ["inspect", "stat", "access", "probe", "version", "measure"];
/** The member's own CLI: validating, running and reading the smoke run. */
const CLI = "member";

export interface Proposal {
  action: "create" | "resume" | "reuse";
  vmName: string;
  fingerprint: string;
  serve: { execution: string; cpus: number; memoryMb: number; diskGb: number };
  workers: {
    name: string;
    pool: string;
    ordinal: number;
    vmName: string;
    action: "create" | "resume" | "reuse";
  }[];
}

export interface AuditReport {
  /** Files read under the sandbox, the committed fixtures and both together. */
  files: number;
  fixtures: number;
  /** The names of the secrets looked for. Never a value. */
  secrets: string[];
  /** Characters of CLI output read. */
  printed: number;
}

export interface Bed {
  readonly f: Fixture;
  /** `swamp behavior run <cluster> plan`. */
  plan(): Promise<Proposal>;
  /** Every proposal the cluster behavior has on record. */
  proposals(): Promise<Proposal[]>;
  /** One `swamp workflow run` of `cluster-apply`, to its end. */
  apply(fingerprint?: string): Promise<Observation>;
  /** Start an apply and kill its swamp process when the member reaches `op`. */
  interrupt(op: string): Promise<void>;
  /** `swamp behavior run <cluster> scalePlan`. */
  scalePlan(): Promise<ScalePlan>;
  /** One `swamp workflow run` of `cluster-scale`, to its end. */
  scale(fingerprint: string): Promise<Observation>;
  /** One `swamp workflow run` of `cluster-inspect`: its report. */
  drift(): Promise<Drift>;
  /** One `swamp workflow run` of `cluster-repair`, to its end. */
  repair(fingerprint: string): Promise<Observation>;
  /** Start a scale and, once `when` resolves, have swamp cancel its run. */
  cancelScale(fingerprint: string, when: () => Promise<void>): Promise<void>;
  /** The logins the sshd has accepted so far. */
  logins(): Promise<number>;
  /** A run's history, read on the member with its own CLI. */
  memberRun(id: string): Promise<{
    status: string;
    jobs: { steps: Record<string, unknown>[] }[];
  }>;
  /** The secret scan of everything the runs left and printed. */
  audit(): Promise<AuditReport>;
  /** Put each secret where the scan reads and expect the scan to find it. */
  planted(): Promise<number>;
}

export interface Acceptance {
  /** The row of the acceptance table. */
  row: string;
  /** Worker pools for this row's cluster (Fixture.open). */
  workers?: Parameters<typeof Fixture.open>[4];
  /**
   * The names of several clusters that share one provider behavior, one fleet
   * and one worker behavior, each with the pools of `workers`
   * (Fixture.openShared). Unset: one cluster.
   */
  clusters?: string[];
  /** `bed` is the first cluster's; `beds` has every cluster's, in order. */
  run(bed: Bed, beds: Bed[]): Promise<void>;
}

/** The distributed example's pools, at the size this harness can hold. */
export const distributed: NonNullable<Acceptance["workers"]> = {
  execution: "remote-only",
  pools: [
    { name: "general", replicas: 1, labels: {} },
    { name: "build", replicas: 2, labels: { role: "build" } },
    { name: "deploy", replicas: 1, labels: { role: "deploy" } },
  ],
};
const WORKERS = ["general-0", "build-0", "build-1", "deploy-0"];

export const verified = (o: Observation, what: string) =>
  equal(o.status, "verified", what + ": " + o.phase + " " + o.reason);
const ops = async (f: Fixture, op: string) =>
  (await f.memberOps()).filter((x) => x === op).length;
/** What was installed, configured, joined or started on the member. */
export const writes = async (f: Fixture) =>
  (await f.memberOps()).filter((op) => !READS.includes(op) && op !== CLI);

/**
 * On a provider that manages the network: the cluster's rule set lets exactly
 * these workers reach its serve, or is not there without any. Elsewhere the
 * provider says the paths are the operator's.
 */
export async function ownPaths(f: Fixture, workers: string[]) {
  const owner = await clusterName(f.environment);
  const wanted = await Promise.all(workers.map(async (name) => {
    const at = name.lastIndexOf("-");
    const vm = await machineName(
      workerIdentity(
        f.environment,
        name.slice(0, at),
        Number(name.slice(at + 1)),
      ),
    );
    return { from: "vm:" + vm, to: "vm:" + f.vmName, ports: "tcp 9443" };
  }));
  const said = await f.bench.record(
    f.rig.behavior,
    "networkPaths",
    await networkPathsRecord(f.environment),
  ) as { status: string; paths: unknown[] } | null;
  equal(said?.paths.length, wanted.length, "the provider's record");
  if (f.rig.network) {
    assert.deepEqual(
      f.rig.network.owned()[owner] ?? [],
      wanted,
      f.environment.cluster + "'s network rules",
    );
  } else equal(said?.status, "unmanaged");
}

/** Every cluster verified, with its own machines and records only. */
export async function ownResults(
  applied: Observation[],
  beds: { f: Fixture }[],
  names: string[],
) {
  for (const [i, o] of applied.entries()) {
    const { f } = beds[i];
    const at = f.environment.cluster + " ";
    verified(o, at + "apply");
    await ownPaths(f, names);
    equal(o.vmName, f.vmName);
    equal(o.providerId, await f.rig.owned());
    assert.deepEqual(o.workers.map((w) => w.name), names);
    for (const w of o.workers) {
      equal(w.status, "verified", at + w.name + ": " + w.reason);
      equal(w.providerId, await f.rig.owned(w.vmName), at + w.name);
      // The machine id is the one this cluster's own worker keeps.
      const state = await f.workerState(w.name);
      equal(w.machineId, state.machineId, at + w.name + "'s machine id");
      equal(state.starts, 1, at + w.name);
    }
    for (const p of o.placements) {
      const w = o.workers.find((x) => x.name === p.worker);
      equal(p.status, "verified", at + p.pool + ": " + p.reason);
      equal(p.digest, w?.digest, at + p.pool);
    }
  }
  // No machine, provider id or measurement of one is the other's.
  const every = applied.flatMap((o) => [
    o.providerId,
    ...o.workers.flatMap((w) => [w.providerId, w.machineId, w.digest]),
  ]);
  assert(every.every(Boolean));
  equal(new Set(every).size, every.length, "a machine in two clusters");
}

/** swamp's wait for a behavior's lock in the busy row (60 s by default). */
const LOCK_WAIT_MS = 5000;
/** How long one call then holds a shared behavior: longer than that wait. */
const HOLD_MS = 7000;

export const acceptance: Record<string, Acceptance> = {
  "plan on an empty environment": {
    row: "Exactly one machine proposed and zero writes",
    async run({ f, plan, proposals, logins }) {
      const journal = await load(f.root);
      const member = await f.memberState();
      const seen = await logins();
      const first = await plan();
      const again = await plan();
      // One machine, the cluster's, and it would be made.
      equal(first.action, "create");
      equal(first.vmName, f.vmName);
      assert.deepEqual(first.serve, { execution: "local", ...f.rig.serve });
      assert.deepEqual(await proposals(), [again]);
      equal(again.fingerprint, first.fingerprint);
      // Zero writes: at the provider's backend, at the sshd, at the Hub, on
      // the member and in the controller's journal.
      assert.deepEqual(await f.rig.creates(), []);
      equal(await f.rig.made(), 0);
      equal(await f.rig.owned(), null);
      equal(await logins(), seen);
      assert.deepEqual(await f.memberOps(), []);
      equal(f.count("federation.token.create"), 0);
      assert.deepEqual(await f.memberState(), member);
      assert.deepEqual(await load(f.root), journal);
    },
  },

  "first apply": {
    row: "One owned machine, one new online member, zero remote workers, " +
      "a successful local smoke run",
    async run({ f, plan, apply, memberRun }) {
      assert(!(await f.memberState()).accepted, "the Hub knew the member");
      const o = await apply((await plan()).fingerprint);
      verified(o, "first apply");
      assert(o.simulated && o.synthetic);
      // One machine, and it is the provider's own for this cluster.
      equal(await f.rig.made(), 1);
      assert(o.providerId && o.machineId);
      equal(await f.rig.owned(), o.providerId);
      // One new member, online at the Hub, enrolled once.
      equal(o.memberId, f.memberId);
      equal(o.enrollment, "verified");
      equal(o.visibility, "verified");
      equal(f.count("federation.token.create"), 1);
      equal(await ops(f, "join"), 1);
      equal(await ops(f, "start"), 1);
      const member = await f.memberState();
      assert(member.accepted && member.guest.running);
      equal(member.guest.link, "joined");
      // Zero remote workers: none was asked for, the serve does not run
      // remote-only, and no step of the smoke run names a worker.
      const desired = JSON.parse(
        await Deno.readTextFile(f.root + "/desired.json"),
      );
      assert.deepEqual(desired.clusters[0].workerPools, []);
      const unit = await Deno.readTextFile(f.memberRoot + "/unit");
      assert(!unit.includes("remote-only") && !unit.includes("worker"));
      // A local smoke run that succeeded, read back on the member by its ID,
      // and measured again there to be the same machine.
      equal(o.smoke, "verified");
      equal(o.placement, "verified");
      assert(o.smokeRunId && o.marker && o.digest);
      const history = await memberRun(o.smokeRunId);
      equal(history.status, "succeeded");
      const steps = history.jobs.flatMap((job) => job.steps);
      equal(steps.length, 1);
      for (const key of ["worker", "workerId", "workerName", "placement"]) {
        assert(!(key in steps[0]), "the smoke step has a " + key);
      }
      assert.deepEqual(steps[0].outputs, {
        marker: o.marker,
        digest: o.digest,
      });
    },
  },

  "repeat apply": {
    row: "Same machine and member identity, no create or claim, " +
      "no duplicate enrollment",
    async run({ f, apply }) {
      const first = await apply();
      verified(first, "first apply");
      const creates = await f.rig.creates();
      const joined = (await f.memberState()).nativeJoin;
      const changes = await writes(f);
      const again = await apply();
      verified(again, "repeat apply");
      for (
        const key of [
          "machineId",
          "providerId",
          "providerBinding",
          "memberId",
          "operationId",
          "vmName",
        ] as const
      ) equal(again[key], first[key], key);
      // No create and no claim: the backend saw no new one.
      assert.deepEqual(await f.rig.creates(), creates);
      equal(await f.rig.made(), 1);
      equal(await f.rig.owned(), first.providerId);
      // No second enrollment, and nothing installed or started again.
      equal(f.count("federation.token.create"), 1);
      equal((await f.memberState()).nativeJoin, joined);
      assert.deepEqual(await writes(f), changes);
      // It did run again: a new smoke run on the same member.
      assert.notEqual(again.smokeRunId, first.smokeRunId);
      assert.notEqual(again.applyRunId, first.applyRunId);
    },
  },

  "lost create response": {
    row: "Recover the existing machine or stop with an explicit ambiguity " +
      "error",
    async run({ f, apply }) {
      const { faults, ends, reason } = f.rig.lostCreate;
      const stopped: Observation[] = [];
      for (const fault of faults) {
        await fault.arrange();
        let o: Observation;
        try {
          o = await apply();
        } finally {
          await fault.clear();
        }
        equal(o.status, "blocked", fault.name + ": " + o.reason);
        assert.match(o.reason, reason, fault.name);
        equal(o.placement, "unchecked");
        stopped.push(o);
        equal(await f.rig.made(), fault.held, fault.name);
        // Nothing ran on a machine the cluster was never told it has.
        assert.deepEqual(await f.memberOps(), [], fault.name);
      }
      const creates = await f.rig.creates();
      const next = await apply();
      if (ends === "recovered") {
        // The machine of the lost answer is the one the cluster gets.
        verified(next, "apply after the lost answer");
        assert.deepEqual(await f.rig.creates(), creates);
        equal(await f.rig.owned(), next.providerId);
      } else {
        // The provider said it cannot know. From then on the machine is for
        // an operator, whatever shows up under its name.
        assert.match(stopped[0].reason, /ambiguous/);
        for (const o of [next, await apply()]) {
          equal(o.status, "blocked", o.reason);
          assert.match(o.reason, reason);
          equal(o.placement, "unchecked");
        }
        assert.deepEqual(await f.rig.creates(), creates);
        equal(await f.rig.owned(), null);
        assert.deepEqual(await f.memberOps(), []);
        equal(f.count("federation.token.create"), 0);
      }
      equal(await f.rig.made(), 1);
    },
  },

  "interrupted bootstrap": {
    row: "Resume on the same machine without creating or claiming a second",
    async run({ f, apply, interrupt }) {
      // The swamp process of the apply dies while the member joins the Hub.
      await interrupt("join");
      const left = await load(f.root);
      assert(left.owner && left.binding && left.providerId);
      equal(left.attempt?.phase, "bootstrap");
      equal(await f.rig.made(), 1);
      const creates = await f.rig.creates();
      // Its claim stands: a new apply does not take it over.
      const busy = await apply();
      equal(busy.status, "blocked");
      equal(busy.reason, "controller busy");
      assert.deepEqual(await load(f.root), left);
      // The operator saw the executor gone, and releases exactly that claim.
      await releaseReconciled(f.root, left.owner.run, left.owner.generation);
      const resumed = await apply();
      verified(resumed, "apply after the interruption");
      equal(resumed.machineId, left.binding.machineId);
      equal(resumed.providerId, left.providerId);
      assert.deepEqual(await f.rig.creates(), creates);
      equal(await f.rig.made(), 1);
      equal(await f.rig.owned(), left.providerId);
      // One enrollment: one token, and what was installed stayed.
      equal(f.count("federation.token.create"), 1);
      equal(resumed.memberId, f.memberId);
      for (const op of ["prepare", "repo", "mint", "start"]) {
        equal(await ops(f, op), 1, op);
      }
    },
  },

  "unowned machine with the same name": {
    row: "Stop before modification and report the collision",
    async run({ f, apply }) {
      for (const collision of f.rig.collisions) {
        await collision.arrange();
        try {
          const member = await f.memberState();
          let creates: string[] | undefined;
          for (let attempt = 0; attempt < 2; attempt++) {
            const o = await apply();
            equal(o.status, "blocked", collision.name + ": " + o.reason);
            assert.match(o.reason, collision.reason, collision.name);
            equal(o.smokeRunId, null);
            equal(o.memberId, null);
            // Nothing was changed on the machine or at the Hub.
            assert.deepEqual(await writes(f), [], collision.name);
            assert.deepEqual(await f.memberState(), member, collision.name);
            equal(f.count("federation.token.create"), 0);
            equal(await f.rig.made(), collision.held, collision.name);
            // The first stop wrote whatever record there is. The second
            // finds it and writes nothing more.
            if (creates) assert.deepEqual(await f.rig.creates(), creates);
            creates = await f.rig.creates();
          }
          await assert.rejects(() => Deno.stat(f.memberRoot));
        } finally {
          await collision.clear();
        }
      }
      // With the other one gone the same cluster applies cleanly.
      verified(await apply(), "apply after the collisions");
      equal(await f.rig.made(), 1);
    },
  },

  "Hub unavailable": {
    row: "Machine preserved, enrollment or visibility pending",
    async run({ f, apply, logins }) {
      // The Hub goes away once the machine is there and reached.
      f.downAfterLogin = await logins();
      const first = await apply();
      equal(first.status, "pending", first.phase + ": " + first.reason);
      equal(first.enrollment, "pending");
      equal(first.reason, "enrollment hub-unavailable");
      assert(first.machineId && first.providerId);
      equal(first.memberId, null);
      const creates = await f.rig.creates();
      equal(await f.rig.made(), 1);
      equal(await f.rig.owned(), first.providerId);
      // Still away: nothing is made again and nothing is taken down.
      const waiting = await apply();
      equal(waiting.status, "pending");
      equal(waiting.enrollment, "pending");
      equal(waiting.reason, "Hub unavailable");
      assert.deepEqual(await f.rig.creates(), creates);
      equal(await f.rig.owned(), first.providerId);
      equal(f.count("federation.token.create"), 0);
      f.down = false;
      const enrolled = await apply();
      verified(enrolled, "apply with the Hub back");
      equal(enrolled.machineId, first.machineId);
      // Away again, with the member enrolled: its visibility is pending.
      f.down = true;
      const hidden = await apply();
      equal(hidden.status, "pending");
      equal(hidden.visibility, "pending");
      equal(hidden.memberId, enrolled.memberId);
      equal(hidden.machineId, first.machineId);
      equal(hidden.smokeRunId, null);
      assert.deepEqual(await f.rig.creates(), creates);
      equal(await f.rig.owned(), first.providerId);
      assert((await f.memberState()).guest.running);
      equal((await load(f.root)).owner, null);
      f.down = false;
      verified(await apply(), "apply with the Hub back again");
      equal(await f.rig.made(), 1);
      equal(f.count("federation.token.create"), 1);
    },
  },

  "credential handling": {
    row: "No secret in data, logs, outputs, plans or fixtures",
    async run({ f, plan, apply, audit, planted }) {
      await plan();
      verified(await apply(), "first apply");
      verified(await apply(), "repeat apply");
      // The secrets did arrive: each is in its private file on the member.
      const { secrets } = f.bench;
      const expected: Record<string, string> = {
        club: secrets.club,
        signin: "SWAMP_SIGNIN_TOKEN=" + secrets.signin + "\n",
        key: secrets.key,
        cert: secrets.cert,
        ca: secrets.ca,
        access: secrets.access,
      };
      for (const [name, value] of Object.entries(expected)) {
        const path = f.memberRoot + "/" + name;
        equal(await Deno.readTextFile(path), value, name);
        equal((await Deno.stat(path)).mode! & 0o777, 0o600, name);
      }
      // The join token was used once and removed.
      equal(f.count("federation.token.create"), 1);
      await assert.rejects(() => Deno.stat(f.memberRoot + "/join"));
      // And they are nowhere else.
      const report = await audit();
      for (
        const name of ["join", "club", "signin", "access", "key", "fleet key"]
      ) assert(report.secrets.includes(name), name + " was not looked for");
      assert(
        report.secrets.some((name) => name.startsWith("vault ")),
        "the vault's secrets were not looked for",
      );
      assert(report.files > 200 && report.fixtures > 50 && report.printed > 0);
      // The scan does find a secret that is there.
      assert(await planted() > 20);
    },
  },

  "plan with worker pools": {
    row: "The serve and every worker replica proposed, zero writes",
    workers: distributed,
    async run({ f, plan, logins }) {
      const seen = await logins();
      const first = await plan();
      equal(first.action, "create");
      equal(first.serve.execution, "remote-only");
      assert.deepEqual(
        first.workers.map((w) => [w.name, w.pool, w.action]),
        [
          ["general-0", "general", "create"],
          ["build-0", "build", "create"],
          ["build-1", "build", "create"],
          ["deploy-0", "deploy", "create"],
        ],
      );
      // A machine name each, none the serve's.
      assert.deepEqual(
        first.workers.map((w) => w.vmName).sort(),
        [...f.workerMachines.keys()].sort(),
      );
      equal((await plan()).fingerprint, first.fingerprint);
      assert.deepEqual(await f.rig.creates(), []);
      equal(await logins(), seen);
      assert.deepEqual(await f.memberOps(), []);
    },
  },

  "first apply with worker pools": {
    row: "A remote-only member, every replica a healthy worker of its pool, " +
      "and each pool's placed step measured on a worker of that pool",
    workers: distributed,
    async run({ f, plan, apply }) {
      const o = await apply((await plan()).fingerprint);
      verified(o, "first apply");
      // The serve and one machine per replica.
      equal((await f.rig.creates()).length, 5);
      await ownPaths(f, WORKERS);
      assert.deepEqual(o.workers.map((w) => w.name), WORKERS);
      for (const w of o.workers) {
        equal(w.status, "verified", w.name + ": " + w.reason);
        equal(w.action, "create");
        assert(w.providerId && w.machineId && w.digest, w.name);
        equal(w.token, "minted");
        equal(w.serverToken, "minted");
        equal(w.start, "started");
        const state = await f.workerState(w.name);
        assert(state.installed && state.token && state.started, w.name);
      }
      // Distinct machines: one identity each.
      equal(new Set(o.workers.map((w) => w.digest)).size, WORKERS.length);
      // Each pool's placed step landed on a worker of that pool, read back
      // by run ID and matched with that worker's own SSH measurement.
      assert.deepEqual(o.placements.map((p) => p.pool), [
        "general",
        "build",
        "deploy",
      ]);
      for (const p of o.placements) {
        equal(p.status, "verified", p.pool + ": " + p.reason);
        assert(p.runId && p.worker!.startsWith(p.pool + "-"), p.pool);
        const w = o.workers.find((x) => x.name === p.worker)!;
        equal(p.digest, w.digest);
      }
      // The member serves remote-only, listening for its workers.
      const unit = await Deno.readTextFile(f.memberRoot + "/unit");
      assert(unit.includes(" --remote-only"), "not remote-only");
      assert(unit.includes("--trusted-hosts 127.0.0.2"), "no listener");
      equal((await f.memberState()).guest.listen, "127.0.0.2");
    },
  },

  "repeat apply reuses every worker": {
    row: "No create, install, token mint or restart of any worker",
    workers: distributed,
    async run({ f, plan, apply }) {
      verified(await apply((await plan()).fingerprint), "first apply");
      const creates = await f.rig.creates();
      const tokens = await f.workerTokens();
      equal(Object.keys(tokens).length, 2 * WORKERS.length);
      const rules = f.rig.network?.writes();
      const proposal = await plan();
      equal(proposal.action, "reuse");
      for (const w of proposal.workers) equal(w.action, "reuse", w.name);
      const o = await apply(proposal.fingerprint);
      verified(o, "repeat apply");
      assert.deepEqual(await f.rig.creates(), creates);
      equal(f.rig.network?.writes(), rules, "a rule set written again");
      await ownPaths(f, WORKERS);
      assert.deepEqual(await f.workerTokens(), tokens);
      for (const w of o.workers) {
        equal(w.action, "reuse", w.name);
        equal(w.binary, "kept", w.name);
        equal(w.unit, "kept", w.name);
        equal(w.token, "kept", w.name);
        equal(w.serverToken, "kept", w.name);
        equal(w.start, "unchanged", w.name);
        equal((await f.workerState(w.name)).starts, 1, w.name);
      }
      for (const p of o.placements) equal(p.status, "verified", p.pool);
    },
  },

  "step placed on the wrong pool": {
    row: "A build step that lands on a deploy worker fails the apply",
    workers: distributed,
    async run({ f, plan, apply }) {
      await f.editSmoke((control) => {
        control.placed!.misplace = { build: "deploy" };
      });
      const o = await apply((await plan()).fingerprint);
      // The apply stops there: nothing verifies it.
      equal(o.status, "blocked");
      equal(o.placement, "failed");
      const build = o.placements.find((p) => p.pool === "build")!;
      equal(build.status, "failed");
      assert.match(build.reason ?? "", /another pool/);
      equal(
        o.placements.find((p) => p.pool === "general")!.status,
        "verified",
      );
    },
  },

  "two clusters in parallel over shared behaviors": {
    row: "Each verifies with its own machines and records, whatever the " +
      "other's workers are called",
    workers: {
      execution: "remote-only",
      pools: [
        { name: "general", replicas: 1, labels: {} },
        { name: "build", replicas: 1, labels: { role: "build" } },
      ],
    },
    clusters: ["alpha", "beta"],
    async run({ f }, beds) {
      const names = ["general-0", "build-0"];
      // Two workflow runs at once, each a swamp process of its own.
      const applied = await Promise.all(beds.map((b) => b.apply()));
      await ownResults(applied, beds, names);
      equal((await f.rig.creates()).length, 3 * beds.length);
      // At once again: everything is found and nothing is made.
      const creates = await f.rig.creates();
      const again = await Promise.all(beds.map((b) => b.apply()));
      await ownResults(again, beds, names);
      for (const o of again) {
        for (const w of o.workers) equal(w.start, "unchanged", w.name);
      }
      assert.deepEqual(await f.rig.creates(), creates);
    },
  },

  "three clusters in parallel with calls longer than the lock wait": {
    row: "A machine create or worker install that holds a shared behavior " +
      "past swamp's lock wait fails no other cluster",
    workers: {
      execution: "remote-only",
      pools: [{ name: "general", replicas: 1, labels: {} }],
    },
    clusters: ["alpha", "beta", "gamma"],
    async run({ f }, beds) {
      f.rig.slowCreate?.(HOLD_MS);
      await Deno.writeTextFile(
        f.workersDir + "/control.json",
        JSON.stringify({ hold: { "general-0:install": HOLD_MS } }),
      );
      const before = Deno.env.get("SWAMP_LOCK_TIMEOUT_MS");
      Deno.env.set("SWAMP_LOCK_TIMEOUT_MS", String(LOCK_WAIT_MS));
      try {
        const applied = await Promise.all(beds.map((b) => b.apply()));
        await ownResults(applied, beds, ["general-0"]);
      } finally {
        if (before === undefined) Deno.env.delete("SWAMP_LOCK_TIMEOUT_MS");
        else Deno.env.set("SWAMP_LOCK_TIMEOUT_MS", before);
      }
      equal((await f.rig.creates()).length, 2 * beds.length);
    },
  },

  "a worker that cannot reach the serve": {
    row: "The apply stops at that worker's connect and says why; with the " +
      "path open the next one goes on, with no new machine, token or rule",
    workers: {
      execution: "remote-only",
      pools: [{ name: "general", replicas: 1, labels: {} }],
    },
    async run({ f, apply }) {
      const { network } = f.rig;
      if (network) {
        // A provider too old to set the rules: stopped before any worker.
        network.old(true);
        const o = await apply();
        equal(o.status, "blocked");
        equal(o.phase, "ensure");
        assert.match(o.reason, /^provider: .*update Nox/);
        equal((await f.rig.creates()).length, 1);
        network.old(false);
      }
      await f.rig.cut(true);
      const o = await apply();
      equal(o.status, "blocked", o.phase + ": " + o.reason);
      equal(o.phase, "worker");
      assert.match(
        o.reason,
        /worker general-0 connect: .*cannot reach the serve at 127\.0\.0\.2:9443/,
      );
      equal(o.workers[0].status, "failed");
      const creates = await f.rig.creates();
      equal(creates.length, 2);
      const tokens = await f.workerTokens();
      const rules = network?.writes();
      equal(rules, network && 1);
      await f.rig.cut(false);
      verified(await apply(), "apply with the path open");
      assert.deepEqual(await f.rig.creates(), creates);
      assert.deepEqual(await f.workerTokens(), tokens);
      equal(network?.writes(), rules);
      await ownPaths(f, ["general-0"]);
    },
  },

  "scale through its workflow and cancelled midway": {
    row: "A scale cancelled while a worker drains leaves no claim, and the " +
      "same command ends it: nothing made or taken out twice",
    workers: {
      execution: "remote-only",
      pools: [{ name: "build", replicas: 2, labels: {} }],
      upTo: { build: 3 },
    },
    async run({ f, apply, scalePlan, scale, cancelScale }) {
      const all = ["build-0", "build-1", "build-2"];
      verified(await apply(), "first apply");
      await f.respec([{ name: "build", replicas: 3 }]);
      const up = await scalePlan();
      assert.deepEqual(up.changes.map((w) => w.action), [
        "keep",
        "keep",
        "add",
      ]);
      const stale = await scale("0".repeat(64));
      equal(stale.reason, "stale plan");
      verified(await scale(up.fingerprint), "scale up");
      await ownPaths(f, all);
      const creates = await f.rig.creates();
      equal(creates.length, 4);

      await f.respec([{ name: "build", replicas: 1 }]);
      const down = await scalePlan();
      const control = f.workersDir + "/control.json";
      await Deno.writeTextFile(
        control,
        JSON.stringify({ hold: { "build-1:remove": 15000 } }),
      );
      await cancelScale(down.fingerprint, async () => {
        for (let i = 0; i < 1200; i++) {
          if (await Deno.stat(f.workersDir + "/held").catch(() => null)) return;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error("the drain never began");
      });
      await Deno.remove(control);
      const cut = await load(f.root);
      equal(cut.owner, null, "the cancelled scale kept its claim");
      assert.notEqual(cut.attempt!.status, "verified");
      const o = await scale(down.fingerprint);
      verified(o, "the same command");
      equal(o.scale!.resumed, true);
      for (const name of all.slice(1)) {
        equal(await f.rig.owned(await f.worker(name)), null, name);
        const state = await f.workerState(name);
        assert(!state.token && !state.serverToken, name + " kept a token");
        equal(state.revoked, undefined, name + " was not drained");
      }
      await ownPaths(f, ["build-0"]);
      if (f.rig.kind === "nox") {
        assert.deepEqual(await f.rig.creates(), creates);
      }
      verified(await apply(), "an apply after it");
    },
  },

  "drift report and repair through their workflows": {
    row: "A stopped serve and a stopped worker are reported, and repaired " +
      "from that report alone; a stale report changes nothing",
    workers: {
      execution: "remote-only",
      pools: [{ name: "build", replicas: 2, labels: {} }],
    },
    async run({ f, apply, drift, repair }) {
      verified(await apply(), "first apply");
      const clean = await drift();
      equal(clean.status, "clean", JSON.stringify(clean.findings));
      equal(clean.machines.length, 3);
      const creates = await f.rig.creates();
      await f.editWorker("build-1", (w) => w.started = false);
      const stale = await drift();
      equal(stale.repair, "available");
      await f.editMember((s) => {
        s.guest.running = false;
        s.stopped = true;
      });
      const refused = await repair(stale.fingerprint!);
      equal(refused.reason, "stale report");
      assert(!(await f.memberState()).guest.running);
      const d = await drift();
      // The workers are the serve's to ask for, and it does not run.
      assert.deepEqual(d.findings.map((x) => [x.subject.name, x.action]), [
        ["serve", "restart"],
      ]);
      const o = await repair(d.fingerprint!);
      verified(o, "repair");
      assert((await f.memberState()).guest.running);
      assert((await f.workerState("build-1")).started);
      assert.deepEqual(await f.rig.creates(), creates);
      equal((await drift()).status, "clean");
    },
  },

  "credential handling with worker tokens": {
    row: "Worker enrollment and server tokens delivered, and nowhere else",
    workers: distributed,
    async run({ f, plan, apply, audit }) {
      verified(await apply((await plan()).fingerprint), "first apply");
      verified(await apply(), "repeat apply");
      const tokens = await f.workerTokens();
      equal(Object.keys(tokens).length, 2 * WORKERS.length);
      for (const key of Object.values(await f.workerKeys())) {
        for (const t of ["token", "server-token"]) {
          const path = f.workersDir + "/secrets/" + key + "/" + t;
          equal((await Deno.stat(path)).mode! & 0o777, 0o600, path);
        }
      }
      const report = await audit();
      for (const name of Object.keys(tokens)) {
        assert(report.secrets.includes("worker " + name), name);
      }
    },
  },
};
