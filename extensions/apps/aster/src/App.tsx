import { useEffect, useMemo } from "react";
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
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
  Skeleton,
} from "@swamp-club/ui";
import {
  CLUSTER_TYPE,
  clusterModels,
  clusterOfRun,
  clusterQuery,
  clusterRow,
  memberIdOf,
  operations,
  outcomeOf,
  REVISIONS_TYPE,
  revisionsQuery,
} from "./clusters/clusters.ts";
import { type MemberRead, memberStatus } from "./clusters/members.ts";
import {
  environmentModels,
  environmentOperations,
  findRun,
  unsettledRuns,
} from "./environments/environments.ts";
import {
  environmentPath,
  ENVIRONMENTS_PATH,
  newPath,
  OPERATIONS_PATH,
  parseRoute,
} from "./routes.ts";
import { useRunEnds } from "./runs/useRun.ts";
import { optionsOf, optionsQuery } from "./wizard/wizard.ts";
import { Wizard } from "./views/Wizard.tsx";
import { Link } from "./ui.tsx";
import { ClusterList } from "./views/ClusterList.tsx";
import { ClusterDetails } from "./views/ClusterDetails.tsx";
import {
  EnvironmentDetails,
  EnvironmentList,
  EnvironmentRunView,
} from "./views/Environments.tsx";
import { OperationsList, RunView } from "./views/Operations.tsx";

export function App() {
  const { app, connected, path } = useSwamp();
  const route = parseRoute(path);
  const clusters = useRequest("data.query", clusterQuery);
  const revisions = useRequest("data.query", revisionsQuery);
  // Only the details view shows members; a swamp that is not a Hub refuses.
  const members = useRequest("federation.member.list", undefined, {
    enabled: route.view === "cluster",
  });
  // Only the wizard offers providers and size classes.
  const choices = useRequest("data.query", optionsQuery, {
    enabled: route.view === "new",
  });
  const { version } = useDataChanges({ types: [CLUSTER_TYPE, REVISIONS_TYPE] });
  const { refetch: refetchClusters } = clusters;
  const { refetch: refetchRevisions } = revisions;
  const { refetch: refetchMembers } = members;
  useEffect(() => {
    if (version === 0) return;
    refetchClusters();
    refetchRevisions();
    if (route.view === "cluster") refetchMembers();
  }, [version, refetchClusters, refetchRevisions, refetchMembers, route.view]);

  const models = useMemo(
    () =>
      clusterModels(
        clusters.data?.data.results ?? [],
        revisions.data?.data.results ?? [],
      ),
    [clusters.data, revisions.data],
  );
  const environments = useMemo(
    () => environmentModels(models, revisions.data?.data.results ?? []),
    [models, revisions.data],
  );
  const ends = useRunEnds(
    useMemo(() => unsettledRuns(environments), [environments]),
    version,
  );
  // A cancelled run writes no outcome: its history says that it ended.
  const opened = route.view === "cluster" ? models.get(route.name) : undefined;
  const cut = useRunEnds(
    useMemo(
      () =>
        (opened?.runs ?? []).filter((r) => r.status === "running")
          .slice(0, 5).map((r) => r.runId),
      [opened],
    ),
    version,
  );
  const loading = (clusters.loading && !clusters.data) ||
    (revisions.loading && !revisions.data);
  const error = clusters.error ?? revisions.error;
  const limited = (clusters.data?.data.limited ?? false) ||
    (revisions.data?.data.limited ?? false);
  const memberRead: MemberRead = members.error
    ? { error: members.error }
    : members.data
    ? { reply: members.data }
    : null;

  const ofEnvironments = route.view === "environments" ||
    route.view === "environment" || route.view === "environmentRun";
  const crumbs: { label: string; to?: string }[] = [
    ofEnvironments
      ? { label: "Environments", to: ENVIRONMENTS_PATH }
      : { label: "Clusters", to: "/" },
  ];
  if (route.view === "environment") crumbs.push({ label: route.name });
  if (route.view === "environmentRun") {
    crumbs.push({ label: route.name, to: environmentPath(route.name) }, {
      label: route.runId,
    });
  }
  if (route.view === "cluster") crumbs.push({ label: route.name });
  if (route.view === "operations") crumbs.push({ label: "Operations" });
  if (route.view === "new") {
    crumbs.push({
      label: route.cluster ? `New spec for ${route.cluster}` : "New cluster",
    });
  }
  if (route.view === "run") {
    crumbs.push({ label: "Operations", to: OPERATIONS_PATH }, {
      label: route.runId,
    });
  }

  let body;
  if (route.view === "run") {
    // the run view reads the run itself; it needs no cluster data to start
    const cluster = clusterOfRun(models, route.runId);
    const own = cluster
      ? models.get(cluster)?.runs.find((r) => r.runId === route.runId)
      : null;
    body = (
      <RunView
        key={route.runId}
        runId={route.runId}
        cluster={cluster}
        recorded={own ?? null}
        environmentRun={findRun(
          environments,
          own?.environmentRunId ?? route.runId,
        )}
      />
    );
  } else if (route.view === "environmentRun") {
    body = (
      <>
        {error
          ? (
            <Alert variant="destructive">
              <AlertTitle>Could not read the environment's records</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )
          : null}
        <EnvironmentRunView
          key={route.runId}
          name={route.name}
          runId={route.runId}
          environment={environments.get(route.name)}
          models={models}
        />
      </>
    );
  } else if (error) {
    body = (
      <Alert variant="destructive">
        <AlertTitle>Could not read the clusters</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    );
  } else if (loading) {
    body = <Skeleton className="h-24 w-full" />;
  } else if (route.view === "cluster") {
    const model = models.get(route.name);
    body = model
      ? (
        <ClusterDetails
          model={model}
          member={memberStatus(memberIdOf(model), memberRead)}
          ends={cut}
        />
      )
      : (
        <Alert>
          <AlertTitle>No such cluster</AlertTitle>
          <AlertDescription>
            Nothing this viewer can read names {route.name}.
          </AlertDescription>
        </Alert>
      );
  } else if (route.view === "environments") {
    body = (
      <EnvironmentList
        environments={[...environments.values()]
          .sort((a, b) => a.name.localeCompare(b.name))}
        models={models}
        ends={ends}
        limited={limited}
      />
    );
  } else if (route.view === "environment") {
    const environment = environments.get(route.name);
    body = environment
      ? (
        <EnvironmentDetails
          environment={environment}
          models={models}
          ends={ends}
        />
      )
      : (
        <Alert>
          <AlertTitle>No such environment</AlertTitle>
          <AlertDescription>
            No cluster this viewer can read is in {route.name}.
          </AlertDescription>
        </Alert>
      );
  } else if (route.view === "new") {
    body = choices.error
      ? (
        <Alert variant="destructive">
          <AlertTitle>Could not read the providers and size classes</AlertTitle>
          <AlertDescription>{choices.error}</AlertDescription>
        </Alert>
      )
      : choices.loading && !choices.data
      ? <Skeleton className="h-24 w-full" />
      : (
        <Wizard
          key={route.cluster ?? ""}
          models={models}
          options={optionsOf(choices.data?.data.results ?? [])}
          initial={route.cluster ?? undefined}
        />
      );
  } else if (route.view === "operations") {
    body = (
      <OperationsList
        runs={[
          ...operations(models).map((r) => ({
            ...r,
            environment: null,
            detail: outcomeOf(r),
          })),
          ...environmentOperations(environments, models, ends),
        ].sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""))}
      />
    );
  } else {
    body = (
      <ClusterList
        rows={[...models.values()]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(clusterRow)}
        limited={limited}
      />
    );
  }

  return (
    <main className="flex flex-col gap-4 p-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-bold">{app.title}</h1>
        <nav className="flex items-center gap-4 text-sm">
          <Link to="/">Clusters</Link>
          <Link to={ENVIRONMENTS_PATH}>Environments</Link>
          <Link to={OPERATIONS_PATH}>Operations</Link>
          <Link to={newPath()}>New cluster</Link>
          <Badge variant={connected ? "secondary" : "outline"}>
            {connected ? "Connected" : "Reconnecting"}
          </Badge>
        </nav>
      </header>
      {crumbs.length > 1
        ? (
          <Breadcrumb>
            <BreadcrumbList>
              {crumbs.map((c, i) => (
                <span key={i} className="contents">
                  {i > 0 ? <BreadcrumbSeparator /> : null}
                  <BreadcrumbItem>
                    {c.to
                      ? <Link to={c.to}>{c.label}</Link>
                      : <BreadcrumbPage>{c.label}</BreadcrumbPage>}
                  </BreadcrumbItem>
                </span>
              ))}
            </BreadcrumbList>
          </Breadcrumb>
        )
        : null}
      {body}
    </main>
  );
}
