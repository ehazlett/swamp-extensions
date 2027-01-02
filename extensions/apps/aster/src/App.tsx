import { useCallback, useEffect, useMemo, useState } from "react";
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
  Button,
  Skeleton,
} from "@swamp-club/ui";
import {
  activeRunOf,
  CLUSTER_TYPE,
  clusterModels,
  clusterOfRun,
  clusterQuery,
  clusterRow,
  isDestroyed,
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
  clusterPath,
  environmentPath,
  ENVIRONMENTS_PATH,
  OPERATIONS_PATH,
  parseRoute,
  PROVIDERS_PATH,
  type Route,
  TABLE_PATH,
} from "./routes.ts";
import { useRunEnds } from "./runs/useRun.ts";
import { optionsOf, optionsQuery } from "./wizard/wizard.ts";
import {
  hubOf,
  providerRows,
  PROVIDERS,
  providersOf,
  providersQuery,
} from "./providers/providers.ts";
import {
  Connect,
  ProviderList,
  RemoveProvider,
  ReplaceCredential,
  Start,
  useLook,
} from "./views/Providers.tsx";
import { Wizard } from "./views/Wizard.tsx";
import { Destroy } from "./views/Destroy.tsx";
import { Purge } from "./views/Purge.tsx";
import { Link } from "./ui.tsx";
import { Topology } from "./views/Topology.tsx";
import { allRemoved, isRemoved } from "./topology/topology.ts";
import { ClusterList } from "./views/ClusterList.tsx";
import { ClusterDetails } from "./views/ClusterDetails.tsx";
import {
  EnvironmentDetails,
  EnvironmentList,
  EnvironmentRunView,
} from "./views/Environments.tsx";
import { OperationsList, RunDialog, RunView } from "./views/Operations.tsx";
import { DialogsProvider, Modal, type Shown } from "./views/Dialogs.tsx";
import { AreaDialog } from "./views/Maintenance.tsx";
import { StepHead } from "./views/Steps.tsx";

export function App() {
  const { app, connected, path, navigate, pageUrl } = useSwamp();
  const hub = hubOf(pageUrl);
  const asked = parseRoute(path);
  const [dialog, setDialog] = useState<Shown | null>(null);
  // A path that is a dialog's opens it over the page it is about.
  const linked: Shown | null = asked.view === "new"
    ? { kind: "new", cluster: asked.cluster }
    : asked.view === "destroy"
    ? { kind: "destroy", cluster: asked.name }
    : null;
  const route: Route = asked.view === "new"
    ? { view: "topology" }
    : asked.view === "destroy"
    ? { view: "cluster", name: asked.name }
    : asked;
  const shown = dialog ?? linked;
  const beneath = asked.view === "destroy" ? clusterPath(asked.name) : "/";
  const isLinked = linked !== null;
  const dialogs = useMemo(() => ({
    open: setDialog,
    close: () => {
      setDialog(null);
      if (isLinked) navigate(beneath, { replace: true });
    },
  }), [isLinked, beneath, navigate]);
  // Another page: what was open belonged to the last one.
  useEffect(() => setDialog(null), [path]);
  const clusters = useRequest("data.query", clusterQuery);
  const revisions = useRequest("data.query", revisionsQuery);
  // The map and the details show members; a swamp that is not a Hub refuses.
  const ofMembers = route.view === "cluster" || route.view === "topology" ||
    route.view === "run" || shown !== null;
  const members = useRequest("federation.member.list", undefined, {
    enabled: ofMembers,
  });
  const models = useMemo(
    () =>
      clusterModels(
        clusters.data?.data.results ?? [],
        revisions.data?.data.results ?? [],
      ),
    [clusters.data, revisions.data],
  );
  // The wizard offers providers and size classes. Without a cluster, whether
  // there is a provider decides what the first screen is. Removed ones are only
  // history; one whose destroy has not ended is there.
  const noClusters = !!clusters.data && !!revisions.data &&
    allRemoved(models);
  const ofProviders = route.view === "providers" ||
    shown?.kind === "connect" || shown?.kind === "credential" ||
    (noClusters && route.view === "topology");
  const choices = useRequest("data.query", optionsQuery, {
    enabled: shown?.kind === "new" || ofProviders,
  });
  const connections = useRequest("data.query", providersQuery, {
    enabled: ofProviders,
  });
  const { version } = useDataChanges({
    types: [CLUSTER_TYPE, REVISIONS_TYPE, PROVIDERS.type],
  });
  const { refetch: refetchClusters } = clusters;
  const { refetch: refetchRevisions } = revisions;
  const { refetch: refetchMembers } = members;
  const { refetch: refetchChoices } = choices;
  const { refetch: refetchConnections } = connections;
  const readProviders = useCallback(() => {
    refetchChoices();
    refetchConnections();
  }, [refetchChoices, refetchConnections]);
  useEffect(() => {
    if (version === 0) return;
    refetchClusters();
    refetchRevisions();
    if (ofMembers) refetchMembers();
    if (ofProviders) readProviders();
  }, [
    version,
    refetchClusters,
    refetchRevisions,
    refetchMembers,
    ofMembers,
    ofProviders,
    readProviders,
  ]);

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
  // The map and the table tell a removed cluster from one being destroyed.
  const ofAll = route.view === "topology" || route.view === "list";
  const cut = useRunEnds(
    useMemo(
      () =>
        ofAll
          ? [...models.values()].flatMap((m) => activeRunOf(m)?.runId ?? [])
          : (opened?.runs ?? []).filter((r) => r.status === "running")
            .slice(0, 5).map((r) => r.runId),
      [opened, ofAll, models],
    ),
    version,
  );
  const loading = (clusters.loading && !clusters.data) ||
    (revisions.loading && !revisions.data);
  const error = clusters.error ?? revisions.error;
  const limited = (clusters.data?.data.limited ?? false) ||
    (revisions.data?.data.limited ?? false);
  const memberRead = useMemo<MemberRead>(
    () =>
      members.error
        ? { error: members.error }
        : members.data
        ? { reply: members.data }
        : null,
    [members.error, members.data],
  );

  const providers = useMemo(
    () => providersOf(connections.data?.data.results ?? [], hub),
    [connections.data, hub],
  );
  const options = useMemo(() => {
    const all = optionsOf(choices.data?.data.results ?? []);
    return {
      ...all,
      providers: all.providers.filter((p) => !providers.removed.has(p.name)),
    };
  }, [choices.data, providers]);
  const madeProviders = options.providers.map((p) => p.name);
  const providerNames = [
    ...new Set([
      ...madeProviders,
      ...providers.connections.map((c) => c.name),
    ]),
  ];
  const readingProviders = ofProviders &&
    ((choices.loading && !choices.data) ||
      (connections.loading && !connections.data));
  // Nothing to make a cluster on: the first screen is about that.
  const starting = route.view === "topology" && noClusters &&
    !!choices.data && !!connections.data && madeProviders.length === 0 &&
    !providers.connections.some((c) => c.status === "connected");
  const look = useLook(
    route.view === "providers" || shown?.kind === "connect" || starting,
    readProviders,
  );

  const ofEnvironments = route.view === "environments" ||
    route.view === "environment" || route.view === "environmentRun";
  const crumbs: { label: string; to?: string }[] = [
    ofEnvironments
      ? { label: "Environments", to: ENVIRONMENTS_PATH }
      : route.view === "providers"
      ? { label: "Providers" }
      : { label: "Clusters", to: "/" },
  ];
  if (route.view === "environment") crumbs.push({ label: route.name });
  if (route.view === "environmentRun") {
    crumbs.push({ label: route.name, to: environmentPath(route.name) }, {
      label: route.runId,
    });
  }
  if (route.view === "operations") crumbs.push({ label: "Operations" });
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
        models={models}
        read={memberRead}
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
          read={memberRead}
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
  } else if (route.view === "providers") {
    const unread = connections.error ?? choices.error;
    body = unread
      ? (
        <Alert variant="destructive">
          <AlertTitle>Could not read the providers</AlertTitle>
          <AlertDescription>{unread}</AlertDescription>
        </Alert>
      )
      : readingProviders
      ? <Skeleton className="h-24 w-full" />
      : providerNames.length === 0
      ? <Start providers={providers} look={look} />
      : (
        <ProviderList
          rows={providerRows(
            providers,
            madeProviders,
            (name) =>
              [...models.values()].filter((m) =>
                clusterRow(m).provider === name && !isRemoved(m, cut)
              ).length,
          )}
          look={look}
        />
      );
  } else if (route.view === "topology" && readingProviders) {
    body = <Skeleton className="h-24 w-full" />;
  } else if (starting) {
    body = <Start providers={providers} look={look} />;
  } else if (route.view === "topology") {
    body = (
      <Topology
        models={models}
        read={memberRead}
        ends={cut}
        limited={limited}
      />
    );
  } else {
    const all = [...models.values()]
      .sort((a, b) => a.name.localeCompare(b.name));
    body = (
      <ClusterList
        rows={all.filter((m) => !isRemoved(m, cut)).map(clusterRow)}
        removed={all.filter((m) => isRemoved(m, cut)).map(clusterRow)}
        deletable={all.filter((m) => isRemoved(m, cut) && isDestroyed(m))
          .map((m) => m.name)}
        showRemoved={route.removed}
        limited={limited}
      />
    );
  }

  let over = null;
  if (shown?.kind === "run") {
    const cluster = shown.cluster ?? clusterOfRun(models, shown.runId);
    over = (
      <RunDialog
        key={shown.runId}
        runId={shown.runId}
        cluster={cluster}
        recorded={(cluster
          ? models.get(cluster)?.runs.find((r) => r.runId === shown.runId)
          : null) ?? null}
        models={models}
        read={memberRead}
      />
    );
  } else if (shown?.kind === "connect") {
    over = readingProviders
      ? (
        <>
          <StepHead title="Connect a provider">Reading the providers.</StepHead>
          <Skeleton className="h-24 w-full" />
        </>
      )
      : (
        <Connect
          type={shown.type}
          again={shown.name ?? null}
          providers={providers}
          taken={providerNames}
          look={look}
          onConnected={readProviders}
        />
      );
  } else if (shown?.kind === "credential") {
    const connection = providers.connections.find((c) => c.name === shown.name);
    const form = providers.forms.find((f) => f.type === connection?.type);
    if (form) {
      over = (
        <ReplaceCredential
          key={shown.name}
          name={shown.name}
          form={form}
          onReplaced={readProviders}
        />
      );
    }
  } else if (shown?.kind === "removeProvider") {
    over = (
      <RemoveProvider
        key={shown.name}
        name={shown.name}
        onRemoved={() => {
          readProviders();
          look.again();
        }}
      />
    );
  } else if (shown?.kind === "purge") {
    over = (
      <Purge
        key={shown.clusters.join(" ")}
        clusters={shown.clusters}
        onEnded={(all, here) => {
          refetchClusters();
          refetchRevisions();
          // The page of a cluster that is not there any more.
          if (all && here && route.view === "cluster") navigate(TABLE_PATH);
        }}
      />
    );
  } else if (shown && (loading || error)) {
    over = (
      <>
        <StepHead title="Aster">
          {error ?? "Reading the clusters."}
        </StepHead>
        {error ? null : <Skeleton className="h-24 w-full" />}
      </>
    );
  } else if (shown?.kind === "new") {
    over = choices.error || !choices.data
      ? (
        <>
          <StepHead title="New cluster">
            {choices.error ?? "Reading the providers and size classes."}
          </StepHead>
          {choices.error ? null : <Skeleton className="h-24 w-full" />}
        </>
      )
      : (
        <Wizard
          key={shown.cluster ?? ""}
          models={models}
          options={options}
          initial={shown.cluster ?? undefined}
          read={memberRead}
          ends={ends}
        />
      );
  } else if (shown) {
    const model = models.get(shown.cluster);
    // A path may name a cluster that is not there: its page says so.
    if (model) {
      over = shown.kind === "destroy"
        ? <Destroy key={model.name} model={model} />
        : <AreaDialog area={shown.area} model={model} ends={cut} />;
    }
  }

  const tabs = [
    { label: "Map", to: "/", current: route.view === "topology" },
    { label: "Table", to: TABLE_PATH, current: route.view === "list" },
    {
      label: "Environments",
      to: ENVIRONMENTS_PATH,
      current: route.view === "environments",
    },
    {
      label: "Operations",
      to: OPERATIONS_PATH,
      current: route.view === "operations",
    },
    {
      label: "Providers",
      to: PROVIDERS_PATH,
      current: route.view === "providers",
    },
  ];

  return (
    <DialogsProvider value={dialogs}>
      <main className="flex flex-col gap-4 p-4">
        <header className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <h1 className="text-lg font-bold">{app.title}</h1>
          <nav className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
            {tabs.map((t) => (
              <Link
                key={t.to}
                to={t.to}
                current={t.current}
                className={`font-medium no-underline hover:text-foreground ${
                  t.current ? "text-foreground" : "text-muted-foreground"
                }`}
              >
                {t.label}
              </Link>
            ))}
            {connected ? null : <Badge variant="outline">Reconnecting</Badge>}
          </nav>
          {starting ? null : (
            <Button
              className="ml-auto"
              onClick={() => setDialog({ kind: "new", cluster: null })}
            >
              New cluster
            </Button>
          )}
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
        {over
          ? (
            <Modal
              wide={shown?.kind === "area" && shown.area !== "address" ||
                shown?.kind === "new" && shown.cluster !== null}
              onClose={dialogs.close}
            >
              {over}
            </Modal>
          )
          : null}
      </main>
    </DialogsProvider>
  );
}
