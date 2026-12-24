// The cluster a form describes, as the map draws it: what would be made, what
// a check has passed, and what the provider's catalog says is too large. It
// only shows. The behaviors decide what a spec may be, so nothing here stops
// a check: a catalog is as old as setup's last look at the provider.
import {
  type ClusterModel,
  desiredOf,
  type Size,
} from "../clusters/clusters.ts";
import type {
  ClusterNode,
  Health,
  Machine,
  MachineState,
} from "../topology/topology.ts";
import {
  blankForm,
  blankPool,
  classesFor,
  hasCluster,
  type Options,
  type PoolForm,
  type SizeChoice,
  type WizardForm,
} from "./wizard.ts";

/** Where the draft is: being changed, being checked, or checked. */
export type DraftPhase = "draft" | "checking" | "checked";

/** Most workers the map takes from one field: a mistyped count draws no more. */
export const DRAWN = 64;

const whole = (s: string) => /^\d+$/.test(s.trim()) ? Number(s.trim()) : null;

/** What a size choice comes to, or null while it is not a size yet. */
export function resolvedSize(
  choice: SizeChoice,
  form: WizardForm,
  options: Options,
): Size | null {
  if (choice.mode === "class") {
    const c = classesFor(options, form.provider)
      .find((x) => x.name === choice.sizeClass);
    return c ? { cpus: c.cpus, memoryMb: c.memoryMb, diskGb: c.diskGb } : null;
  }
  const cpus = whole(choice.cpus);
  const memoryMb = whole(choice.memoryMb);
  const diskGb = whole(choice.diskGb);
  return cpus && memoryMb && diskGb ? { cpus, memoryMb, diskGb } : null;
}

export const replicasOf = (p: PoolForm) =>
  Math.min(whole(p.replicas) ?? 0, DRAWN);

const poolsOf = (form: WizardForm) =>
  form.topology === "distributed" ? form.pools : [];

/** What of a size is more than the provider's catalog allows: "disk 80 of 40 GB". */
export function overLimit(
  size: Size | null,
  form: WizardForm,
  options: Options,
): string {
  const limits = options.providers.find((p) => p.name === form.provider)
    ?.limits;
  if (!size || !limits) return "";
  return [
    size.cpus > limits.cpus ? `${size.cpus} CPU, limit ${limits.cpus}` : "",
    size.memoryMb > limits.memoryMb
      ? `${size.memoryMb} MB memory, limit ${limits.memoryMb}`
      : "",
    size.diskGb > limits.diskGb
      ? `${size.diskGb} GB disk, limit ${limits.diskGb}`
      : "",
  ].filter(Boolean).join("; ");
}

/** A new cluster's form: the only provider there is, and its smallest size. */
export function startForm(options: Options, cluster = ""): WizardForm {
  const provider = options.providers.length === 1
    ? options.providers[0].name
    : "";
  const form = { ...blankForm(), cluster, provider };
  const size = smallest(options, provider);
  return { ...form, serve: size, pools: [{ ...blankPool(0), size }] };
}

function smallest(options: Options, provider: string): SizeChoice {
  const classes = provider ? classesFor(options, provider) : [];
  return { mode: "class", sizeClass: classes[0]?.name ?? "" };
}

/** Another pool. The first one makes the cluster distributed. */
export function withPool(form: WizardForm, options: Options): WizardForm {
  const pools = poolsOf(form);
  const taken = new Set(pools.map((p) => p.name));
  let n = pools.length;
  while (taken.has(blankPool(n).name)) n++;
  const pool = { ...blankPool(n), size: smallest(options, form.provider) };
  return { ...form, topology: "distributed", pools: [...pools, pool] };
}

/** Without a pool. Without the last one, the serve does the work. */
export function withoutPool(form: WizardForm, index: number): WizardForm {
  const pools = poolsOf(form).filter((_, i) => i !== index);
  return pools.length ? { ...form, pools } : {
    ...form,
    topology: "standalone",
    pools: [blankPool(0)],
  };
}

const same = (a: Size | null, b: Size | null) =>
  !!a && !!b && a.cpus === b.cpus && a.memoryMb === b.memoryMb &&
  a.diskGb === b.diskGb;

/**
 * The form as a cluster on the map. `now`: the cluster as it is, when it
 * exists: a machine that stays as it is keeps its state, and a worker the form
 * leaves out is drawn as not wanted.
 */
export function draftNode(
  form: WizardForm,
  options: Options,
  phase: DraftPhase,
  now: ClusterNode | null = null,
  /** It is to get an address on the internet. */
  open = false,
): ClusterNode {
  const fresh: MachineState = phase === "draft" ? "planned" : phase;
  const machine = (name: string, choice: SizeChoice, is?: Machine): Machine => {
    const size = resolvedSize(choice, form, options);
    const over = overLimit(size, form, options);
    if (is && is.state !== "waiting" && same(is.size, size)) return is;
    return {
      name,
      size,
      state: over && phase !== "checked" ? "over" : fresh,
      reason: phase === "checked" ? "" : over,
    };
  };
  const before = new Map(
    now?.pools.flatMap((p) => p.machines).map((m) => [m.name, m]),
  );
  const serve = machine("serve", form.serve, now?.serve);
  const pools = poolsOf(form).map((p) => ({
    name: p.name.trim() || "pool",
    machines: Array.from({ length: replicasOf(p) }, (_, i) => {
      const name = `${p.name.trim() || "pool"}-${i}`;
      const is = before.get(name);
      before.delete(name);
      return machine(name, p.size, is);
    }),
  }));
  for (const p of now?.pools ?? []) {
    const gone = p.machines
      .filter((m) => before.has(m.name) && m.state !== "waiting")
      .map((m): Machine => ({ ...m, state: "extra", reason: "" }));
    if (!gone.length) continue;
    const pool = pools.find((x) => x.name === p.name);
    if (pool) pool.machines.push(...gone);
    else pools.push({ name: p.name, machines: gone });
  }
  const over = [serve, ...pools.flatMap((p) => p.machines)]
    .some((m) => m.state === "over");
  const health: Health = phase === "checking"
    ? { tone: "running", label: "Being checked", attention: false }
    : phase === "checked"
    ? { tone: "success", label: "Plan ready", attention: false }
    : over
    ? { tone: "danger", label: "Over the provider's limit", attention: true }
    : { tone: "info", label: "Draft", attention: false };
  return {
    name: form.cluster.trim() || "new cluster",
    environment: form.environment.trim() || null,
    provider: form.provider || null,
    simulated: now?.simulated ?? false,
    serve,
    pools,
    address: now?.address ?? (open
      ? {
        state: "planned",
        hostname: null,
        admins: [],
        collectives: [],
        signIn: null,
        reason: "",
      }
      : null),
    health,
    // The lines to the machines move while a check runs.
    activeRunId: phase === "checking" ? "check" : null,
    observedAt: null,
  };
}

/** What the wanted machines come to. Null: a size is not known yet. */
export function totalsOf(node: ClusterNode) {
  const wanted = [node.serve, ...node.pools.flatMap((p) => p.machines)]
    .filter((m) => m.state !== "extra");
  const sum = (of: (s: Size) => number) =>
    wanted.reduce<number | null>(
      (n, m) => n === null || !m.size ? null : n + of(m.size),
      0,
    );
  return {
    machines: wanted.length,
    fresh:
      wanted.filter((m) =>
        m.state === "planned" || m.state === "over" || m.state === "checking" ||
        m.state === "checked"
      ).length,
    cpus: sum((s) => s.cpus),
    memoryMb: sum((s) => s.memoryMb),
    diskGb: sum((s) => s.diskGb),
  };
}

/**
 * What a name already stands for: nothing, a cluster, or one destroyed. One
 * that was only planned has no machine yet, so it is still a new cluster.
 */
export function nameTaken(
  models: Map<string, ClusterModel>,
  name: string,
): "free" | "exists" | "destroyed" {
  const m = models.get(name.trim());
  if (!m || !hasCluster(models, name.trim())) return "free";
  if (desiredOf(m).state === "absent") return "destroyed";
  return m.apply || m.inspect ? "exists" : "free";
}

/** The steps of a check, in the workflows' order and in words. */
const STEPS: Record<string, string> = {
  propose: "Recording what you asked for",
  create: "Adding the cluster",
  stage: "Reading what you asked for",
  revise: "Giving it to the cluster",
  plan: "Working out each machine with the provider",
  record: "Writing the plan down",
  verdict: "Writing the plan down",
};
export const stepWords = (stepId: string | undefined) =>
  (stepId && STEPS[stepId]) ?? "Starting the check";
