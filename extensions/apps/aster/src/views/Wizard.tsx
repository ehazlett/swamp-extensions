import { type ReactNode, useMemo, useState } from "react";
import { useSwamp } from "@swamp-club/app-sdk/react";
import type { RunState } from "@swamp-club/app-sdk";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Input,
  Label,
  Switch,
  Textarea,
} from "@swamp-club/ui";
import {
  type AccessForm,
  accessProblem,
  namesOf,
  noAccess,
} from "../clusters/address.ts";
import {
  type ClusterModel,
  formatSize,
  isDestroyed,
} from "../clusters/clusters.ts";
import type { MemberRead } from "../clusters/members.ts";
import { ready, reviewOf } from "../lifecycle/lifecycle.ts";
import { fromRunState } from "../runs/operation.ts";
import { checkStages } from "../runs/progress.ts";
import { type Ends, shortSize, topologyOf } from "../topology/topology.ts";
import {
  draftNode,
  nameProblem,
  nameTaken,
  overLimit,
  replicasOf,
  resolvedSize,
  startForm,
  totalsOf,
  withoutPool,
  withPool,
} from "../wizard/draft.ts";
import {
  applyInputs,
  classesFor,
  formOf,
  type Options,
  type PoolForm,
  type Preview,
  previewOf,
  type SizeChoice,
  startRun,
  submit,
  type WizardForm,
  WORKFLOWS,
} from "../wizard/wizard.ts";
import { AccessFields, KeyState, useKeyCheck } from "./Address.tsx";
import { ScaleReview } from "./Lifecycle.tsx";
import { StageList } from "./Progress.tsx";
import { useDialogs } from "./Dialogs.tsx";
import { Choice, Lines, StepFoot, StepHead } from "./Steps.tsx";
import { Doing } from "../ui.tsx";

function Field(
  { label, id, hint, children }: {
    label: string;
    id: string;
    hint?: string;
    children: ReactNode;
  },
) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <Hint>{hint}</Hint> : null}
    </div>
  );
}

const Hint = ({ children }: { children: ReactNode }) => (
  <p className="text-sm" style={{ color: "var(--swamp-warning)" }}>
    {children}
  </p>
);

const CUSTOM = "custom";
const classValue = (name: string) => `class:${name}`;

/** A size class, or a size of one's own. */
function SizePicker(
  { id, label, choice, form, options, onChange }: {
    id: string;
    label: string;
    choice: SizeChoice;
    form: WizardForm;
    options: Options;
    onChange: (s: SizeChoice) => void;
  },
) {
  const now = resolvedSize(choice, form, options);
  const over = overLimit(now, form, options);
  return (
    <>
      <Choice
        id={id}
        label={label}
        value={choice.mode === "explicit"
          ? CUSTOM
          : classValue(choice.sizeClass)}
        options={[
          ...classesFor(options, form.provider).map((c) => {
            const off = overLimit(c, form, options);
            return {
              value: classValue(c.name),
              label: c.name,
              note: formatSize(c),
              off: off ? `Over the provider's limit: ${off}` : undefined,
            };
          }),
          {
            value: CUSTOM,
            label: "Custom",
            note: "Your own CPU, memory and disk",
          },
        ]}
        onChange={(v) =>
          onChange(
            v === CUSTOM
              ? {
                mode: "explicit",
                cpus: now ? `${now.cpus}` : "",
                memoryMb: now ? `${now.memoryMb}` : "",
                diskGb: now ? `${now.diskGb}` : "",
              }
              : { mode: "class", sizeClass: v.slice(classValue("").length) },
          )}
      >
        {over
          ? (
            <p className="text-sm" style={{ color: "var(--swamp-danger)" }}>
              Over the limit of {form.provider}: {over}.
            </p>
          )
          : null}
      </Choice>
      {choice.mode === "explicit"
        ? (
          <div className="grid grid-cols-3 gap-3">
            {([["cpus", "CPUs"], ["memoryMb", "Memory (MB)"], [
              "diskGb",
              "Disk (GB)",
            ]] as const).map(([k, title]) => (
              <Field key={k} label={title} id={`${id}-${k}`}>
                <Input
                  id={`${id}-${k}`}
                  inputMode="numeric"
                  value={choice[k]}
                  onChange={(e) =>
                    onChange({ ...choice, [k]: e.target.value })}
                />
              </Field>
            ))}
          </div>
        )
        : null}
    </>
  );
}

function PoolFields(
  { pool, index, form, options, onChange, onRemove }: {
    pool: PoolForm;
    index: number;
    form: WizardForm;
    options: Options;
    onChange: (p: PoolForm) => void;
    onRemove: () => void;
  },
) {
  const id = `pool-${index}`;
  const n = replicasOf(pool);
  const called = pool.name.trim() || "this pool";
  const by = (d: number) =>
    onChange({ ...pool, replicas: `${Math.max(1, n + d)}` });
  return (
    <fieldset className="flex min-w-0 flex-col gap-4 rounded-lg border p-4">
      <legend className="sr-only">Pool {called}</legend>
      <div className="flex items-end gap-3">
        <div className="min-w-0 flex-1">
          <Field label="Pool name" id={`${id}-name`}>
            <Input
              id={`${id}-name`}
              autoCapitalize="none"
              spellCheck={false}
              value={pool.name}
              onChange={(e) => onChange({ ...pool, name: e.target.value })}
            />
          </Field>
        </div>
        <Button
          variant="outline"
          aria-label={`Remove ${called}`}
          onClick={onRemove}
        >
          Remove
        </Button>
      </div>
      <Field label="Workers" id={`${id}-replicas`}>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="icon"
            aria-label={`One worker fewer in ${called}`}
            disabled={n <= 1}
            onClick={() => by(-1)}
          >
            −
          </Button>
          <Input
            id={`${id}-replicas`}
            inputMode="numeric"
            className="w-16 text-center tabular-nums"
            value={pool.replicas}
            onChange={(e) => onChange({ ...pool, replicas: e.target.value })}
          />
          <Button
            variant="outline"
            size="icon"
            aria-label={`One worker more in ${called}`}
            onClick={() => by(1)}
          >
            +
          </Button>
        </div>
      </Field>
      <SizePicker
        id={`${id}-size`}
        label="Size of each"
        choice={pool.size}
        form={form}
        options={options}
        onChange={(size) => onChange({ ...pool, size })}
      />
      <details open={pool.labels !== "" || undefined}>
        <summary className="w-fit cursor-pointer text-sm text-muted-foreground hover:text-foreground">
          Advanced
        </summary>
        <div className="mt-3">
          <Field label="Labels" id={`${id}-labels`}>
            <Textarea
              id={`${id}-labels`}
              rows={2}
              placeholder="type=build, zone=a"
              value={pool.labels}
              onChange={(e) => onChange({ ...pool, labels: e.target.value })}
            />
          </Field>
        </div>
      </details>
    </fieldset>
  );
}

const NEW = "new";
const envValue = (name: string) => `env:${name}`;

/** One of the environments there are, or a new one. */
function Environment(
  { value, known, onChange }: {
    value: string;
    /** Each with its number of clusters. */
    known: ReadonlyMap<string, number>;
    onChange: (name: string) => void;
  },
) {
  const [typing, setTyping] = useState(!known.has(value));
  const problem = value.trim() ? nameProblem(value) : "";
  const input = (
    <Input
      id="environment"
      aria-label={known.size > 0 ? "Name of the new environment" : undefined}
      autoCapitalize="none"
      spellCheck={false}
      placeholder="development"
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
  if (known.size === 0) {
    return (
      <Field label="Environment" id="environment" hint={problem}>
        {input}
      </Field>
    );
  }
  return (
    <Choice
      id="environment-choice"
      label="Environment"
      value={typing ? NEW : envValue(value)}
      options={[
        ...[...known].map(([name, n]) => ({
          value: envValue(name),
          label: name,
          note: n === 1 ? "1 cluster" : `${n} clusters`,
        })),
        { value: NEW, label: "New environment" },
      ]}
      onChange={(v) => {
        setTyping(v === NEW);
        onChange(v === NEW ? "" : v.slice(envValue("").length));
      }}
    >
      {typing ? input : null}
      {typing && problem ? <Hint>{problem}</Hint> : null}
    </Choice>
  );
}

/** A new cluster goes to an environment there is, when there is one. */
const startIn = (known: ReadonlyMap<string, number>, form: WizardForm) =>
  known.size === 0 || known.has(form.environment)
    ? form
    : { ...form, environment: [...known.keys()][0] };

const TWO =
  "grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] items-start gap-4";

/** How many workers to choose from: some, and as many as there are. */
const countsWith = (now: number) =>
  [...new Set([0, 1, 2, 3, 4, 5, 6, 8, 10, now])].sort((a, b) => a - b)
    .map((n) => ({ value: `${n}`, label: n === 0 ? "None" : `${n}` }));

const gib = (mb: number) =>
  mb % 1024 === 0 ? `${mb / 1024} GiB` : `${(mb / 1024).toFixed(1)} GiB`;

/** A setting of the serve that is on or off, and what it does. */
function Toggle(
  { id, label, on, onChange, children }: {
    id: string;
    label: string;
    on: boolean;
    onChange: (on: boolean) => void;
    children: ReactNode;
  },
) {
  return (
    <div className="flex items-start gap-3">
      <Switch id={id} checked={on} onCheckedChange={onChange} />
      <div className="flex flex-col gap-1">
        <Label htmlFor={id}>{label}</Label>
        <p className="text-sm text-muted-foreground">{children}</p>
      </div>
    </div>
  );
}

type Stage =
  | { kind: "form" }
  | { kind: "planning"; run: RunState | null }
  | { kind: "refused"; error: string }
  | { kind: "preview"; cluster: string; runId: string }
  /** An applied cluster's: `error` stands when there is no plan record. */
  | { kind: "scale"; cluster: string; runId: string; error: string | null }
  | { kind: "applying" };

/**
 * New cluster, or a new desired spec for one, in a dialog: what it is to be,
 * then its review. The review checks it by itself: it runs aster-cluster-create
 * (or propose and aster-cluster-plan), which makes no machine. Create then
 * shows the run in the same dialog. An applied cluster gets a scale's plan and
 * a Scale button instead. A check stays good until the form changes.
 */
export function Wizard(
  { models, options, initial, read, ends }: {
    models: Map<string, ClusterModel>;
    options: Options;
    initial?: string;
    read: MemberRead;
    ends: Ends;
  },
) {
  const { client, app } = useSwamp();
  const { open: show, close } = useDialogs();
  const all = useMemo(() => topologyOf(models, read, ends), [
    models,
    read,
    ends,
  ]);
  const environments = useMemo(() => {
    const known = new Map<string, number>();
    for (const c of all.clusters) {
      if (c.environment) {
        known.set(c.environment, (known.get(c.environment) ?? 0) + 1);
      }
    }
    return known;
  }, [all]);
  const [form, setForm] = useState<WizardForm>(() =>
    formOf(initial ? models.get(initial) : undefined) ??
      startIn(environments, startForm(options, initial))
  );
  const [reviewing, setReviewing] = useState(false);
  const [stage, setStage] = useState<Stage>({ kind: "form" });
  const [applyError, setApplyError] = useState<string | null>(null);
  /** Its address on the internet. No part of the plan: a check stays good. */
  const [access, setAccess] = useState<AccessForm>(noAccess);
  const cluster = form.cluster.trim();
  const taken = nameTaken(models, form.cluster);
  const changing = taken === "exists";
  /** The name of a destroyed one, used again: it may be another now. */
  const was = initial ? models.get(initial) : undefined;
  const again = !!was && isDestroyed(was);
  const from = options.providers.find((p) => p.name === form.provider);
  const open = access.on && !changing && from?.publicAddress === true;
  const accessWrong = open ? accessProblem(access) : "";
  // Before anything is made: its address would not open with a wrong key. A
  // check that could not be made stops nobody.
  const key = useKeyCheck(open && !app.local);
  const keyWrong = open && (key.busy || key.said?.state === "refused");
  const busy = stage.kind === "planning" || stage.kind === "applying";
  const set = (over: Partial<WizardForm>) => {
    setForm({ ...form, ...over });
    setApplyError(null);
    // What was checked is not what is there now.
    setStage({ kind: "form" });
  };

  const plan = async () => {
    setApplyError(null);
    setStage({ kind: "planning", run: null });
    const result = await submit(
      client,
      models,
      form,
      (run) => setStage({ kind: "planning", run }),
    );
    const runId = result.run?.state.runId;
    const error = result.kind === "create" ? result.run.error : result.error;
    setStage(
      result.kind === "scale" && runId
        ? { kind: "scale", cluster, runId, error }
        : error || !runId
        ? { kind: "refused", error: error ?? "the check reported no run ID" }
        : { kind: "preview", cluster, runId },
    );
  };

  // kept while applying, so the review stays as the operator read it
  const [reviewed, setReviewed] = useState<Preview | null>(null);
  const preview = stage.kind === "preview"
    ? previewOf(models.get(stage.cluster), stage.runId)
    : stage.kind === "applying"
    ? reviewed
    : null;
  const checked = preview?.status === "planned";

  const scaling = stage.kind === "scale"
    ? models.get(stage.cluster)
    : undefined;
  const newest = scaling ? reviewOf(scaling, "scale") : null;
  const scalePlan = stage.kind === "scale" && newest?.runId === stage.runId
    ? newest
    : null;

  const apply = async () => {
    if (!preview || stage.kind !== "preview") return;
    const back = stage;
    setReviewed(preview);
    setApplyError(null);
    setStage({ kind: "applying" });
    const started = await startRun(
      client,
      WORKFLOWS.apply,
      applyInputs(preview, open ? access : undefined),
    );
    if ("runId" in started) {
      show({ kind: "run", runId: started.runId, cluster });
    } else {
      setApplyError(started.error);
      setStage(back);
    }
  };

  const node = useMemo(
    () =>
      draftNode(
        form,
        options,
        stage.kind === "planning"
          ? "checking"
          : checked || ready(scalePlan)
          ? "checked"
          : "draft",
        changing
          ? all.clusters.find((c) => c.name === form.cluster.trim()) ?? null
          : null,
        open,
      ),
    [all, form, options, stage.kind, checked, scalePlan, changing, open],
  );
  const totals = totalsOf(node);
  const pools = form.topology === "distributed" ? form.pools : [];

  const review = () => {
    setReviewing(true);
    if (stage.kind === "form" || stage.kind === "refused") void plan();
  };
  // One that is there is changed from its own page, where its form starts from
  // what it is.
  const elsewhere = changing && !initial;
  const missing = !cluster || !form.environment.trim() || !form.provider ||
    nameProblem(form.environment) !== "" ||
    (!changing && nameProblem(cluster) !== "") || taken === "destroying" ||
    elsewhere || resolvedSize(form.serve, form, options) === null ||
    pools.some((p) =>
      !p.name.trim() || replicasOf(p) < 1 ||
      resolvedSize(p.size, form, options) === null
    ) || accessWrong !== "" || keyWrong;
  // One pool is a number and a size. Its name, its labels and more pools are
  // there when asked for.
  const [every, setEvery] = useState(pools.length > 1);
  const only = every || pools.length > 1 ? null : pools[0] ?? null;
  const simple = !every && pools.length <= 1;
  const sizeWords = (choice: SizeChoice) =>
    choice.mode === "class"
      ? choice.sizeClass
      : shortSize(resolvedSize(choice, form, options));
  const actions = preview?.serve
    ? [
      { name: "serve", action: preview.serve.action, size: preview.serve },
      ...preview.workers,
    ]
    : [];
  const problem = applyError ??
    (stage.kind === "refused"
      ? stage.error
      : preview && !checked
      ? preview.reason || `The plan is ${preview.status}.`
      : scalePlan && !ready(scalePlan)
      ? scalePlan.reason || `The plan is ${scalePlan.status}.`
      : stage.kind === "scale" && !scalePlan
      ? stage.error
      : null);

  // A scale has its own button, with its plan; this goes beside either.
  const back = (
    <Button
      variant="outline"
      disabled={busy}
      onClick={() => setReviewing(false)}
    >
      Back
    </Button>
  );

  return (
    <>
      <StepHead
        step={reviewing ? 1 : 0}
        steps={["Cluster", "Review"]}
        title={!reviewing
          ? changing && initial ? `Change ${cluster}` : "New cluster"
          : changing
          ? `Change ${cluster}?`
          : `Create ${cluster}?`}
      >
        {!reviewing
          ? changing && initial
            ? "Nothing changes until you review it."
            : "Nothing is made until you review it."
          : changing
          ? "Nothing changes until you say so here."
          : "Nothing is made until you choose Create cluster."}
      </StepHead>

      {!reviewing
        ? (
          <>
            {changing && initial ? null : (
              <>
                <Field
                  label="Name"
                  id="cluster"
                  hint={taken === "destroying"
                    ? "The cluster of this name is not fully destroyed yet. Finish that first, or choose another name."
                    : elsewhere
                    ? "There is a cluster of this name. Change it from its own page, or choose another name."
                    : cluster
                    ? nameProblem(cluster)
                    : undefined}
                >
                  <Input
                    id="cluster"
                    autoFocus={!initial}
                    autoCapitalize="none"
                    autoComplete="off"
                    spellCheck={false}
                    // Of one that was planned the name stays.
                    disabled={!!initial && !again}
                    value={form.cluster}
                    onChange={(e) => set({ cluster: e.target.value })}
                  />
                </Field>
                <div className={TWO}>
                  <Environment
                    value={form.environment}
                    known={environments}
                    onChange={(environment) => set({ environment })}
                  />
                  <Choice
                    id="provider"
                    label="Provider"
                    value={form.provider}
                    options={options.providers.map((p) => ({
                      value: p.name,
                      label: p.name,
                      note: p.limits
                        ? `Up to ${formatSize(p.limits)} a machine`
                        : undefined,
                    }))}
                    onChange={(provider) => {
                      // Its size classes may be others.
                      const has = (c: SizeChoice) =>
                        c.mode === "explicit" ||
                        classesFor(options, provider)
                          .some((x) => x.name === c.sizeClass);
                      const first: SizeChoice = {
                        mode: "class",
                        sizeClass: classesFor(options, provider)[0]?.name ?? "",
                      };
                      const fit = (c: SizeChoice) => has(c) ? c : first;
                      set({
                        provider,
                        serve: fit(form.serve),
                        pools: form.pools.map((p) => ({
                          ...p,
                          size: fit(p.size),
                        })),
                      });
                    }}
                  />
                </div>
                {options.providers.length === 0
                  ? (
                    <Alert>
                      <AlertTitle>No provider yet</AlertTitle>
                      <AlertDescription>
                        Run aster-setup: no provider behavior has written its
                        capabilities.
                      </AlertDescription>
                    </Alert>
                  )
                  : null}
              </>
            )}
            <div className={TWO}>
              {changing && initial
                ? (
                  <Field label="Serve size" id="serve-size">
                    <Input
                      id="serve-size"
                      disabled
                      value={sizeWords(form.serve)}
                    />
                    <p className="text-sm text-muted-foreground">
                      Fixed once the cluster is made.
                    </p>
                  </Field>
                )
                : (
                  <div className="flex min-w-0 flex-col gap-4">
                    <SizePicker
                      id="serve-size"
                      label="Serve size"
                      choice={form.serve}
                      form={form}
                      options={options}
                      onChange={(serve) => set({ serve })}
                    />
                  </div>
                )}
              {simple
                ? (
                  <Choice
                    id="workers"
                    label="Workers"
                    value={only?.replicas.trim() ?? "0"}
                    options={countsWith(only ? replicasOf(only) : 0)}
                    onChange={(n) =>
                      set(
                        n === "0" ? withoutPool(form, 0) : {
                          topology: "distributed",
                          pools: [{
                            ...(only ?? withPool(form, options).pools[0]),
                            replicas: n,
                          }],
                        },
                      )}
                  />
                )
                : null}
              {simple && only
                ? (
                  <div className="flex min-w-0 flex-col gap-4">
                    <SizePicker
                      id="worker-size"
                      label="Worker size"
                      choice={only.size}
                      form={form}
                      options={options}
                      onChange={(size) => set({ pools: [{ ...only, size }] })}
                    />
                  </div>
                )
                : null}
              {changing && initial ? null : (
                <Choice
                  id="public"
                  label="Public address"
                  value={open ? "yes" : "no"}
                  options={[
                    { value: "no", label: "None" },
                    {
                      value: "yes",
                      label: "Open to people I name",
                      off: from && !from.publicAddress
                        ? `${from.name} offers none now`
                        : undefined,
                    },
                  ]}
                  onChange={(v) => setAccess({ ...access, on: v === "yes" })}
                />
              )}
            </div>
            {open
              ? (
                <>
                  <AccessFields
                    id="new-access"
                    form={access}
                    disabled={false}
                    onChange={setAccess}
                  />
                  <p className="text-sm text-muted-foreground">
                    They sign in with Swamp Club. The address opens once the
                    cluster is ready.
                  </p>
                  <KeyState check={key} />
                </>
              )
              : null}
            {changing && initial
              ? null
              : (
                <div className="grid gap-5 sm:grid-cols-2">
                  <Toggle
                    id="schedules"
                    label="Run schedules"
                    on={form.schedules}
                    onChange={(schedules) => set({ schedules })}
                  >
                    Workflows with a schedule start by themselves.
                  </Toggle>
                  <Toggle
                    id="activity"
                    label="Record activity"
                    on={form.activity}
                    onChange={(activity) => set({ activity })}
                  >
                    Keeps who did what for 30 days, for the dashboard's Activity
                    page.
                  </Toggle>
                </div>
              )}
            {simple
              ? (
                <Button
                  variant="link"
                  className="self-start px-0"
                  onClick={() => setEvery(true)}
                >
                  More worker pools and labels
                </Button>
              )
              : (
                <>
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="text-sm font-medium">Worker pools</h3>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => set(withPool(form, options))}
                    >
                      Add pool
                    </Button>
                  </div>
                  {pools.length === 0
                    ? (
                      <p className="text-sm text-muted-foreground">
                        No workers. The serve runs every job itself.
                      </p>
                    )
                    : null}
                  {pools.map((p, i) => (
                    <PoolFields
                      key={i}
                      pool={p}
                      index={i}
                      form={form}
                      options={options}
                      onChange={(next) =>
                        set({
                          pools: form.pools.map((x, j) => j === i ? next : x),
                        })}
                      onRemove={() => set(withoutPool(form, i))}
                    />
                  ))}
                </>
              )}
          </>
        )
        : null}

      {reviewing
        ? (
          <>
            {stage.kind === "planning"
              ? (
                <div
                  aria-live="polite"
                  className="rounded-lg border px-4 py-1"
                >
                  <StageList
                    live
                    skewMs={stage.run?.clockOffsetMs}
                    stages={checkStages(
                      "spec",
                      stage.run ? fromRunState("", stage.run, null).steps : [],
                    )}
                  />
                </div>
              )
              : null}
            {checked
              ? (
                <p
                  role="status"
                  className="rounded-lg border p-4 text-sm"
                  style={{
                    borderColor: "var(--swamp-success)",
                    background:
                      "color-mix(in srgb, var(--swamp-success) 10%, var(--swamp-surface))",
                  }}
                >
                  {changing
                    ? "The plan is ready. Below is what it does with each machine."
                    : "The plan is ready: every machine can be made."}
                </p>
              )
              : (stage.kind === "preview" && !preview) ||
                  (stage.kind === "scale" && !scalePlan && !stage.error)
              ? (
                <p role="status" className="text-sm text-muted-foreground">
                  Waiting for the plan.
                </p>
              )
              : null}
            {problem
              ? (
                <Alert variant="destructive" role="alert">
                  <AlertTitle>
                    {applyError ? "Not started" : "The check did not pass"}
                  </AlertTitle>
                  <AlertDescription>{problem}</AlertDescription>
                </Alert>
              )
              : null}
            {scaling && ready(scalePlan)
              ? (
                <div className="flex min-w-0 flex-col gap-3">
                  <ScaleReview model={scaling} back={back} />
                </div>
              )
              : (
                <>
                  <Lines
                    rows={[
                      ["Environment", form.environment.trim()],
                      ["Provider", form.provider],
                      ["Serve", sizeWords(form.serve)],
                      ...pools.map((p) =>
                        [
                          `Pool ${p.name.trim()}`,
                          `${p.replicas.trim()} × ${sizeWords(p.size)}`,
                        ] as const
                      ),
                      ["Schedules", form.schedules ? "Run" : "Off"],
                      ["Activity", form.activity ? "Recorded" : "Off"],
                      ...changing ? [] : [
                        [
                          "Public address",
                          open
                            ? `Yes, run by ${namesOf(access.admins).join(", ")}`
                            : "No",
                        ] as const,
                      ],
                    ]}
                  />
                  <p className="text-sm text-muted-foreground">
                    In all: {totals.machines}{" "}
                    {totals.machines === 1 ? "machine" : "machines"}
                    {totals.cpus === null || totals.memoryMb === null ||
                        totals.diskGb === null
                      ? ""
                      : `, ${totals.cpus} CPU, ${
                        gib(totals.memoryMb)
                      } memory, ${totals.diskGb} GB disk`}
                  </p>
                </>
              )}
            {actions.length > 0
              ? (
                <details open={changing || undefined}>
                  <summary className="w-fit cursor-pointer text-sm text-muted-foreground hover:text-foreground">
                    Every machine in the plan
                  </summary>
                  <Lines
                    rows={actions.map((m) => [
                      m.name,
                      <span key={m.name} className="flex items-center gap-2">
                        {m.size ? shortSize(m.size) : "size not in this plan"}
                        <Badge variant="outline">{m.action}</Badge>
                      </span>,
                    ])}
                  />
                </details>
              )
              : null}
          </>
        )
        : null}

      {app.local
        ? (
          <p className="text-sm text-muted-foreground">
            The local dashboard starts no runs: open this app on swamp serve.
          </p>
        )
        : null}

      {stage.kind === "scale" && ready(scalePlan) && reviewing
        ? null
        : (
          <StepFoot>
            {reviewing
              ? back
              : <Button variant="outline" onClick={close}>Cancel</Button>}
            {!reviewing
              ? (
                <Button disabled={missing || app.local} onClick={review}>
                  Review
                </Button>
              )
              : stage.kind === "refused" || (problem && !applyError)
              ? <Button onClick={plan}>Check again</Button>
              : (
                <Button disabled={busy || !checked} onClick={apply}>
                  <Doing
                    busy={busy}
                    says={stage.kind === "planning" ? "Checking" : "Starting"}
                  >
                    {changing ? "Apply" : "Create cluster"}
                  </Doing>
                </Button>
              )}
          </StepFoot>
        )}
    </>
  );
}
