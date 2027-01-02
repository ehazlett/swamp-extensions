import {
  Badge,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Label,
  Switch,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@swamp-club/ui";
import { useSwamp } from "@swamp-club/app-sdk/react";
import {
  CLUSTER_TYPE,
  type ClusterRow,
  formatSize,
} from "../clusters/clusters.ts";
import { clusterPath, REMOVED_PATH, runPath, TABLE_PATH } from "../routes.ts";
import { PURGE_MOST } from "../wizard/wizard.ts";
import { useDialogs } from "./Dialogs.tsx";
import { Count, DesiredBadge, Link, Status, when } from "../ui.tsx";

export function ClusterList(
  { rows, removed, deletable, showRemoved, limited }: {
    /** The clusters that are, or are to be. */
    rows: ClusterRow[];
    /** Those that were removed: listed only when asked for. */
    removed: ClusterRow[];
    /** The removed ones that are destroyed, whose remains can be deleted. */
    deletable: string[];
    showRemoved: boolean;
    limited: boolean;
  },
) {
  const { navigate } = useSwamp();
  const { open } = useDialogs();
  const shown = showRemoved
    ? [...rows, ...removed].sort((a, b) => a.name.localeCompare(b.name))
    : rows;
  const toggle = removed.length > 0
    ? (
      <div className="flex items-center gap-2">
        <Switch
          id="show-removed"
          checked={showRemoved}
          onCheckedChange={(on: boolean) =>
            navigate(on ? REMOVED_PATH : TABLE_PATH)}
        />
        <Label htmlFor="show-removed">
          Show removed ({removed.length})
        </Label>
        {showRemoved && deletable.length > 0
          ? (
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              onClick={() =>
                open({
                  kind: "purge",
                  clusters: deletable.slice(0, PURGE_MOST),
                })}
            >
              Delete removed clusters
            </Button>
          )
          : null}
      </div>
    )
    : null;
  if (shown.length === 0) {
    return (
      <>
        {toggle}
        <Empty>
          <EmptyHeader>
            <EmptyTitle>No clusters yet</EmptyTitle>
            <EmptyDescription>
              A cluster shows here once it has a desired revision in
              aster-revisions or its {CLUSTER_TYPE}{" "}
              behavior has planned or applied. Propose a revision, then run
              @ehazlett/aster/aster-cluster-plan and
              @ehazlett/aster/aster-cluster-apply.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </>
    );
  }
  return (
    <>
      {toggle}
      <Table>
        {limited
          ? (
            <TableCaption>
              Only the newest records were read: some clusters may be missing.
            </TableCaption>
          )
          : null}
        <TableHeader>
          <TableRow>
            <TableHead>Cluster</TableHead>
            <TableHead>Desired</TableHead>
            <TableHead>Topology</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Serve</TableHead>
            <TableHead>Workers</TableHead>
            <TableHead>Provider</TableHead>
            <TableHead>Serve size</TableHead>
            <TableHead>Updated</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.map((row) => (
            <TableRow key={row.name}>
              <TableCell>
                <Link to={clusterPath(row.name)}>{row.name}</Link>
                {row.simulated
                  ? <Badge variant="outline" className="ml-2">simulated</Badge>
                  : null}
              </TableCell>
              <TableCell>
                <span className="inline-flex items-center gap-2">
                  <DesiredBadge state={row.desiredState} />
                  {row.revision !== null
                    ? (
                      <span className="text-muted-foreground tabular-nums">
                        r{row.revision}
                      </span>
                    )
                    : row.desiredState === null
                    ? "–"
                    : null}
                </span>
              </TableCell>
              <TableCell>{row.topology ?? "–"}</TableCell>
              <TableCell title={row.reason || undefined}>
                <span className="inline-flex items-center gap-2">
                  <Status
                    status={row.status}
                    detail={row.status !== "verified" ? row.phase : null}
                  />
                  {row.activeRunId
                    ? <Link to={runPath(row.activeRunId)}>follow</Link>
                    : null}
                </span>
              </TableCell>
              <TableCell>
                <Count
                  observed={row.serve.observed}
                  desired={row.serve.desired}
                />
              </TableCell>
              <TableCell>
                <Count
                  observed={row.workers.observed}
                  desired={row.workers.desired}
                />
              </TableCell>
              <TableCell>{row.provider ?? "–"}</TableCell>
              <TableCell className="tabular-nums">
                {formatSize(row.size)}
              </TableCell>
              <TableCell className="text-muted-foreground tabular-nums">
                {when(row.updatedAt)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </>
  );
}
