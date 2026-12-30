// A cluster in a few words: what its page says of each part before one opens
// it. Everything here is from records; nothing is asked.
import {
  type ClusterModel,
  desiredOf,
  outcomeOf,
  type RunEntry,
} from "./clusters.ts";
import { ADDRESS_SAYS, addressOf } from "./address.ts";
import { backupsOf, buildOf, driftOf } from "../lifecycle/lifecycle.ts";

const DAY = 86_400_000;

/** "Dec 28, 9:02 PM"; with the year when it is another one. */
export function shortWhen(
  iso: string | null | undefined,
  now: number = Date.now(),
): string {
  if (!iso) return "–";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "–";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...d.getFullYear() === new Date(now).getFullYear()
      ? {}
      : { year: "numeric" },
  });
}

/** The day a build is from, which its version starts with. */
export function buildDate(version: string | null | undefined): string {
  const m = /^(\d{4})(\d\d)(\d\d)\./.exec(version ?? "");
  if (!m) return version || "–";
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    .toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
}

/** What one part comes to, and whether someone should look. */
export interface Summary {
  text: string;
  attention?: boolean;
}

export function workersSummary(m: ClusterModel): Summary {
  const pools = desiredOf(m).pools;
  return {
    text: pools.length === 0
      ? "None, the serve runs every job"
      : pools.map((p) => `${p.replicas} in pool ${p.name}`).join(", "),
  };
}

export const buildSummary = (m: ClusterModel): Summary => ({
  text: buildDate(buildOf(m)),
});

export function backupsSummary(m: ClusterModel): Summary {
  const list = backupsOf(m);
  if (!list) return { text: "Not read yet" };
  if (list.backups.length === 0) return { text: "None", attention: true };
  return {
    text: `${list.backups.length} kept, last one ${shortWhen(lastBackup(m))}`,
  };
}

export const lastBackup = (m: ClusterModel): string | null =>
  (backupsOf(m)?.backups ?? []).map((b) => b.createdAt ?? "").sort().at(-1) ||
  null;

export function credentialsSummary(
  m: ClusterModel,
  now: number = Date.now(),
): Summary {
  const all = driftOf(m)?.credentials ?? [];
  if (all.length === 0) return { text: "Not read yet" };
  const ends = all.flatMap((c) => c.expiresAt ? [Date.parse(c.expiresAt)] : [])
    .filter(Number.isFinite).sort((a, b) => a - b);
  const over = all.filter((c) =>
    c.state === "expired" ||
    (!!c.expiresAt && Date.parse(c.expiresAt) <= now)
  ).length;
  if (over > 0) return { text: `${over} ended`, attention: true };
  const unknown = all.some((c) => c.state === "unknown");
  const first = ends[0] === undefined
    ? ""
    : `first one ends in ${days(ends[0] - now)}`;
  return {
    text: [unknown ? "Some could not be read" : "All valid", first]
      .filter(Boolean).join(", "),
    attention: unknown || all.some((c) => c.state === "soon"),
  };
}
const days = (ms: number) => {
  const n = Math.floor(ms / DAY);
  return n < 1 ? "less than a day" : n === 1 ? "1 day" : `${n} days`;
};

export function addressSummary(
  m: ClusterModel,
  ends: { has(runId: string): boolean } = new Map(),
): Summary {
  const a = addressOf(m, ends);
  if (!a) return { text: "None" };
  return a.state === "open"
    ? { text: a.hostname ?? "Open" }
    : { text: ADDRESS_SAYS[a.state], attention: true };
}

export function repairSummary(m: ClusterModel): Summary {
  const d = driftOf(m);
  if (!d) return { text: "Not checked yet" };
  if (d.stale) return { text: "Changed since the last check" };
  if (d.status === "clean") return { text: "Nothing to repair" };
  if (d.status === "refused") {
    return { text: "The last check did not finish", attention: true };
  }
  const n = d.findings.length;
  return {
    text: n === 1 ? "1 thing differs" : `${n} things differ`,
    attention: true,
  };
}

/** Whether it is as its plan says, in a word. */
export function matches(m: ClusterModel): Summary & { ok: boolean } {
  const d = driftOf(m);
  if (d && !d.stale && d.status === "clean") return { text: "Yes", ok: true };
  return { ...repairSummary(m), ok: false };
}

/** What an operation did, as a person would say it. */
const DID: Record<string, string> = {
  apply: "Apply",
  scale: "Change of workers",
  repair: "Repair",
  backup: "Backup",
  restore: "Restore",
  upgrade: "Upgrade",
  rotate: "Rotation",
  public: "Public address",
  private: "Address removed",
  destroy: "Destroy",
};

export interface RunLine {
  runId: string;
  what: string;
  status: string;
  detail: string | null;
  reason: string;
  revision: number | null;
  startedAt: string | null;
  /** How long it took. Null while it runs. */
  ms: number | null;
}

const line = (r: RunEntry): RunLine => {
  const ms = r.startedAt && r.finishedAt
    ? Date.parse(r.finishedAt) - Date.parse(r.startedAt)
    : NaN;
  return {
    runId: r.runId,
    what: (DID[r.kind] ?? r.kind) + (r.request?.back === true ? " (back)" : ""),
    status: r.status,
    // Of one that did what was asked there is nothing to add.
    detail: r.status === "verified" ? null : outcomeOf(r),
    reason: r.reason,
    revision: r.revision,
    startedAt: r.startedAt,
    ms: Number.isFinite(ms) ? ms : null,
  };
};

/** Its operations and plans, newest first. */
export const runLines = (m: ClusterModel): RunLine[] =>
  [
    ...m.runs.map(line),
    ...m.plans.flatMap((p) =>
      p.runId
        ? [{
          runId: p.runId,
          what: "Plan",
          status: p.status,
          detail: null,
          reason: p.reason,
          revision: p.revision,
          startedAt: p.plannedAt,
          ms: null,
        }]
        : []
    ),
  ].sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
