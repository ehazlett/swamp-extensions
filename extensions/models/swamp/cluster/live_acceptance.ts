/**
 * The eight first-milestone acceptance rows over the cluster's live mode:
 * a real Hub serve runs `cluster-apply`, its own federation behavior mints
 * each join token into its vault, serve streams it from there into the
 * member's join file, and the member is real (live_fixture.ts). The
 * provider is `@ehazlett/aster/provider/nox` over the fake Nox API.
 *
 * check_live.ts runs each row in the harness sandbox, with the secret audit
 * after every one. The rows of the simulation are in acceptance.ts; these
 * read what is real here instead of a member double: the Hub's own member
 * and token lists, its vault, the member's files and systemd, and the
 * member's own run history.
 */
import assert from "node:assert/strict";
import { newest, release } from "../serve/state.ts";
import {
  type Acceptance,
  type AuditReport,
  distributed,
  type Proposal,
} from "./acceptance.ts";
import type { LiveCase } from "./live_fixture.ts";
import { keyIdOf, readManifest, verifySeal } from "../serve/backup.ts";
import { seal } from "../serve/seal.ts";
import { digest } from "../serve/state.ts";
import { backupKey } from "./backup.ts";
import type { Drift } from "./finding.ts";
import { json, run } from "./live_fixture.ts";
import { current } from "./setup.ts";
import {
  type BackupRecord,
  type DestroyPlan,
  type DestroyRecord,
  load,
  type Observation,
  releaseReconciled,
  type RestoreRecord,
  type RotationPlan,
  type RotationRecord,
  type UpgradeRecord,
} from "./state.ts";
import { serveIdentity } from "./validation.ts";

const equal: typeof assert.equal = assert.equal;

export interface LiveProposal extends Proposal {
  simulated: boolean;
  synthetic: boolean;
  release: Record<string, unknown>;
  upgrade: { from: string; to: string } | null;
}

export interface LiveBed {
  readonly c: LiveCase;
  plan(): Promise<LiveProposal>;
  proposals(): Promise<LiveProposal[]>;
  /** One `swamp workflow run` of `cluster-apply` through the Hub serve. */
  apply(fingerprint?: string): Promise<Observation>;
  /** One run of `cluster-backup`: its record, and whether the run passed. */
  backup(): Promise<BackupRecord & { passed: boolean }>;
  /** One run of `cluster-destroy`: its last record. */
  destroy(fingerprint: string): Promise<DestroyRecord & { passed: boolean }>;
  /** One run of `cluster-restore`: its last record. */
  restore(
    backup: string,
    newMachine?: boolean,
  ): Promise<RestoreRecord & { passed: boolean }>;
  /** One run of `cluster-upgrade`: its last record. */
  upgrade(
    fingerprint: string,
    back?: boolean,
  ): Promise<UpgradeRecord & { passed: boolean }>;
  /** One run of `cluster-rotate`: its last record. */
  rotate(
    fingerprint: string,
    kinds?: string[],
  ): Promise<RotationRecord & { passed: boolean }>;
  /** One run of `cluster-inspect`: its drift report. */
  drift(): Promise<Drift & { passed: boolean }>;
  /** One run of `cluster-repair`: what it ended with. */
  repair(fingerprint: string): Promise<Observation & { passed: boolean }>;
  /** One method through the Hub serve: its record. */
  method(
    name: string,
    method: string,
    input?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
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

/** What a user keeps on a member: a workflow, and the definition it runs. */
const userFiles = {
  "workflows/workflow-drain-probe.yaml":
    `id: 5c0a4d6e-3a1b-4a52-9d57-0f6a1f0c7e11
name: drain-probe
jobs:
  - name: main
    steps:
      - name: probe
        task:
          type: behavior
          behavior: drain-probe
          methodName: execute
          inputs:
            run: echo probed
version: 1
`,
  "models/command/shell/drain-probe.yaml": `type: command/shell
typeVersion: 2026.02.09.1
id: 5c0a4d6e-3a1b-4a52-9d57-0f6a1f0c7e12
name: drain-probe
version: 1
tags: {}
globalArguments: {}
methods: {}
`,
};
const userContent = {
  async write(root: string) {
    for (const [name, text] of Object.entries(userFiles)) {
      const path = root + "/repo/" + name;
      await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), {
        recursive: true,
      });
      await Deno.writeTextFile(path, text);
    }
  },
  async remove(root: string) {
    for (const name of Object.keys(userFiles)) {
      await Deno.remove(root + "/repo/" + name);
    }
  },
  async whole(root: string) {
    for (const [name, text] of Object.entries(userFiles)) {
      equal(await Deno.readTextFile(root + "/repo/" + name), text, name);
    }
  },
};

const [OLD, NEW] = [release.version, newest.version];
/** An upgraded cluster's plan: the operator's profile names the new build. */
async function due(bed: LiveBed) {
  await bed.c.profile(NEW);
  const p = await bed.plan();
  assert.deepEqual(p.upgrade, { from: OLD, to: NEW });
  equal(p.release.binary, newest.binary);
  return p.fingerprint;
}
/** Everything of the cluster runs one build, and an apply finds it whole. */
async function allRun({ c, apply }: LiveBed, version: string, what: string) {
  for (const b of await c.binaries()) equal(b, version, what);
  const s = await load(c.root);
  equal(s.upgrading, undefined, what);
  equal(s.build, version === OLD ? undefined : version, what);
  const o = await apply();
  verified(o, what);
  equal(o.resolvedVersion, version, what);
  equal(
    (await c.hubMember())?.fingerprint.swampVersion,
    version,
    what + ": as the Hub has it",
  );
  for (const f of ["swamp.old", "swamp.new", ".replaced", ".stopped"]) {
    assert(
      !await Deno.lstat(c.memberRoot + "/" + f).then(() => true, () => false),
      what + ": " + f + " is left",
    );
  }
  return o;
}
const one: Acceptance["workers"] = {
  execution: "remote-only",
  pools: [{ name: "build", replicas: 1, labels: {} }],
};
/** The upgrade's steps, by method. */
const forward = ["ensure", "upgradeServe", "bootstrap", "upgradeCheck"];
const back = ["ensure", "upgradeBack", "bootstrap", "upgradeCheck"];
const rest = ["worker", "workers", "place", "smoke"];
/** An applied cluster with an upgrade due, and a way to cut its runs off. */
async function cuts(bed: LiveBed) {
  const { c, apply, method } = bed;
  verified(await apply(), "first apply");
  const fingerprint = await due(bed);
  await c.giveNext();
  return {
    fingerprint,
    /** A run of these steps, and then no more of it. */
    async cut(steps: string[], back: boolean) {
      const run = crypto.randomUUID();
      const start = await method(c.cluster, "upgradeStart", {
        run,
        fingerprint,
        back,
      });
      equal(start.status, "progress", String(start.reason));
      const generation = String(start.generation);
      for (const step of steps) {
        const o = await method(c.cluster, step, {
          run,
          generation,
          ...["worker", "place"].includes(step) ? { slot: 0 } : {},
        });
        equal(o.status, "progress", step + ": " + o.reason);
      }
      // The run is gone: the operator releases its claim.
      await releaseReconciled(c.root, run, generation);
    },
  };
}
/** Two workers, so that one can stay behind. */
const pair: Acceptance["workers"] = {
  execution: "remote-only",
  pools: [{ name: "build", replicas: 2, labels: {} }],
};

/** What a rotation of these kinds would do. */
const rotation = (bed: LiveBed, kinds: string[] = []) =>
  bed.method(bed.c.cluster, "rotatePlan", { kinds }) as unknown as Promise<
    RotationPlan
  >;
/** "kind of": its result, for every part. */
const results = (r: { parts: RotationPlan["parts"] }) =>
  Object.fromEntries(r.parts.map((p) => [p.kind + " " + p.of, p.result]));
/** Every credential there is, by name, as it is where it is used. */
async function held(c: LiveCase, workers: string[]) {
  const out: Record<string, string> = {};
  for (const f of ["key", "cert", "ca", "access", "admin"]) {
    out[f] = await Deno.readTextFile(c.memberRoot + "/" + f);
  }
  for (const w of workers) {
    const { token, server } = await c.workerTokens(w);
    out[w + " token"] = token;
    out[w + " server token"] = server;
    out[w + " ca"] = await Deno.readTextFile(
      await c.workerDir(w) + "/root/ca.pem",
    );
  }
  return out;
}
/** What the member serve says to one of its tokens: 200 or 401. */
async function says(c: LiveCase, token: string) {
  const file = c.dir + "/try-token";
  await Deno.writeTextFile(
    file,
    'header = "Authorization: Bearer ' + token.trim() + '"\n',
    { mode: 0o600 },
  );
  try {
    for (let i = 0;; i++) {
      const { out } = await run("curl", [
        "-s",
        "-o",
        "/dev/null",
        "-w",
        "%{http_code}",
        "--cacert",
        c.memberRoot + "/ca",
        "-K",
        file,
        "https://localhost:9443/api/v1/health",
      ]);
      // Every client here has one address, and the serve limits its bursts:
      // that is no answer about the token.
      if (out !== "429" || i === 24) return out;
      await new Promise((r) => setTimeout(r, 5000));
    }
  } finally {
    await Deno.remove(file);
  }
}
/** Nothing of a rotation is left, and an apply finds the cluster whole. */
async function rotatedWhole({ c, apply }: LiveBed, what: string) {
  const s = await load(c.root);
  equal(s.rotating, undefined, what);
  for await (const e of Deno.readDir(c.memberRoot)) {
    assert(
      !/^\.previous|\.next$|^\.stopped$|^\.back$/.test(e.name),
      what + ": " + e.name + " is left",
    );
  }
  verified(await apply(), what);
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
      "no duplicate enrollment; a user's workflow and definition on the " +
      "member are left alone, the serve's own have to be whole",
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

      // A user's own workflow, with its definition, on the member: an apply
      // neither minds nor touches it. (check_member.ts runs one there.)
      await userContent.write(c.memberRoot);
      verified(await apply(), "apply over a user's workflow");
      await userContent.whole(c.memberRoot);
      assert.deepEqual(await c.systemd(), systemd);

      // One that takes the smoke's name would run in its place.
      const flows = c.memberRoot + "/repo/workflows/";
      const own = flows + "workflow-a8268400-ba69-4cb8-9b6f-985f8a536561.yaml";
      const smoke = await Deno.readTextFile(own);
      const refused = async (reason: string, what: string) => {
        const o = await apply();
        equal(o.status, "blocked", what);
        equal(o.reason, reason, what);
      };
      await Deno.writeTextFile(
        flows + "workflow-0.yaml",
        smoke.replace(/^id: .*/m, "id: " + crypto.randomUUID()),
      );
      await refused("install unverified", "a workflow in the smoke's place");
      await Deno.remove(flows + "workflow-0.yaml");
      // The serve's own, changed or gone, beside the user's.
      await Deno.writeTextFile(own, smoke + "# changed\n");
      await refused("guest unverified", "a changed smoke");
      await Deno.remove(own);
      await refused("install unverified", "a missing smoke");
      await Deno.writeTextFile(own, smoke);
      const definition = c.memberRoot +
        "/repo/models/@ehazlett/swamp/measure/serve-measure.yaml";
      const defined = await Deno.readTextFile(definition);
      await Deno.writeTextFile(
        definition,
        defined.replace("tags: {}", "tags:\n  changed: yes"),
      );
      await refused("install unverified", "a changed definition");
      await Deno.writeTextFile(definition, defined);
      verified(await apply(), "apply with the serve's own files back");
      await userContent.whole(c.memberRoot);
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

  "backup and restore on the same machine": {
    row: "One consistent encrypted copy, the newest three kept; the member " +
      "back at it after a verified restore, or as it was after any other",
    async run({ c, apply, backup, restore, method }) {
      const early = await backup();
      equal(early.status, "failed", early.reason);
      assert.match(early.reason, /no enrolled member/);
      const first = await apply();
      verified(first, "first apply");
      await userContent.write(c.memberRoot);
      const good = await backup();
      equal(good.status, "stored", good.reason);
      assert(good.passed && good.backup);
      equal(good.serve, "running");
      equal(good.backup.memberId, first.memberId);
      equal(good.backup.version, release.version);
      const file = (id: string) => c.root + "/backups/" + id + ".backup";
      equal((await Deno.stat(file(good.backup.id))).mode! & 0o777, 0o600);
      // What comes after the backup is what a restore takes back.
      const second = await apply();
      verified(second, "apply after the backup");
      assert.notEqual(second.instanceId, first.instanceId);
      const now = async (what: string) => {
        assert(await c.hasRun(first.smokeRunId!), what);
        assert(await c.hasRun(second.smokeRunId!), what);
        const names = [];
        for await (const e of Deno.readDir(c.memberRoot)) {
          if (e.name.startsWith(".") && e.name !== ".scope") names.push(e.name);
        }
        assert.deepEqual(names, [], what);
        equal((await load(c.root)).restoring, undefined, what);
      };

      // Backups that fail: no file, and the serve runs again.
      for (
        const [fault, reason] of [
          ["disk-full", /copy on the member failed/],
          ["cut", /connection to the member ended/],
        ] as const
      ) {
        await c.arm(fault);
        const o = await backup();
        equal(o.status, "failed", fault);
        assert(!o.passed);
        assert.match(o.reason, reason);
        assert.deepEqual(o.kept, [good.backup.id], fault);
        await now(fault);
      }

      // Backups that are not to be restored: refused before the member is
      // touched.
      const systemd = await c.systemd();
      const bytes = await Deno.readFile(file(good.backup.id));
      const damaged = bytes.slice();
      damaged[damaged.length - 100] ^= 1;
      await Deno.writeFile(file(good.backup.id), damaged);
      const refused = await restore(good.backup.id);
      equal(refused.status, "refused");
      assert.match(refused.reason, /damaged/);
      await Deno.writeFile(file(good.backup.id), bytes);
      const s = await load(c.root);
      const at = backupKey(await current(c.root, s.scope));
      const read = await run("swamp", [
        "vault",
        "read-secret",
        at.vault,
        at.key,
        "--force",
        "--json",
      ], { cwd: c.bench.repo.dir, keep: false });
      const secret = json(read.out).value;
      const m = await readManifest(file(good.backup.id));
      equal(await keyIdOf(secret), m.keyId);
      const foreign = crypto.randomUUID();
      const other = new Uint8Array(100);
      await seal(
        file(foreign),
        secret,
        {
          ...m,
          id: foreign,
          memberId: crypto.randomUUID(),
          createdAt: "2020-01-01T00:00:00.000Z",
          size: other.length,
          sha256: await digest(other),
        },
        (write) => write(other),
      );
      const theirs = await restore(foreign);
      equal(theirs.status, "refused");
      assert.match(theirs.reason, /another member/);
      await Deno.remove(file(foreign));
      const none = await restore(crypto.randomUUID());
      assert.match(none.reason, /no such backup/);
      assert.deepEqual(await c.systemd(), systemd);
      await now("refused");

      // A restored serve that does not start: the replaced state is back.
      await c.arm("no-start");
      const failed = await restore(good.backup.id);
      equal(failed.status, "reverted", failed.reason);
      assert(!failed.passed);
      await now("reverted");
      verified(await apply(), "apply after a restore that was put back");

      // A user's workflow and definition come back with the rest.
      await userContent.remove(c.memberRoot);
      const restored = await restore(good.backup.id);
      equal(restored.status, "restored", restored.reason);
      await userContent.whole(c.memberRoot);
      equal(restored.reason, "");
      assert(restored.passed);
      equal(restored.memberId, first.memberId);
      assert(await c.hasRun(first.smokeRunId!), "not the backup's state");
      assert(!await c.hasRun(second.smokeRunId!), "the state after it");
      const hub = await c.hubMember();
      equal(hub?.memberId, first.memberId);
      equal(hub?.status, "online");
      await oneJoin(c);
      equal(await c.rig.made(), 1);
      verified(await apply(), "apply after the restore");

      // The newest three stay.
      const kept = [];
      for (let i = 0; i < 3; i++) {
        const o = await backup();
        equal(o.status, "stored", o.reason);
        kept.unshift(o.backup!.id);
        if (i === 2) {
          assert.deepEqual(o.kept, kept);
          assert.deepEqual(o.pruned, [good.backup.id]);
        }
      }
      const list = await method(c.cluster, "listBackups");
      assert.deepEqual(
        (list.backups as { id: string }[]).map((b) => b.id),
        kept,
      );
    },
  },

  "restore onto a new machine": {
    row: "The same member on the machine made in place of a lost one, " +
      "without a second join",
    async run({ c, apply, backup, restore, method }) {
      const first = await apply();
      verified(first, "first apply");
      const good = await backup();
      equal(good.status, "stored", good.reason);
      // Its machine is still there.
      const there = await restore(good.backup!.id, true);
      equal(there.status, "refused");
      assert.match(there.reason, /still there/);
      const { plan } = await current(c.root, (await load(c.root)).scope);
      await c.lose();
      await method(c.rig.behavior, "deleteMachine", {
        machine: serveIdentity(plan),
      });
      const old = await restore(good.backup!.id);
      equal(old.status, "unchanged", old.reason);
      assert.match(old.reason, /machine (binding changed|is being deleted)/);
      // A serve that does not start leaves the restore open: no apply runs
      // on the half-made member, and the same restore goes on.
      await c.arm("no-start");
      const open = await restore(good.backup!.id, true);
      equal(open.status, "blocked", open.reason);
      // Not short of it: the backup's state was in place by then.
      assert((await load(c.root)).restoring?.replaced, open.reason);
      const barred = await apply();
      equal(barred.status, "blocked");
      const why = await method(c.cluster, "validate", {
        run: crypto.randomUUID(),
      });
      equal(why.reason, "restore in progress");
      const drift = await method(c.cluster, "driftReport", {
        run: crypto.randomUUID(),
      });
      equal(drift.status, "refused");
      equal(drift.reason, "restore in progress");
      const restored = await restore(good.backup!.id);
      equal(restored.status, "restored", restored.reason);
      equal(restored.newMachine, true);
      equal(restored.memberId, first.memberId);
      assert(await c.hasRun(first.smokeRunId!));
      const after = await apply();
      verified(after, "apply after the restore");
      equal(after.memberId, first.memberId);
      assert.notEqual(after.providerId, first.providerId);
      assert.notEqual(after.machineId, first.machineId);
      equal((await c.hubMember())?.status, "online");
      await oneJoin(c);
    },
  },

  "restore with worker pools": {
    row: "Every worker verified on the restored member, a token replaced " +
      "since the backup included",
    workers: {
      execution: "remote-only",
      pools: [
        { name: "general", replicas: 1, labels: {} },
        { name: "build", replicas: 1, labels: { role: "build" } },
      ],
    },
    async run({ c, apply, backup, restore }) {
      const first = await apply();
      verified(first, "first apply");
      const good = await backup();
      equal(good.status, "stored", good.reason);
      assert.deepEqual([...good.backup!.workers].sort(), [
        "build-0",
        "general-0",
      ]);
      // One worker's server token is revoked and made anew after it: the
      // worker then holds one the backup does not know.
      const before = await c.workerTokens("build-0");
      const tokens = await c.memberSwamp(["access", "token", "list"], "admin");
      const mine = (tokens.tokens ?? tokens).find((t: {
        name: string;
      }) => t.name.startsWith("build-0-c"));
      assert(mine, JSON.stringify(tokens).slice(0, 1000));
      await c.memberSwamp(["access", "token", "revoke", mine.name], "admin");
      await Deno.remove(
        await c.workerDir("build-0") + "/root/secrets/server-token",
      );
      verified(await apply(), "apply with a new token");
      assert.notEqual((await c.workerTokens("build-0")).server, before.server);
      const restored = await restore(good.backup!.id);
      equal(restored.status, "restored", restored.reason);
      equal((await c.workerTokens("build-0")).server, before.server);
      equal(await c.workerStarts("general-0"), 1, "it was started again");
      const after = await c.memberSwamp([
        "worker",
        "list",
      ], "admin");
      assert.match(JSON.stringify(after), /build-0/);
      equal((await c.rig.creates()).length, 3);
    },
  },

  "destroy with a final backup": {
    row: "A last backup before anything goes, or nothing goes; the worker, " +
      "the member and the machines gone, the backups kept until told otherwise",
    workers: {
      execution: "remote-only",
      pools: [{ name: "build", replicas: 1, labels: {} }],
    },
    async run({ c, apply, backup, destroy, method }) {
      const first = await apply();
      verified(first, "first apply");
      const before = await backup();
      equal(before.status, "stored", before.reason);
      const plan = async (choice = {}) =>
        await method(c.cluster, "destroyPlan", choice) as DestroyPlan;
      const reviewed = await plan();
      assert.deepEqual(reviewed.refusals, []);
      assert.deepEqual(reviewed.notRevoked, []);
      // Persistent data is kept without being asked for.
      assert.deepEqual(reviewed.retention, {
        finalBackup: true,
        backups: "keep",
      });
      equal(reviewed.finalBackup.action, "take");
      equal(reviewed.machines.length, 2);

      // No room for the backup: nothing is removed, and the serve runs.
      await c.arm("disk-full");
      const failed = await destroy(reviewed.fingerprint);
      assert(!failed.passed);
      equal(failed.status, "blocked");
      assert.match(failed.reason, /^final backup: the copy on the member/);
      equal(failed.machines[0].tokens, "planned");
      equal((await c.hubMember())?.memberId, first.memberId);
      assert(await c.rig.owned());
      equal((await load(c.root)).destroyed, undefined);

      const done = await destroy((await plan()).fingerprint);
      equal(done.status, "destroyed", done.phase + ": " + done.reason);
      assert(done.passed);
      equal(done.machines[0].tokens, "revoked");
      equal(done.networkPaths, "removed");
      equal(done.finalBackup.result, "taken");
      equal(await c.rig.owned(), null);
      const gone = await c.hubMember() as { removedAt?: string } | null;
      assert(!gone || gone.removedAt, "the Hub still has the member");
      // The last one is whole, and the one before it is still there.
      const s = await load(c.root);
      const at = backupKey(await current(c.root, s.scope));
      const read = await run("swamp", [
        "vault",
        "read-secret",
        at.vault,
        at.key,
        "--force",
        "--json",
      ], { cwd: c.bench.repo.dir, keep: false });
      const last = done.finalBackup.id!;
      const m = await verifySeal(
        c.root + "/backups/" + last + ".backup",
        json(read.out).value,
      );
      equal(m.memberId, first.memberId);
      const ids = async () =>
        ((await method(c.cluster, "listBackups")).backups as { id: string }[])
          .map((b) => b.id);
      assert.deepEqual(await ids(), [last, before.backup!.id]);

      equal((await plan()).status, "nothing");
      // The earlier ones go when that is chosen; the last one stays.
      const purge = await plan({ backups: "delete" });
      assert.deepEqual(purge.backups.map((b) => b.action), ["keep", "delete"]);
      equal((await destroy(purge.fingerprint)).status, "destroyed");
      assert.deepEqual(await ids(), [last]);
    },
  },

  "upgrade to another build": {
    row: "The serve on the new build after a backup, its identity and state " +
      "kept; stale plans and a wrong archive change nothing",
    async run(bed) {
      const { c, plan, apply, upgrade, backup, restore } = bed;
      const before = await plan();
      equal(before.upgrade, null);
      const first = await apply();
      verified(first, "first apply");
      await userContent.write(c.memberRoot);
      const same = await plan();
      const none = await upgrade(same.fingerprint);
      equal(none.status, "refused");
      assert.match(none.reason, /runs that build already/);
      const fingerprint = await due(bed);
      // The plan from before the profile changed is not this one.
      const stale = await upgrade(same.fingerprint);
      equal(stale.status, "refused");
      equal(stale.reason, "stale plan");
      const old = await apply(same.fingerprint);
      equal(old.status, "blocked");
      equal(old.reason, "stale plan");
      const nothing = await upgrade(fingerprint, true);
      assert.match(nothing.reason, /no open upgrade/);
      // An apply leaves the build alone.
      equal((await apply()).resolvedVersion, OLD);
      // Not the pinned archive: nothing on the member is touched.
      await c.giveNext(false);
      const systemd = await c.systemd();
      const wrong = await upgrade((await plan()).fingerprint);
      equal(wrong.status, "unchanged", wrong.reason);
      assert(!wrong.passed);
      assert.match(wrong.reason, /release archive changed/);
      assert.deepEqual(await c.systemd(), systemd);
      await allRun(bed, OLD, "after a wrong archive");

      await c.giveNext();
      const good = await upgrade((await plan()).fingerprint);
      equal(good.status, "upgraded", good.reason);
      assert(good.passed && good.backup);
      const after = await allRun(bed, NEW, "upgraded");
      equal(after.memberId, first.memberId);
      equal(after.providerId, first.providerId);
      assert(await c.hasRun(first.smokeRunId!), "its runs are gone");
      await userContent.whole(c.memberRoot);
      await oneJoin(c);
      equal((await plan()).upgrade, null);
      // The build it left is not the one to restore.
      const left = await restore(good.backup);
      equal(left.status, "refused");
      assert.match(left.reason, /another swamp build/);
      const own = await backup();
      equal(own.status, "stored", own.reason);
      equal(own.backup!.version, NEW);
      const restored = await restore(own.backup!.id);
      equal(restored.status, "restored", restored.reason);
      // Back to an older build is no upgrade.
      await c.profile(OLD);
      const down = await upgrade((await plan()).fingerprint);
      equal(down.status, "refused");
      assert.match(down.reason, /older build/);
    },
  },

  "an upgrade whose serve fails goes back": {
    row: "Not ready, no check-in, a failed smoke: the old build again, on " +
      "the state from before",
    async run(bed) {
      const { c, plan, apply, upgrade } = bed;
      const first = await apply();
      verified(first, "first apply");
      await userContent.write(c.memberRoot);
      await due(bed);
      await c.giveNext();
      const old = c.memberRoot + "/swamp.old";
      const kept = () => Deno.lstat(old).then(() => true, () => false);
      for (
        const [what, reason] of [
          ["no-start-new", /unverified/],
          ["no check-in", /unavailable|check-in/i],
          ["bad-smoke", /placement mismatch/],
        ] as const
      ) {
        let watch = Promise.resolve();
        if (what === "no check-in") {
          // Cut the Hub off as the new serve starts, and bring it back once
          // the old binary is in place again.
          c.bench.relay.downWhen(async () =>
            await kept() &&
            (await c.systemd()).at(-1)!.startsWith("enable --now")
          );
          watch = (async () => {
            while (c.bench.relay.isUp) {
              await new Promise((r) => setTimeout(r, 100));
            }
            while (await kept()) await new Promise((r) => setTimeout(r, 100));
            await c.bench.relay.up();
          })();
        } else await c.arm(what);
        const o = await upgrade((await plan()).fingerprint);
        await Promise.race([
          watch,
          new Promise((_, no) =>
            setTimeout(() => no(new Error(what + ": the Hub stayed up")), 5000)
          ),
        ]);
        equal(o.status, "rolled-back", what + ": " + o.reason);
        assert(!o.passed, what);
        assert(reason.test(o.reason), what + ": " + o.reason);
        equal(o.direction, "back");
        await userContent.whole(c.memberRoot);
        assert(await c.hasRun(first.smokeRunId!), what);
        await allRun(bed, OLD, what);
      }
      await oneJoin(c);
    },
  },

  "an upgrade with a worker that does not come back": {
    row: "That worker on the old build again, the upgrade open: it goes on " +
      "with the same command, or back",
    workers: pair,
    async run(bed) {
      const { c, plan, apply, backup, destroy, upgrade, method } = bed;
      verified(await apply(), "first apply");
      await due(bed);
      await c.giveNext();
      const last = await c.workerDir("build-1");
      const stuck = async () => {
        const { fingerprint } = await plan();
        await Deno.writeTextFile(last + "/systemd/no-start", "");
        const o = await upgrade(fingerprint);
        equal(o.status, "blocked", o.reason);
        assert.match(o.reason, /build-1 runs the old build again/);
        equal(o.serve, NEW);
        assert.deepEqual(o.workers, [
          { name: "build-0", build: NEW },
          { name: "build-1", build: OLD },
        ]);
        assert.deepEqual(await c.binaries(), [NEW, NEW, OLD]);
        return fingerprint;
      };
      const back = await stuck();
      // Nothing else goes on over an open upgrade.
      equal((await apply()).status, "blocked");
      const why = await method(c.cluster, "validate", {
        run: crypto.randomUUID(),
      });
      equal(why.reason, "upgrade in progress");
      const refused = await backup();
      equal(refused.status, "failed");
      equal(refused.reason, "upgrade in progress");
      const drift = await method(c.cluster, "driftReport", {
        run: crypto.randomUUID(),
      });
      equal(drift.reason, "upgrade in progress");
      const doom = (choice = {}) =>
        method(c.cluster, "destroyPlan", choice) as Promise<
          Record<string, unknown> & DestroyPlan
        >;
      const doomed = await doom();
      assert.match(doomed.refusals[0], /an upgrade is open/);
      equal((await destroy(doomed.fingerprint)).status, "refused");
      assert.deepEqual((await doom({ finalBackup: false })).refusals, []);
      const other = await upgrade("0".repeat(64));
      assert.match(other.reason, /another upgrade is open/);
      const returned = await upgrade(back, true);
      equal(returned.status, "rolled-back", returned.reason);
      assert(returned.passed);
      await allRun(bed, OLD, "gone back");

      const on = await stuck();
      const done = await upgrade(on);
      equal(done.status, "upgraded", done.reason);
      assert(done.resumed || done.passed);
      await allRun(bed, NEW, "gone on");
      equal((await c.rig.creates()).length, 3);
    },
  },

  "an upgrade stopped at each step goes on": {
    row: "Killed after any step, the same command takes it from there",
    workers: one,
    async run(bed) {
      const { c, upgrade } = bed;
      const { fingerprint, cut } = await cuts(bed);
      const all = [...forward, ...rest];
      for (let n = 0; n < all.length; n++) await cut(all.slice(0, n), false);
      assert.deepEqual(await c.binaries(), [NEW, NEW]);
      const done = await upgrade(fingerprint);
      equal(done.status, "upgraded", done.reason);
      assert(done.passed);
      await allRun(bed, NEW, "gone on");
    },
  },

  "an upgrade stopped at each step on its way back": {
    row: "All of it on the new build and not finished, then gone back, " +
      "killed after any step of that",
    workers: one,
    async run(bed) {
      const { c, upgrade } = bed;
      const { fingerprint, cut } = await cuts(bed);
      await cut([...forward, ...rest], false);
      assert.deepEqual(await c.binaries(), [NEW, NEW]);
      const all = [...back, ...rest];
      for (let n = 0; n < all.length; n++) await cut(all.slice(0, n), true);
      const returned = await upgrade(fingerprint, true);
      equal(returned.status, "rolled-back", returned.reason);
      await allRun(bed, OLD, "gone back");
    },
  },

  "rotate every credential": {
    row: "New SSH keys, certificate, CA and tokens on the running machines, " +
      "one worker at a time; every old token refused; a backup from before " +
      "says that it brings them back. Right after a repair, too",
    workers: one,
    async run(bed) {
      const { c, apply, audit, backup, drift, repair, restore, rotate } = bed;
      const first = await apply();
      verified(first, "first apply");
      // A repair that ended does not keep a rotation from being planned.
      Deno.kill(
        Number(
          await Deno.readTextFile(
            await c.workerDir("build-0") + "/systemd/swamp-worker.pid",
          ),
        ),
        "SIGKILL",
      );
      const report = await drift();
      equal(report.repair, "available", JSON.stringify(report.findings));
      verified(await repair(report.fingerprint!), "repair");
      const older = await backup();
      equal(older.status, "stored", older.reason);

      // Nothing new in the vault: that is said, and what is not needed for it.
      const bare = await rotation(bed);
      assert.deepEqual(results(bare), {
        "ssh-keys serve": "planned",
        "ssh-keys build-0": "planned",
        "swamp-club serve": "skipped",
        "certificate serve": "skipped",
        "member-tokens serve": "planned",
        "worker-tokens build-0": "planned",
      });
      equal(bare.newCa, false);
      equal(bare.backups, 1);
      const none = await rotation(bed, ["certificate"]);
      equal(none.rotates, false);
      const idle = await rotate(none.fingerprint, ["certificate"]);
      equal(idle.status, "refused");
      assert.match(idle.reason, /nothing to rotate/);

      const before = await held(c, ["build-0"]);
      const keys = c.bench.keys;
      // The audit knows the old ones too from here on.
      await audit();
      const fresh = await c.bench.newCertificate();
      const p = await rotation(bed);
      equal(results(p)["certificate serve"], "planned");
      equal(p.newCa, true);
      assert.deepEqual(p.restarts.workers, [{ name: "build-0", restarts: 2 }]);
      equal(p.restarts.serve, 1);
      const stale = await rotate(bare.fingerprint);
      equal(stale.status, "refused");
      equal(stale.reason, "stale plan");
      const starts = await c.workerStarts("build-0");
      const creates = await c.rig.creates();

      const done = await rotate(p.fingerprint);
      equal(done.status, "rotated", done.reason + JSON.stringify(done.parts));
      assert(done.passed);
      equal(await c.workerStarts("build-0"), starts + 2);
      const after = await held(c, ["build-0"]);
      for (const [name, value] of Object.entries(before)) {
        assert(value !== after[name], name + " is the old one");
      }
      equal(after.cert, fresh.cert);
      equal(after["build-0 ca"], fresh.ca);
      // A new key each, and both old ones gone.
      const now = c.bench.keys;
      equal(now.length, keys.length);
      equal(now.filter((k) => !keys.includes(k)).length, 2);
      for (const t of ["access", "admin", "build-0 server token"]) {
        equal(await says(c, before[t]), "401", t);
        equal(await says(c, after[t]), "200", t);
      }
      assert(done.notes.some((n) => n.includes("cannot be revoked")));
      assert(done.notes.some((n) => n.startsWith("1 backup(s) hold")));
      equal((await load(c.root)).trust, undefined);
      assert.deepEqual(await c.rig.creates(), creates);
      const again = await apply();
      equal(again.memberId, first.memberId);
      equal(again.machineId, first.machineId);
      await rotatedWhole(bed, "after the rotation");

      const restored = await restore(older.backup!.id);
      equal(restored.status, "restored", restored.reason);
      assert.match(restored.reason, /from before a rotation/);
      equal(await says(c, before.access), "200");
    },
  },

  "a rotation whose serve fails goes back": {
    row: "On its old certificate again when it does not start or does not " +
      "check in at the Hub; the new tokens stay; then again, and it does",
    workers: one,
    async run(bed) {
      const { c, apply, audit, rotate } = bed;
      verified(await apply(), "first apply");
      const kinds = ["certificate", "member-tokens"];
      await audit();
      const before = await held(c, ["build-0"]);
      const fresh = await c.bench.newCertificate();
      // The key of another certificate: refused before anything is touched.
      const other = await c.bench.newCertificate();
      await c.bench.vaultPut("serve-key", fresh.key);
      await assert.rejects(
        () => rotation(bed, kinds),
        /the vault's TLS key is not the certificate's/,
      );
      await c.bench.vaultPut("serve-key", other.key);

      let last = before;
      for (const fault of ["no-start", "no check-in"] as const) {
        if (fault === "no-start") await c.arm(fault);
        // A CA file without the Hub's: the serve starts, and does not find it.
        else {await c.bench.vaultPut(
            "serve-ca",
            other.ca.replace(before.ca, ""),
          );}
        const p = await rotation(bed, kinds);
        equal(
          p.notes.some((n) => n.includes("leaves out a CA")),
          fault !== "no-start",
        );
        const o = await rotate(p.fingerprint, kinds);
        equal(o.status, "partly", fault + ": " + o.reason);
        assert(!o.passed);
        assert.deepEqual(results(o), {
          "certificate serve": "rolled-back",
          "member-tokens serve": "rotated",
        });
        const now = await held(c, ["build-0"]);
        for (const f of ["key", "cert", "ca"]) equal(now[f], before[f], f);
        equal(await says(c, last.access), "401", fault);
        equal(await says(c, now.access), "200", fault);
        // The worker trusts both CAs, and keeps doing so.
        assert(now["build-0 ca"].includes(before.ca.trim()), fault);
        assert(
          now["build-0 ca"].includes(other.ca.replace(before.ca, "").trim()),
          fault,
        );
        await audit();
        await rotatedWhole(bed, fault);
        last = now;
      }
      await c.bench.vaultPut("serve-ca", other.ca);
      const p = await rotation(bed, kinds);
      const done = await rotate(p.fingerprint, kinds);
      equal(done.status, "rotated", done.reason);
      const now = await held(c, ["build-0"]);
      equal(now.cert, other.cert);
      equal(now["build-0 ca"], other.ca);
      await rotatedWhole(bed, "on the new certificate");
    },
  },

  "a rotation with a worker that is offline": {
    row: "Left with what it has and named, the others rotated, one of them " +
      "with a token that had ended; rotated once it is back",
    workers: pair,
    async run(bed) {
      const { c, apply, audit, rotate } = bed;
      verified(await apply(), "first apply");
      const kinds = ["ssh-keys", "worker-tokens", "member-tokens"];
      const workers = ["build-0", "build-1"];
      await audit();
      // The token of the one that is there ends.
      await c.memberCli(["worker", "token", "revoke", "build-0"], "admin");
      const short = await c.memberCli([
        "worker",
        "token",
        "create",
        "build-0",
        "--max-enrollments",
        "1",
        "--duration",
        "1m",
        "--label",
        "pool=build",
      ], "admin");
      assert(short.success, short.err.slice(-1000));
      // The other one's machine lets nobody in, and its worker is gone.
      const dir = await c.workerDir("build-1");
      const address = Object.keys(c.machineDirs).find((a) =>
        c.machineDirs[a] === dir
      )!;
      await c.bench.offline(address);
      Deno.kill(
        Number(await Deno.readTextFile(dir + "/systemd/swamp-worker.pid")),
        "SIGKILL",
      );
      await new Promise((r) => setTimeout(r, 61000));
      const before = await held(c, workers);

      const p = await rotation(bed, kinds);
      const o = await rotate(p.fingerprint, kinds);
      equal(o.status, "partly", o.reason + JSON.stringify(o.parts));
      assert(!o.passed);
      assert.deepEqual(results(o), {
        "ssh-keys serve": "rotated",
        "ssh-keys build-0": "rotated",
        "ssh-keys build-1": "left",
        "member-tokens serve": "rotated",
        "worker-tokens build-0": "rotated",
        "worker-tokens build-1": "left",
      });
      assert.match(o.reason, /build-1/);
      const now = await held(c, workers);
      equal(now["build-1 server token"], before["build-1 server token"]);
      assert(now["build-0 server token"] !== before["build-0 server token"]);
      equal(await says(c, before["build-0 server token"]), "401");
      equal(await says(c, before["build-1 server token"]), "200");
      await audit();

      await c.bench.offline(address, false);
      const next = await rotation(bed, kinds);
      const done = await rotate(next.fingerprint, kinds);
      equal(done.status, "rotated", done.reason + JSON.stringify(done.parts));
      equal(await says(c, before["build-1 server token"]), "401");
      await rotatedWhole(bed, "with both workers");
    },
  },

  "a rotation stopped at each step goes on": {
    row: "Killed after any step, the same command takes it from there; " +
      "nothing else starts over it",
    workers: one,
    async run(bed) {
      const { c, apply, audit, backup, destroy, method, rotate } = bed;
      verified(await apply(), "first apply");
      const before = await held(c, ["build-0"]);
      const keys = c.bench.keys;
      await audit();
      await c.bench.newCertificate();
      const { fingerprint } = await rotation(bed);
      /** A run of these steps, and then no more of it. */
      const cut = async (steps: string[]) => {
        const run = crypto.randomUUID();
        const start = await method(c.cluster, "rotateStart", {
          run,
          fingerprint,
          kinds: [],
        });
        equal(start.status, "progress", String(start.reason));
        const generation = String(start.generation);
        for (const step of steps) {
          const [name, slot] = step.split(" ");
          const o = await method(c.cluster, name, {
            run,
            generation,
            ...slot ? { slot: Number(slot) } : {},
          });
          equal(o.status, "progress", step + ": " + o.reason);
        }
        await releaseReconciled(c.root, run, generation);
      };
      const all = [
        "rotateKey 0",
        "rotateKey 1",
        "ensure",
        "rotateTrust 0",
        "rotateServe",
        "bootstrap",
        "rotateCheck",
        "worker 0",
        "workers",
        "place 0",
        "smoke",
      ];
      for (let n = 0; n < all.length; n++) {
        await cut(all.slice(0, n));
        if (n !== 5) continue;
        // Between the exchange and its check: what was replaced is kept, for
        // the member's account alone, and nothing else goes on.
        const kept = await Deno.stat(c.memberRoot + "/.previous");
        equal(kept.mode! & 0o777, 0o700);
        await audit();
        equal((await apply()).status, "blocked");
        const refused = await backup();
        equal(refused.reason, "rotation in progress");
        for (const m of ["validate", "driftReport"]) {
          const o = await method(c.cluster, m, { run: crypto.randomUUID() });
          equal(o.reason, "rotation in progress", m);
        }
        const doom = (choice = {}) =>
          method(c.cluster, "destroyPlan", choice) as Promise<
            Record<string, unknown> & DestroyPlan
          >;
        const doomed = await doom();
        assert.match(doomed.refusals[0], /a rotation is open/);
        equal((await destroy(doomed.fingerprint)).status, "refused");
        assert.deepEqual((await doom({ finalBackup: false })).refusals, []);
        const other = await rotate("0".repeat(64));
        assert.match(other.reason, /another rotation is open/);
      }
      const done = await rotate(fingerprint);
      equal(done.status, "rotated", done.reason + JSON.stringify(done.parts));
      assert(done.passed);
      assert(done.downSeconds, "the exchange's time was lost");
      const after = await held(c, ["build-0"]);
      for (const [name, value] of Object.entries(before)) {
        assert(value !== after[name], name + " is the old one");
      }
      equal(await says(c, before.access), "401");
      equal(await says(c, before["build-0 server token"]), "401");
      // One new key each, however often it was started.
      equal(c.bench.keys.length, keys.length);
      equal(c.bench.keys.filter((k) => !keys.includes(k)).length, 2);
      await rotatedWhole(bed, "gone on");
    },
  },
};
