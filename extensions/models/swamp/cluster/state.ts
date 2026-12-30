import { z } from "npm:zod@4";
import {
  machineResources,
  operationHandle,
  sshTarget,
} from "../../provider/contract/contract.ts";
import {
  binding,
  buildVersion,
  bytes,
  clubName,
  digest,
  hash,
  id,
  memberName,
  type PublicAccess,
  publicAccess,
  release,
} from "../serve/state.ts";
import { repairing, repairProgress } from "./finding.ts";

export class Refusal extends Error {}
/**
 * The waits before each SSH readiness check of a machine just made or found.
 * Live, a fresh VM takes about a minute to boot: up to about 110 s in all,
 * close together while it is likely to come up, then backing off (each check
 * is about three runModel calls, inside the 100 a method may make). The
 * simulation's machines answer at once.
 */
export const readinessWaits = (live: boolean) =>
  live
    ? [0, 3000, 3000, 3000, 3000, 3000, 3000, 5000, 5000, 10000, 15000, 20000]
      .concat(20000, 20000)
    : [0, 500, 500, 500];
/** The waits before each look at a provider's operation that is under way. */
export const operationWaits = (live: boolean) =>
  live
    ? [0, 5000, 10000, 15000, 20000, 20000, 20000, 20000]
    : [0, 500, 500, 500];
export function requireApply(
  condition: unknown,
  reason: string,
): asserts condition {
  if (!condition) throw new Refusal(reason);
}
export const checksum = (value: unknown) =>
  digest(bytes(JSON.stringify(value)));
const name = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
const check = z.enum(["unchecked", "pending", "verified", "failed"]);
const reasonText = z.string().max(160);
/** One worker replica in an apply: its machine and its worker. */
export const workerCheck = z.strictObject({
  name,
  pool: name,
  ordinal: z.int().min(0),
  vmName: name,
  /** What the plan said of its machine: create, resume or reuse. */
  action: z.enum(["create", "resume", "reuse"]),
  providerId: z.string().min(1).max(128).nullable(),
  /** The machine id the worker's token is bound to, from its record. */
  machineId: z.string().max(64).nullable(),
  /** The worker machine's measurement over SSH, taken by `place`. */
  digest: hash.nullable(),
  /** What the worker package said it did: install, tokens, start. */
  binary: z.string().max(32).nullable(),
  unit: z.string().max(32).nullable(),
  // swamp-quality-ignore credentials-sensitive-field: a word of the worker package's summary (minted, kept), never a token
  token: z.string().max(32).nullable(),
  // swamp-quality-ignore credentials-sensitive-field: a word of the worker package's summary, never a token
  serverToken: z.string().max(32).nullable(),
  start: z.string().max(32).nullable(),
  status: check,
  reason: reasonText,
});
export type WorkerCheck = z.infer<typeof workerCheck>;
/** One pool's placed smoke: where its step ran. */
export const placementCheck = z.strictObject({
  pool: name,
  runId: id.nullable(),
  /** The worker whose SSH measurement the step's measurement is. */
  worker: name.nullable(),
  digest: hash.nullable(),
  status: check,
  reason: reasonText,
});
export type PlacementCheck = z.infer<typeof placementCheck>;
const labels = z.record(z.string(), z.string());
/** What a worker was, or is to be, made with. */
export const workerShape = z.strictObject({
  size: machineResources.nullable(),
  labels: labels.nullable(),
});
/** One worker of a scale plan (scale.ts): what the scale does with it. */
export const scaleChange = z.strictObject({
  name,
  pool: name,
  ordinal: z.int().min(0),
  vmName: name,
  /**
   * `keep`: verified again, as an apply does. `add`: made. `replace`: taken
   * out, then made again with the plan's size and labels. `remove`: taken
   * out.
   */
  action: z.enum(["keep", "add", "replace", "remove"]),
  /**
   * The worker's machine now. `none`: there is none, and none was bound.
   * `making`: its create is not over. `running`, `stopped`: bound. `gone`:
   * bound, and the provider has it no more. `unreachable`: bound, and the
   * provider cannot say. `foreign`: the provider's machine is not one the
   * journal binds, so it is never deleted.
   */
  machine: z.enum([
    "none",
    "making",
    "running",
    "stopped",
    "gone",
    "unreachable",
    "foreign",
  ]),
  providerId: z.string().min(1).max(128).nullable(),
  /** What it was made with, as the journal has it; null for a new one. */
  from: workerShape.nullable(),
  /** What the plan wants; null for one that leaves. */
  to: workerShape.nullable(),
  /** Why it is replaced, or what becomes of a machine that is not deleted. */
  reason: reasonText,
});
export type ScaleChange = z.infer<typeof scaleChange>;
/** One change under way: how far taking the worker out has come. */
export const scaleStep = scaleChange.extend({
  /** `none`: nothing to take out. `left`: its machine is not the cluster's. */
  out: z.enum(["none", "planned", "pending", "failed", "done", "left"]),
  tokens: z.enum(["none", "planned", "failed", "revoked"]),
  /** Its machine was running, and its steps ended before it was removed. */
  drained: z.boolean(),
});
export type ScaleStep = z.infer<typeof scaleStep>;
export const scalePool = z.strictObject({
  pool: name,
  /** Workers the plan wants of it. */
  replicas: z.int().min(0),
  /** The pool has no worker for a while: its steps wait. */
  gap: z.boolean(),
  reason: reasonText,
});
/** What `scalePlan` writes: a review of what `cluster-scale` would do. */
export const scalePlanRecord = z.strictObject({
  simulated: z.boolean(),
  environment: name,
  cluster: name,
  /** `nothing`: every worker is kept as it is. */
  status: z.enum(["planned", "nothing"]),
  changes: z.array(scaleChange),
  pools: z.array(scalePool),
  /** Workers that leave and wait for another scale: one takes eight. */
  waiting: z.array(name),
  fingerprint: hash,
  plannedAt: z.string(),
});
export type ScalePlan = z.infer<typeof scalePlanRecord>;

export const observation = z.strictObject({
  schemaVersion: z.literal(2),
  /** False under the live setting: a real Hub, a real member. */
  simulated: z.boolean(),
  /** False under the live setting: the pinned release, not test pins. */
  synthetic: z.boolean(),
  applyRunId: id,
  generation: id.nullable(),
  fingerprint: hash.nullable(),
  provider: name.nullable(),
  vmName: name.nullable(),
  /** The build the cluster runs, or, before it has a member, will run. */
  resolvedVersion: buildVersion.nullable(),
  providerBinding: hash.nullable(),
  /** Derived from the provider's own id, which `providerId` holds. */
  machineId: id.nullable(),
  providerId: z.string().min(1).max(128).nullable(),
  /** The provider operation that made the machine, when it had one. */
  operationId: z.string().min(1).max(128).nullable(),
  memberId: id.nullable(),
  instanceId: id.nullable(),
  smokeRunId: id.nullable(),
  marker: hash.nullable(),
  digest: hash.nullable(),
  guest: check,
  serve: check,
  enrollment: check,
  visibility: check,
  smoke: check,
  placement: check,
  status: z.enum(["progress", "pending", "blocked", "verified"]),
  phase: z.enum([
    "validate",
    "claim",
    "propose",
    "ensure",
    "bootstrap",
    "scale",
    "review",
    "repair",
    "mend",
    "change",
    "worker",
    "workers",
    "place",
    "smoke",
    "finalize",
  ]),
  reason: reasonText,
  /** Every replica the plan has, in order: the apply workflow's slots. */
  workers: z.array(workerCheck).default([]),
  /** Every pool, in order: the apply workflow's placement slots. */
  placements: z.array(placementCheck).default([]),
  /** A scale's changes and how far they are. Null for an apply. */
  scale: z.strictObject({
    /** The plan the person reviewed. */
    fingerprint: hash,
    /** That plan was accepted before: this goes on from there. */
    resumed: z.boolean(),
    /** Digest of the serve as the scale found it: `ensure` holds it to that. */
    serve: hash,
    /** How many `change` steps it takes at most. */
    steps: z.int().min(0),
    changes: z.array(scaleStep),
    pools: z.array(scalePool),
    waiting: z.array(name),
  }).nullable().default(null),
  /** A repair's report and how far it is. Null for an apply and a scale. */
  repair: repairProgress.nullable().default(null),
});
export type Observation = z.infer<typeof observation>;
export function empty(applyRunId: string): Observation {
  return {
    schemaVersion: 2,
    simulated: true,
    synthetic: true,
    applyRunId,
    generation: null,
    fingerprint: null,
    provider: null,
    vmName: null,
    resolvedVersion: null,
    providerBinding: null,
    machineId: null,
    providerId: null,
    operationId: null,
    memberId: null,
    instanceId: null,
    smokeRunId: null,
    marker: null,
    digest: null,
    guest: "unchecked",
    serve: "unchecked",
    enrollment: "unchecked",
    visibility: "unchecked",
    smoke: "unchecked",
    placement: "unchecked",
    status: "progress",
    phase: "validate",
    reason: "",
    workers: [],
    placements: [],
    scale: null,
    repair: null,
  };
}
/** What the journal keeps of one worker's machine. It holds no key. */
export const workerMachine = z.strictObject({
  pool: name,
  ordinal: z.int().min(0),
  binding: z.strictObject({ providerBinding: hash, machineId: id }).nullable(),
  providerId: z.string().min(1).max(128).nullable(),
  operation: operationHandle.nullable(),
  target: sshTarget.nullable(),
  /**
   * What it was made with: the size asked for and the labels its token is
   * bound to. Absent in a journal from before `cluster-scale`, until the next
   * reconfigure or apply.
   */
  size: machineResources.optional(),
  labels: labels.optional(),
  /** A scale revoked its tokens: its machine is to be deleted. */
  retired: z.literal(true).optional(),
  /** The build it is to run. Absent: the first one there was. */
  build: buildVersion.optional(),
});
export type WorkerMachine = z.infer<typeof workerMachine>;
// The narrow destroy (destroy.ts): its plan, its record, and the journal's
// part while one runs.
/** One machine the cluster started, and what destroy does with it. */
export const plannedMachine = z.strictObject({
  role: z.enum(["serve", "worker"]),
  /** The worker's name; null for the serve. */
  worker: name.nullable(),
  pool: name,
  ordinal: z.int().min(0),
  vmName: z.string().max(64),
  providerId: z.string().min(1).max(128).nullable(),
  /** The provider's state of it at plan time. */
  state: z.string().max(16),
  /**
   * `delete`: the provider's machine is the one the journal binds. `gone`:
   * the provider has none. `left`: the provider's machine is not the one the
   * journal binds (or the journal binds none), so it is not this cluster's
   * to delete.
   */
  action: z.enum(["delete", "gone", "left"]),
  /** The plan still has it. False: a worker that left the plan. */
  inPlan: z.boolean().default(true),
  /** Revoke the worker's tokens on the member first (its `remove`). */
  revokeTokens: z.boolean(),
  reason: reasonText,
});
export type PlannedMachine = z.infer<typeof plannedMachine>;

/** What the operator chose to keep. The plan's fingerprint covers it. */
export const retention = z.strictObject({
  /** Back up the member before anything is removed. */
  finalBackup: z.boolean(),
  /** The backups there are. A final one is always kept. */
  backups: z.enum(["keep", "delete"]),
});
export type Retention = z.infer<typeof retention>;
const backupFile = z.strictObject({
  file: z.string().max(128),
  /** Null for a file that is damaged or half written. */
  id: id.nullable(),
  createdAt: z.string().nullable(),
});
export const destroyPlanRecord = z.strictObject({
  simulated: z.boolean(),
  environment: name,
  cluster: name,
  /** The cluster's journal already says destroyed. */
  destroyed: z.boolean(),
  /** `nothing`: nothing is left to remove, and the journal says so. */
  status: z.enum(["planned", "nothing"]),
  /** Why a destroy of this plan would be refused. Empty: it would not be. */
  refusals: z.array(reasonText),
  retention,
  machines: z.array(plannedMachine),
  /** Workers past what one destroy takes: another one removes them. */
  waiting: z.array(name),
  member: z.strictObject({
    name: memberName,
    memberId: id.nullable(),
    /** `remove`: the Hub lists it and it is not removed. */
    action: z.enum(["remove", "none"]),
    /** Unused join tokens of the member to revoke. */
    joinReservations: z.int().min(0),
  }),
  finalBackup: z.strictObject({
    /** `taken`: by a destroy that stopped later, and nothing changed since. */
    action: z.enum(["take", "taken", "none"]),
    id: id.nullable(),
    reason: reasonText,
  }),
  backups: z.array(
    backupFile.extend({ action: z.enum(["keep", "delete"]) }),
  ),
  /** The workers whose paths to the serve the provider set. */
  networkPaths: z.strictObject({
    action: z.enum(["remove", "none"]),
    from: z.array(z.string().max(64)),
  }),
  /**
   * Its address on the internet, which goes with it: the name, or null while
   * it has none yet. Left out where a cluster has no address.
   */
  publicAddress: publicAccess.shape.hostname.nullable().optional(),
  /** What stays valid because the member cannot be asked to revoke it. */
  notRevoked: z.array(z.string()),
  /** What is kept, and why. */
  kept: z.array(z.string()),
  fingerprint: hash,
  plannedAt: z.string(),
});
export type DestroyPlan = z.infer<typeof destroyPlanRecord>;

const result = z.enum([
  "planned",
  "removed",
  "gone",
  "pending",
  "failed",
  "left",
]);
export const destroyRecord = z.strictObject({
  simulated: z.boolean(),
  run: id,
  fingerprint: hash.nullable(),
  /**
   * `refused`: nothing was done (a stale plan, an apply in flight).
   * `progress`: under way. `pending`: something is not over yet (a deletion
   * at the provider, a worker that drains): plan and destroy again. `blocked`: a step failed; read `reason`. `destroyed`:
   * nothing the cluster owns is left. `nothing`: there was nothing to do.
   */
  status: z.enum([
    "refused",
    "progress",
    "pending",
    "blocked",
    "destroyed",
    "nothing",
  ]),
  phase: z.enum(["destroy", "backup", "worker", "finish"]),
  reason: reasonText,
  machines: z.array(plannedMachine.extend({
    result,
    tokens: z.enum(["planned", "revoked", "skipped", "failed"]),
  })),
  member: z.strictObject({
    memberId: id.nullable(),
    result: z.enum(["planned", "removed", "none", "failed"]),
  }),
  // The defaults: a destroy that an earlier version left in a journal.
  finalBackup: z.strictObject({
    result: z.enum(["planned", "taken", "failed", "none"]),
    id: id.nullable(),
    reason: reasonText,
  }).default({ result: "none", id: null, reason: "" }),
  backups: z.array(
    backupFile.extend({
      result: z.enum(["kept", "planned", "deleted", "failed"]),
    }),
  ).default([]),
  networkPaths: z.enum(["planned", "removed", "none"]).default("none"),
  waiting: z.array(name).default([]),
  notRevoked: z.array(z.string()).default([]),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type DestroyRecord = z.infer<typeof destroyRecord>;

/** The journal's part: the accepted plan, while a destroy runs. */
export const destroying = destroyRecord.omit({ simulated: true }).extend({
  joinReservations: z.int().min(0),
});

// Backup and restore (backup.ts): their records, and the journal's part
// while a restore is open.
/** What one backup holds. Never a secret. */
export const backupContents = z.strictObject({
  id,
  createdAt: z.string(),
  /** The state is of this swamp build. */
  version: z.string().max(64),
  memberId: id,
  machineId: id,
  /** The archive's bytes, before encryption, and their digest. */
  size: z.int().positive(),
  sha256: hash,
  /** Which vault key it is encrypted with: a digest that names it. */
  keyId: z.string().max(16),
  /** The worker replicas the cluster had then. */
  workers: z.array(z.string().max(128)),
});
export type BackupContents = z.infer<typeof backupContents>;
export const backupRecord = z.strictObject({
  simulated: z.boolean(),
  run: id,
  /**
   * `stored`: written, read back and counted. `refused`: nothing was done.
   * `failed`: there is no new backup; read `reason`, and `serve`.
   */
  status: z.enum(["stored", "refused", "failed"]),
  reason: reasonText,
  backup: backupContents.nullable(),
  /**
   * The member serve after it: `running`, `stopped` (it did not run before
   * either), `down` (stopped for the copy, and did not come back) or
   * `unknown`.
   */
  serve: z.enum(["running", "stopped", "down", "unknown"]),
  /** Seconds the serve was down for the copy. */
  downSeconds: z.int().min(0).nullable(),
  /** The cluster's backups after it, newest first, and those deleted. */
  kept: z.array(id),
  pruned: z.array(id),
  startedAt: z.string(),
  finishedAt: z.string(),
});
export type BackupRecord = z.infer<typeof backupRecord>;
export const backupList = z.strictObject({
  backups: z.array(backupContents),
  /** Files in the backup directory that are none, or damaged. */
  unreadable: z.int().min(0),
  listedAt: z.string(),
});
export const restoreRecord = z.strictObject({
  simulated: z.boolean(),
  run: id,
  generation: id.nullable(),
  /**
   * `refused`: nothing was done. `progress`: under way. `restored`: the
   * member runs the backup's state, and passed readiness, check-in and
   * smoke. `reverted`: it did not, and the state it replaced is back.
   * `unchanged`: it stopped before the state was replaced. `pending` and
   * `blocked`: the restore is still open; run it again.
   */
  status: z.enum([
    "refused",
    "progress",
    "restored",
    "reverted",
    "unchanged",
    "pending",
    "blocked",
  ]),
  phase: z.enum(["start", "state", "finish"]),
  reason: reasonText,
  newMachine: z.boolean(),
  backup: backupContents.nullable(),
  memberId: id.nullable(),
  at: z.string(),
});
export type RestoreRecord = z.infer<typeof restoreRecord>;
/** The open restore. While it is there, an apply is refused. */
export const restoring = z.strictObject({
  run: id,
  backup: id,
  /** Onto a machine made for it: there is no replaced state to put back. */
  newMachine: z.boolean(),
  /** The member may hold a replaced state, kept under this run. */
  replaced: id.nullable(),
});

// The upgrade (upgrade.ts): its record, and the journal's part while one is
// open.
export const upgradeRecord = z.strictObject({
  simulated: z.boolean(),
  run: id,
  generation: id.nullable(),
  /**
   * `refused`: nothing was done. `progress`: under way. `upgraded`: serve and
   * workers run the new build, and the cluster was verified as an apply does.
   * `rolled-back`: they run the old one again, on the state backed up before
   * the switch; with a `reason` that names a worker, all but that one.
   * `unchanged`: it stopped before anything was changed. `pending` and
   * `blocked`: the upgrade is still open: run it again, or with `back`.
   */
  status: z.enum([
    "refused",
    "progress",
    "upgraded",
    "rolled-back",
    "unchanged",
    "pending",
    "blocked",
  ]),
  phase: z.enum(["start", "serve", "check", "back", "finish"]),
  reason: reasonText,
  from: buildVersion.nullable(),
  to: buildVersion.nullable(),
  /** Under way to `to`, or back to `from`. */
  direction: z.enum(["forward", "back"]),
  /** This goes on with an upgrade that was open. */
  resumed: z.boolean(),
  /** The build the serve runs, and each worker. */
  serve: buildVersion.nullable(),
  workers: z.array(z.strictObject({ name, build: buildVersion })),
  /** Taken just before the switch, on the Hub's disk. */
  backup: id.nullable(),
  at: z.string(),
});
export type UpgradeRecord = z.infer<typeof upgradeRecord>;
/** The open upgrade. While it is there, every other change is refused. */
export const upgrading = z.strictObject({
  run: id,
  /** The plan the person reviewed: the same command goes on with it. */
  fingerprint: hash,
  from: buildVersion,
  to: buildVersion,
  direction: z.enum(["forward", "back"]),
  /** The backup of the state before the switch, once it is taken. */
  backup: id.nullable(),
  /** The new binary may be in place. Saved before it is put there. */
  switched: z.boolean(),
  /** The new build may have run on the state. Saved before it is started. */
  started: z.boolean(),
  /** The serve passed its check in this direction: the workers' turn. */
  checked: z.boolean(),
  /** Going back: the backup's state is in place again. */
  restored: z.boolean(),
  /** Going back: the member may hold a state that a restore replaced. */
  replaced: id.nullable(),
  /** Why it goes back, or what stopped it. */
  reason: reasonText,
  /** Going back: workers that did not come up again, for a repair. */
  left: z.array(name),
});
export type Upgrading = z.infer<typeof upgrading>;

// The rotation (rotate.ts): its plan, its record, and the journal's part while
// one is open.
/** What can be rotated, in the order it is done. */
export const rotationKinds = [
  "ssh-keys",
  "swamp-club",
  "certificate",
  "member-tokens",
  "worker-tokens",
] as const;
export type RotationKind = typeof rotationKinds[number];
export const rotationPart = z.strictObject({
  kind: z.enum(rotationKinds),
  /** `serve`, or the worker's name. */
  of: name,
  /**
   * `planned`: to do. `skipped`: there is nothing to rotate, or it cannot be.
   * `rotated`: the new one works, and what could be shown of the old one was.
   * `rolled-back`: the serve did not work with the new one and has its old one
   * again. `left`: it kept its old one, or needs a repair; read `reason`.
   */
  result: z.enum(["planned", "skipped", "rotated", "rolled-back", "left"]),
  reason: reasonText,
});
export type RotationPart = z.infer<typeof rotationPart>;
export const rotationPlan = z.strictObject({
  simulated: z.boolean(),
  /** What the person chose. */
  kinds: z.array(z.enum(rotationKinds)),
  parts: z.array(rotationPart),
  /** There is something to rotate. */
  rotates: z.boolean(),
  /** What stops for it. Workers finish their running steps first. */
  restarts: z.strictObject({
    serve: z.int().min(0),
    /** Each worker's, one worker at a time. */
    workers: z.array(z.strictObject({ name, restarts: z.int().min(0) })),
    /** How long one takes, about. */
    seconds: z.strictObject({ serve: z.int(), worker: z.int() }),
  }),
  /** The CA is another one: workers trust both while the serve changes. */
  newCa: z.boolean(),
  /** When the certificate the serve runs with ends, and the vault's. */
  certificateEnd: z.strictObject({
    now: z.string().nullable(),
    next: z.string().nullable(),
  }),
  /** Backups that hold the tokens from before it. */
  backups: z.int().min(0),
  notes: z.array(z.string().max(240)),
  fingerprint: hash,
});
export type RotationPlan = z.infer<typeof rotationPlan>;
export const rotationRecord = z.strictObject({
  simulated: z.boolean(),
  run: id,
  generation: id.nullable(),
  /**
   * `refused`: nothing was done. `progress`: under way. `rotated`: every part
   * of the plan is, and the cluster was verified as an apply does. `partly`:
   * it is over, and some parts are not: read `parts`. `unchanged`: it stopped
   * before anything was changed. `pending` and `blocked`: the rotation is
   * still open; run it again.
   */
  status: z.enum([
    "refused",
    "progress",
    "rotated",
    "partly",
    "unchanged",
    "pending",
    "blocked",
  ]),
  phase: z.enum(["start", "key", "trust", "serve", "check", "back", "finish"]),
  reason: reasonText,
  parts: z.array(rotationPart),
  /** This goes on with a rotation that was open. */
  resumed: z.boolean(),
  /** Every worker of the plan: the workflow's slots. */
  workers: z.array(name),
  /** Seconds the serve was down, about. */
  downSeconds: z.int().min(0).nullable(),
  notes: z.array(z.string().max(240)),
  at: z.string(),
});
export type RotationRecord = z.infer<typeof rotationRecord>;
/** The open rotation. While it is there, every other change is refused. */
export const rotating = z.strictObject({
  run: id,
  /** Its own ID, through every run of it: what the member keeps things under. */
  id,
  /** The plan the person reviewed: the same command goes on with it. */
  fingerprint: hash,
  parts: z.array(rotationPart),
  /** The member's files that are exchanged. */
  files: z.array(z.enum(["club", "signin", "key", "cert", "ca"])),
  /** The CA is another one: workers that trust both by now. */
  newCa: z.boolean(),
  trusting: z.array(name),
  /**
   * `waiting`: not touched. `switching`: it may have the new files; saved
   * before they go there. `switched`: it runs with them. `checked`: it passed
   * its check with them. `back`: it has its old ones again, to be checked.
   * `returned`: and passed. `none`: nothing of the serve is rotated.
   */
  serve: z.enum([
    "none",
    "waiting",
    "switching",
    "switched",
    "checked",
    "back",
    "returned",
  ]),
  /** Why the serve went back. */
  reason: reasonText,
  /** The pool whose worker checks the exchanged serve. Null: none works. */
  pool: name.nullable(),
  /** Workers that are done, whatever their parts say. */
  settled: z.array(name),
  /** Workers that do not work now: no step is placed on them. */
  away: z.array(name),
  /** Something may have been changed. Saved before it is. */
  touched: z.boolean(),
  downSeconds: z.int().min(0).nullable(),
  /** When the certificate it replaces ends. */
  certificateEnd: z.string().nullable(),
});
export type Rotating = z.infer<typeof rotating>;

/** Who gets in at a cluster's public address (public.ts). */
export const publicWanted = z.object({
  admins: publicAccess.shape.admins,
  collectives: publicAccess.shape.collectives,
});
/** The journal's part, while a cluster has an address or gets one. */
export const publicState = publicWanted.extend({
  /** The run that changes it, or changed it last. */
  run: id,
  /**
   * `address`: the provider is asked for it, and the serve is as it was.
   * `sign-in`: the serve is switched, and may wait for a person. `open`: it
   * works. `closing`: it goes. Saved before anything is touched.
   */
  phase: z.enum(["address", "sign-in", "open", "closing"]),
  hostname: publicAccess.shape.hostname.optional(),
  source: publicAccess.shape.source.optional(),
  /** What was open last, to go back to. */
  last: publicAccess.optional(),
  /** What the serve may still run with, from changes that did not end. */
  had: z.array(publicAccess).max(8),
  /** Why a step of this run stopped. */
  reason: reasonText.optional(),
}).strict();
export type Public = z.infer<typeof publicState>;
/** The access a serve has while the journal's `public` is this. */
export function accessOf(p: Public | undefined): PublicAccess | undefined {
  if (p?.phase === "address") return p.last;
  if (!p?.hostname || !p.source || p.phase === "closing") return undefined;
  const { hostname, source, admins, collectives } = p;
  return { hostname, source, admins, collectives };
}
export const publicRecord = z.strictObject({
  simulated: z.boolean(),
  run: id,
  /**
   * `refused`: nothing was changed. `progress`: under way. `waiting`: a person
   * has to approve the serve at Swamp Club (`signIn`). `open`: the address
   * works. `kept`: the change did not work, and the address is as it was
   * before. `closed`: there is no address (`reason`, when it was to be one).
   * `stopped`: it is half done; run it again, or take the address away.
   */
  status: z.enum([
    "refused",
    "progress",
    "waiting",
    "open",
    "kept",
    "closed",
    "stopped",
  ]),
  phase: z.enum(["address", "serve", "sign-in", "finish", "close"]),
  reason: reasonText,
  hostname: publicAccess.shape.hostname.nullable(),
  admins: z.array(clubName),
  collectives: z.array(clubName),
  /** Where a person approves, and the code to compare. It ends by itself. */
  signIn: z.strictObject({ url: z.string(), code: z.string() }).nullable(),
  at: z.string(),
});
export type PublicRecord = z.infer<typeof publicRecord>;

export const journal = z.strictObject({
  version: z.literal(2),
  scope: hash,
  attempt: observation.nullable(),
  owner: z.strictObject({ run: id, generation: id }).nullable(),
  binding: binding.nullable(),
  providerId: z.string().min(1).max(128).nullable(),
  /** Saved before the first poll of the operation. */
  operation: operationHandle.nullable(),
  /** The SSH target the provider handed over. It holds no key. */
  target: sshTarget.nullable(),
  memberId: id.nullable(),
  initialization: z.enum(["new", "creating", "ready"]),
  challenge: hash.nullable(),
  /**
   * The member's address where workers reach its serve, once its machine is
   * ready. Absent in a journal from before worker pools.
   */
  listen: z.ipv4().nullable().optional(),
  /** Each worker's machine, by worker name. Absent before worker pools. */
  workers: z.record(name, workerMachine).optional(),
  /**
   * The provider was asked for network paths for the workers: saved before
   * the first call, gone once they are taken away. Absent before that.
   */
  networkPaths: z.literal(true).optional(),
  /**
   * The scope a `reconfigure` is writing: set before its first file, gone
   * with its last. Only the same reconfigure finishes one that stopped.
   */
  reconfiguring: hash.optional(),
  /** The destroy under way: its accepted plan and progress. */
  destroying: destroying.optional(),
  /**
   * The final backup of a destroy that did not end, for the next one. Gone
   * once anything else claims the cluster.
   */
  finalBackup: id.optional(),
  /** The open restore, until it is verified or put back. */
  restoring: restoring.optional(),
  /**
   * The last scale plan accepted. The same command goes on with it for as
   * long as what is found is what it leaves half done, or done.
   */
  scaling: z.strictObject({
    fingerprint: hash,
    scope: hash,
    changes: z.array(scaleChange),
  }).optional(),
  /**
   * The last drift report a repair accepted, for the same command again. The
   * repair is over once `done`.
   */
  repairing: repairing.optional(),
  /**
   * The build the cluster runs. Absent: the first one there was, which every
   * cluster from before upgrades runs. Only an upgrade changes it.
   */
  build: buildVersion.optional(),
  /** The open upgrade, until it is verified or gone back from. */
  upgrading: upgrading.optional(),
  /** The open rotation, until it is over. */
  rotating: rotating.optional(),
  /**
   * Workers trust the serve's old and new CA. The two are in the Hub's vault
   * (`trustKey` in workers.ts).
   */
  trust: z.literal(true).optional(),
  /** When tokens were last rotated: a backup from before has the old ones. */
  rotatedAt: z.string().optional(),
  /** Its address on the internet (public.ts). Absent: it has none. */
  public: publicState.optional(),
  /** Every machine this cluster owned is gone: an apply is refused. */
  destroyed: z.boolean().optional(),
});
export type State = z.infer<typeof journal>;
/** The build a cluster, or one of its workers, runs by its journal. */
export const runs = (s: { build?: string } | undefined): string =>
  s?.build ?? release.version;
/** Write that down: the first build as no field, as it always was. */
export function setBuild(s: { build?: string }, version: string) {
  if (version === release.version) delete s.build;
  else s.build = version;
}
export async function privateBytes(path: string, limit = 65536) {
  const info = await Deno.lstat(path);
  requireApply(
    info.isFile && info.nlink === 1 &&
      info.uid ===
        (await Deno.lstat(path.slice(0, path.lastIndexOf("/")))).uid &&
      (info.mode! & 0o777) === 0o600 && info.size <= limit,
    "unsafe file",
  );
  return await Deno.readFile(path);
}
export async function read(path: string) {
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(
    await privateBytes(path),
  );
  const parsed: unknown = JSON.parse(raw);
  // Our initializer writes compact JSON. Reject duplicate keys and edited encodings.
  requireApply(JSON.stringify(parsed) === raw, "noncanonical state");
  return parsed;
}
export async function write(path: string, data: Uint8Array) {
  await Deno.writeFile(path, data, { mode: 0o600, createNew: true });
  using file = await Deno.open(path, { write: true });
  await file.sync();
}
export async function save(root: string, state: State) {
  const data = journal.parse(state);
  const tmp = root + "/" + crypto.randomUUID() + ".tmp";
  await write(
    tmp,
    bytes(JSON.stringify({ data, checksum: await checksum(data) })),
  );
  await Deno.rename(tmp, root + "/controller.json");
  using dir = await Deno.open(root, { read: true });
  await dir.sync();
}
export async function load(root: string) {
  const { data, checksum: sum } = z.strictObject({
    data: z.unknown(),
    checksum: hash,
  }).parse(await read(root + "/controller.json"));
  // The checksum is of the journal as it was saved: a journal from before a
  // field with a default still loads.
  requireApply(sum === await checksum(data), "corrupt controller checkpoint");
  return journal.parse(data);
}
export async function locked<T>(root: string, fn: (s: State) => Promise<T>) {
  const info = await Deno.lstat(root);
  requireApply(
    root.startsWith("/") && info.isDirectory && info.uid !== null &&
      (info.mode! & 0o777) === 0o700,
    "unsafe root",
  );
  await privateBytes(root + "/lock", 0);
  using lock = await Deno.open(root + "/lock", { read: true });
  requireApply(lock.tryLock(true), "controller busy");
  return await fn(await load(root));
}
export function owns(s: State, run: string, generation: string | null) {
  return s.owner?.run === run && s.owner.generation === generation &&
    s.attempt?.applyRunId === run && s.attempt.generation === generation;
}

// Operator-only recovery after stopping the executor and reconciling outstanding
// effects. No workflow method exposes this operation or attempts a timed takeover.
export function releaseReconciled(
  root: string,
  run: string,
  generation: string,
) {
  return locked(root, async (state) => {
    requireApply(owns(state, run, generation) && state.attempt, "stale claim");
    state.attempt.status = "blocked";
    state.attempt.reason = "interrupted apply reconciled";
    state.owner = null;
    state.challenge = null;
    await save(root, state);
  });
}
