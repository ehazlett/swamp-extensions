import { useEffect, useRef, useState } from "react";
import { useSwamp, useWorkflowRun } from "@swamp-club/app-sdk/react";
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
import type { RunEntry } from "../clusters/clusters.ts";
import {
  fromHistory,
  fromRunState,
  type Opening,
  openRun,
  type OperationView,
} from "../runs/operation.ts";
import { clusterPath, runPath } from "../routes.ts";
import { Link, Status, when } from "../ui.tsx";

/** Every apply Aster recorded, newest first. */
export function OperationsList(
  { runs }: { runs: (RunEntry & { cluster: string })[] },
) {
  if (runs.length === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>No operations yet</EmptyTitle>
          <EmptyDescription>
            An apply shows here from the moment
            @ehazlett/aster/aster-cluster-apply records its run.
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
          <TableHead>Cluster</TableHead>
          <TableHead>Revision</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Started</TableHead>
          <TableHead>Finished</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((r) => (
          <TableRow key={`${r.cluster}-${r.runId}`}>
            <TableCell className="font-mono text-xs">
              <Link to={runPath(r.runId)}>{r.runId}</Link>
            </TableCell>
            <TableCell>
              <Link to={clusterPath(r.cluster)}>{r.cluster}</Link>
            </TableCell>
            <TableCell className="tabular-nums">{r.revision ?? "–"}</TableCell>
            <TableCell title={r.reason || undefined}>
              <Status status={r.status} detail={r.phase} />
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
        {view.steps.map((s) => (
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

/**
 * One run, by the ID the path carries (from a run record). Reads its history
 * first: a finished run is shown as recorded, any other is attached to. A
 * reload restores the path and so attaches again. Leaving stops following
 * only; the workflow goes on.
 */
export function RunView(
  { runId, cluster }: { runId: string; cluster: string | null },
) {
  const { request } = useSwamp();
  const { run, following, attach, stop } = useWorkflowRun();
  const [opening, setOpening] = useState<Opening | null>(null);
  const rechecked = useRef(false);

  useEffect(() => {
    let current = true;
    setOpening(null);
    rechecked.current = false;
    void openRun((type, payload) => request(type, payload), runId).then(
      (next) => {
        if (!current) return;
        setOpening(next);
        if (next.kind === "attach") void attach(runId);
      },
    );
    return () => {
      current = false;
      stop();
    };
  }, [runId, request, attach, stop]);

  // When following ends (the run ended, or the attach failed), read the
  // history once more: the record is the truth for a finished run.
  useEffect(() => {
    if (
      opening?.kind !== "attach" || following || run.status === "idle" ||
      rechecked.current
    ) return;
    rechecked.current = true;
    let current = true;
    void openRun((type, payload) => request(type, payload), runId).then(
      (next) => {
        if (current && next.kind === "finished") setOpening(next);
      },
    );
    return () => {
      current = false;
    };
  }, [opening, following, run.status, runId, request]);

  const view = opening === null
    ? null
    : opening.kind === "finished"
    ? fromHistory(opening.history)
    : fromRunState(runId, run, opening.history?.workflowName ?? null);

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
          {cluster
            ? (
              <>
                {" "}of <Link to={clusterPath(cluster)}>{cluster}</Link>
              </>
            )
            : null}
          . Started {when(view?.startedAt)}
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
