// An apply told as what it makes: its workflow's steps as a few stages, and
// how far each machine is. From the run's steps (live or recorded) and the
// cluster's own record, which alone says that a step refused: the step itself
// succeeds then, and those after it are skipped.
import { addressOf, failedTry } from "../clusters/address.ts";
import { type ClusterModel, desiredOf } from "../clusters/clusters.ts";
import { list, text } from "../clusters/records.ts";
import type {
  ClusterNode,
  Machine,
  MachineState,
} from "../topology/topology.ts";
import type { DestroyPreview } from "../wizard/wizard.ts";
import { FINISHED, type OperationView, type StepView } from "./operation.ts";

export const APPLY_WORKFLOW = "@ehazlett/aster/aster-cluster-apply";
export const DESTROY_WORKFLOW = "@ehazlett/aster/aster-cluster-destroy";

/** `stopped`: it began and did not get through. `unreached`: nor will it. */
export type StageStatus =
  | "waiting"
  | "active"
  | "done"
  | "stopped"
  | "unreached";

export interface Stage {
  key: string;
  label: string;
  status: StageStatus;
  detail: string;
  /** What its running step said last: what is being done right now. */
  now?: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface Progress {
  /** No apply of the cluster verified before this one. */
  first: boolean;
  /** The run goes on. */
  live: boolean;
  /** The cluster is made, whatever came of its address. */
  done: boolean;
  /** Why it stopped, in the cluster's words. */
  reason: string;
  stages: Stage[];
}

/** The steps of a stage; `last` is the one that ends it. */
interface Group<K extends string> {
  key: K;
  steps: RegExp;
  last: string;
}
const group = <K extends string>(key: K, steps: RegExp, last: string) => ({
  key,
  steps,
  last,
});
const STAGES = [
  group("review", /^(stage|revise|validate|claim|propose)$/, "propose"),
  group("machine", /^ensure$/, "ensure"),
  group("serve", /^(certify|bootstrap)$/, "bootstrap"),
  group("workers", /^(worker(-\d+)?|workers)$/, "workers"),
  group("check", /^(place(-\d+)?|smoke)$/, "smoke"),
  group("finish", /^(finalize|record|verdict)$/, "verdict"),
  // Only of an apply that was given people to let in.
  group("address", /^public$/, "public"),
];

/** The address is a run of its own: its steps come beside the one it is of. */
const ADDRESS = /^(address|serve|approve|finish)$/;

/** The last line of the step that runs, of those a stage is made of. */
function saidBy(view: OperationView, steps: RegExp): string {
  const at = view.steps.filter((s) =>
    s.status === "running" && steps.test(s.step) && s.output.length > 0
  ).pop();
  return at?.output.at(-1)?.trim().slice(0, 160) ?? "";
}

const slotOf = (step: string) => {
  const m = /^(?:worker|place)-(\d+)$/.exec(step);
  return m ? Number(m[1]) : null;
};
const ran = (s: StepView) => s.status !== "skipped" && s.status !== "pending";

/** The apply record of this very run: another run's says nothing about it. */
const recordOf = (m: ClusterModel | undefined, runId: string) =>
  m?.apply && text(m.apply.applyRunId) === runId ? m.apply : null;

/** The workers in the order of the workflow's slots. */
function workerNames(m: ClusterModel | undefined, runId: string): string[] {
  if (!m) return [];
  const own = list(recordOf(m, runId)?.workers);
  const names = (own.length ? own : list(m.plan?.workers))
    .flatMap((w) => text(w.name) ?? []);
  return names.length
    ? names
    : desiredOf(m).pools.flatMap((p) =>
      Array.from({ length: p.replicas }, (_, i) => `${p.name}-${i}`)
    );
}

/**
 * Where this run stopped: by the cluster's record while it is of this run, then
 * by Aster's own, which outlasts it.
 */
function stopOf(m: ClusterModel | undefined, view: OperationView) {
  const over = FINISHED.has(view.status);
  const own = m?.runs.find((r) => r.runId === view.runId);
  for (const r of [recordOf(m, view.runId), own]) {
    const status = text(r?.status);
    const phase = text(r?.phase);
    if (
      phase && (status === "blocked" || status === "failed" ||
        status === "refused" ||
        (status === "pending" && over))
    ) return { phase, reason: text(r?.reason) ?? "" };
  }
  // The verdict only repeats what the record says.
  const step = view.steps.find((s) =>
    s.status === "failed" && s.step !== "verdict"
  );
  return step ? { phase: step.step, reason: step.error ?? "" } : null;
}

const earliest = (xs: (string | null)[]) =>
  xs.filter((x) => x !== null).sort()[0] ?? null;

/** How far each stage is, from the steps that ran and where the run stopped. */
function walk<K extends string>(
  groups: readonly Group<K>[],
  view: OperationView,
  stop: { phase: string } | null,
) {
  const over = FINISHED.has(view.status);
  const stopAt = stop ? groups.findIndex((g) => g.steps.test(stop.phase)) : -1;
  return groups.map((g, i) => {
    const did = view.steps.filter((s) => g.steps.test(s.step)).filter(ran);
    const status: StageStatus = stopAt >= 0 && i >= stopAt
      ? i === stopAt ? "stopped" : "unreached"
      : did.some((s) => s.step === g.last && s.status === "succeeded")
      ? "done"
      : did.length
      ? over ? "stopped" : "active"
      : over
      ? "unreached"
      : "waiting";
    return {
      key: g.key,
      status,
      did,
      startedAt: earliest(did.map((s) => s.startedAt)),
      endedAt: status === "active"
        ? null
        : did.map((s) => s.endedAt).filter((x) => x !== null).sort().pop() ??
          null,
    };
  });
}

export function progressOf(
  view: OperationView,
  m: ClusterModel | undefined,
): Progress {
  const over = FINISHED.has(view.status);
  const names = workerNames(m, view.runId);
  const pools = m ? desiredOf(m).pools.map((p) => p.name) : [];
  const stop = stopOf(m, view);
  const self = m?.runs.find((r) => r.runId === view.runId);
  const startedAt = self?.startedAt ?? view.startedAt ?? "";
  const first = !m?.runs.some((r) =>
    r.kind === "apply" && r.status === "verified" && r.runId !== view.runId &&
    (r.startedAt ?? "") < startedAt
  );

  const address = m ? addressOf(m) : null;
  const tried = m ? failedTry(m) : null;
  const stages = walk(STAGES, view, stop).map((g): Stage => {
    const { did, status } = g;
    const slots = did.filter((s) => slotOf(s.step) !== null);
    const at = slots.find((s) => s.status === "running") ??
      slots[slots.length - 1];
    const slot = at ? slotOf(at.step)! : 0;
    const of = g.key === "workers" ? names : pools;
    const total = Math.max(of.length, slots.length);
    const step = status === "active" || status === "stopped"
      ? at ? `${of[slot] ?? at.step}, ${slot + 1} of ${total}` : ""
      : "";
    const label = {
      review: "Check the plan",
      machine: first ? "Make the serve's machine" : "Check the serve's machine",
      serve: "Set up the serve",
      workers: "Set up the workers",
      check: pools.length ? "Run a test job in each pool" : "Run a test job",
      finish: "Finish",
      address: "Open its public address",
    }[g.key];
    const about = {
      review: status === "done" ? "Nothing changed since it was reviewed" : "",
      machine: "",
      serve: "Installs swamp and joins the Hub",
      workers: total > 1
        ? `${total} workers, one after another`
        : total
        ? "1 worker"
        : "",
      check: "",
      finish: "Records what was made",
      address: address?.state === "waiting"
        ? "Waits for your approval at Swamp Club"
        : status === "done"
        ? address?.hostname ?? ""
        : address?.hostname
        ? "Puts its sign-in in place"
        : "Gets it from the provider",
    }[g.key];
    // Its approval has a card of its own.
    const waits = g.key === "address" && address?.state === "waiting";
    const now = status === "active" && !waits
      ? saidBy(view, STAGES.find((x) => x.key === g.key)!.steps) ||
        (g.key === "address" ? saidBy(view, ADDRESS) : "")
      : "";
    return {
      key: g.key,
      label,
      status,
      detail: status === "stopped" && g.key === "address"
        ? "The cluster works without it. " + (tried?.reason ?? "")
        : status === "stopped" && stop?.reason
        ? [step, stop.reason].filter(Boolean).join(": ")
        : status === "unreached"
        ? ""
        : step || (now ? "" : about),
      ...now ? { now } : {},
      startedAt: g.startedAt,
      endedAt: g.endedAt,
    };
  }).filter((s) =>
    // A cluster without workers has none to set up.
    (s.key !== "workers" || !m || names.length > 0) &&
    // And one that is given none, no address.
    (s.key !== "address" ||
      view.steps.some((x) => x.step === "public" && ran(x)))
  );
  return {
    first,
    live: !over,
    done: stages.every((s) => s.key === "address" || s.status === "done"),
    reason: stop?.reason ?? "",
    stages,
  };
}

const DESTROY = [
  group("review", /^(retire|destroy)$/, "destroy"),
  group("backup", /^backup$/, "backup"),
  group("worker", /^worker(-\d+)?$/, ""),
  group("finish", /^finish$/, "finish"),
  group("record", /^(record|verdict)$/, "verdict"),
  group("clear", /^(clear|forget)$/, "forget"),
];

/** How many backups a destroy of this plan leaves. */
export const keptBackups = (plan: DestroyPreview | null) =>
  plan
    ? plan.backups.filter((b) => b.action !== "delete").length +
      (plan.finalBackup?.action === "take" ? 1 : 0)
    : 0;

/** A destroy told as what it removes, from its run and the plan it acts on. */
export function destroyProgressOf(
  view: OperationView,
  m: ClusterModel | undefined,
  plan: DestroyPreview | null,
): Progress {
  const over = FINISHED.has(view.status);
  const stop = stopOf(m, view);
  const workers = workersOf(plan);
  // Nothing was left to remove: the steps that remove are skipped, not cut off.
  const nothing = plan?.status === "nothing" ||
    m?.runs.find((r) => r.runId === view.runId)?.outcome === "nothing";
  const keeps = keptBackups(plan) > 0;
  const walked = walk(DESTROY, view, stop);
  const stages = walked.map((g, i): Stage => {
    const at = g.did.find((s) => s.status === "running") ??
      g.did[g.did.length - 1];
    const slot = at ? slotOf(at.step) : null;
    // No step ends the workers: what comes after them does, unless the run
    // stopped at them.
    const status = g.key === "worker" &&
        (g.status === "active" || g.status === "stopped") &&
        stop?.phase !== "worker" &&
        walked.slice(i + 1).some((x) => x.did.length)
      ? "done"
      : g.status;
    const label = {
      review: "Check the plan",
      backup: "Take a last backup",
      worker: workers.length === 1
        ? "Delete the worker"
        : `Delete the ${workers.length || ""} workers`.replace("  ", " "),
      finish: "Leave the Hub and delete the serve",
      record: "Write down the outcome",
      clear: "Delete its records and keys",
    }[g.key];
    const about = {
      review: "Nothing changed since it was reviewed",
      backup: "Nothing is removed until it is there",
      worker: "Its tokens are revoked first",
      finish: "With its tokens and its public address, if it has one",
      record: "Records what was removed",
      clear: "It is listed no more after this",
    }[g.key];
    const step = slot !== null && (status === "active" || status === "stopped")
      ? `${workers[slot] ?? at!.step}, ${slot + 1} of ${
        Math.max(workers.length, slot + 1)
      }`
      : "";
    const now = status === "active"
      ? saidBy(view, DESTROY.find((x) => x.key === g.key)!.steps)
      : "";
    return {
      key: g.key,
      label,
      status,
      detail: status === "stopped"
        ? [step, stop?.reason].filter(Boolean).join(": ")
        : status === "active"
        ? step || (now ? "" : about)
        : "",
      ...now ? { now } : {},
      startedAt: g.startedAt,
      endedAt: status === "done" && g.endedAt === null
        ? walked[i + 1]?.startedAt ?? null
        : g.endedAt,
    };
  }).filter((s) =>
    nothing && s.startedAt === null &&
      ["backup", "worker", "finish"].includes(s.key)
      ? false
      : s.key === "backup"
      ? plan?.finalBackup?.action === "take" || s.startedAt !== null
      : s.key === "worker"
      ? workers.length > 0 || s.startedAt !== null
      // One that keeps a backup stays listed, and a run of before had no such
      // step: it is there once it ran, or while the plan keeps nothing.
      : s.key === "clear"
      ? keeps ? false : s.startedAt !== null || !over
      : true
  );
  return {
    first: false,
    live: !over,
    done: over && !stop && stages.every((s) => s.status === "done"),
    reason: stop?.reason ?? "",
    stages,
  };
}

/** How far a destroy is with one machine, for the map. */
export function removedBy(
  view: OperationView,
  plan: DestroyPreview | null,
  progress: Progress,
) {
  const workers = workersOf(plan);
  // A step succeeds also when its deletion still runs: its stage says so.
  const did = (step: string, stage: string) =>
    progress.stages.find((s) => s.key === stage)?.status !== "stopped" &&
    view.steps.some((s) => s.step === step && s.status === "succeeded");
  return (machine: string): boolean =>
    machine === "serve"
      ? did("finish", "finish")
      : did(`worker-${workers.indexOf(machine)}`, "worker");
}

const workersOf = (plan: DestroyPreview | null) =>
  (plan?.machines ?? []).filter((m) => m.role === "worker")
    .map((m) => m.worker ?? m.name);

/** What a check does, in the workflows' order, by the steps that do it. */
const CHECKS = {
  spec: [
    ["Write down what you asked for", /^(names|propose|create|stage|revise)$/],
    ["Work out each machine with the provider", /^plan$/],
    ["Write the plan", /^(record|verdict)$/],
  ],
  destroy: [
    ["Look up its machines, tokens and backups", /^(target|plan)$/],
    ["Write the plan", /^record$/],
  ],
} as const;

/** A plan being made: what is done, what is under way, what comes. */
export function checkStages(
  kind: keyof typeof CHECKS,
  steps: readonly StepView[],
): Stage[] {
  const groups = CHECKS[kind].map(([label, of]) => ({
    label,
    did: steps.filter((s) => of.test(s.step)).filter(ran),
  }));
  const at = Math.max(0, groups.map((g) => g.did.length > 0).lastIndexOf(true));
  return groups.map(({ label, did }, i): Stage => ({
    key: label,
    label,
    status: i < at ? "done" : i === at ? "active" : "waiting",
    detail: "",
    startedAt: earliest(did.map((s) => s.startedAt)),
    endedAt: i < at
      ? did.map((s) => s.endedAt).filter((x) => x !== null).sort().pop() ?? null
      : null,
  }));
}

/** The cluster on the map as this run has it, step by step. */
export function nodeDuring(
  node: ClusterNode,
  view: OperationView,
  m: ClusterModel,
  p: Progress,
): ClusterNode {
  const names = workerNames(m, view.runId);
  const stage = (key: string) => p.stages.find((s) => s.key === key)?.status;
  const serve: MachineState | null = [stage("machine"), stage("serve")]
      .includes("stopped")
    ? "down"
    : stage("serve") === "done"
    ? "up"
    : [stage("machine"), stage("serve")].some((s) =>
        s === "active" || s === "done"
      ) && p.live
    ? "working"
    : null;
  const worker = (w: Machine): MachineState | null => {
    const slot = names.indexOf(w.name);
    const steps = view.steps.filter((s) =>
      slotOf(s.step) !== null &&
      s.step.startsWith("worker-") && ran(s)
    );
    const at = steps.findIndex((s) => slotOf(s.step) === slot);
    if (slot < 0 || at < 0) return null;
    if (steps[at].status === "running") return p.live ? "working" : "down";
    // The one that a stopped stage got to.
    return stage("workers") === "stopped" && at === steps.length - 1
      ? "down"
      : steps[at].status === "succeeded"
      ? "up"
      : "down";
  };
  const active = p.stages.find((s) => s.status === "active");
  // Without its address the cluster is still there.
  const stopped = p.stages.find((s) =>
    s.status === "stopped" && s.key !== "address"
  );
  return {
    ...node,
    serve: { ...node.serve, state: serve ?? node.serve.state },
    pools: node.pools.map((pool) => ({
      ...pool,
      machines: pool.machines.map((w) => ({
        ...w,
        state: worker(w) ?? w.state,
      })),
    })),
    activeRunId: p.live ? view.runId : null,
    health: stopped
      ? { tone: "danger", label: "Stopped part way", attention: true }
      : p.live
      ? {
        tone: "running",
        label: active?.label ?? "Starting",
        attention: false,
      }
      : node.health,
  };
}

/** "2 min 49 s": how long, to the second. */
export function lasted(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}
