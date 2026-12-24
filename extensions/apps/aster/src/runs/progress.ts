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
import { FINISHED, type OperationView, type StepView } from "./operation.ts";

export const APPLY_WORKFLOW = "@ehazlett/aster/aster-cluster-apply";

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

/** The steps of each stage; `last` is the one that ends it. */
const STAGES = [
  { key: "review", steps: /^(stage|revise|validate|claim|propose)$/ },
  { key: "machine", steps: /^ensure$/ },
  { key: "serve", steps: /^(certify|bootstrap)$/ },
  { key: "workers", steps: /^(worker(-\d+)?|workers)$/ },
  { key: "check", steps: /^(place(-\d+)?|smoke)$/ },
  { key: "finish", steps: /^(finalize|record|verdict)$/ },
  // Only of an apply that was given people to let in.
  { key: "address", steps: /^public$/ },
] as const;
const LAST: Record<string, string> = {
  review: "propose",
  machine: "ensure",
  serve: "bootstrap",
  workers: "workers",
  check: "smoke",
  finish: "verdict",
  address: "public",
};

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

export function progressOf(
  view: OperationView,
  m: ClusterModel | undefined,
): Progress {
  const over = FINISHED.has(view.status);
  const names = workerNames(m, view.runId);
  const pools = m ? desiredOf(m).pools.map((p) => p.name) : [];
  const stop = stopOf(m, view);
  const stopAt = stop ? STAGES.findIndex((g) => g.steps.test(stop.phase)) : -1;
  const self = m?.runs.find((r) => r.runId === view.runId);
  const startedAt = self?.startedAt ?? view.startedAt ?? "";
  const first = !m?.runs.some((r) =>
    r.kind === "apply" && r.status === "verified" && r.runId !== view.runId &&
    (r.startedAt ?? "") < startedAt
  );

  const address = m ? addressOf(m) : null;
  const tried = m ? failedTry(m) : null;
  const stages = STAGES.map((g, i): Stage => {
    const steps = view.steps.filter((s) => g.steps.test(s.step));
    const did = steps.filter(ran);
    const status: StageStatus = stopAt >= 0 && i >= stopAt
      ? i === stopAt ? "stopped" : "unreached"
      : did.some((s) => s.step === LAST[g.key] && s.status === "succeeded")
      ? "done"
      : did.length
      ? over ? "stopped" : "active"
      : over
      ? "unreached"
      : "waiting";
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
        : step || about,
      startedAt: earliest(did.map((s) => s.startedAt)),
      endedAt: status === "active"
        ? null
        : did.map((s) => s.endedAt).filter((x) => x !== null).sort().pop() ??
          null,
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
