// The creation wizard and the destroy confirm, without React: the form as
// the spec aster-revisions takes, the options Aster's setup wrote, and the
// runs the wizard starts. The behaviors decide what a spec may be; nothing
// here repeats their rules. A refusal comes back as the behavior wrote it.
import {
  type DataQueryPayload,
  type DataQueryReply,
  type DataRecord,
  IDLE_RUN,
  runReducer,
  type RunState,
  type SwampClient,
} from "@swamp-club/app-sdk";
import { type AccessForm, accessInputs } from "../clusters/address.ts";
import {
  type ClusterModel,
  isDestroyed,
  scales,
} from "../clusters/clusters.ts";
import {
  count,
  fields,
  latestByName,
  list,
  object,
  strings,
  text,
} from "../clusters/records.ts";

/** The workflows the app starts: app.yaml's `run:`, no more. */
export const WORKFLOWS = {
  create: "@ehazlett/aster/aster-cluster-create",
  plan: "@ehazlett/aster/aster-cluster-plan",
  apply: "@ehazlett/aster/aster-cluster-apply",
  refresh: "@ehazlett/aster/aster-cluster-refresh",
  scalePlan: "@ehazlett/aster/aster-cluster-scale-plan",
  scale: "@ehazlett/aster/aster-cluster-scale",
  repair: "@ehazlett/aster/aster-cluster-repair",
  backup: "@ehazlett/aster/aster-cluster-backup",
  restore: "@ehazlett/aster/aster-cluster-restore",
  upgradePlan: "@ehazlett/aster/aster-cluster-upgrade-plan",
  upgrade: "@ehazlett/aster/aster-cluster-upgrade",
  rotatePlan: "@ehazlett/aster/aster-cluster-rotate-plan",
  rotate: "@ehazlett/aster/aster-cluster-rotate",
  public: "@ehazlett/aster/aster-cluster-public",
  private: "@ehazlett/aster/aster-cluster-private",
  destroyPlan: "@ehazlett/aster/aster-cluster-destroy-plan",
  destroy: "@ehazlett/aster/aster-cluster-destroy",
  purge: "@ehazlett/aster/aster-cluster-purge",
  environmentPlan: "@ehazlett/aster/aster-environment-plan",
  environmentApply: "@ehazlett/aster/aster-environment-apply",
} as const;
/** The one method the app runs: a new desired spec for a cluster that exists. */
export const PROPOSE = {
  behavior: "aster-revisions",
  type: "@ehazlett/aster/revisions",
  method: "propose",
} as const;

export type SizeChoice =
  | { mode: "class"; sizeClass: string }
  | { mode: "explicit"; cpus: string; memoryMb: string; diskGb: string };

export interface PoolForm {
  name: string;
  replicas: string;
  size: SizeChoice;
  /** `key=value`, one per line or comma-separated. */
  labels: string;
}

export interface WizardForm {
  cluster: string;
  environment: string;
  topology: "standalone" | "distributed";
  provider: string;
  serve: SizeChoice;
  /** Its serve runs the schedules of its workflows. */
  schedules: boolean;
  /** Its serve records who did what, for its Activity page. */
  activity: boolean;
  pools: PoolForm[];
}

export const blankPool = (n: number): PoolForm => ({
  name: n === 0 ? "general" : `pool-${n + 1}`,
  replicas: "1",
  size: { mode: "class", sizeClass: "" },
  labels: "",
});

export const blankForm = (): WizardForm => ({
  cluster: "",
  environment: "development",
  topology: "standalone",
  provider: "",
  serve: { mode: "class", sizeClass: "" },
  schedules: false,
  activity: false,
  pools: [blankPool(0)],
});

/** A field as typed: a number when it reads as one, else the text, for the behavior to refuse. */
const numberOr = (s: string): number | string => {
  const t = s.trim();
  return t !== "" && Number.isFinite(Number(t)) ? Number(t) : t;
};

function sizeOf(size: SizeChoice): Record<string, unknown> {
  return size.mode === "class" ? { sizeClass: size.sizeClass } : {
    cpus: numberOr(size.cpus),
    memoryMb: numberOr(size.memoryMb),
    diskGb: numberOr(size.diskGb),
  };
}

/**
 * `a=b, c=d` as labels. Only split: a pair without `=` becomes a key with an
 * empty value, and the behavior says what is wrong with it.
 */
export function parseLabels(textValue: string): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const part of textValue.split(/[\n,]/)) {
    const pair = part.trim();
    if (!pair) continue;
    const at = pair.indexOf("=");
    if (at === -1) labels[pair] = "";
    else labels[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
  }
  return labels;
}

/** The spec `propose` takes, as the form gives it; the cluster's name is its identity name. */
export function specOf(form: WizardForm): Record<string, unknown> {
  return {
    environment: form.environment.trim(),
    name: form.cluster.trim(),
    topology: form.topology,
    provider: form.provider,
    serve: sizeOf(form.serve),
    ...(form.schedules ? { schedules: true } : {}),
    ...(form.activity ? { activity: true } : {}),
    ...(form.topology === "distributed"
      ? {
        workerPools: form.pools.map((p) => ({
          name: p.name.trim(),
          replicas: numberOr(p.replicas),
          ...sizeOf(p.size),
          labels: parseLabels(p.labels),
        })),
      }
      : {}),
  };
}

function choiceOf(v: unknown): SizeChoice {
  const o = object(v) ?? {};
  const sizeClass = text(o.sizeClass);
  const n = (x: unknown) => count(x)?.toString() ?? "";
  return sizeClass ? { mode: "class", sizeClass } : {
    mode: "explicit",
    cpus: n(o.cpus),
    memoryMb: n(o.memoryMb),
    diskGb: n(o.diskGb),
  };
}

/**
 * The form of a cluster's newest present spec, to change from: a new spec
 * replaces the whole one, so an empty form would take its workers away. Null
 * when it has none.
 */
export function formOf(model: ClusterModel | undefined): WizardForm | null {
  const spec = object(
    (model?.revision?.state === "present"
      ? model.revision
      : model?.presentRevision)?.spec,
  );
  if (!model || !spec) return null;
  const pools = list(spec.workerPools).map((p) => ({
    name: text(p.name) ?? "",
    replicas: count(p.replicas)?.toString() ?? "",
    size: choiceOf(p),
    labels: Object.entries(object(p.labels) ?? {})
      .map(([k, v]) => `${k}=${v}`).join(", "),
  }));
  return {
    cluster: model.name,
    environment: text(spec.environment) ?? "",
    topology: spec.topology === "distributed" ? "distributed" : "standalone",
    provider: text(spec.provider) ?? "",
    serve: choiceOf(spec.serve),
    schedules: spec.schedules === true,
    activity: spec.activity === true,
    pools: pools.length > 0 ? pools : [blankPool(0)],
  };
}

/** What setup wrote that the wizard offers: Aster's size classes, the providers and their catalogs. */
export const optionsQuery: DataQueryPayload = {
  predicate:
    `(specName == "sizeClass" || specName == "capabilities") && lifecycle != "deleted"`,
  limit: 200,
  sort: { field: "createdAt", direction: "desc" },
};

export interface SizeClassOption {
  name: string;
  cpus: number;
  memoryMb: number;
  diskGb: number;
}
export interface ProviderOption {
  name: string;
  /** The provider's own size classes: hosts that exist. Empty: it makes machines up to `limits`. */
  sizeClasses: SizeClassOption[];
  limits: { cpus: number; memoryMb: number; diskGb: number } | null;
  /** It gives clusters addresses on the internet. */
  publicAddress: boolean;
}
export interface Options {
  sizeClasses: SizeClassOption[];
  providers: ProviderOption[];
}

function sizeClassOf(v: unknown): SizeClassOption | null {
  const o = object(v);
  if (!o) return null;
  const name = text(o.name);
  const cpus = count(o.cpus);
  const memoryMb = count(o.memoryMb);
  const diskGb = count(o.diskGb);
  return name && cpus !== null && memoryMb !== null && diskGb !== null
    ? { name, cpus, memoryMb, diskGb }
    : null;
}

/** Aster's size classes (`aster-size-*`) and each provider behavior's newest catalog. */
export function optionsOf(records: readonly DataRecord[]): Options {
  const sizeClasses: SizeClassOption[] = [];
  const providers: ProviderOption[] = [];
  const newest = latestByName(
    records.filter((r) =>
      r.lifecycle !== "deleted" &&
      (r.specName === "sizeClass" || r.specName === "capabilities")
    ),
  );
  for (const r of newest.values()) {
    const f = fields(r);
    if (r.specName === "sizeClass" && r.modelName.startsWith("aster-size-")) {
      const c = sizeClassOf(f);
      if (c) sizeClasses.push(c);
    } else if (r.specName === "capabilities") {
      const limits = sizeClassOf({ name: "limits", ...object(f.limits) });
      providers.push({
        name: r.modelName,
        sizeClasses: list(f.sizeClasses).map(sizeClassOf)
          .filter((c): c is SizeClassOption => c !== null),
        limits: limits
          ? {
            cpus: limits.cpus,
            memoryMb: limits.memoryMb,
            diskGb: limits.diskGb,
          }
          : null,
        publicAddress: strings(f.features).includes("public-address"),
      });
    }
  }
  sizeClasses.sort((a, b) => a.cpus - b.cpus || a.memoryMb - b.memoryMb);
  providers.sort((a, b) => a.name.localeCompare(b.name));
  return { sizeClasses, providers };
}

/** The size classes a spec may name on this provider: its own, else Aster's. */
export function classesFor(
  options: Options,
  provider: string,
): SizeClassOption[] {
  const p = options.providers.find((x) => x.name === provider);
  return p && p.sizeClasses.length > 0 ? p.sizeClasses : options.sizeClasses;
}

/** A run followed to its end: its state, and the first failed step's error as it came. */
export interface Followed {
  state: RunState;
  error: string | null;
}

/** The first failed step's error, else the run's: the behavior's own words. */
export function failureOf(state: RunState): string | null {
  if (state.status === "succeeded") return null;
  const step = Object.values(state.steps).find((s) =>
    s.status === "failed" && s.error
  );
  return step?.error ?? state.error ??
    (state.status === "failed" || state.status === "cancelled"
      ? `the run ended ${state.status}`
      : null);
}

/** The most clusters one aster-cluster-purge takes. */
export const PURGE_MOST = 100;
/** What aster-cluster-purge takes: the names, each once. */
export const purgeInputs = (clusters: string[], backups: boolean) => ({
  clusters: [...new Set(clusters)].slice(0, PURGE_MOST),
  backups,
});

/**
 * Which of them a purge that failed left: those its error names, "ci (why)".
 * All of them when it names none, as it may have got to none.
 */
export function purgeLeft(asked: string[], error: string): string[] {
  const left = asked.filter((c) => error.includes(` ${c} (`));
  return left.length ? left : asked;
}

/**
 * How far a purge is: it goes through the clusters twice, and its steps say
 * which one is next ("<n> of <total>").
 */
export function purgeProgress(
  state: RunState | null,
  total: number,
): { value: number; says: string } {
  const at = (id: string) => {
    const s = Object.values(state?.steps ?? {}).find((x) => x.stepId === id);
    if (s?.status === "succeeded") return { done: total, line: "" };
    const line = s?.output.filter((l) => / \d+ of \d+/.test(l)).at(-1) ?? "";
    const n = Number(/ (\d+) of \d+/.exec(line)?.[1] ?? 1);
    return { done: Math.min(n - 1, total), line };
  };
  const [clear, forget] = [at("clear"), at("forget")];
  const line = forget.line || clear.line;
  return {
    value: total ? (clear.done + forget.done) / (2 * total) : 0,
    says: /Deleting .*/.exec(line)?.[0].trim() ??
      (clear.done === total ? "Deleting the records" : "Starting"),
  };
}

/**
 * Starts a listed workflow and follows it to its end, as
 * `useWorkflowRun().start` does. `onState` sees each step. A refused start
 * (a grant the operator did not give) comes back as the run's error.
 */
export async function runWorkflow(
  client: SwampClient,
  workflowIdOrName: string,
  inputs: Record<string, unknown>,
  onState?: (state: RunState) => void,
  signal?: AbortSignal,
): Promise<Followed> {
  let state = runReducer(IDLE_RUN, { kind: "begin", at: Date.now() });
  try {
    for await (
      const event of client.workflowRunStream(
        { workflowIdOrName, inputs },
        { signal },
      )
    ) {
      state = runReducer(state, { kind: "event", at: Date.now(), event });
      onState?.(state);
    }
  } catch (reason) {
    state = runReducer(state, {
      kind: "failed",
      at: Date.now(),
      error: reason instanceof Error ? reason.message : String(reason),
    });
    onState?.(state);
  }
  return { state, error: failureOf(state) };
}

/**
 * Starts a listed workflow and returns its run ID once serve has started it,
 * for the operations view to follow. Stops following there; the run goes on.
 */
export async function startRun(
  client: SwampClient,
  workflowIdOrName: string,
  inputs: Record<string, unknown>,
): Promise<{ runId: string } | { error: string }> {
  const controller = new AbortController();
  try {
    for await (
      const event of client.workflowRunStream(
        { workflowIdOrName, inputs },
        { signal: controller.signal },
      )
    ) {
      if (event.kind === "started" && !event.parentRunId) {
        controller.abort();
        return { runId: event.runId };
      }
      if (event.kind === "completed" || event.kind === "cancelled") break;
    }
    return { error: `${workflowIdOrName} ended before it started` };
  } catch (reason) {
    return { error: reason instanceof Error ? reason.message : String(reason) };
  }
}

/** A new desired spec for an existing cluster: propose. Its refusal is the error, as written. */
export async function proposeSpec(
  client: SwampClient,
  cluster: string,
  spec: Record<string, unknown>,
): Promise<{ revision: number | null } | { error: string }> {
  try {
    let revision: number | null = null;
    for await (
      const event of client.modelMethodRunStream({
        modelIdOrName: PROPOSE.behavior,
        methodName: PROPOSE.method,
        inputs: { cluster, spec },
        // spec values are data; never evaluated
        literalInputs: true,
        expectedType: PROPOSE.type,
      })
    ) {
      if (event.kind === "error") return { error: event.error.message };
      if (event.kind === "cancelled") {
        return { error: event.reason ?? "propose was cancelled" };
      }
      if (event.kind === "completed") {
        if (event.run.status !== "succeeded") {
          return { error: `propose finished ${event.run.status}` };
        }
        // propose writes the revision record and the authoritative one
        revision = event.run.dataArtifacts
          .map((d) => count(d.attributes?.revision))
          .find((n) => n !== null) ?? null;
      }
    }
    return { revision };
  } catch (reason) {
    return { error: reason instanceof Error ? reason.message : String(reason) };
  }
}

/**
 * The cluster behavior exists: it has written a plan, apply or inspect
 * record. A cluster known only from aster-revisions (a create that stopped
 * after propose) goes through create again, which changes nothing it made.
 */
export const hasCluster = (models: Map<string, ClusterModel>, name: string) => {
  const m = models.get(name);
  return !!m && !isDestroyed(m) &&
    (m.plan !== null || m.apply !== null || m.inspect !== null);
};

/** What the wizard submits, by whether the cluster exists. */
export type Submission =
  | { kind: "create"; run: Followed }
  | { kind: "revise"; run: Followed | null; error: string | null }
  /** An applied cluster: its workers change by a scale, reviewed on its own. */
  | { kind: "scale"; run: Followed; error: string | null };

/**
 * Create and plan. A new cluster: aster-cluster-create (propose, the
 * template's create, the plan). An existing one: propose, then
 * aster-cluster-plan. Either way the plan record is the preview. One that is
 * applied already: propose, then aster-cluster-scale-plan, whose record is the
 * preview; when no worker changes, aster-cluster-plan as before.
 */
export async function submit(
  client: SwampClient,
  models: Map<string, ClusterModel>,
  form: WizardForm,
  onState?: (state: RunState) => void,
): Promise<Submission> {
  const cluster = form.cluster.trim();
  const spec = specOf(form);
  if (!hasCluster(models, cluster)) {
    return {
      kind: "create",
      run: await runWorkflow(
        client,
        WORKFLOWS.create,
        { cluster, spec },
        onState,
      ),
    };
  }
  const proposed = await proposeSpec(client, cluster, spec);
  if ("error" in proposed) {
    return { kind: "revise", run: null, error: proposed.error };
  }
  if (scales(models.get(cluster))) {
    const run = await runWorkflow(
      client,
      WORKFLOWS.scalePlan,
      { cluster },
      onState,
    );
    const nothing = run.state.status === "succeeded" &&
      await scalesNothing(client, cluster, run.state.runId);
    if (!nothing) return { kind: "scale", run, error: run.error };
  }
  const run = await runWorkflow(
    client,
    WORKFLOWS.plan,
    proposed.revision === null
      ? { cluster }
      : { cluster, revision: proposed.revision },
    onState,
  );
  return { kind: "revise", run, error: run.error };
}

/** The scale plan of this run has no worker to change. */
async function scalesNothing(
  client: SwampClient,
  cluster: string,
  runId: string | undefined,
): Promise<boolean> {
  const reply = await client.request<DataQueryReply>("data.query", {
    predicate: `modelType == "${PROPOSE.type}" && specName == "review" && ` +
      `name == "scale-plan-${cluster}"`,
    limit: 5,
    sort: { field: "createdAt", direction: "desc" },
  });
  const records = latestByName(reply.data.results).values();
  return [...records].map(fields).some((f) =>
    f.runId === runId && f.kind === "scale" && f.cluster === cluster &&
    f.status === "nothing"
  );
}

/** The preview: the plan record the run wrote, as aster-revisions wrote it. */
export interface Preview {
  cluster: string;
  revision: number;
  status: "planned" | "refused" | "failed";
  reason: string;
  fingerprint: string | null;
  serve:
    | { cpus: number; memoryMb: number; diskGb: number; action: string }
    | null;
  workers: {
    name: string;
    pool: string;
    action: string;
    /** Null in a plan of an earlier swamp/cluster, which had none. */
    size: { cpus: number; memoryMb: number; diskGb: number } | null;
  }[];
}

function recordedSize(value: unknown) {
  const size = object(value);
  const cpus = count(size?.cpus);
  const memoryMb = count(size?.memoryMb);
  const diskGb = count(size?.diskGb);
  return cpus !== null && memoryMb !== null && diskGb !== null
    ? { cpus, memoryMb, diskGb }
    : null;
}

export function previewOf(
  model: ClusterModel | undefined,
  runId: string | undefined,
): Preview | null {
  if (!model || !runId) return null;
  const p = model.plans.find((x) => x.runId === runId);
  if (!p || p.revision === null) return null;
  const status = p.status as Preview["status"];
  const proposal = p.proposal;
  const serve = recordedSize(proposal?.serve);
  return {
    cluster: model.name,
    revision: p.revision,
    status,
    reason: p.reason,
    fingerprint: p.fingerprint,
    serve: serve ? { ...serve, action: text(proposal?.action) ?? "" } : null,
    workers: list(proposal?.workers).map((w) => ({
      name: text(w.name) ?? "",
      pool: text(w.pool) ?? "",
      action: text(w.action) ?? "",
      size: recordedSize(w.size),
    })),
  };
}

/**
 * Apply the previewed plan: its revision and fingerprint, so a newer plan
 * refuses it. With `access`, the cluster gets a public address once it stands.
 */
export const applyInputs = (p: Preview, access?: AccessForm) => ({
  cluster: p.cluster,
  revision: p.revision,
  fingerprint: p.fingerprint ?? "",
  ...access?.on ? accessInputs(access) : {},
});

/** The destroy plan a confirm acts on: the newest one aster-revisions recorded. */
export interface DestroyChoices {
  /** Null: the cluster's own default (a live member is backed up first). */
  finalBackup: boolean | null;
  backups: "keep" | "delete";
}
export const destroyPlanInputs = (cluster: string, c: DestroyChoices) => ({
  cluster,
  backups: c.backups,
  ...(c.finalBackup === null ? {} : { finalBackup: c.finalBackup }),
});

export interface DestroyPreview {
  cluster: string;
  /** The run that made it. */
  runId: string | null;
  status: "planned" | "nothing";
  fingerprint: string;
  plannedAt: string;
  machines: {
    name: string;
    role: string;
    action: string;
    /** A worker's own name and its pool: `general-0`, `general`. */
    worker: string | null;
    pool: string;
  }[];
  member: string | null;
  kept: string[];
  /** Why the cluster would refuse this plan. Empty: it would not. */
  refusals: string[];
  finalBackup: { action: string; reason: string } | null;
  backups: { id: string; createdAt: string; action: string }[];
  /** Workers another destroy removes: one takes only so many. */
  waiting: string[];
  /** What stays valid because the member cannot be asked to revoke it. */
  notRevoked: string[];
  /** Workers whose network paths to the serve go. */
  networkPaths: string[];
  /** Its address on the internet, which goes too: its name, or "" without one yet. */
  publicAddress: string | null;
  joinReservations: number;
}

export function destroyPreviewOf(
  model: ClusterModel | undefined,
): DestroyPreview | null {
  const d = model?.destroyPlan;
  if (!model || !d) return null;
  const plan = object(d.plan) ?? {};
  const member = object(plan.member);
  const final = object(plan.finalBackup);
  const paths = object(plan.networkPaths);
  return {
    cluster: model.name,
    runId: text(d.runId),
    status: d.status === "nothing" ? "nothing" : "planned",
    fingerprint: text(d.fingerprint) ?? "",
    plannedAt: text(d.plannedAt) ?? "",
    machines: list(plan.machines).map((m) => ({
      name: text(m.vmName) ?? "",
      role: text(m.role) ?? "",
      action: text(m.action) ?? "",
      worker: text(m.worker),
      pool: text(m.pool) ?? "",
    })),
    member: member
      ? `${text(member.action) ?? ""} ${text(member.memberId) ?? ""}`.trim()
      : null,
    kept: strings(plan.kept),
    refusals: strings(plan.refusals),
    finalBackup: final
      ? { action: text(final.action) ?? "", reason: text(final.reason) ?? "" }
      : null,
    backups: list(plan.backups).map((b) => ({
      id: text(b.id) ?? text(b.file) ?? "",
      createdAt: text(b.createdAt) ?? "",
      action: text(b.action) ?? "",
    })),
    waiting: strings(plan.waiting),
    notRevoked: strings(plan.notRevoked),
    networkPaths: paths?.action === "remove" ? strings(paths.from) : [],
    publicAddress: "publicAddress" in plan
      ? text(plan.publicAddress) ?? ""
      : null,
    joinReservations: count(member?.joinReservations) ?? 0,
  };
}

/**
 * The confirm opens only for the cluster's own name, typed. A plan with
 * nothing to remove can be confirmed too: its destroy only makes desired state
 * absent, which takes a cluster without machines off the map.
 */
export const confirmed = (preview: DestroyPreview, typed: string) =>
  preview.refusals.length === 0 &&
  typed.trim() === preview.cluster &&
  preview.fingerprint !== "";

export const destroyInputs = (p: DestroyPreview) => ({
  cluster: p.cluster,
  fingerprint: p.fingerprint,
});
