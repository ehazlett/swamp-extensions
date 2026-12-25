// A cluster that is to be destroyed, as the map draws it: from its reviewed
// destroy plan, which outlasts the machines, and how far the destroy is.
import type { ClusterModel } from "../clusters/clusters.ts";
import { count, list, object, text } from "../clusters/records.ts";
import { environmentOf } from "../environments/environments.ts";
import type {
  ClusterNode,
  Health,
  Machine,
  PoolNode,
} from "../topology/topology.ts";
import type { DestroyPreview } from "./wizard.ts";

/** `plan`: reviewed, nothing started. */
export type GoingPhase = "plan" | "live" | "stopped" | "done";

const HEALTH: Record<GoingPhase, Health> = {
  plan: { tone: "danger", label: "Will be destroyed", attention: false },
  live: { tone: "danger", label: "Being destroyed", attention: false },
  stopped: { tone: "warning", label: "Not all gone yet", attention: true },
  done: { tone: "cancelled", label: "Destroyed", attention: false },
};

export function goingNode(
  model: ClusterModel,
  plan: DestroyPreview,
  /** The cluster as it is, while the map still has it. */
  now: ClusterNode | null,
  phase: GoingPhase,
  removed: (machine: string) => boolean = () => false,
): ClusterNode {
  const spec = object(model.presentRevision?.resolved);
  const sizeOf = (v: unknown) => {
    const s = object(v);
    const cpus = count(s?.cpus);
    const memoryMb = count(s?.memoryMb);
    const diskGb = count(s?.diskGb);
    return cpus === null || memoryMb === null || diskGb === null
      ? null
      : { cpus, memoryMb, diskGb };
  };
  const sizes = new Map(
    list(spec?.workerPools).map((p) => [text(p.name), sizeOf(p)]),
  );
  const machine = (name: string, action: string, of: unknown): Machine => ({
    name,
    size: sizeOf(of),
    state: phase === "done" || removed(name)
      ? "gone"
      : action === "delete"
      ? "going"
      : "waiting",
    reason: "",
  });
  const serve = plan.machines.find((m) => m.role === "serve");
  const pools: PoolNode[] = [];
  for (const m of plan.machines) {
    if (m.role !== "worker") continue;
    let pool = pools.find((p) => p.name === m.pool);
    if (!pool) pools.push(pool = { name: m.pool, machines: [] });
    pool.machines.push(
      machine(m.worker ?? m.name, m.action, sizes.get(m.pool)),
    );
  }
  return {
    name: model.name,
    environment: now?.environment ?? text(
      object(model.presentRevision?.spec)?.environment,
    ) ?? environmentOf(model),
    provider: now?.provider ?? null,
    simulated: now?.simulated ?? false,
    serve: machine("serve", serve?.action ?? "", spec?.serve),
    pools,
    address: phase === "done" || removed("serve") ? null : now?.address ?? null,
    health: HEALTH[phase],
    activeRunId: phase === "live" ? "destroy" : null,
    observedAt: null,
  };
}
