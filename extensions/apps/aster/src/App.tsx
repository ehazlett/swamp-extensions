import { useEffect } from "react";
import {
  useDataChanges,
  useRequest,
  useSwamp,
} from "@swamp-club/app-sdk/react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Skeleton,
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
  clusterQuery,
  type ClusterRow,
  clusterRows,
  formatSize,
  statusTone,
} from "./clusters/clusters.ts";

function Status({ row }: { row: ClusterRow }) {
  const tone = statusTone(row.status);
  return (
    <span className="inline-flex items-center gap-2">
      <span
        aria-hidden
        className="size-2 rounded-full"
        style={{ background: `var(--swamp-${tone})` }}
      />
      {row.status}
      {row.phase && row.status !== "verified"
        ? <span className="text-muted-foreground">({row.phase})</span>
        : null}
    </span>
  );
}

function ClusterTable(
  { rows, limited }: { rows: ClusterRow[]; limited: boolean },
) {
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
          <TableHead>Status</TableHead>
          <TableHead>Provider</TableHead>
          <TableHead>Machine</TableHead>
          <TableHead>Serve size</TableHead>
          <TableHead>Swamp build</TableHead>
          <TableHead>Updated</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.name}>
            <TableCell className="font-medium">
              {row.name}
              {row.simulated
                ? <Badge variant="outline" className="ml-2">simulated</Badge>
                : null}
            </TableCell>
            <TableCell title={row.reason || undefined}>
              <Status row={row} />
            </TableCell>
            <TableCell>{row.provider ?? "–"}</TableCell>
            <TableCell className="font-mono">{row.machine ?? "–"}</TableCell>
            <TableCell className="tabular-nums">
              {formatSize(row.size)}
            </TableCell>
            <TableCell className="font-mono text-xs">
              {row.version ?? "–"}
            </TableCell>
            <TableCell className="text-muted-foreground tabular-nums">
              {row.updatedAt ? new Date(row.updatedAt).toLocaleString() : "–"}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function App() {
  const { app, connected } = useSwamp();
  const { data, loading, error, refetch } = useRequest(
    "data.query",
    clusterQuery,
  );
  const { version } = useDataChanges({ types: [CLUSTER_TYPE] });
  useEffect(() => {
    if (version > 0) refetch();
  }, [version, refetch]);

  const rows = clusterRows(data?.data.results ?? []);
  return (
    <main className="flex flex-col gap-4 p-4">
      <header className="flex items-center justify-between">
        <h1 className="text-lg font-bold">{app.title}: clusters</h1>
        <Badge variant={connected ? "secondary" : "outline"}>
          {connected ? "Connected" : "Reconnecting"}
        </Badge>
      </header>
      {error
        ? (
          <Alert variant="destructive">
            <AlertTitle>Could not read the clusters</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )
        : loading && !data
        ? <Skeleton className="h-24 w-full" />
        : rows.length === 0
        ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No clusters yet</EmptyTitle>
              <EmptyDescription>
                A cluster shows here once its {CLUSTER_TYPE}{" "}
                behavior has planned or applied. Run the
                @ehazlett/swamp/cluster-apply workflow to create one.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )
        : <ClusterTable rows={rows} limited={data?.data.limited ?? false} />}
    </main>
  );
}
