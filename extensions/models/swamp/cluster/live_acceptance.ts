/**
 * The eight first-milestone acceptance rows over the cluster's live mode:
 * a real Hub serve runs `cluster-apply`, its own federation behavior mints
 * each join token into its vault, serve streams it from there into the
 * member's join file, and the member is real (live_fixture.ts). The
 * provider is `@ehazlett/provider/nox` over the fake Nox API.
 *
 * check_live.ts runs each row in the harness sandbox, with the secret audit
 * after every one. The rows of the simulation are in acceptance.ts; these
 * read what is real here instead of a member double: the Hub's own member
 * and token lists, its vault, the member's files and systemd, and the
 * member's own run history.
 */
import assert from "node:assert/strict";
import { release } from "../serve/state.ts";
import {
  type Acceptance,
  type AuditReport,
  distributed,
  type Proposal,
} from "./acceptance.ts";
import type { LiveCase } from "./live_fixture.ts";
import { load, type Observation, releaseReconciled } from "./state.ts";

const equal: typeof assert.equal = assert.equal;

export interface LiveProposal extends Proposal {
  simulated: boolean;
  synthetic: boolean;
  release: Record<string, unknown>;
}

export interface LiveBed {
  readonly c: LiveCase;
  plan(): Promise<LiveProposal>;
  proposals(): Promise<LiveProposal[]>;
  /** One `swamp workflow run` of `cluster-apply` through the Hub serve. */
  apply(fingerprint?: string): Promise<Observation>;
  /**
   * Start an apply, and kill the Hub serve (and with it the run) once the
   * member has joined and its serve is being started. Then start the Hub
   * again.
   */
  interrupt(): Promise<void>;
  /** The logins the sshd has accepted so far. */
  logins(): Promise<number>;
  /** Cut the Hub's address off (members and federation), or restore it. */
  hubDown(down: boolean): Promise<void>;
  /** Cut it off once the sshd has let in more than `logins`. */
  hubDownAfter(logins: number): void;
  audit(): Promise<AuditReport>;
  planted(): Promise<number>;
}

export interface LiveAcceptance {
  row: string;
  /** Worker pools for this row's cluster, on worker machines of their own. */
  workers?: Acceptance["workers"];
  run(bed: LiveBed): Promise<void>;
}
const WORKERS = ["general-0", "build-0", "build-1", "deploy-0"];

/** Every replica a healthy worker of its pool, each pool's step on one. */
async function poolsVerified(c: LiveCase, o: Observation) {
  assert.deepEqual(o.workers.map((w) => w.name), WORKERS);
  for (const w of o.workers) {
    equal(w.status, "verified", w.name + ": " + w.reason);
    assert(w.providerId && w.machineId && w.digest, w.name);
  }
  // A machine each: the SSH measurements differ.
  equal(new Set(o.workers.map((w) => w.digest)).size, WORKERS.length);
  assert.deepEqual(o.placements.map((p) => p.pool), [
    "general",
    "build",
    "deploy",
  ]);
  for (const p of o.placements) {
    equal(p.status, "verified", p.pool + ": " + p.reason);
    assert(p.runId && p.worker!.startsWith(p.pool + "-"), p.pool);
    equal(p.digest, o.workers.find((w) => w.name === p.worker)!.digest);
    // The run as the member's own swamp has it, by its ID: placed by the
    // pool's label, succeeded.
    const history = await c.memberSwamp([
      "workflow",
      "history",
      "get",
      p.runId,
    ]);
    equal(history.status, "succeeded", p.pool);
    equal(history.inputs?.pool, p.pool);
  }
}

const verified = (o: Observation, what: string) =>
  equal(o.status, "verified", what + ": " + o.phase + " " + o.reason);
/** The records say live, with the pinned release. */
function live(o: Observation) {
  equal(o.simulated, false);
  equal(o.synthetic, false);
  equal(o.resolvedVersion, release.version);
}
const starts = async (c: LiveCase) =>
  (await c.systemd()).filter((x) => x.startsWith("enable --now")).length;
/** One token minted, used by the join, its vault key gone. */
async function oneJoin(c: LiveCase) {
  const tokens = await c.hubTokens();
  assert.deepEqual(tokens.map((t) => t.state), ["used"], "the Hub's tokens");
  equal(await c.joinKeyHeld(), false, "the used token is still in the vault");
  const record = await c.tokenRecord();
  assert(record, "no token record");
  equal(record.state, "used");
  equal(record.vaultKeyDeleted, true);
  assert.deepEqual(record.vault, { vault: "joins", key: "join-" + c.member });
  assert.match(String(record.sha256), /^[a-f0-9]{64}$/);
}

export const liveAcceptance: Record<string, LiveAcceptance> = {
  "plan on an empty environment": {
    row: "Exactly one machine proposed and zero writes",
    async run({ c, plan, proposals, logins }) {
      const journal = await load(c.root);
      const seen = await logins();
      const first = await plan();
      const again = await plan();
      equal(first.action, "create");
      equal(first.vmName, c.vmName);
      // The stable profile, resolved at plan time to the pinned build.
      equal(first.simulated, false);
      equal(first.synthetic, false);
      assert.deepEqual(first.release, { ...release });
      assert.deepEqual(await proposals(), [again]);
      equal(again.fingerprint, first.fingerprint);
      // Zero writes: the provider's backend, the sshd, the Hub, the member,
      // the controller's journal.
      assert.deepEqual(await c.rig.creates(), []);
      equal(await c.rig.made(), 0);
      equal(await logins(), seen);
      assert.deepEqual(await c.hubTokens(), []);
      equal(await c.hubMember(), null);
      await assert.rejects(() => Deno.stat(c.memberRoot));
      assert.deepEqual(await load(c.root), journal);
    },
  },

  "first apply": {
    row: "One owned machine, one new online member, zero remote workers, " +
      "a successful local smoke run",
    async run({ c, plan, apply }) {
      equal(await c.hubMember(), null);
      const o = await apply((await plan()).fingerprint);
      verified(o, "first apply");
      live(o);
      // One machine, the provider's own: the VM's id is the provider ID.
      equal(await c.rig.made(), 1);
      equal(await c.rig.owned(), o.providerId);
      assert(o.machineId && o.providerBinding && o.operationId);
      // One member, online at the Hub, with what the member serve reports.
      const m = await c.hubMember();
      assert(m, "the Hub has no member");
      equal(m.memberId, o.memberId);
      equal(m.status, "online");
      assert.deepEqual(
        {
          tls: m.fingerprint.tls,
          authMode: m.fingerprint.authMode,
          remoteOnly: m.fingerprint.remoteOnly,
          version: m.fingerprint.swampVersion,
          workers: (m.fingerprint.workers as { total: number }).total,
        },
        {
          tls: true,
          authMode: "token",
          remoteOnly: false,
          version: release.version,
          workers: 0,
        },
      );
      assert(m.live?.instances.some((i) => i.instanceId === o.instanceId));
      // One token: minted into the vault, used by the join, then deleted.
      await oneJoin(c);
      equal(await starts(c), 1);
      // The smoke run: local, read back on the member by its ID.
      equal(o.smoke, "verified");
      equal(o.placement, "verified");
      assert(o.smokeRunId && o.marker && o.digest);
      const history = await c.memberSwamp([
        "workflow",
        "history",
        "get",
        o.smokeRunId,
      ]);
      equal(history.status, "succeeded");
      const steps = history.jobs.flatMap((j: { steps: unknown[] }) => j.steps);
      equal(steps.length, 1);
      for (const key of ["worker", "workerId", "workerName", "placement"]) {
        assert(!(key in steps[0]), "the smoke step has a " + key);
      }
    },
  },

  "repeat apply": {
    row: "Same machine and member identity, no create or claim, " +
      "no duplicate enrollment",
    async run({ c, apply }) {
      const first = await apply();
      verified(first, "first apply");
      const creates = await c.rig.creates();
      const systemd = await c.systemd();
      const binary = await Deno.stat(c.memberRoot + "/swamp");
      const again = await apply();
      verified(again, "repeat apply");
      live(again);
      for (
        const key of [
          "machineId",
          "providerId",
          "providerBinding",
          "memberId",
          "operationId",
          "vmName",
          "instanceId",
        ] as const
      ) equal(again[key], first[key], key);
      assert.deepEqual(await c.rig.creates(), creates);
      equal(await c.rig.made(), 1);
      // No second token, nothing started or installed again.
      await oneJoin(c);
      assert.deepEqual(await c.systemd(), systemd);
      equal(
        (await Deno.stat(c.memberRoot + "/swamp")).mtime?.getTime(),
        binary.mtime?.getTime(),
      );
      assert.notEqual(again.smokeRunId, first.smokeRunId);
    },
  },

  "lost create response": {
    row: "Recover the existing machine or stop with an explicit ambiguity " +
      "error",
    async run({ c, apply }) {
      const { faults, reason } = c.rig.lostCreate;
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
        equal(await c.rig.made(), fault.held, fault.name);
        await assert.rejects(() => Deno.stat(c.memberRoot), fault.name);
        assert.deepEqual(await c.hubTokens(), [], fault.name);
      }
      const creates = await c.rig.creates();
      // The same keyed create answers with the first one's VM.
      const next = await apply();
      verified(next, "apply after the lost answer");
      live(next);
      assert.deepEqual(await c.rig.creates(), creates);
      equal(await c.rig.owned(), next.providerId);
      equal(await c.rig.made(), 1);
      await oneJoin(c);
    },
  },

  "interrupted bootstrap": {
    row: "Resume on the same machine without creating or claiming a second",
    async run({ c, apply, interrupt }) {
      // The Hub serve, and the apply with it, dies once the member has
      // joined and its serve is being started.
      await interrupt();
      const left = await load(c.root);
      assert(left.owner && left.binding && left.providerId);
      equal(left.attempt?.phase, "bootstrap");
      equal(await c.rig.made(), 1);
      const creates = await c.rig.creates();
      // One token so far, delivered and not used yet.
      assert.deepEqual((await c.hubTokens()).map((t) => t.state), ["unused"]);
      const busy = await apply();
      equal(busy.status, "blocked");
      equal(busy.reason, "controller busy");
      assert.deepEqual(await load(c.root), left);
      await releaseReconciled(c.root, left.owner.run, left.owner.generation);
      const resumed = await apply();
      verified(resumed, "apply after the interruption");
      live(resumed);
      equal(resumed.machineId, left.binding.machineId);
      equal(resumed.providerId, left.providerId);
      assert.deepEqual(await c.rig.creates(), creates);
      equal(await c.rig.made(), 1);
      // The one token was the one that joined: no second mint.
      await oneJoin(c);
      equal((await c.joinTokens()).length, 1, "the join file was renewed");
    },
  },

  "unowned machine with the same name": {
    row: "Stop before modification and report the collision",
    async run({ c, apply }) {
      // A VM of the machine's name that this provider did not make, then a
      // machine whose helper is someone else's program.
      const foreign = {
        name: "the member's helper is another program",
        async arrange() {
          await Deno.writeTextFile(c.helper, "#!/bin/sh\necho '{}'\n", {
            mode: 0o700,
          });
        },
        clear: () => Deno.remove(c.helper),
        reason: /^collision: the machine carries a serve installation/,
        held: 1,
      };
      for (const collision of [...c.rig.collisions, foreign]) {
        await collision.arrange();
        try {
          for (let attempt = 0; attempt < 2; attempt++) {
            const o = await apply();
            equal(o.status, "blocked", collision.name + ": " + o.reason);
            assert.match(o.reason, collision.reason, collision.name);
            equal(o.memberId, null);
            equal(o.smokeRunId, null);
            // Nothing written on the machine, nothing at the Hub.
            await assert.rejects(() => Deno.stat(c.memberRoot));
            assert.deepEqual(await c.hubTokens(), []);
            equal(await c.hubMember(), null);
            equal(await c.rig.made(), collision.held, collision.name);
          }
        } finally {
          await collision.clear();
        }
      }
      verified(await apply(), "apply after the collisions");
      equal(await c.rig.made(), 1);
      await oneJoin(c);
    },
  },

  "Hub unavailable": {
    row: "Machine preserved, enrollment or visibility pending",
    async run({ c, apply, logins, hubDown, hubDownAfter }) {
      // The Hub's address goes away once the machine is reached.
      hubDownAfter(await logins());
      const first = await apply();
      equal(first.status, "pending", first.phase + ": " + first.reason);
      equal(first.enrollment, "pending");
      equal(first.reason, "enrollment hub-unavailable");
      assert(first.machineId && first.providerId);
      equal(first.memberId, null);
      const creates = await c.rig.creates();
      equal(await c.rig.made(), 1);
      const waiting = await apply();
      equal(waiting.status, "pending");
      equal(waiting.enrollment, "pending");
      equal(waiting.reason, "Hub unavailable");
      assert.deepEqual(await c.rig.creates(), creates);
      // Nothing was minted while the Hub was away.
      assert.deepEqual(await c.hubTokens(), []);
      await hubDown(false);
      const enrolled = await apply();
      verified(enrolled, "apply with the Hub back");
      equal(enrolled.machineId, first.machineId);
      // Away again, with the member enrolled: visibility pending.
      await hubDown(true);
      const hidden = await apply();
      equal(hidden.status, "pending");
      equal(hidden.visibility, "pending");
      equal(hidden.memberId, enrolled.memberId);
      equal(hidden.machineId, first.machineId);
      equal(hidden.smokeRunId, null);
      assert.deepEqual(await c.rig.creates(), creates);
      equal((await load(c.root)).owner, null);
      await hubDown(false);
      verified(await apply(), "apply with the Hub back again");
      equal(await c.rig.made(), 1);
      await oneJoin(c);
    },
  },

  "credential handling": {
    row: "No secret in data, logs, outputs, plans or fixtures",
    async run({ c, plan, apply, audit, planted }) {
      await plan();
      verified(await apply(), "first apply");
      verified(await apply(), "repeat apply");
      // Each secret is in its 0600 file on the member, from the Hub's vault.
      const { secrets } = c.bench;
      const expected: Record<string, string> = {
        club: secrets.club,
        signin: "SWAMP_SIGNIN_TOKEN=" + secrets.signin + "\n",
        key: secrets.key,
      };
      for (const [name, value] of Object.entries(expected)) {
        const path = c.memberRoot + "/" + name;
        equal(await Deno.readTextFile(path), value, name);
        equal((await Deno.stat(path)).mode! & 0o777, 0o600, name);
      }
      for (const name of ["cert", "ca", "access"]) {
        equal(
          (await Deno.stat(c.memberRoot + "/" + name)).mode! & 0o777,
          0o600,
          name,
        );
      }
      // The join token was minted once, used once, and is gone everywhere:
      // the member's join file, the Hub's vault key.
      await assert.rejects(() => Deno.stat(c.memberRoot + "/join"));
      await oneJoin(c);
      equal((await c.joinTokens()).length, 1);
      const report = await audit();
      for (
        const name of [
          "join token 1",
          "club",
          "signin",
          "key",
          c.member + " access",
          "hub admin token",
        ]
      ) assert(report.secrets.includes(name), name + " was not looked for");
      assert(
        report.secrets.some((name) => name.startsWith("vault joins/")) ||
          report.secrets.some((name) => name.startsWith("vault ")),
        "the Hub's vault was not read",
      );
      assert(report.files > 200 && report.fixtures > 50 && report.printed > 0);
      assert(await planted() > 20);
    },
  },

  "first apply with worker pools": {
    row: "A remote-only member with general x1, build x2 and deploy x1: " +
      "every replica a real worker of its pool, each pool's placed step " +
      "measured on a worker of that pool, an unplaced step refused",
    workers: distributed,
    async run({ c, plan, apply }) {
      const proposal = await plan();
      equal(proposal.serve.execution, "remote-only");
      assert.deepEqual(
        proposal.workers.map((w) => [w.name, w.action]),
        WORKERS.map((w) => [w, "create"]),
      );
      const o = await apply(proposal.fingerprint);
      verified(o, "first apply");
      live(o);
      // The serve's VM and one per replica.
      equal((await c.rig.creates()).length, 5);
      for (const w of o.workers) {
        equal(w.action, "create");
        equal(w.binary, "installed", w.name);
        equal(w.token, "minted", w.name);
        equal(w.serverToken, "minted", w.name);
        equal(w.start, "started", w.name);
      }
      await poolsVerified(c, o);
      // The Hub sees the member remote-only, with its four workers.
      const m = await c.hubMember();
      assert(m, "the Hub has no member");
      equal(m.fingerprint.remoteOnly, true);
      equal((m.fingerprint.workers as { total: number }).total, 4);
      // A step with no placement: refused by the member's swamp.
      const refused = await c.memberCli([
        "behavior",
        "run",
        "serve-measure",
        "measure",
        "--input",
        "challenge=" + "a".repeat(64),
      ]);
      const all = refused.out + refused.err;
      assert(!refused.success, "an unplaced step ran");
      assert.match(all, /remote-only/, all.slice(-2000));
      assert.match(all, /no placement/, all.slice(-2000));
    },
  },

  "repeat apply reuses every worker": {
    row: "No create, install, token mint or restart of any worker",
    workers: distributed,
    async run({ c, apply }) {
      verified(await apply(), "first apply");
      const creates = await c.rig.creates();
      const tokens = Object.fromEntries(
        await Promise.all(
          WORKERS.map(async (w) => [w, await c.workerTokens(w)] as const),
        ),
      );
      const again = await apply();
      verified(again, "repeat apply");
      live(again);
      assert.deepEqual(await c.rig.creates(), creates);
      for (const w of again.workers) {
        equal(w.action, "reuse", w.name);
        equal(w.binary, "kept", w.name);
        equal(w.unit, "kept", w.name);
        equal(w.token, "kept", w.name);
        equal(w.serverToken, "kept", w.name);
        equal(w.start, "unchanged", w.name);
        equal(await c.workerStarts(w.name), 1, w.name);
        assert.deepEqual(await c.workerTokens(w.name), tokens[w.name], w.name);
      }
      await poolsVerified(c, again);
    },
  },
};
