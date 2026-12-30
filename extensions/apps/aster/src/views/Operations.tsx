import { addressOf, isAddressRun } from "../clusters/address.ts";
import { Approval } from "./Address.tsx";
import type { ReactNode } from "react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@swamp-club/ui";
import type { ClusterModel, RunEntry } from "../clusters/clusters.ts";
import type { MemberRead } from "../clusters/members.ts";
import { APPLY_WORKFLOW, DESTROY_WORKFLOW } from "../runs/progress.ts";
import { operationWord } from "../lifecycle/lifecycle.ts";
import { ApplyProgress, DestroyProgress, RunFoot } from "./Progress.tsx";
import { StepHead } from "./Steps.tsx";
import type { OperationRow } from "../environments/environments.ts";
import type { OperationView } from "../runs/operation.ts";
import { type FollowedRun, useFollowedRun } from "../runs/useRun.ts";
import {
  clusterPath,
  environmentPath,
  environmentRunPath,
  runPath,
} from "../routes.ts";
import { Link, Status, when } from "../ui.tsx";

/** Every run Aster recorded, of a cluster or an environment, newest first. */
export function OperationsList(
  { runs }: { runs: OperationRow[] },
) {
  if (runs.length === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>No operations yet</EmptyTitle>
          <EmptyDescription>
            An operation shows here from the moment its workflow records its
            run.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Run</TableHead>
          <TableHead>Operation</TableHead>
          <TableHead>Of</TableHead>
          <TableHead>Revision</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Started</TableHead>
          <TableHead>Finished</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((r) => (
          <TableRow key={`${r.cluster ?? r.environment}-${r.runId}`}>
            <TableCell className="font-mono text-xs">
              <Link
                to={r.environment
                  ? environmentRunPath(r.environment, r.runId)
                  : runPath(r.runId)}
              >
                {r.runId}
              </Link>
            </TableCell>
            <TableCell>{r.kind}</TableCell>
            <TableCell>
              {r.cluster
                ? <Link to={clusterPath(r.cluster)}>{r.cluster}</Link>
                : r.environment
                ? (
                  <>
                    environment{" "}
                    <Link to={environmentPath(r.environment)}>
                      {r.environment}
                    </Link>
                  </>
                )
                : "–"}
            </TableCell>
            <TableCell className="tabular-nums">{r.revision ?? "–"}</TableCell>
            <TableCell title={r.reason || undefined}>
              <Status status={r.status} detail={r.detail} />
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
  );
}

/** The table of every step; a slot that had nothing to do is left out. */
function Steps({ view }: { view: OperationView }) {
  if (view.steps.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {view.live ? "Waiting for the first step…" : "No steps recorded."}
      </p>
    );
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Job</TableHead>
          <TableHead>Step</TableHead>
          <TableHead>Status</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {view.steps.filter((s) =>
          s.status !== "skipped" || !/-\d+$/.test(s.step)
        ).map((s) => (
          <TableRow key={s.key}>
            <TableCell>{s.job}</TableCell>
            <TableCell className="font-medium">
              {s.step}
              {s.output.length > 0
                ? (
                  <pre className="mt-1 max-h-32 overflow-auto font-mono text-xs text-muted-foreground">
                    {s.output.slice(-5).join("\n")}
                  </pre>
                )
                : null}
            </TableCell>
            <TableCell title={s.error}>
              <Status status={s.status} detail={s.error ?? null} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** One run's steps, live or as recorded. */
export function RunCard(
  { runId, followed, children }: {
    runId: string;
    followed: FollowedRun;
    /** What the run is of, after its workflow's name. */
    children?: ReactNode;
  },
) {
  const { view, following, opening } = followed;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-3">
          <span className="font-mono text-sm">{runId}</span>
          {view ? <Status status={view.status} /> : null}
          {view?.live && following
            ? <Badge variant="outline">live</Badge>
            : null}
        </CardTitle>
        <CardDescription>
          {view?.workflow ?? "Workflow run"}
          {children}. Started {when(view?.startedAt)}
          {view?.endedAt ? `, ended ${when(view.endedAt)}` : ""}. Leaving this
          page stops following only; the run goes on.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {view === null ? <Skeleton className="h-24 w-full" /> : (
          <>
            {view.error
              ? (
                <Alert
                  variant={view.status === "failed" ? "destructive" : "default"}
                >
                  <AlertTitle>
                    {view.status === "failed" ? "Run failed" : "Note"}
                  </AlertTitle>
                  <AlertDescription>{view.error}</AlertDescription>
                </Alert>
              )
              : null}
            {opening?.kind === "attach" && opening.note
              ? (
                <p className="text-sm text-muted-foreground">
                  History did not answer ({opening.note}); following the run
                  live.
                </p>
              )
              : null}
            <Steps view={view} />
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** What is under way, and what it was. */
const TITLES: Record<string, (c: string) => string> = {
  apply: (c) => `Applying ${c}`,
  destroy: (c) => `Destroying ${c}`,
  scale: (c) => `Changing the workers of ${c}`,
  repair: (c) => `Repairing ${c}`,
  backup: (c) => `Backing up ${c}`,
  restore: (c) => `Restoring ${c}`,
  upgrade: (c) => `Upgrading ${c}`,
  rotate: (c) => `Rotating the credentials of ${c}`,
  public: (c) => `Setting up the address of ${c}`,
  private: (c) => `Removing the address of ${c}`,
};

/** One run in a dialog, over the page it was started from. */
export function RunDialog(
  { runId, cluster, recorded, models, read }: {
    runId: string;
    cluster: string | null;
    recorded: RunEntry | null;
    models: Map<string, ClusterModel>;
    read: MemberRead;
  },
) {
  const { view } = useFollowedRun(runId);
  const kind = kindOf(recorded, view);
  if (cluster && view && (kind === "apply" || kind === "destroy")) {
    const Told = kind === "destroy" ? DestroyProgress : ApplyProgress;
    return <Told cluster={cluster} view={view} models={models} read={read} />;
  }
  const over = view !== null && !view.live;
  // The operation's own verdict, when it is in; a run can end well without it.
  const settled = recorded && recorded.status !== "running" ? recorded : null;
  const good = settled
    ? settled.status === "verified"
    : view?.status === "succeeded";
  const name = cluster ?? "the cluster";
  const model = cluster ? models.get(cluster) : undefined;
  return (
    <>
      <StepHead
        title={!over
          ? kind && TITLES[kind] ? TITLES[kind](name) : `Working on ${name}`
          : `The ${kind ? operationWord(kind) : "run"} of ${name} ${
            good ? "is done" : `is ${settled?.status ?? view.status}`
          }`}
      >
        {!over
          ? "You can close this. It goes on without it."
          : good
          ? "Its page shows how it is now."
          : settled?.reason || view.error || "Its log says more."}
      </StepHead>
      {model && recorded && isAddressRun(recorded)
        ? <Approval address={addressOf(model)} />
        : null}
      {view ? <Steps view={view} /> : <Skeleton className="h-24 w-full" />}
      <RunFoot runId={runId} />
    </>
  );
}

const kindOf = (recorded: RunEntry | null, view: OperationView | null) =>
  recorded?.kind ??
    (view?.workflow === APPLY_WORKFLOW
      ? "apply"
      : view?.workflow === DESTROY_WORKFLOW
      ? "destroy"
      : null);

/** One run, by the ID the path carries (from a run record). */
export function RunView(
  { runId, cluster, recorded, environmentRun, models, read }: {
    runId: string;
    cluster: string | null;
    /** What Aster recorded of it, for an operation of a cluster. */
    recorded: RunEntry | null;
    /** The environment run it is, or was part of. */
    environmentRun: { environment: string; runId: string } | null;
    models: Map<string, ClusterModel>;
    read: MemberRead;
  },
) {
  const followed = useFollowedRun(runId);
  const { view } = followed;
  // An apply is told as what it makes and a destroy as what it removes; the
  // steps are there to open.
  const kind = kindOf(recorded, view);
  const told = cluster !== null && view !== null &&
    (kind === "apply" || kind === "destroy");
  const Told = kind === "destroy" ? DestroyProgress : ApplyProgress;
  const card = (
    <RunCard runId={runId} followed={followed}>
      {cluster
        ? (
          <>
            {" "}of <Link to={clusterPath(cluster)}>{cluster}</Link>
          </>
        )
        : null}
      {environmentRun
        ? (
          <>
            , in the{" "}
            <Link
              to={environmentRunPath(
                environmentRun.environment,
                environmentRun.runId,
              )}
            >
              apply of environment {environmentRun.environment}
            </Link>
          </>
        )
        : null}
    </RunCard>
  );
  return (
    <>
      {!told && cluster && models.has(cluster) && recorded &&
          isAddressRun(recorded)
        ? <Approval address={addressOf(models.get(cluster)!)} />
        : null}
      {told
        ? (
          <Told
            cluster={cluster}
            view={view}
            models={models}
            read={read}
          />
        )
        : null}
      {recorded && cluster && !told &&
          recorded.status !== "running"
        ? (
          <Alert
            variant={recorded.status === "failed" ? "destructive" : "default"}
          >
            <AlertTitle className="flex items-center gap-2">
              {recorded.kind}
              <Status
                status={recorded.status}
                detail={recorded.outcome !== recorded.status
                  ? recorded.outcome
                  : null}
              />
            </AlertTitle>
            {recorded.reason || recorded.status === "blocked" ||
                recorded.status === "pending"
              ? (
                <AlertDescription>
                  {recorded.reason}
                  {recorded.status === "blocked" ||
                      recorded.status === "pending"
                    ? (
                      <Link to={clusterPath(cluster)}>
                        Go on with it on the cluster's page
                      </Link>
                    )
                    : null}
                </AlertDescription>
              )
              : null}
          </Alert>
        )
        : null}
      {told
        ? (
          <details>
            <summary className="w-fit cursor-pointer text-sm text-muted-foreground hover:text-foreground">
              Every step of the run
            </summary>
            <div className="mt-3">{card}</div>
          </details>
        )
        : card}
    </>
  );
}
