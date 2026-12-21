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
  REVISIONS_TYPE,
  revisionsQuery,
} from "./clusters/clusters.ts";
import { type MemberRead, memberStatus } from "./clusters/members.ts";
import { newPath, OPERATIONS_PATH, parseRoute } from "./routes.ts";
import { optionsOf, optionsQuery } from "./wizard/wizard.ts";
import { Wizard } from "./views/Wizard.tsx";
import { Link } from "./ui.tsx";
import { ClusterList } from "./views/ClusterList.tsx";
import { ClusterDetails } from "./views/ClusterDetails.tsx";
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

  const crumbs: { label: string; to?: string }[] = [{
    label: "Clusters",
    to: "/",
  }];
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
    body = (
      <RunView
        runId={route.runId}
        cluster={clusterOfRun(models, route.runId)}
      />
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
    body = <OperationsList runs={operations(models)} />;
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
