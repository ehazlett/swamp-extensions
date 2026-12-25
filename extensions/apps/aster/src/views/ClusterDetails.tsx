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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@swamp-club/ui";
import {
  type ClusterModel,
  clusterRow,
  desiredOf,
  memberIdOf,
  observedOf,
  outcomeOf,
  placementsOf,
  poolCounts,
  replicasOf,
  scales,
} from "../clusters/clusters.ts";
import { formatAge, type MemberStatus } from "../clusters/members.ts";
import { environmentOf } from "../environments/environments.ts";
import { destroyPath, environmentPath, newPath, runPath } from "../routes.ts";
import { openOperation } from "../lifecycle/lifecycle.ts";
import type { RunEnd } from "../runs/operation.ts";
import { PublicAddress } from "./Address.tsx";
import {
  Backups,
  Credentials,
  Drift,
  OpenOperation,
  Scale,
  Upgrade,
} from "./Lifecycle.tsx";
import { Refresh } from "./Refresh.tsx";
import { Count, DesiredBadge, Link, Status, when } from "../ui.tsx";

const SOURCES = {
  revision: "the authoritative revision",
  plan: "the cluster's plan (no revision yet)",
  observation: "Aster's refresh",
  inspect: "the cluster's inspect",
  apply: "the newest apply record's checks",
} as const;

function Counts({ model }: { model: ClusterModel }) {
  const desired = desiredOf(model);
  const observed = observedOf(model);
  const pools = poolCounts(desired, observed);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Desired and observed</CardTitle>
        <CardDescription>
          Desired from{" "}
          {desired.source ? SOURCES[desired.source] : "nothing yet"}
          ; observed from {observed.source
            ? `${SOURCES[observed.source]}, ${when(observed.at)}`
            : "nothing yet (run aster-cluster-refresh)"}
          .
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Part</TableHead>
              <TableHead>Observed/desired</TableHead>
              <TableHead>Seen</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell className="font-medium">serve</TableCell>
              <TableCell>
                <Count observed={observed.serve} desired={desired.serve} />
              </TableCell>
              <TableCell className="text-muted-foreground">
                {observed.serveState ?? "–"}
              </TableCell>
            </TableRow>
            {pools.map((p) => (
              <TableRow key={p.name}>
                <TableCell className="font-medium">pool {p.name}</TableCell>
                <TableCell>
                  <Count observed={p.observed} desired={p.desired} />
                </TableCell>
                <TableCell className="text-muted-foreground tabular-nums">
                  {p.desired === null
                    ? `${p.seen} replicas, not desired`
                    : `${p.seen} replicas`}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

function Member(
  { member, memberId }: {
    member: MemberStatus | null;
    memberId: string | null;
  },
) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Federation member</CardTitle>
        <CardDescription>
          The Hub's record of this cluster's serve, matched on the member id the
          cluster recorded{memberId ? ` (${memberId})` : ""}.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 text-sm">
        {member === null
          ? <span className="text-muted-foreground">Reading members…</span>
          : (
            <>
              <Status status={member.state} />
              {member.state === "missing"
                ? (
                  <span>
                    The Hub lists no member with this id: it was removed, or the
                    cluster joined another Hub.
                  </span>
                )
                : null}
              {member.state === "not enrolled"
                ? <span>No apply has enrolled the serve yet.</span>
                : null}
              {member.error
                ? (
                  <Alert>
                    <AlertTitle>Member status unavailable</AlertTitle>
                    <AlertDescription>{member.error}</AlertDescription>
                  </Alert>
                )
                : null}
              {member.name
                ? (
                  <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                    <dt className="text-muted-foreground">Name</dt>
                    <dd>{member.name}</dd>
                    <dt className="text-muted-foreground">Last check-in</dt>
                    <dd>
                      {when(member.lastSeenAt)}{" "}
                      <span className="text-muted-foreground">
                        ({formatAge(member.ageMs)} ago)
                      </span>
                    </dd>
                    <dt className="text-muted-foreground">Swamp</dt>
                    <dd className="font-mono text-xs">
                      {member.swampVersion ?? "–"}
                    </dd>
                    <dt className="text-muted-foreground">Workers</dt>
                    <dd className="tabular-nums">{member.workers ?? "–"}</dd>
                    <dt className="text-muted-foreground">Ready</dt>
                    <dd>
                      {member.ready === null
                        ? "–"
                        : member.ready
                        ? "yes"
                        : "no"}
                    </dd>
                  </dl>
                )
                : null}
            </>
          )}
      </CardContent>
    </Card>
  );
}

function Placements({ model }: { model: ClusterModel }) {
  const placements = placementsOf(model);
  const replicas = replicasOf(model);
  if (placements.length === 0 && replicas.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Placement</CardTitle>
        <CardDescription>
          From the newest apply record. A placed smoke runs on the member, so
          its run id is shown, not linked.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {placements.length > 0
          ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Pool</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Ran on</TableHead>
                  <TableHead>Smoke run</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {placements.map((p) => (
                  <TableRow key={p.pool}>
                    <TableCell className="font-medium">{p.pool}</TableCell>
                    <TableCell title={p.reason || undefined}>
                      <Status status={p.status} detail={p.reason || null} />
                    </TableCell>
                    <TableCell className="font-mono">
                      {p.worker ?? "–"}
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {p.runId ?? "–"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )
          : null}
        {replicas.length > 0
          ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Replica</TableHead>
                  <TableHead>Pool</TableHead>
                  <TableHead>Machine</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {replicas.map((w) => (
                  <TableRow key={w.name}>
                    <TableCell className="font-medium">{w.name}</TableCell>
                    <TableCell>{w.pool}</TableCell>
                    <TableCell className="font-mono">{w.vmName}</TableCell>
                    <TableCell title={w.reason || undefined}>
                      <Status status={w.status} detail={w.reason || null} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )
          : null}
      </CardContent>
    </Card>
  );
}

function Runs({ model }: { model: ClusterModel }) {
  const plans = model.plans.filter((p) => p.runId);
  if (model.runs.length === 0 && plans.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Runs</CardTitle>
        <CardDescription>
          Aster's operations and plans of this cluster, newest first.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Run</TableHead>
              <TableHead>Kind</TableHead>
              <TableHead>Revision</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Started</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {model.runs.map((r) => (
              <TableRow key={`run-${r.runId}`}>
                <TableCell className="font-mono text-xs">
                  <Link to={runPath(r.runId)}>{r.runId}</Link>
                </TableCell>
                <TableCell>
                  {r.kind}
                  {r.request?.back === true ? " (back)" : ""}
                </TableCell>
                <TableCell className="tabular-nums">
                  {r.revision ?? "–"}
                </TableCell>
                <TableCell title={r.reason || undefined}>
                  <Status status={r.status} detail={outcomeOf(r)} />
                </TableCell>
                <TableCell className="text-muted-foreground tabular-nums">
                  {when(r.startedAt)}
                </TableCell>
              </TableRow>
            ))}
            {plans.map((p) => (
              <TableRow key={`plan-${p.runId}-${p.plannedAt}`}>
                <TableCell className="font-mono text-xs">
                  <Link to={runPath(p.runId!)}>{p.runId}</Link>
                </TableCell>
                <TableCell>plan</TableCell>
                <TableCell className="tabular-nums">
                  {p.revision ?? "–"}
                </TableCell>
                <TableCell title={p.reason || undefined}>
                  <Status status={p.status} />
                </TableCell>
                <TableCell className="text-muted-foreground tabular-nums">
                  {when(p.plannedAt)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}

export function ClusterDetails(
  { model, member, ends }: {
    model: ClusterModel;
    member: MemberStatus | null;
    /** How the runs whose record still says `running` ended, if they did. */
    ends: ReadonlyMap<string, RunEnd>;
  },
) {
  const row = clusterRow(model);
  const environment = environmentOf(model);
  const open = openOperation(model, ends);
  // Before its first apply, and once it is gone, there is nothing to operate.
  const operable = row.desiredState !== "absent" && scales(model);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-base font-bold">{model.name}</h2>
        <DesiredBadge state={row.desiredState} />
        {row.revision !== null
          ? <Badge variant="secondary">revision {row.revision}</Badge>
          : null}
        {row.topology ? <Badge variant="outline">{row.topology}</Badge> : null}
        {environment
          ? (
            <span className="text-sm">
              in <Link to={environmentPath(environment)}>{environment}</Link>
            </span>
          )
          : null}
        {row.simulated ? <Badge variant="outline">simulated</Badge> : null}
        <Status
          status={row.status}
          detail={row.status !== "verified" ? row.phase : null}
        />
        {row.activeRunId
          ? (
            <Link to={runPath(row.activeRunId)}>
              follow the running operation
            </Link>
          )
          : null}
        <Link to={newPath(model.name)}>new desired spec</Link>
        <Refresh cluster={model.name} />
      </div>
      {open ? <OpenOperation key={open.run.runId} open={open} /> : null}
      {row.reason && row.reason !== open?.run.reason
        ? (
          <Alert>
            <AlertTitle>Last reason</AlertTitle>
            <AlertDescription>{row.reason}</AlertDescription>
          </Alert>
        )
        : null}
      {row.desiredState === "absent"
        ? (
          <Alert>
            <AlertTitle>Desired absent</AlertTitle>
            <AlertDescription>
              The authoritative revision says this cluster should be gone.
            </AlertDescription>
          </Alert>
        )
        : null}
      <div className="grid gap-4 lg:grid-cols-2">
        <Counts model={model} />
        <Member member={member} memberId={memberIdOf(model)} />
      </div>
      {operable
        ? (
          <>
            <Drift model={model} />
            <Scale model={model} />
            <PublicAddress model={model} ends={ends} />
            <Upgrade model={model} />
            <Backups model={model} />
            <Credentials model={model} />
          </>
        )
        : null}
      <Placements model={model} />
      <Runs model={model} />
      {row.desiredState === "absent" && row.status === "verified"
        ? null
        : (
          <Card>
            <CardHeader>
              <CardTitle>Destroy</CardTitle>
              <CardDescription>
                You choose what happens to its backups and see what goes before
                anything is removed.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button asChild variant="outline">
                <Link to={destroyPath(model.name)} className="">
                  Destroy this cluster
                </Link>
              </Button>
            </CardContent>
          </Card>
        )}
    </div>
  );
}
