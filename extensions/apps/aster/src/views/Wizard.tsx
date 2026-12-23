import { useState } from "react";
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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
} from "@swamp-club/ui";
import type { ClusterModel } from "../clusters/clusters.ts";
import { ready, reviewOf } from "../lifecycle/lifecycle.ts";
import { ScaleReview } from "./Lifecycle.tsx";
import { runPath } from "../routes.ts";
import { Status } from "../ui.tsx";
import {
  applyInputs,
  blankForm,
  blankPool,
  classesFor,
  formOf,
  hasCluster,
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

function Field(
  { label, id, children }: {
    label: string;
    id: string;
    children: React.ReactNode;
  },
) {
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

function SizeFields(
  { id, size, classes, onChange }: {
    id: string;
    size: SizeChoice;
    classes: Options["sizeClasses"];
    onChange: (s: SizeChoice) => void;
  },
) {
  return (
    <div className="flex flex-wrap items-end gap-2">
      <Field label="Size" id={`${id}-mode`}>
        <NativeSelect
          id={`${id}-mode`}
          value={size.mode}
          onChange={(e) =>
            onChange(
              e.target.value === "class"
                ? { mode: "class", sizeClass: classes[0]?.name ?? "" }
                : { mode: "explicit", cpus: "", memoryMb: "", diskGb: "" },
            )}
        >
          <NativeSelectOption value="class">size class</NativeSelectOption>
          <NativeSelectOption value="explicit">
            CPU, memory, disk
          </NativeSelectOption>
        </NativeSelect>
      </Field>
      {size.mode === "class"
        ? (
          <Field label="Size class" id={`${id}-class`}>
            <NativeSelect
              id={`${id}-class`}
              value={size.sizeClass}
              onChange={(e) =>
                onChange({ mode: "class", sizeClass: e.target.value })}
            >
              <NativeSelectOption value="">choose</NativeSelectOption>
              {classes.map((c) => (
                <NativeSelectOption key={c.name} value={c.name}>
                  {c.name} ({c.cpus} CPU, {c.memoryMb} MB, {c.diskGb} GB)
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
        )
        : (["cpus", "memoryMb", "diskGb"] as const).map((k) => (
          <Field
            key={k}
            label={{
              cpus: "CPUs",
              memoryMb: "Memory (MB)",
              diskGb: "Disk (GB)",
            }[k]}
            id={`${id}-${k}`}
          >
            <Input
              id={`${id}-${k}`}
              inputMode="numeric"
              className="w-28"
              value={size[k]}
              onChange={(e) => onChange({ ...size, [k]: e.target.value })}
            />
          </Field>
        ))}
    </div>
  );
}

function Pool(
  { pool, index, classes, onChange, onRemove }: {
    pool: PoolForm;
    index: number;
    classes: Options["sizeClasses"];
    onChange: (p: PoolForm) => void;
    onRemove: (() => void) | null;
  },
) {
  const id = `pool-${index}`;
  return (
    <div className="flex flex-col gap-2 rounded-md border p-3">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Pool name" id={`${id}-name`}>
          <Input
            id={`${id}-name`}
            value={pool.name}
            onChange={(e) => onChange({ ...pool, name: e.target.value })}
          />
        </Field>
        <Field label="Replicas" id={`${id}-replicas`}>
          <Input
            id={`${id}-replicas`}
            inputMode="numeric"
            className="w-20"
            value={pool.replicas}
            onChange={(e) => onChange({ ...pool, replicas: e.target.value })}
          />
        </Field>
        {onRemove
          ? <Button variant="ghost" onClick={onRemove}>Remove pool</Button>
          : null}
      </div>
      <SizeFields
        id={id}
        size={pool.size}
        classes={classes}
        onChange={(size) => onChange({ ...pool, size })}
      />
      <Field
        label="Labels (key=value, comma or line separated)"
        id={`${id}-labels`}
      >
        <Textarea
          id={`${id}-labels`}
          rows={2}
          value={pool.labels}
          onChange={(e) => onChange({ ...pool, labels: e.target.value })}
        />
      </Field>
    </div>
  );
}

type Stage =
  | { kind: "form" }
  | { kind: "planning"; run: RunState | null }
  | { kind: "refused"; error: string; runId?: string }
  | { kind: "preview"; cluster: string; runId: string }
  /** An applied cluster's: `error` stands when there is no plan record. */
  | { kind: "scale"; cluster: string; runId: string; error: string | null }
  | { kind: "applying" };

/**
 * New cluster, or a new desired spec for one: the form, then Create and plan
 * (aster-cluster-create, or propose and aster-cluster-plan), the plan's
 * preview, and Apply, which hands over to the operations view. An applied
 * cluster gets a scale's plan and a Scale button instead.
 */
export function Wizard(
  { models, options, initial }: {
    models: Map<string, ClusterModel>;
    options: Options;
    initial?: string;
  },
) {
  const { client, app, navigate } = useSwamp();
  const [form, setForm] = useState<WizardForm>(() =>
    formOf(initial ? models.get(initial) : undefined) ??
      { ...blankForm(), cluster: initial ?? "" }
  );
  const [stage, setStage] = useState<Stage>({ kind: "form" });
  const [applyError, setApplyError] = useState<string | null>(null);
  const classes = classesFor(options, form.provider);
  const exists = hasCluster(models, form.cluster.trim());
  const busy = stage.kind === "planning" || stage.kind === "applying";
  const set = (over: Partial<WizardForm>) =>
    setForm((f) => ({ ...f, ...over }));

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
      applyInputs(preview),
    );
    if ("runId" in started) navigate(runPath(started.runId));
    else {
      setApplyError(started.error);
      setStage(back);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>
            {exists
              ? `New desired spec for ${form.cluster.trim()}`
              : "New cluster"}
          </CardTitle>
          <CardDescription>
            {exists
              ? "Propose records a new revision; the plan shows what it would change."
              : "The Hub's cluster template creates the cluster; the plan shows what it would make."}
            {" "}
            aster-revisions checks every field and says what it refuses.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Cluster name" id="cluster">
              <Input
                id="cluster"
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
            <Field label="Topology" id="topology">
              <NativeSelect
                id="topology"
                value={form.topology}
                disabled={busy}
                onChange={(e) =>
                  set({ topology: e.target.value as WizardForm["topology"] })}
              >
                <NativeSelectOption value="standalone">
                  standalone
                </NativeSelectOption>
                <NativeSelectOption value="distributed">
                  distributed
                </NativeSelectOption>
              </NativeSelect>
            </Field>
            <Field label="Provider" id="provider">
              <NativeSelect
                id="provider"
                value={form.provider}
                disabled={busy}
                onChange={(e) => set({ provider: e.target.value })}
              >
                <NativeSelectOption value="">choose</NativeSelectOption>
                {options.providers.map((p) => (
                  <NativeSelectOption key={p.name} value={p.name}>
                    {p.name}
                    {p.limits
                      ? ` (up to ${p.limits.cpus} CPU, ${p.limits.memoryMb} MB, ${p.limits.diskGb} GB)`
                      : ""}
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
          <div className="flex flex-col gap-1">
            <span className="text-sm font-medium">Serve</span>
            <SizeFields
              id="serve"
              size={form.serve}
              classes={classes}
              onChange={(serve) => set({ serve })}
            />
          </div>
          {form.topology === "distributed"
            ? (
              <div className="flex flex-col gap-2">
                <span className="text-sm font-medium">Worker pools</span>
                {form.pools.map((p, i) => (
                  <Pool
                    key={i}
                    pool={p}
                    index={i}
                    classes={classes}
                    onChange={(pool) =>
                      set({
                        pools: form.pools.map((x, j) => j === i ? pool : x),
                      })}
                    onRemove={form.pools.length > 1
                      ? () =>
                        set({ pools: form.pools.filter((_, j) => j !== i) })
                      : null}
                  />
                ))}
                <div>
                  <Button
                    variant="outline"
                    onClick={() =>
                      set({
                        pools: [...form.pools, blankPool(form.pools.length)],
                      })}
                  >
                    Add pool
                  </Button>
                </div>
              </div>
            )
            : null}
          <div className="flex items-center gap-3">
            <Button onClick={plan} disabled={busy || app.local}>
              {exists ? "Propose and plan" : "Create and plan"}
            </Button>
            {app.local
              ? (
                <span className="text-muted-foreground text-sm">
                  The local dashboard starts no runs: open this app on swamp
                  serve.
                </span>
              )
              : null}
          </div>
        </CardContent>
      </Card>

      {stage.kind === "planning"
        ? (
          <Card>
            <CardHeader>
              <CardTitle>Planning</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-1 text-sm">
              {Object.values(stage.run?.steps ?? {}).map((s) => (
                <Status key={s.key} status={s.status} detail={s.stepId} />
              ))}
            </CardContent>
          </Card>
        )
        : null}

      {stage.kind === "refused"
        ? (
          <Alert variant="destructive" role="alert">
            <AlertTitle>Not planned</AlertTitle>
            <AlertDescription>{stage.error}</AlertDescription>
          </Alert>
        )
        : null}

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

      {stage.kind === "preview" || stage.kind === "applying"
        ? (
          <Card>
            <CardHeader>
              <CardTitle>Plan preview</CardTitle>
              <CardDescription>
                {preview
                  ? `Revision ${preview.revision}: what an apply would do.`
                  : "Waiting for the plan record."}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {preview && preview.status !== "planned"
                ? (
                  <Alert variant="destructive" role="alert">
                    <AlertTitle>Plan {preview.status}</AlertTitle>
                    <AlertDescription>{preview.reason}</AlertDescription>
                  </Alert>
                )
                : null}
              {preview?.serve
                ? (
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
                        <TableCell>
                          {preview.serve.cpus} CPU, {preview.serve.memoryMb} MB,
                          {" "}
                          {preview.serve.diskGb} GB
                        </TableCell>
                      </TableRow>
                      {preview.workers.map((w) => (
                        <TableRow key={w.name}>
                          <TableCell>{w.name}</TableCell>
                          <TableCell>
                            <Badge variant="outline">{w.action}</Badge>
                          </TableCell>
                          <TableCell>
                            {w.size
                              ? `${w.size.cpus} CPU, ${w.size.memoryMb} MB, ${w.size.diskGb} GB (pool ${w.pool})`
                              : `pool ${w.pool}, size not in this plan`}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )
                : null}
              {applyError
                ? (
                  <Alert variant="destructive" role="alert">
                    <AlertTitle>Not applied</AlertTitle>
                    <AlertDescription>{applyError}</AlertDescription>
                  </Alert>
                )
                : null}
              <div>
                <Button
                  onClick={apply}
                  disabled={!preview || preview.status !== "planned" ||
                    stage.kind === "applying"}
                >
                  Apply
                </Button>
              </div>
            </CardContent>
          </Card>
        )
        : null}
    </div>
  );
}
