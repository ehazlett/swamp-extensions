import {
  Badge,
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
import {
  CLUSTER_TYPE,
  type ClusterRow,
  formatSize,
} from "../clusters/clusters.ts";
import { clusterPath, runPath } from "../routes.ts";
import { Count, DesiredBadge, Link, Status, when } from "../ui.tsx";

export function ClusterList(
  { rows, limited }: { rows: ClusterRow[]; limited: boolean },
) {
  if (rows.length === 0) {
    return (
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
    );
  }
  return (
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
        {rows.map((row) => (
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
  );
}
