import { type ReactNode, useMemo, useState } from "react";
import { useSwamp } from "@swamp-club/app-sdk/react";
import type { RunState } from "@swamp-club/app-sdk";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  NativeSelect,
  NativeSelectOption,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
} from "@swamp-club/ui";
import {
  type AccessForm,
  accessProblem,
  noAccess,
} from "../clusters/address.ts";
import {
  type ClusterModel,
  formatSize,
  type Size,
} from "../clusters/clusters.ts";
import type { MemberRead } from "../clusters/members.ts";
import { ready, reviewOf } from "../lifecycle/lifecycle.ts";
import { ScaleReview } from "./Lifecycle.tsx";
import { runPath } from "../routes.ts";
import { type Ends, shortSize, topologyOf } from "../topology/topology.ts";
import {
  draftNode,
  nameTaken,
  overLimit,
  replicasOf,
  resolvedSize,
  startForm,
  stepWords,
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
import { AccessFields } from "./Address.tsx";
import { TopologyMap } from "./Topology.tsx";

function Field(
  { label, id, hint, className = "", children }: {
    label: string;
    id: string;
    hint?: string;
    className?: string;
    children: ReactNode;
  },
) {
  return (
    <div className={`flex min-w-0 flex-col gap-1.5 ${className}`}>
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint
        ? (
          <p
            id={`${id}-hint`}
            className="text-sm"
            style={{ color: "var(--swamp-warning)" }}
          >
            {hint}
          </p>
        )
        : null}
    </div>
  );
}

/** How tall a size is drawn, among the sizes there are. */
const tall = (size: Size, classes: Options["sizeClasses"]) => {
  const most = Math.max(...classes.map((c) => c.cpus), size.cpus);
  return 12 + Math.round(24 * size.cpus / most);
};

/** The size classes as cards, and one for a size of one's own. */
function SizePicker(
  { id, choice, form, options, disabled, onChange }: {
    id: string;
    choice: SizeChoice;
    form: WizardForm;
    options: Options;
    disabled: boolean;
    onChange: (s: SizeChoice) => void;
  },
) {
  const classes = classesFor(options, form.provider);
  const now = resolvedSize(choice, form, options);
  const card = (
    key: string,
    on: boolean,
    size: Size | null,
    title: string,
    about: ReactNode,
    pick: () => void,
  ) => {
    const over = overLimit(size, form, options);
    const tone = `var(--swamp-${over ? "danger" : "info"})`;
    return (
      <button
        key={key}
        type="button"
        aria-pressed={on}
        disabled={disabled}
        onClick={pick}
        className="flex min-w-0 cursor-pointer flex-col gap-1 rounded-lg border p-3 text-left text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60"
        style={on
          ? {
            borderColor: tone,
            background: `color-mix(in srgb, ${tone} 12%, var(--swamp-surface))`,
          }
          : undefined}
      >
        <span aria-hidden className="flex h-9 items-end">
          <span
            className="w-7 rounded border-2"
            style={{
              height: size ? tall(size, classes) : 20,
              borderColor: tone,
              borderStyle: size ? "solid" : "dashed",
              background: size
                ? `color-mix(in srgb, ${tone} 35%, transparent)`
                : undefined,
            }}
          />
        </span>
        <span className="truncate text-sm font-medium">{title}</span>
        <span className="text-muted-foreground">{about}</span>
        {over
          ? <span style={{ color: tone }}>Over the provider's limit</span>
          : null}
      </button>
    );
  };
  return (
    <div className="flex flex-col gap-3">
      <div
        role="group"
        aria-label="Size"
        className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-2"
      >
        {classes.map((c) =>
          card(
            c.name,
            choice.mode === "class" && choice.sizeClass === c.name,
            c,
            c.name,
            <>
              {shortSize(c)}
              <br />
              {c.diskGb} GB disk
            </>,
            () => onChange({ mode: "class", sizeClass: c.name }),
          )
        )}
        {card(
          "",
          choice.mode === "explicit",
          choice.mode === "explicit" ? now : null,
          "Custom",
          "Your own CPU, memory and disk",
          () => {
            if (choice.mode === "explicit") return;
            onChange({
              mode: "explicit",
              cpus: now ? `${now.cpus}` : "",
              memoryMb: now ? `${now.memoryMb}` : "",
              diskGb: now ? `${now.diskGb}` : "",
            });
          },
        )}
      </div>
      {choice.mode === "explicit"
        ? (
          <div className="grid grid-cols-3 gap-2">
            {([["cpus", "CPUs"], ["memoryMb", "Memory (MB)"], [
              "diskGb",
              "Disk (GB)",
            ]] as const).map(([k, label]) => (
              <Field key={k} label={label} id={`${id}-${k}`}>
                <Input
                  id={`${id}-${k}`}
                  inputMode="numeric"
                  disabled={disabled}
                  value={choice[k]}
                  onChange={(e) =>
                    onChange({ ...choice, [k]: e.target.value })}
                />
              </Field>
            ))}
          </div>
        )
        : null}
      {overLimit(now, form, options)
        ? (
          <p className="text-sm" style={{ color: "var(--swamp-danger)" }}>
            {form.provider} says: {overLimit(now, form, options)}.
          </p>
        )
        : null}
    </div>
  );
}

/** A pool's fields, beside the map. */
function PoolPanel(
  { pool, index, form, options, disabled, onChange, onRemove }: {
    pool: PoolForm;
    index: number;
    form: WizardForm;
    options: Options;
    disabled: boolean;
    onChange: (p: PoolForm) => void;
    onRemove: () => void;
  },
) {
  const id = `pool-${index}`;
  const n = replicasOf(pool);
  const step = (by: number) =>
    onChange({ ...pool, replicas: `${Math.max(0, n + by)}` });
  return (
    <>
      <Field label="Pool name" id={`${id}-name`}>
        <Input
          id={`${id}-name`}
          disabled={disabled}
          value={pool.name}
          onChange={(e) => onChange({ ...pool, name: e.target.value })}
        />
      </Field>
      <Field label="Workers" id={`${id}-replicas`}>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="icon"
            aria-label="One worker fewer"
            disabled={disabled || n <= 1}
            onClick={() => step(-1)}
          >
            −
          </Button>
          <Input
            id={`${id}-replicas`}
            inputMode="numeric"
            className="w-16 text-center tabular-nums"
            disabled={disabled}
            value={pool.replicas}
            onChange={(e) => onChange({ ...pool, replicas: e.target.value })}
          />
          <Button
            variant="outline"
            size="icon"
            aria-label="One worker more"
            disabled={disabled}
            onClick={() => step(1)}
          >
            +
          </Button>
        </div>
      </Field>
      <div className="flex flex-col gap-1.5">
        <span className="text-sm font-medium">Size of each</span>
        <SizePicker
          id={id}
          choice={pool.size}
          form={form}
          options={options}
          disabled={disabled}
          onChange={(size) => onChange({ ...pool, size })}
        />
      </div>
      <Field label="Labels" id={`${id}-labels`}>
        <Textarea
          id={`${id}-labels`}
          rows={2}
          placeholder="type=build, zone=a"
          disabled={disabled}
          value={pool.labels}
          onChange={(e) => onChange({ ...pool, labels: e.target.value })}
        />
      </Field>
      <Button variant="outline" disabled={disabled} onClick={onRemove}>
        Remove pool
      </Button>
    </>
  );
}

function Total({ value, label }: { value: string; label: string }) {
  return (
    <span className="whitespace-nowrap">
      <span className="text-lg font-semibold tabular-nums">{value}</span>{" "}
      <span className="text-sm text-muted-foreground">{label}</span>
    </span>
  );
}

const gib = (mb: number | null) =>
  mb === null
    ? "–"
    : mb % 1024 === 0
    ? `${mb / 1024} GiB`
    : `${(mb / 1024).toFixed(1)} GiB`;

type Stage =
  | { kind: "form" }
  | { kind: "planning"; run: RunState | null }
  | { kind: "refused"; error: string; runId?: string }
  | { kind: "preview"; cluster: string; runId: string }
  /** An applied cluster's: `error` stands when there is no plan record. */
  | { kind: "scale"; cluster: string; runId: string; error: string | null }
  | { kind: "applying" };

/**
 * New cluster, or a new desired spec for one, on the map: a machine or a pool
 * is selected there and changed beside it. Check plan runs
 * aster-cluster-create (or propose and aster-cluster-plan), and Create hands
 * over to the run's page, which goes on with the same map. An applied cluster
 * gets a scale's plan and a Scale button instead. A change after a check asks
 * for another one.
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
  const { client, app, navigate } = useSwamp();
  const [form, setForm] = useState<WizardForm>(() =>
    formOf(initial ? models.get(initial) : undefined) ??
      startForm(options, initial)
  );
  const [stage, setStage] = useState<Stage>({ kind: "form" });
  const [applyError, setApplyError] = useState<string | null>(null);
  /** Its address on the internet. No part of the plan: a check stays good. */
  const [access, setAccess] = useState<AccessForm>(noAccess);
  /** What the panel changes: the serve, or a pool by its place. */
  const [part, setPart] = useState<number | null>(null);
  const taken = nameTaken(models, form.cluster);
  const changing = taken === "exists";
  const from = options.providers.find((p) => p.name === form.provider);
  // One that is there gets its address on its own page.
  const open = access.on && !changing && from?.publicAddress === true;
  const accessWrong = open ? accessProblem(access) : "";
  const busy = stage.kind === "planning" || stage.kind === "applying";
  const change = (next: WizardForm) => {
    setForm(next);
    setApplyError(null);
    // What was checked is not what is there now.
    setStage({ kind: "form" });
  };
  const set = (over: Partial<WizardForm>) => change({ ...form, ...over });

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
    if (result.kind === "scale" && runId) {
      setStage({ kind: "scale", cluster: form.cluster.trim(), runId, error });
      return;
    }
    if (error) setStage({ kind: "refused", error, runId });
    else if (runId) {
      setStage({ kind: "preview", cluster: form.cluster.trim(), runId });
    } else {setStage({
        kind: "refused",
        error: "the plan run reported no run ID",
      });}
  };

  // kept while applying, so the table stays as the operator reviewed it
  const [reviewed, setReviewed] = useState<Preview | null>(null);
  const preview = stage.kind === "preview"
    ? previewOf(models.get(stage.cluster), stage.runId)
    : stage.kind === "applying"
    ? reviewed
    : null;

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
    if ("runId" in started) navigate(runPath(started.runId));
    else {
      setApplyError(started.error);
      setStage(back);
    }
  };

  const checked = !!preview && preview.status === "planned";
  const map = useMemo(() => {
    const all = topologyOf(models, read, ends);
    const now = changing
      ? all.clusters.find((c) => c.name === form.cluster.trim()) ?? null
      : null;
    return {
      ...all,
      clusters: [draftNode(
        form,
        options,
        stage.kind === "planning" ? "checking" : checked ? "checked" : "draft",
        now,
        open,
      )],
    };
  }, [models, read, ends, form, options, stage.kind, checked, changing, open]);
  const node = map.clusters[0];
  const totals = totalsOf(node);
  const pools = form.topology === "distributed" ? form.pools : [];
  const pool = part === null ? undefined : pools[part];
  const over = [node.serve, ...node.pools.flatMap((p) => p.machines)]
    .some((m) => m.state === "over");
  const steps = stage.kind === "planning"
    ? Object.values(stage.run?.steps ?? {})
    : [];
  const doing = steps.find((s) => s.status === "running") ??
    steps[steps.length - 1];
  const addPool = () => {
    change(withPool(form, options));
    setPart(pools.length);
  };
  const says: [string, string] = stage.kind === "planning"
    ? [
      `Checking the plan${form.provider ? ` with ${form.provider}` : ""}`,
      `${stepWords(doing?.stepId)}. No machine is made.`,
    ]
    : stage.kind === "applying"
    ? ["Starting", "The next page follows it live."]
    : checked && accessWrong
    ? ["Who gets in at the public address?", accessWrong]
    : checked
    ? [
      "Plan ready",
      changing
        ? "Below is what it does with each machine. A change needs a new check."
        : `Makes ${totals.machines} ${
          totals.machines === 1 ? "machine" : "machines"
        }. A change needs a new check.`,
    ]
    : stage.kind === "preview" && !preview
    ? ["Checked", "Waiting for the plan record."]
    : over
    ? [
      "A machine is over the provider's limit",
      "Choose a smaller size for what is red, or raise the provider's limit.",
    ]
    : [
      "Not checked yet",
      "A check takes some seconds and makes no machine.",
    ];

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h2 className="text-xl font-semibold break-words">
          {changing ? `Change ${form.cluster.trim()}` : "New cluster"}
        </h2>
        <p className="text-sm text-muted-foreground">
          <span className="hidden md:inline">
            Select the serve or a pool on the map to change it.
          </span>
          <span className="md:hidden">Select a part to change it.</span>
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field
          label="Cluster name"
          id="cluster"
          hint={taken === "destroyed"
            ? "A destroyed cluster had this name, and its records keep it. Choose another."
            : changing && !initial
            ? "This cluster exists: the check is of a change to it."
            : undefined}
        >
          <Input
            id="cluster"
            autoFocus={!initial}
            value={form.cluster}
            disabled={busy}
            onChange={(e) => set({ cluster: e.target.value })}
          />
        </Field>
        <Field label="Environment" id="environment">
          <Input
            id="environment"
            value={form.environment}
            disabled={busy}
            onChange={(e) => set({ environment: e.target.value })}
          />
        </Field>
        <Field label="Provider" id="provider">
          <NativeSelect
            id="provider"
            className="w-full"
            value={form.provider}
            disabled={busy}
            onChange={(e) => set({ provider: e.target.value })}
          >
            <NativeSelectOption value="">choose</NativeSelectOption>
            {options.providers.map((p) => (
              <NativeSelectOption key={p.name} value={p.name}>
                {p.name}
                {p.limits ? ` (up to ${formatSize(p.limits)})` : ""}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      </div>
      {options.providers.length === 0
        ? (
          <Alert>
            <AlertTitle>No provider catalog</AlertTitle>
            <AlertDescription>
              Run aster-setup: no provider behavior has written its
              capabilities.
            </AlertDescription>
          </Alert>
        )
        : null}

      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-4">
          <div className="hidden md:block">
            <TopologyMap
              model={map}
              selected={pool ? null : node.name}
              onSelect={() => setPart(null)}
              pool={pool ? part : null}
              onPool={(i) => {
                if (i < pools.length) setPart(i);
              }}
            />
          </div>
          <div className="flex flex-wrap gap-2 md:hidden">
            <Button
              variant={pool ? "outline" : "secondary"}
              aria-pressed={!pool}
              onClick={() => setPart(null)}
            >
              Serve
            </Button>
            {pools.map((p, i) => (
              <Button
                key={i}
                variant={pool && i === part ? "secondary" : "outline"}
                aria-pressed={!!pool && i === part}
                onClick={() => setPart(i)}
              >
                {p.name || "pool"}, {replicasOf(p)}
              </Button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="outline" disabled={busy} onClick={addPool}>
              Add pool
            </Button>
            {pools.length === 0
              ? (
                <span className="text-sm text-muted-foreground">
                  The serve runs its own work until there is a pool of workers.
                </span>
              )
              : null}
          </div>
          {changing ? null : (
            <section
              aria-label="Public address"
              className="flex flex-col gap-4 rounded-xl border bg-card p-5"
            >
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <Label htmlFor="public" className="font-semibold">
                    Public address
                  </Label>
                  <p
                    id="public-about"
                    className="text-sm text-muted-foreground"
                  >
                    {from && !from.publicAddress
                      ? `${from.name} offers none now. Its README says what that takes.`
                      : "The cluster's dashboard on the internet, for people you name. They sign in with Swamp Club."}
                  </p>
                </div>
                <Switch
                  id="public"
                  aria-describedby="public-about"
                  checked={open}
                  disabled={busy || !from?.publicAddress}
                  onCheckedChange={(on: boolean) =>
                    setAccess({ ...access, on })}
                />
              </div>
              {open
                ? (
                  <>
                    <AccessFields
                      id="new-access"
                      form={access}
                      disabled={busy}
                      onChange={setAccess}
                    />
                    <p className="text-sm text-muted-foreground">
                      Once the cluster is ready, its page asks you to approve
                      the sign-in at Swamp Club. You have about ten minutes.
                    </p>
                  </>
                )
                : null}
            </section>
          )}
          <section
            aria-label="Plan"
            className="flex flex-col gap-4 rounded-xl border bg-card p-5"
          >
            <div className="flex flex-wrap items-baseline gap-x-7 gap-y-1">
              <Total
                value={`${totals.machines}`}
                label={totals.machines === 1 ? "machine" : "machines"}
              />
              <Total value={`${totals.cpus ?? "–"}`} label="CPU" />
              <Total value={gib(totals.memoryMb)} label="memory" />
              <Total
                value={totals.diskGb === null ? "–" : `${totals.diskGb} GB`}
                label="disk"
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-4 border-t pt-4">
              <p aria-live="polite" className="min-w-0 flex-1 basis-64 text-sm">
                <span className="block font-medium">{says[0]}</span>
                <span className="text-muted-foreground">{says[1]}</span>
              </p>
              {checked
                ? (
                  <Button
                    onClick={apply}
                    disabled={busy || accessWrong !== ""}
                  >
                    {changing ? "Apply" : "Create cluster"}
                  </Button>
                )
                : (
                  <Button
                    onClick={plan}
                    disabled={busy || app.local || !form.cluster.trim()}
                  >
                    {busy ? "Checking" : "Check plan"}
                  </Button>
                )}
            </div>
            {app.local
              ? (
                <p className="text-sm text-muted-foreground">
                  The local dashboard starts no runs: open this app on swamp
                  serve.
                </p>
              )
              : null}
            {stage.kind === "refused" || (preview && !checked) || applyError
              ? (
                <Alert variant="destructive" role="alert">
                  <AlertTitle>
                    {applyError
                      ? "Not applied"
                      : preview
                      ? `Plan ${preview.status}`
                      : "Not planned"}
                  </AlertTitle>
                  <AlertDescription>
                    {applyError ??
                      (stage.kind === "refused"
                        ? stage.error
                        : preview?.reason)}
                  </AlertDescription>
                </Alert>
              )
              : null}
            {preview?.serve
              ? (
                <details open={changing}>
                  <summary className="cursor-pointer text-sm text-muted-foreground">
                    Every machine in the plan
                  </summary>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Machine</TableHead>
                        <TableHead>Action</TableHead>
                        <TableHead>Size</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      <TableRow>
                        <TableCell>serve</TableCell>
                        <TableCell>
                          <Badge variant="outline">
                            {preview.serve.action}
                          </Badge>
                        </TableCell>
                        <TableCell>{formatSize(preview.serve)}</TableCell>
                      </TableRow>
                      {preview.workers.map((w) => (
                        <TableRow key={w.name}>
                          <TableCell>{w.name}</TableCell>
                          <TableCell>
                            <Badge variant="outline">{w.action}</Badge>
                          </TableCell>
                          <TableCell>
                            {w.size
                              ? `${formatSize(w.size)} (pool ${w.pool})`
                              : `pool ${w.pool}, size not in this plan`}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </details>
              )
              : null}
          </section>
        </div>
        <aside
          aria-label={pool ? `Pool ${pool.name}` : "Serve"}
          className="flex flex-col gap-4 rounded-xl border bg-card p-5"
        >
          <div>
            <h3 className="text-lg font-semibold break-words">
              {pool ? pool.name.trim() || "Pool" : "Serve"}
            </h3>
            <p className="text-sm text-muted-foreground">
              {pool ? "Worker pool" : "Runs the cluster and joins the Hub"}
            </p>
          </div>
          {pool && part !== null
            ? (
              <PoolPanel
                pool={pool}
                index={part}
                form={form}
                options={options}
                disabled={busy}
                onChange={(next) =>
                  set({
                    pools: form.pools.map((x, j) => j === part ? next : x),
                  })}
                onRemove={() => {
                  change(withoutPool(form, part));
                  setPart(null);
                }}
              />
            )
            : (
              <SizePicker
                id="serve"
                choice={form.serve}
                form={form}
                options={options}
                disabled={busy}
                onChange={(serve) => set({ serve })}
              />
            )}
        </aside>
      </div>

      {scaling
        ? (
          <Card>
            <CardHeader>
              <CardTitle>Scale preview</CardTitle>
              <CardDescription>
                {scalePlan
                  ? "What a scale would do with every worker."
                  : "Waiting for the plan record."}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {!scalePlan && stage.kind === "scale" && stage.error
                ? (
                  <Alert variant="destructive" role="alert">
                    <AlertTitle>Not planned</AlertTitle>
                    <AlertDescription>{stage.error}</AlertDescription>
                  </Alert>
                )
                : null}
              {ready(scalePlan)
                ? <ScaleReview model={scaling} />
                : scalePlan
                ? (
                  <Alert variant="destructive" role="alert">
                    <AlertTitle>Plan {scalePlan.status}</AlertTitle>
                    <AlertDescription>{scalePlan.reason}</AlertDescription>
                  </Alert>
                )
                : null}
            </CardContent>
          </Card>
        )
        : null}
    </div>
  );
}
