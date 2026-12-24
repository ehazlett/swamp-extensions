/**
 * What a drift report says (drift.ts), and what of it a repair keeps
 * (repair.ts): schemas only.
 */
import { z } from "npm:zod@4";
import { userContent } from "../serve/install.ts";
import { hash, id } from "../serve/state.ts";

const name = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/);
const line = z.string().max(160);

export const causes = [
  // A machine, the serve's or a worker's.
  "provider-unreachable",
  "machine-refused",
  "machine-gone",
  "machine-foreign",
  "machine-unreachable",
  "machine-busy",
  "machine-stopped",
  "machine-failed",
  "ssh-target-changed",
  "ssh-unreachable",
  // The serve.
  "not-applied",
  "plan-staged",
  "foreign-installation",
  "state-lost",
  "files-changed",
  "files-exposed",
  "files-shadowed",
  "stopped",
  "not-answering",
  // The Hub's view of the member.
  "hub-unreachable",
  "hub-refused",
  "clock-skew",
  "member-removed",
  "member-changed",
  "check-in-stale",
  // The network.
  "paths-differ",
  "paths-unreadable",
  // A worker.
  "not-made",
  "reshaped",
  "extra",
  "taken-out",
  "token-ended",
  "token-not-bound",
  "labels-differ",
  "not-connected",
  "unhealthy",
  "health-unreadable",
  // A credential.
  "expires-soon",
  "expired",
] as const;
export type Cause = typeof causes[number];

/** What a repair does itself. */
export const repairs = [
  "restart",
  "reinstall",
  "enroll",
  "replace",
  "paths",
] as const;
/**
 * What it does not. `wait`: it may pass; look again. `apply`, `scale`: the
 * plan changed, and that is what carries it out. `restore`: from a backup.
 * `rotate`: a new credential. `person`: someone has to look.
 */
export const others = [
  "wait",
  "apply",
  "scale",
  "restore",
  "rotate",
  "person",
] as const;

export const finding = z.strictObject({
  subject: z.strictObject({
    kind: z.enum(["serve", "worker", "hub", "network", "credential"]),
    /** The worker's name, or what else it is. */
    name: z.string().max(64),
  }),
  cause: z.enum(causes),
  /** `transient`: it may pass by itself. `permanent`: it does not. */
  lasting: z.enum(["transient", "permanent"]),
  action: z.enum([...repairs, ...others]),
  reason: line,
  /** The provider's id of the machine it is about. */
  providerId: z.string().min(1).max(128).nullable(),
});
export type Finding = z.infer<typeof finding>;

/** One credential with an end. Never its value. */
export const credential = z.strictObject({
  /** `serve`, or the worker's name. */
  of: name,
  kind: z.enum([
    "tls-certificate",
    "tls-ca",
    "probe-token",
    "admin-token",
    "enrollment-token",
    "server-token",
    "join-token",
  ]),
  /** Null when it cannot be read. */
  expiresAt: z.iso.datetime().nullable(),
});
export type Credential = z.infer<typeof credential>;

/** One machine of the cluster as it was found. */
export const looked = z.strictObject({
  role: z.enum(["serve", "worker"]),
  name,
  vmName: name,
  /** The provider's state of it; null when the provider did not say. */
  machine: z.string().max(16).nullable(),
  providerId: z.string().min(1).max(128).nullable(),
  /** Null when it could not be asked. */
  healthy: z.boolean().nullable(),
  /** The serve's: its users' own files in the repo. They are no finding. */
  userContent: userContent.optional(),
});
export type Looked = z.infer<typeof looked>;

/** What one step of a report found: the serve's, or one worker's. */
export const part = z.strictObject({
  looked: z.array(looked),
  findings: z.array(finding),
  credentials: z.array(credential),
  /** The serve answers, so its workers can be asked for. */
  serveReady: z.boolean().optional(),
});
export type Part = z.infer<typeof part>;

/** `drift.json` in the state directory: a report's parts, until it is made. */
export const draft = z.strictObject({
  run: id,
  scope: hash,
  startedAt: z.iso.datetime(),
  parts: z.record(z.string(), part),
});

/** What one step of `cluster-inspect` did. */
export const driftStep = z.strictObject({
  simulated: z.boolean(),
  run: id,
  slot: z.int().min(0),
  /** The parts there are: the serve's, and one per worker. */
  parts: z.int().min(0),
  status: z.enum(["ok", "refused"]),
  reason: line,
});
export type DriftStep = z.infer<typeof driftStep>;

export const driftRecord = z.strictObject({
  simulated: z.boolean(),
  run: id,
  /**
   * `clean`: nothing differs. `drift`: read `findings`. `refused`: there is
   * no report; read `reason`.
   */
  status: z.enum(["clean", "drift", "refused"]),
  reason: line,
  environment: name.nullable(),
  cluster: name.nullable(),
  /**
   * What `cluster-repair` would do with this report. `available`: repair
   * what it can. `nothing`: there is nothing for it. `wait`: it could not
   * finish now. `blocked`: something is in its way. `repairReason` says what.
   */
  repair: z.enum(["available", "nothing", "wait", "blocked"]),
  repairReason: line,
  machines: z.array(looked),
  findings: z.array(finding),
  credentials: z.array(credential.extend({
    state: z.enum(["ok", "soon", "expired", "unknown"]),
  })),
  /** What a repair is held to. Null when there is no report. */
  fingerprint: hash.nullable(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime(),
});
export type Drift = z.infer<typeof driftRecord>;

/** The journal's: the last report a repair accepted. */
export const repairing = z.strictObject({
  fingerprint: hash,
  scope: hash,
  findings: z.array(finding),
  /**
   * The cluster was verified since. The same command still goes on from this
   * report, and nothing else has to wait for it.
   */
  done: z.literal(true).optional(),
});

/** A repair under way, in its observation. */
export const repairProgress = z.strictObject({
  /** The report the person reviewed. Null until it is accepted. */
  fingerprint: hash.nullable(),
  /** The parts the report is looked at in: the `review` slots. */
  parts: z.int().min(1),
  /** That report was accepted before: this goes on from there. */
  resumed: z.boolean(),
  /** What it set out to repair. */
  findings: z.array(finding),
  serve: z.strictObject({
    action: z.enum(["none", "restart", "reinstall"]),
    /** The serve was stopped and its files put back. */
    mended: z.boolean(),
    tries: z.int().min(0),
  }),
  workers: z.array(z.strictObject({
    name,
    action: z.enum(["none", "restart", "reinstall", "enroll", "replace"]),
    /** Stopped, or its tokens revoked: it can be brought back. */
    ready: z.boolean(),
    tries: z.int().min(0),
  })),
  /** Workers it leaves as they are, and why: it does not end verified. */
  left: z.array(z.strictObject({
    name,
    lasting: z.enum(["transient", "permanent"]),
    reason: line,
  })),
});
export type RepairProgress = z.infer<typeof repairProgress>;
