import { type ReactNode, useMemo, useState } from "react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@swamp-club/ui";
import {
  type ClusterModel,
  clusterRow,
  isDestroyed,
  memberIdOf,
  placementsOf,
  replicasOf,
  scales,
} from "../clusters/clusters.ts";
import {
  formatAge,
  type MemberRead,
  type MemberStatus,
} from "../clusters/members.ts";
import {
  addressSummary,
  backupsSummary,
  buildSummary,
  lastBackup,
  matches,
  type RunLine,
  runLines,
  shortWhen,
} from "../clusters/summary.ts";
import { environmentOf } from "../environments/environments.ts";
import { environmentPath } from "../routes.ts";
import { openOperation } from "../lifecycle/lifecycle.ts";
import type { RunEnd } from "../runs/operation.ts";
import { lasted } from "../runs/progress.ts";
import { machinesUp, shortSize, topologyOf } from "../topology/topology.ts";
import { Approval } from "./Address.tsx";
import { useDialogs } from "./Dialogs.tsx";
import { OpenOperation } from "./Lifecycle.tsx";
import { Maintenance } from "./Maintenance.tsx";
import { Refresh } from "./Refresh.tsx";
import { Lines } from "./Steps.tsx";
import { Dot, SAYS, TONES } from "./Topology.tsx";
import { Link, Status, when } from "../ui.tsx";

function Panel(
  { title, aside, children }: {
    title: string;
    aside?: ReactNode;
    children: ReactNode;
  },
) {
  return (
    <section className="min-w-0 rounded-xl border bg-card px-5 py-4">
      <div className="mb-1 flex min-h-8 items-center justify-between gap-3">
        <h3 className="font-semibold">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

const Said = (
  { ok, children }: { ok: boolean; children: ReactNode },
) => (
  <span className="inline-flex items-center gap-2">
    <Dot tone={ok ? "success" : "warning"} />
    {children}
  </span>
);

function Machines(
  { model, read, ends }: { model: ClusterModel; read: MemberRead; ends: Ends },
) {
  const node = useMemo(
    () => topologyOf(new Map([[model.name, model]]), read, ends).clusters[0],
    [model, read, ends],
  );
  if (!node) {
    return (
      <Panel title="Machines">
        <p className="py-2 text-sm text-muted-foreground">None are wanted.</p>
      </Panel>
    );
  }
  const { up, wanted } = machinesUp(node);
  const all = [
    { machine: node.serve, role: "Runs the cluster" },
    ...node.pools.flatMap((p) =>
      p.machines.map((machine) => ({ machine, role: `Worker, pool ${p.name}` }))
    ),
  ];
  return (
    <Panel
      title="Machines"
      aside={
        <span className="text-sm text-muted-foreground tabular-nums">
          {up} of {wanted} running
        </span>
      }
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="pl-0">Machine</TableHead>
            <TableHead>Role</TableHead>
            <TableHead>State</TableHead>
            <TableHead>Size</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {all.map(({ machine: m, role }) => (
            <TableRow key={m.name}>
              <TableCell className="pl-0 font-medium">{m.name}</TableCell>
              <TableCell>{role}</TableCell>
              <TableCell>
                <span className="inline-flex items-center gap-2">
                  <Dot tone={TONES[m.state]} hollow={m.state === "missing"} />
                  {SAYS[m.state]}
                </span>
                {m.reason
                  ? (
                    <span className="block max-w-60 text-xs whitespace-normal text-muted-foreground">
                      {m.reason}
                    </span>
                  )
                  : null}
              </TableCell>
              <TableCell className="tabular-nums">
                {shortSize(m.size) || "–"}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Panel>
  );
}

type Ends = ReadonlyMap<string, RunEnd>;

function checkIn(member: MemberStatus | null): ReactNode {
  if (member === null) return "Reading";
  if (member.state === "online") {
    return <Said ok>{formatAge(member.ageMs)} ago</Said>;
  }
  if (member.state === "not enrolled") return "Not joined yet";
  if (member.state === "missing") {
    return <Said ok={false}>The Hub has no such member</Said>;
  }
  if (member.state === "unavailable") {
    return <span title={member.error ?? undefined}>Could not be read</span>;
  }
  return (
    <Status
      status={member.state}
      detail={member.lastSeenAt ? `${formatAge(member.ageMs)} ago` : null}
    />
  );
}

function HealthPanel(
  { model, member, ends }: {
    model: ClusterModel;
    member: MemberStatus | null;
    ends: Ends;
  },
) {
  const plan = matches(model);
  const last = lastBackup(model);
  return (
    <Panel title="Health">
      <Lines
        rows={[
          ["Hub check-in", checkIn(member)],
          [
            "Matches the plan",
            plan.ok || plan.attention
              ? <Said key="plan" ok={plan.ok}>{plan.text}</Said>
              : plan.text,
          ],
          ["Last backup", last ? shortWhen(last) : backupsSummary(model).text],
          ["Public address", addressSummary(model, ends).text],
          ["Swamp build", buildSummary(model).text],
        ]}
      />
    </Panel>
  );
}

/** What the records call done and ready, said so; anything else as it is. */
const SAID: Record<string, string> = {
  verified: "Done",
  planned: "Ready",
  running: "Running",
};

function RunTable(
  { runs, cluster, full = false }: {
    runs: RunLine[];
    cluster: string;
    full?: boolean;
  },
) {
  const { open } = useDialogs();
  if (runs.length === 0) {
    return <p className="py-2 text-sm text-muted-foreground">None yet.</p>;
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="pl-0">What</TableHead>
          <TableHead>Result</TableHead>
          {full ? <TableHead>Revision</TableHead> : null}
          <TableHead>Started</TableHead>
          <TableHead>Took</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {runs.map((r) => (
          <TableRow key={`${r.what}-${r.runId}-${r.startedAt}`}>
            <TableCell className="pl-0">
              <button
                type="button"
                className="cursor-pointer font-medium text-primary hover:opacity-80"
                onClick={() => open({ kind: "run", runId: r.runId, cluster })}
              >
                {r.what}
              </button>
            </TableCell>
            <TableCell title={r.reason || undefined}>
              <span className="inline-flex items-center gap-2">
                <Status
                  status={r.status}
                  says={SAID[r.status]}
                  detail={r.detail}
                />
              </span>
            </TableCell>
            {full
              ? (
                <TableCell className="tabular-nums">
                  {r.revision ?? "–"}
                </TableCell>
              )
              : null}
            <TableCell className="tabular-nums" title={when(r.startedAt)}>
              {shortWhen(r.startedAt)}
            </TableCell>
            <TableCell className="tabular-nums">
              {r.ms === null ? "–" : lasted(r.ms)}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function Placements({ model }: { model: ClusterModel }) {
  const placements = placementsOf(model);
  const replicas = replicasOf(model);
  if (placements.length === 0 && replicas.length === 0) return null;
  return (
    <div className="flex flex-col gap-4">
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
    </div>
  );
}

/** What only someone looking into it needs. */
function Technical(
  { model, member }: { model: ClusterModel; member: MemberStatus | null },
) {
  const row = clusterRow(model);
  return (
    <details className="text-sm">
      <summary className="w-fit cursor-pointer text-muted-foreground hover:text-foreground">
        Technical details
      </summary>
      <div className="mt-3 flex flex-col gap-4 rounded-xl border bg-card px-5 py-4">
        <Lines
          rows={[
            ["Revision", row.revision ?? "–"],
            [
              "Status",
              <Status key="s" status={row.status} detail={row.phase} />,
            ],
            ["Kind", row.topology ?? "–"],
            ["Serve's machine", row.machine ?? "–"],
            ["Member", member?.name ?? "–"],
            ["Member ID", memberIdOf(model) ?? "–"],
            ["Last check-in", when(member?.lastSeenAt)],
            ["Swamp on the member", member?.swampVersion ?? "–"],
          ]}
        />
        <Placements model={model} />
      </div>
    </details>
  );
}

const TAB =
  "h-11 flex-none rounded-none px-1 focus-visible:bg-accent focus-visible:ring-0 focus-visible:outline-0 data-[state=active]:text-foreground after:bg-primary group-data-[orientation=horizontal]/tabs:after:bottom-0";

/** A cluster: how it is, looking after it, and what was done to it. */
export function ClusterDetails(
  { model, member, read, ends }: {
    model: ClusterModel;
    member: MemberStatus | null;
    read: MemberRead;
    /** How the runs whose record still says `running` ended, if they did. */
    ends: Ends;
  },
) {
  const { open: show } = useDialogs();
  const [tab, setTab] = useState("overview");
  const row = clusterRow(model);
  const environment = environmentOf(model);
  const open = openOperation(model, ends);
  const node = useMemo(
    () =>
      topologyOf(new Map([[model.name, model]]), read, ends).clusters[0] ??
        null,
    [model, read, ends],
  );
  const gone = isDestroyed(model);
  // Before its first apply, and once it is gone, there is nothing to operate.
  const operable = row.desiredState !== "absent" && scales(model);
  const runs = runLines(model);
  const seen = node?.observedAt
    ? Date.now() - Date.parse(node.observedAt)
    : null;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h2 className="text-2xl font-bold break-words">{model.name}</h2>
            <span className="inline-flex items-center gap-2 text-sm">
              <Dot tone={gone ? "cancelled" : node?.health.tone ?? "warning"} />
              {gone
                ? "Destroyed"
                : node?.health.label ?? "Not all of it is gone"}
            </span>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {environment
              ? <Link to={environmentPath(environment)}>{environment}</Link>
              : "No environment"}
            {row.provider ? `, on ${row.provider}` : ""}
            {row.simulated ? ", simulated" : ""}
            {seen === null
              ? ""
              : `. Checked ${formatAge(Math.max(0, seen))} ago.`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {gone
            ? (
              <>
                <Button
                  onClick={() => show({ kind: "new", cluster: model.name })}
                >
                  Create it again
                </Button>
                <Button
                  variant="outline"
                  style={{
                    color: "var(--swamp-danger)",
                    borderColor:
                      "color-mix(in srgb, var(--swamp-danger) 45%, transparent)",
                  }}
                  onClick={() =>
                    show({ kind: "purge", clusters: [model.name] })}
                >
                  Delete
                </Button>
              </>
            )
            : (
              <>
                <Refresh cluster={model.name} />
                {row.desiredState === "absent" ? null : (
                  <Button
                    variant="outline"
                    onClick={() => show({ kind: "new", cluster: model.name })}
                  >
                    Change
                  </Button>
                )}
                <Button
                  variant="outline"
                  style={{
                    color: "var(--swamp-danger)",
                    borderColor:
                      "color-mix(in srgb, var(--swamp-danger) 45%, transparent)",
                  }}
                  onClick={() => show({ kind: "destroy", cluster: model.name })}
                >
                  Destroy
                </Button>
              </>
            )}
        </div>
      </div>
      {row.activeRunId
        ? (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border py-2 pr-3 pl-5 text-sm"
            style={{
              borderColor: "var(--swamp-running)",
              background:
                "color-mix(in srgb, var(--swamp-running) 10%, var(--swamp-surface))",
            }}
          >
            <span className="inline-flex items-center gap-2.5">
              <Dot tone="running" pulse />
              {node?.health.label ?? "Being destroyed"}
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                show({
                  kind: "run",
                  runId: row.activeRunId!,
                  cluster: model.name,
                })}
            >
              Show progress
            </Button>
          </div>
        )
        : null}
      <Approval address={node?.address ?? null} />
      {open ? <OpenOperation key={open.run.runId} open={open} /> : null}
      {row.reason && row.status !== "verified" &&
          row.reason !== open?.run.reason
        ? (
          <Alert>
            <AlertTitle>What it said last</AlertTitle>
            <AlertDescription>{row.reason}</AlertDescription>
          </Alert>
        )
        : null}
      <Tabs value={tab} onValueChange={setTab} className="gap-4">
        <TabsList
          variant="line"
          className="w-full justify-start gap-6 border-b p-0 group-data-[orientation=horizontal]/tabs:h-11"
        >
          <TabsTrigger value="overview" className={TAB}>Overview</TabsTrigger>
          <TabsTrigger value="maintenance" className={TAB}>
            Maintenance
          </TabsTrigger>
          <TabsTrigger value="runs" className={TAB}>Runs</TabsTrigger>
        </TabsList>
        <TabsContent value="overview" className="flex flex-col gap-4">
          <div className="grid items-stretch gap-4 lg:grid-cols-2">
            <Machines model={model} read={read} ends={ends} />
            <HealthPanel model={model} member={member} ends={ends} />
          </div>
          <Panel
            title="Recent runs"
            aside={runs.length > 3
              ? (
                <Button
                  variant="link"
                  size="sm"
                  className="px-0"
                  onClick={() => setTab("runs")}
                >
                  All runs
                </Button>
              )
              : null}
          >
            <RunTable runs={runs.slice(0, 3)} cluster={model.name} />
          </Panel>
          <Technical model={model} member={member} />
        </TabsContent>
        <TabsContent value="maintenance">
          {operable
            ? <Maintenance model={model} ends={ends} />
            : (
              <p className="py-2 text-sm text-muted-foreground">
                {row.desiredState === "absent"
                  ? "There is nothing to look after: it was destroyed."
                  : "There is nothing to look after until its machines are made."}
              </p>
            )}
        </TabsContent>
        <TabsContent value="runs">
          <Panel title="Runs">
            <RunTable runs={runs} cluster={model.name} full />
          </Panel>
        </TabsContent>
      </Tabs>
    </div>
  );
}
