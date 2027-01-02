import { type ReactNode, useState } from "react";
import { useSwamp } from "@swamp-club/app-sdk/react";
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
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@swamp-club/ui";
import type { ClusterModel } from "../clusters/clusters.ts";
import {
  appliedBy,
  applyInputs,
  canApply,
  type EnvironmentModel,
  type EnvironmentPlan,
  type EnvironmentRun,
  machineCounts,
  machineOutcome,
  newestPlan,
  planView,
  progress,
  retryInputs,
  runView,
  unsettled,
  whyNotRetry,
} from "../environments/environments.ts";
import { errorOf, type RunEnd } from "../runs/operation.ts";
import { useFollowedRun } from "../runs/useRun.ts";
import {
  clusterPath,
  environmentPath,
  environmentRunPath,
  runPath,
} from "../routes.ts";
import { Act, Doing, Link, Status, when } from "../ui.tsx";
import { RunCard } from "./Operations.tsx";
import { runWorkflow, startRun, WORKFLOWS } from "../wizard/wizard.ts";

type Ends = ReadonlyMap<string, RunEnd>;
type Models = Map<string, ClusterModel>;

export function EnvironmentList(
  { environments, models, ends, limited }: {
    environments: EnvironmentModel[];
    models: Models;
    ends: Ends;
    limited: boolean;
  },
) {
  if (environments.length === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>No environments yet</EmptyTitle>
          <EmptyDescription>
            An environment is every cluster whose desired spec names it. It
            shows here with its first cluster.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <Table>
      {limited
        ? (
          <TableCaption>
            Only the newest records were read: some environments or clusters may
            be missing.
          </TableCaption>
        )
        : null}
      <TableHeader>
        <TableRow>
          <TableHead>Environment</TableHead>
          <TableHead>Clusters</TableHead>
          <TableHead>Last apply</TableHead>
          <TableHead>Last plan</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {environments.map((e) => {
          const run = e.runs[0] &&
            runView(e.runs[0], models, ends.get(e.runs[0].runId));
          const plan = e.plans[0] &&
            planView(e.plans[0], models, ends.get(e.plans[0].runId));
          return (
            <TableRow key={e.name}>
              <TableCell>
                <Link to={environmentPath(e.name)}>{e.name}</Link>
              </TableCell>
              <TableCell className="tabular-nums">
                {e.clusters.length}
              </TableCell>
              <TableCell>
                {run
                  ? (
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <Status
                        status={run.status}
                        detail={progress(run.clusters, "verified")}
                      />
                      <Link to={environmentRunPath(e.name, run.runId)}>
                        {unsettled(run) ? "follow" : when(run.startedAt)}
                      </Link>
                    </span>
                  )
                  : "–"}
              </TableCell>
              <TableCell>
                {plan
                  ? (
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <Status
                        status={plan.status}
                        detail={progress(plan.clusters, "planned")}
                      />
                      <span className="text-muted-foreground tabular-nums">
                        {when(plan.startedAt)}
                      </span>
                    </span>
                  )
                  : "–"}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

/** Machines by what became of them, or what a plan does with each. */
function Machines(
  { items }: { items: { name: string; vmName: string; is: string | null }[] },
) {
  if (items.length === 0) return <>–</>;
  return (
    <details>
      <summary className="cursor-pointer">
        {[...new Set(items.map((m) => m.is))].map((is) => {
          const n = items.filter((m) => m.is === is).length;
          return is ? `${n} ${is}` : `${n} not known yet`;
        }).join(", ")}
      </summary>
      <ul className="mt-1 text-xs">
        {items.map((m) => (
          <li key={m.name}>
            {m.name} <span className="font-mono">{m.vmName}</span>
            {m.is ? `: ${m.is}` : ""}
          </li>
        ))}
      </ul>
    </details>
  );
}

const Count = ({ n, bad }: { n: number | undefined; bad?: boolean }) => (
  <TableCell
    className="tabular-nums"
    style={bad && n ? { color: "var(--swamp-danger)" } : undefined}
  >
    {n ?? "–"}
  </TableCell>
);

const RunLink = ({ runId }: { runId: string | null }) => (
  <TableCell className="font-mono text-xs">
    {runId ? <Link to={runPath(runId)}>{runId}</Link> : "none"}
  </TableCell>
);

/**
 * How each cluster of a run stands or ended: which verified, which did not
 * and why, its machines and its own run.
 */
function RunClusters(
  { run, environment }: { run: EnvironmentRun; environment: EnvironmentModel },
) {
  const joined = environment.clusters.filter((c) =>
    !run.clusters.some((x) => x.cluster === c.name)
  );
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Cluster</TableHead>
          <TableHead>Desired revision</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Reason</TableHead>
          <TableHead>Reused</TableHead>
          <TableHead>Created</TableHead>
          <TableHead>Pending</TableHead>
          <TableHead>Missing</TableHead>
          <TableHead>Machines</TableHead>
          <TableHead>Run</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {run.clusters.map((c) => {
          const now = environment.clusters.find((x) => x.name === c.cluster)
            ?.revision;
          const counts = machineCounts(c.machines);
          return (
            <TableRow key={c.cluster}>
              <TableCell>
                <Link to={clusterPath(c.cluster)}>{c.cluster}</Link>
              </TableCell>
              <TableCell className="tabular-nums">
                r{c.revision ?? "–"}
                {now === undefined
                  ? " (not present now)"
                  : now !== c.revision
                  ? ` (now r${now})`
                  : ""}
              </TableCell>
              <TableCell>
                <Status
                  status={c.status}
                  detail={c.status === "verified" ? null : c.phase}
                />
              </TableCell>
              <TableCell className="whitespace-normal">
                {c.reason || "–"}
              </TableCell>
              <Count n={counts?.reused} />
              <Count n={counts?.created} />
              <Count n={counts?.pending} />
              <Count n={counts?.missing} bad />
              <TableCell>
                <Machines
                  items={c.machines.map((m) => ({
                    ...m,
                    is: machineOutcome(c, m),
                  }))}
                />
              </TableCell>
              <RunLink runId={c.runId} />
            </TableRow>
          );
        })}
        {joined.map((c) => (
          <TableRow key={c.name}>
            <TableCell>
              <Link to={clusterPath(c.name)}>{c.name}</Link>
            </TableCell>
            <TableCell className="tabular-nums">r{c.revision}</TableCell>
            <TableCell className="text-muted-foreground" colSpan={7}>
              not in this run
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function Refused({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Alert variant="destructive" role="alert">
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

/** Starts an environment apply and hands over to its run. */
function useApply(environment: string) {
  const { client, navigate } = useSwamp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const apply = async (inputs: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    const started = await startRun(client, WORKFLOWS.environmentApply, inputs);
    setBusy(false);
    if ("runId" in started) {
      navigate(environmentRunPath(environment, started.runId));
    } else setError(started.error);
  };
  return { apply, busy, error };
}

/** Retry, once a run has ended with a cluster that is not verified. */
function Retry(
  { environment, run }: { environment: EnvironmentModel; run: EnvironmentRun },
) {
  const { app } = useSwamp();
  const { apply, busy, error } = useApply(environment.name);
  if (unsettled(run) && run.status === "running") return null;
  if (run.status === "verified") return null;
  // an older run's outcome is not how the environment stands
  if (environment.runs[0]?.runId !== run.runId) return null;
  const why = whyNotRetry(environment, run);
  return (
    <div className="flex flex-col gap-2">
      {why
        ? (
          <p className="text-sm">
            {why} (<Link to={environmentPath(environment.name)}>
              environment {environment.name}
            </Link>).
          </p>
        )
        : (
          <div className="flex flex-wrap items-center gap-3">
            <Act
              act={() => apply(retryInputs(run))}
              disabled={busy || app.local}
            >
              Apply again
            </Act>
            <span className="text-muted-foreground text-sm">
              Applies every cluster again at these revisions. A machine that is
              there and still fits is reused; a missing one is made. A cluster
              that is blocked or whose controller is busy stays so until what
              its reason names is cleared.
            </span>
          </div>
        )}
      {error ? <Refused title="Not applied">{error}</Refused> : null}
    </div>
  );
}

function PlanClusters({ plan }: { plan: EnvironmentPlan }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Cluster</TableHead>
          <TableHead>Revision</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Reason</TableHead>
          <TableHead>Machines</TableHead>
          <TableHead>Run</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {plan.clusters.map((c) => (
          <TableRow key={c.cluster}>
            <TableCell>
              <Link to={clusterPath(c.cluster)}>{c.cluster}</Link>
            </TableCell>
            <TableCell className="tabular-nums">
              r{c.revision ?? "–"}
            </TableCell>
            <TableCell>
              <Status status={c.status} />
            </TableCell>
            <TableCell className="whitespace-normal">
              {c.reason || "–"}
            </TableCell>
            <TableCell>
              <Machines
                items={c.machines.map((m) => ({ ...m, is: m.action }))}
              />
            </TableCell>
            <RunLink runId={c.runId} />
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/**
 * Plan every cluster (aster-environment-plan), read the preview, apply that
 * plan (aster-environment-apply with its fingerprint). The preview stays on
 * the plan being read: a newer one is offered, never swapped in.
 */
function Plan(
  { environment, models, ends }: {
    environment: EnvironmentModel;
    models: Models;
    ends: Ends;
  },
) {
  const { client, app } = useSwamp();
  const [planning, setPlanning] = useState(false);
  const [failed, setFailed] = useState<
    { error: string; runId: string | null } | null
  >(null);
  // newest choice first: a plan run that ended before it wrote its record
  // leaves the preview on the plan it had
  const [shown, setShown] = useState<string[]>([]);
  const { apply, busy, error } = useApply(environment.name);

  const newest = newestPlan(environment);
  const chosen = shown.find((id) =>
    environment.plans.some((p) => p.runId === id)
  );
  const plan = environment.plans.find((p) => p.runId === chosen) ?? newest;
  if (!chosen && newest) setShown([...shown, newest.runId]);
  // a plan going on, this page's or another's; it survives a reload
  const going = environment.plans.find((p) =>
    unsettled(p) && !ends.has(p.runId)
  );
  // the plan record says more than the run's error, once it is here
  const recorded = failed?.runId &&
    environment.plans.some((p) => p.runId === failed.runId);

  const run = async () => {
    setPlanning(true);
    setFailed(null);
    const { state, error } = await runWorkflow(
      client,
      WORKFLOWS.environmentPlan,
      { environment: environment.name },
    );
    const { runId } = state;
    if (runId) setShown((ids) => [runId, ...ids]);
    if (error) setFailed({ error, runId: state.runId ?? null });
    setPlanning(false);
  };

  const view = plan ? planView(plan, models, ends.get(plan.runId)) : null;
  const applied = plan ? appliedBy(environment, plan) : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Plan and apply</CardTitle>
        <CardDescription>
          Planning changes no machine. Apply acts on the plan shown: a cluster
          that changed since is refused alone, and the others go on.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="outline"
            onClick={run}
            disabled={planning || busy || app.local}
          >
            <Doing busy={planning} says="Planning">
              {plan ? "Plan again" : "Plan environment"}
            </Doing>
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
        {failed && !recorded
          ? <Refused title="Not planned">{failed.error}</Refused>
          : null}
        {going && going.runId !== view?.runId
          ? (
            <div className="flex flex-col gap-2 text-sm">
              <span className="inline-flex items-center gap-2">
                <Status status="planning" />
                <Link to={runPath(going.runId)}>follow</Link>
              </span>
              <PlanClusters plan={planView(going, models)} />
            </div>
          )
          : null}
        {newest && view && newest.runId !== view.runId && !unsettled(view)
          ? (
            <Alert>
              <AlertTitle>A newer plan was made</AlertTitle>
              <AlertDescription>
                This is still the plan of {when(view.startedAt)}.{" "}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setShown([newest.runId])}
                >
                  Show the newer plan
                </Button>
              </AlertDescription>
            </Alert>
          )
          : null}
        {view
          ? (
            <>
              <span className="inline-flex flex-wrap items-center gap-2 text-sm">
                <Status
                  status={view.status}
                  detail={progress(view.clusters, "planned")}
                />
                <Link to={runPath(view.runId)}>
                  plan of {when(view.startedAt)}
                </Link>
              </span>
              {view.status === "partial"
                ? (
                  <Alert>
                    <AlertTitle>Not every cluster was planned</AlertTitle>
                    <AlertDescription>
                      An apply of this plan refuses the ones that were not.
                    </AlertDescription>
                  </Alert>
                )
                : null}
              <PlanClusters plan={view} />
              {applied
                ? (
                  <p className="text-sm">
                    This plan was applied{" "}
                    <Link
                      to={environmentRunPath(
                        environment.name,
                        applied.runId,
                      )}
                    >
                      {when(applied.startedAt)}
                    </Link>
                    . Plan again to see what is left to do.
                  </p>
                )
                : null}
              <div>
                <Act
                  act={() => apply(applyInputs(view))}
                  disabled={!canApply(view) || busy || planning || app.local}
                >
                  Apply this plan
                </Act>
              </div>
            </>
          )
          : null}
        {error ? <Refused title="Not applied">{error}</Refused> : null}
      </CardContent>
    </Card>
  );
}

export function EnvironmentDetails(
  { environment, models, ends }: {
    environment: EnvironmentModel;
    models: Models;
    ends: Ends;
  },
) {
  const runs = environment.runs.map((r) =>
    runView(r, models, ends.get(r.runId))
  );
  const last = runs[0];
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-base font-bold">{environment.name}</h2>
        <Badge variant="secondary">
          {environment.clusters.length} clusters
        </Badge>
        {last
          ? (
            <>
              <Status
                status={last.status}
                detail={progress(last.clusters, "verified")}
              />
              <Link to={environmentRunPath(environment.name, last.runId)}>
                {last.status === "running"
                  ? "follow the running apply"
                  : "last apply"}
              </Link>
            </>
          )
          : null}
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Clusters</CardTitle>
          <CardDescription>
            {last
              ? `As the apply of ${when(last.startedAt)} left them. Each ` +
                `cluster has its own run.`
              : "No apply of this environment yet."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {last
            ? (
              <>
                <RunClusters run={last} environment={environment} />
                <Retry environment={environment} run={last} />
              </>
            )
            : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Cluster</TableHead>
                    <TableHead>Desired revision</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {environment.clusters.map((c) => (
                    <TableRow key={c.name}>
                      <TableCell>
                        <Link to={clusterPath(c.name)}>{c.name}</Link>
                      </TableCell>
                      <TableCell className="tabular-nums">
                        r{c.revision}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
        </CardContent>
      </Card>
      <Plan
        key={environment.name}
        environment={environment}
        models={models}
        ends={ends}
      />
      {runs.length > 1
        ? (
          <Card>
            <CardHeader>
              <CardTitle>Applies</CardTitle>
              <CardDescription>
                Every apply of this environment, newest first.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Run</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Started</TableHead>
                    <TableHead>Finished</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {runs.map((r) => (
                    <TableRow key={r.runId}>
                      <TableCell className="font-mono text-xs">
                        <Link to={environmentRunPath(r.environment, r.runId)}>
                          {r.runId}
                        </Link>
                      </TableCell>
                      <TableCell>
                        <Status
                          status={r.status}
                          detail={progress(r.clusters, "verified")}
                        />
                      </TableCell>
                      <TableCell className="text-muted-foreground tabular-nums">
                        {when(r.startedAt)}
                      </TableCell>
                      <TableCell className="text-muted-foreground tabular-nums">
                        {when(r.finishedAt)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        )
        : null}
    </div>
  );
}

/**
 * One environment apply: each cluster as it stands, then the run's own steps,
 * followed live. The address holds the run's ID, so a reload attaches again.
 */
export function EnvironmentRunView(
  { name, runId, environment, models }: {
    name: string;
    runId: string;
    environment: EnvironmentModel | undefined;
    models: Models;
  },
) {
  const followed = useFollowedRun(runId);
  const record = environment?.runs.find((r) => r.runId === runId);
  const run = record && runView(record, models, followed.end ?? undefined);
  // a run that never selected its clusters (a fingerprint no plan has)
  const refused = !record && followed.end && followed.view
    ? errorOf(followed.view)
    : null;
  return (
    <div className="flex flex-col gap-4">
      {environment && run
        ? (
          <Card>
            <CardHeader>
              <CardTitle className="flex flex-wrap items-center gap-3">
                Apply of {name}
                <Status
                  status={run.status}
                  detail={progress(run.clusters, "verified")}
                />
              </CardTitle>
              <CardDescription>
                {run.fingerprint
                  ? "Held to a reviewed plan."
                  : "Of the revisions that were authoritative as it started."}
                {" "}
                One cluster's failure stops no other. Machine outcomes are
                written when the run ends, and say whether a machine is there,
                not that its cluster accepted it: the reason says that.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <RunClusters run={run} environment={environment} />
              <Retry environment={environment} run={run} />
            </CardContent>
          </Card>
        )
        : refused
        ? <Refused title="Nothing was applied">{refused}</Refused>
        : null}
      <RunCard runId={runId} followed={followed}>
        {` of environment `}
        <Link to={environmentPath(name)}>{name}</Link>
      </RunCard>
    </div>
  );
}
