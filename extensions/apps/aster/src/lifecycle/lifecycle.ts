// The lifecycle operations of one cluster, without React: the newest reviewed
// plan of each, the drift report and the backups of the last refresh, the
// operation that is still open, and what each run is started with. The
// cluster decides what it accepts: a stale plan or a busy cluster is refused
// there, and its words are shown.
import { isAddressRun } from "../clusters/address.ts";
import {
  CHANGES,
  type ClusterModel,
  type RunEntry,
} from "../clusters/clusters.ts";
import {
  count,
  type Fields,
  list,
  object,
  strings,
  text,
} from "../clusters/records.ts";
import type { RunEnd } from "../runs/operation.ts";
import { WORKFLOWS } from "../wizard/wizard.ts";

export type ReviewKind = "scale" | "upgrade" | "rotate";

export interface Review {
  kind: ReviewKind;
  runId: string | null;
  status: "planned" | "nothing" | "refused" | "failed";
  reason: string;
  fingerprint: string | null;
  plannedAt: string | null;
  /** The cluster's own plan record. */
  plan: Fields;
  /** Of the desired revision, and nothing changed the cluster since. */
  current: boolean;
}

/** The newest plan of a scale, an upgrade or a rotation. */
export function reviewOf(m: ClusterModel, kind: ReviewKind): Review | null {
  const f = m.reviews[kind];
  if (!f) return null;
  const plannedAt = text(f.plannedAt);
  const changed = m.runs.some((r) =>
    CHANGES.includes(r.kind) && r.status === "verified" &&
    (r.finishedAt ?? "") > (plannedAt ?? "")
  );
  return {
    kind,
    runId: text(f.runId),
    status: f.status as Review["status"],
    reason: text(f.reason) ?? "",
    fingerprint: text(f.fingerprint),
    plannedAt,
    plan: object(f.plan) ?? {},
    current: !changed &&
      count(f.revision) === count(m.authoritative?.revision),
  };
}

/** A run may start from it. */
export const ready = (
  r: Review | null,
): r is Review & { fingerprint: string } =>
  r !== null && r.current && r.status === "planned" && r.fingerprint !== null;

export interface ScaleView {
  changes: {
    name: string;
    pool: string;
    action: string;
    machine: string;
    size: string;
    reason: string;
  }[];
  /** Pools without a worker for a while. */
  gaps: { pool: string; reason: string }[];
  waiting: string[];
}
const shape = (v: unknown): string | null => {
  const s = object(object(v)?.size);
  return s ? `${s.cpus} CPU, ${s.memoryMb} MB, ${s.diskGb} GB` : null;
};
export function scaleView(plan: Fields): ScaleView {
  return {
    changes: list(plan.changes).map((c) => {
      const from = shape(c.from);
      const to = shape(c.to);
      return {
        name: text(c.name) ?? "",
        pool: text(c.pool) ?? "",
        action: text(c.action) ?? "",
        machine: text(c.machine) ?? "",
        size: from && to && from !== to ? `${from} → ${to}` : to ?? from ?? "–",
        reason: text(c.reason) ?? "",
      };
    }),
    gaps: list(plan.pools).filter((p) => p.gap === true).map((p) => ({
      pool: text(p.pool) ?? "",
      reason: text(p.reason) ?? "",
    })),
    waiting: strings(plan.waiting),
  };
}

/** The build an upgrade plan starts from and goes to, or null. */
export function upgradeView(plan: Fields): { from: string; to: string } | null {
  const u = object(plan.upgrade);
  const from = text(u?.from);
  const to = text(u?.to);
  return from && to ? { from, to } : null;
}

/** The build the cluster runs, as its newest apply record says. */
export const buildOf = (m: ClusterModel) => text(m.apply?.resolvedVersion);

export const ROTATION_KINDS = [
  { kind: "ssh-keys", label: "SSH keys" },
  { kind: "swamp-club", label: "Swamp Club token" },
  { kind: "certificate", label: "TLS certificate" },
  { kind: "member-tokens", label: "Member tokens" },
  { kind: "worker-tokens", label: "Worker tokens" },
] as const;

export interface RotationView {
  kinds: string[];
  parts: { kind: string; of: string; result: string; reason: string }[];
  notes: string[];
  serveRestarts: number;
  workerRestarts: { name: string; restarts: number }[];
  seconds: { serve: number | null; worker: number | null };
  newCa: boolean;
  certificateEnd: { now: string | null; next: string | null };
  backups: number;
}
export function rotationView(plan: Fields): RotationView {
  const restarts = object(plan.restarts);
  const seconds = object(restarts?.seconds);
  const end = object(plan.certificateEnd);
  return {
    kinds: strings(plan.kinds),
    parts: list(plan.parts).map((p) => ({
      kind: text(p.kind) ?? "",
      of: text(p.of) ?? "",
      result: text(p.result) ?? "",
      reason: text(p.reason) ?? "",
    })),
    notes: strings(plan.notes),
    serveRestarts: count(restarts?.serve) ?? 0,
    workerRestarts: list(restarts?.workers).map((w) => ({
      name: text(w.name) ?? "",
      restarts: count(w.restarts) ?? 0,
    })).filter((w) => w.restarts > 0),
    seconds: { serve: count(seconds?.serve), worker: count(seconds?.worker) },
    newCa: plan.newCa === true,
    certificateEnd: { now: text(end?.now), next: text(end?.next) },
    backups: count(plan.backups) ?? 0,
  };
}

export interface FindingView {
  subject: string;
  cause: string;
  lasting: string;
  action: string;
  reason: string;
}
export interface DriftView {
  status: "clean" | "drift" | "refused";
  reason: string;
  repair: "available" | "nothing" | "wait" | "blocked";
  repairReason: string;
  fingerprint: string | null;
  at: string;
  findings: FindingView[];
  credentials: {
    of: string;
    kind: string;
    expiresAt: string | null;
    state: string;
  }[];
  /** Something changed the cluster since. */
  stale: boolean;
}
/** The drift report of the last refresh, or null when it made none. */
export function driftOf(m: ClusterModel): DriftView | null {
  const report = m.report;
  const d = report?.drift;
  if (!report || !d || !text(d.status)) return null;
  return {
    status: d.status as DriftView["status"],
    reason: text(d.reason) ?? "",
    repair: (text(d.repair) ?? "nothing") as DriftView["repair"],
    repairReason: text(d.repairReason) ?? "",
    fingerprint: text(d.fingerprint),
    at: report.at,
    findings: list(d.findings).map((f) => {
      const s = object(f.subject);
      const kind = text(s?.kind) ?? "";
      const name = text(s?.name) ?? "";
      return {
        subject: kind === name ? kind : `${kind} ${name}`.trim(),
        cause: text(f.cause) ?? "",
        lasting: text(f.lasting) ?? "",
        action: text(f.action) ?? "",
        reason: text(f.reason) ?? "",
      };
    }),
    credentials: list(d.credentials).map((c) => ({
      of: text(c.of) ?? "",
      kind: text(c.kind) ?? "",
      expiresAt: text(c.expiresAt),
      state: text(c.state) ?? "unknown",
    })),
    stale: m.runs.some((r) =>
      CHANGES.includes(r.kind) && r.status === "verified" &&
      (r.finishedAt ?? "") > report.at
    ),
  };
}
export const repairable = (
  d: DriftView | null,
): d is DriftView & { fingerprint: string } =>
  d !== null && !d.stale && d.repair === "available" && d.fingerprint !== null;

/** What a finding's `action` asks for, in words. */
export const ACTIONS: Record<string, string> = {
  restart: "a repair starts it again",
  reinstall: "a repair installs it again",
  enroll: "a repair enrolls it again",
  replace: "a repair makes it again",
  paths: "a repair sets the network paths",
  wait: "it may pass: refresh later",
  apply: "apply the plan",
  scale: "scale the cluster",
  restore: "restore a backup",
  rotate: "rotate the credential",
  person: "someone has to look",
};

export interface BackupView {
  id: string;
  createdAt: string | null;
  version: string | null;
  size: number | null;
  workers: string[];
}
/** The backups on the Hub's disk at the last refresh, or null when not read. */
export function backupsOf(
  m: ClusterModel,
): { at: string; backups: BackupView[]; unreadable: number } | null {
  const b = m.report?.backups;
  if (!m.report || !b) return null;
  return {
    at: m.report.at,
    unreadable: count(b.unreadable) ?? 0,
    backups: list(b.backups).flatMap((x) => {
      const id = text(x.id);
      return id
        ? [{
          id,
          createdAt: text(x.createdAt),
          version: text(x.version),
          size: count(x.size),
          workers: strings(x.workers),
        }]
        : [];
    }),
  };
}
/** A backup was taken after the list was read. */
export const backupsStale = (m: ClusterModel, at: string) =>
  m.runs.some((r) =>
    r.kind === "backup" && r.status === "verified" &&
    (r.finishedAt ?? "") > at
  );
export const formatBytes = (n: number | null) =>
  n === null
    ? "–"
    : n < 1024 * 1024
    ? `${Math.max(1, Math.round(n / 1024))} KiB`
    : `${(n / 1024 / 1024).toFixed(1)} MiB`;

export interface Open {
  run: RunEntry;
  /** The run was cut off before its outcome was written. */
  cutOff: boolean;
  /** Starts it again, to go on with it. */
  goOn: Start;
  /** Of an upgrade that is not on its way back already. */
  goBack: Start | null;
}
export interface Start {
  workflow: string;
  inputs: Record<string, unknown>;
}

function again(cluster: string, r: RunEntry): Start | null {
  const { fingerprint, request } = r;
  switch (r.kind) {
    case "scale":
      return fingerprint
        ? { workflow: WORKFLOWS.scale, inputs: { cluster, fingerprint } }
        : null;
    case "repair":
      return fingerprint
        ? { workflow: WORKFLOWS.repair, inputs: { cluster, fingerprint } }
        : null;
    case "upgrade":
      return fingerprint
        ? {
          workflow: WORKFLOWS.upgrade,
          inputs: { cluster, fingerprint, back: request?.back === true },
        }
        : null;
    case "rotate":
      return fingerprint
        ? {
          workflow: WORKFLOWS.rotate,
          inputs: { cluster, fingerprint, kinds: strings(request?.kinds) },
        }
        : null;
    case "public": {
      const admins = strings(request?.admins);
      return admins.length
        ? {
          workflow: WORKFLOWS.public,
          inputs: {
            cluster,
            admins,
            collectives: strings(request?.collectives),
          },
        }
        : null;
    }
    case "private":
      return { workflow: WORKFLOWS.private, inputs: { cluster } };
    case "restore": {
      const backup = text(request?.backup);
      return backup
        ? {
          workflow: WORKFLOWS.restore,
          inputs: { cluster, backup, newMachine: request?.newMachine === true },
        }
        : null;
    }
    default:
      return null;
  }
}

/**
 * The operation the cluster still holds open: the newest one that stopped
 * part way, unless one that changed the cluster succeeded after it. The same
 * request goes on with it; until then the cluster refuses the others.
 */
export function openOperation(
  m: ClusterModel,
  ends: ReadonlyMap<string, RunEnd> = new Map(),
): Open | null {
  // One of the address ends only what an earlier one of it left open.
  let addressed = false;
  for (const run of m.runs) {
    if (isAddressRun(run)) {
      if (addressed) continue;
      addressed = run.status === "verified" || run.status === "failed";
    }
    if (run.status === "verified" && CHANGES.includes(run.kind)) return null;
    const cutOff = run.status === "running" && ends.has(run.runId);
    if (run.status !== "pending" && run.status !== "blocked" && !cutOff) {
      continue;
    }
    const goOn = again(m.name, run);
    if (!goOn) continue;
    return {
      run,
      cutOff,
      goOn,
      goBack: run.kind === "upgrade" && goOn.inputs.back !== true
        ? { ...goOn, inputs: { ...goOn.inputs, back: true } }
        : null,
    };
  }
  return null;
}

/** An operation in a sentence: "The scale", "Go on with the scale". */
export const operationWord = (kind: string) =>
  kind === "public"
    ? "public address"
    : kind === "private"
    ? "removal of the public address"
    : kind;

export const LOSES = {
  back:
    "Going back puts the state from just before the upgrade in place again: " +
    "every run and all data the member made on the new build are lost.",
  restore:
    "A restore replaces the member's state with the backup's: every run and " +
    "all data the member made after the backup are lost.",
} as const;
