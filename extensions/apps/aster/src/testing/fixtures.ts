// Records and a mock dashboard for the tests: shaped as the cluster and
// aster-revisions write them (aster README, "Records (the app's contract)").
import {
  connectApp,
  createMockHost,
  type DataRecord,
  type FederationMember,
  type MockHostOptions,
} from "@swamp-club/app-sdk";
import { CLUSTER_TYPE, REVISIONS_TYPE } from "../clusters/clusters.ts";

const appDir = new URL("../../", import.meta.url);

export const manifest = Bun.YAML.parse(
  await Bun.file(new URL("app.yaml", appDir)).text(),
) as {
  capabilities: string[];
  platform: string;
  run?: string[];
  methods?: { behavior?: string; type: string; methods: string[] }[];
};
export const manifestText = await Bun.file(new URL("app.yaml", appDir)).text();
export { appDir };

let id = 0;
export function record(over: Partial<DataRecord>): DataRecord {
  id++;
  return {
    id: `r${id}`,
    name: "proposal",
    version: 1,
    isLatest: true,
    createdAt: "2026-12-18T00:00:00.000Z",
    namespace: "",
    attributes: {},
    tags: {},
    modelName: "alpha",
    modelId: `m-${over.modelName ?? "alpha"}`,
    modelType: CLUSTER_TYPE,
    specName: "plan",
    dataType: "resource",
    contentType: "application/json",
    lifetime: "infinite",
    garbageCollection: 25,
    lifecycle: "active",
    ownerType: "model-method",
    streaming: false,
    size: 1,
    content: null,
    path: "",
    ownerRef: "",
    workflowRunId: "",
    workflowName: "",
    jobName: "",
    stepName: "",
    source: "",
    ...over,
  };
}

export const VERSION = "20261213.225510.0-sha.9320de7f";
export const MEMBER_ID = "0b6f1c1e-5a1b-4f7e-9d1a-2f0e7f6c9a11";

export function proposal(
  cluster: string,
  workers: { pool: string; ordinal: number }[] = [],
) {
  return {
    simulated: true,
    synthetic: true,
    provider: "lab",
    vmName: `${cluster}-serve-0`,
    resolvedVersion: VERSION,
    serve: { execution: "local", cpus: 2, memoryMb: 4096, diskGb: 40 },
    action: "create",
    workers: workers.map((w) => ({
      name: `${w.pool}-${w.ordinal}`,
      pool: w.pool,
      ordinal: w.ordinal,
      vmName: `${cluster}-${w.pool}-${w.ordinal}`,
      action: "create",
      size: { cpus: 2, memoryMb: 2048, diskGb: 20 },
    })),
    fingerprint: "0".repeat(64),
  };
}

export function plan(
  cluster: string,
  workers: { pool: string; ordinal: number }[] = [],
  createdAt = "2026-12-18T00:00:00.000Z",
) {
  return record({
    modelName: cluster,
    createdAt,
    content: proposal(cluster, workers),
  });
}

export function apply(
  cluster: string,
  phase: string,
  status: string,
  createdAt: string,
  over: Record<string, unknown> = {},
) {
  return record({
    modelName: cluster,
    specName: "apply",
    name: `${phase}-run1`,
    createdAt,
    content: {
      schemaVersion: 2,
      simulated: true,
      applyRunId: "run1",
      provider: "lab",
      vmName: `${cluster}-serve-0`,
      resolvedVersion: VERSION,
      memberId: MEMBER_ID,
      serve: status === "verified" ? "verified" : "pending",
      status,
      phase,
      reason: status === "blocked" ? "provider: unreachable" : "",
      workers: [],
      placements: [],
      ...over,
    },
  });
}

export function inspection(
  cluster: string,
  serveState: string,
  workers: {
    pool: string;
    ordinal: number;
    state: string;
    healthy?: boolean | null;
  }[] = [],
) {
  return {
    simulated: true,
    vmName: `${cluster}-serve-0`,
    execution: workers.length ? "remote-only" : "local",
    memberId: MEMBER_ID,
    listen: null,
    serve: { state: serveState, providerId: "p-1", bound: true },
    workers: workers.map((w) => ({
      name: `${w.pool}-${w.ordinal}`,
      pool: w.pool,
      ordinal: w.ordinal,
      vmName: `${cluster}-${w.pool}-${w.ordinal}`,
      state: w.state,
      providerId: null,
      bound: true,
      healthy: w.healthy ?? true,
      status: null,
      tokenState: null,
      tokenExpiresAt: null,
      reason: "",
    })),
    extra: [],
  };
}

/** The cluster's record `public`: how its address stands. */
export function address(
  cluster: string,
  status: string,
  over: Record<string, unknown> = {},
  name = "public",
  createdAt = "2026-12-18T02:00:00.000Z",
) {
  return record({
    modelName: cluster,
    specName: "public",
    name,
    createdAt,
    content: {
      simulated: true,
      run: "pub1",
      status,
      phase: "finish",
      reason: "",
      hostname: "quiet-river.apps.example",
      admins: ["alice"],
      collectives: ["example-team"],
      signIn: null,
      at: createdAt,
      ...over,
    },
  });
}

/** The cluster's own `inspect/cluster` record. */
export function inspect(
  cluster: string,
  body: ReturnType<typeof inspection>,
  createdAt: string,
) {
  return record({
    modelName: cluster,
    specName: "inspect",
    name: "cluster",
    createdAt,
    content: body,
  });
}

/** An `aster-revisions` record. */
export function rev(
  specName: string,
  name: string,
  content: Record<string, unknown>,
  createdAt = "2026-12-18T00:00:00.000Z",
  version = 1,
) {
  return record({
    modelName: "aster-revisions",
    modelId: "m-revisions",
    modelType: REVISIONS_TYPE,
    specName,
    name,
    createdAt,
    version,
    content,
  });
}

const HASH = "a".repeat(64);

export function revision(
  cluster: string,
  n: number,
  topology: "standalone" | "distributed" | null,
  pools: { name: string; replicas: number }[] = [],
  state: "present" | "absent" = "present",
) {
  const spec = state === "absent" ? null : {
    environment: "development",
    name: cluster,
    topology,
    provider: "lab-vms",
    serve: { sizeClass: "small" },
    workerPools: pools.map((p) => ({
      ...p,
      sizeClass: "small",
      labels: { role: p.name },
    })),
  };
  const size = { cpus: 2, memoryMb: 4096, diskGb: 40, sizeClass: "small" };
  return rev("revision", `revision-${cluster}-${n}`, {
    cluster,
    revision: n,
    state,
    spec,
    resolved: state === "absent" ? null : {
      serve: {
        ...size,
        execution: topology === "standalone" ? "local" : "remote-only",
      },
      workerPools: pools.map((p) => ({
        ...size,
        name: p.name,
        replicas: p.replicas,
        labels: { role: p.name },
      })),
    },
    desired: state === "absent" ? null : {},
    digest: HASH,
    catalog: null,
    previous: n > 1 ? n - 1 : null,
    proposedAt: "2026-12-18T00:00:00.000Z",
  });
}

export function authoritative(
  cluster: string,
  n: number,
  state: "present" | "absent" = "present",
  version = 1,
) {
  return rev(
    "authoritative",
    `authoritative-${cluster}`,
    {
      cluster,
      revision: n,
      digest: HASH,
      state,
      since: "2026-12-18T00:00:00.000Z",
    },
    "2026-12-18T00:00:00.000Z",
    version,
  );
}

export function runRecord(
  cluster: string,
  runId: string,
  status: string,
  createdAt: string,
  version = 1,
  over: Record<string, unknown> = {},
) {
  return rev(
    "run",
    `run-${cluster}-${runId}`,
    {
      cluster,
      revision: 1,
      digest: HASH,
      runId,
      kind: "apply",
      status,
      phase: status === "running" ? null : "finalize",
      reason: "",
      fingerprint: null,
      simulated: true,
      startedAt: "2026-12-18T00:10:00.000Z",
      finishedAt: status === "running" ? null : createdAt,
      ...over,
    },
    createdAt,
    version,
  );
}

export function observation(
  cluster: string,
  body: ReturnType<typeof inspection>,
  observedAt: string,
) {
  return rev("observation", `observation-${cluster}`, {
    cluster,
    revision: 1,
    observedAt,
    inspection: body,
  }, observedAt);
}

export function member(
  status: FederationMember["status"],
  lastSeenAt: string | null,
  memberId = MEMBER_ID,
): FederationMember {
  return {
    memberId,
    name: "alpha",
    role: "member",
    status,
    fingerprint: {
      swampVersion: VERSION,
      platform: "linux",
      arch: "x86_64",
      serveYamlVersion: 2,
      deploymentMode: "local",
      datastoreKind: "filesystem",
      datastoreFormat: "v3",
      vaultKinds: [],
      authMode: "token",
      tls: true,
      remoteOnly: false,
      loopbackOnly: false,
      federationRole: "member",
      extensions: [],
      settingsHash: HASH,
      workers: { total: 2, byVersion: {}, byLabelKey: {} },
      team: null,
      startedAt: null,
      ready: true,
    },
    instances: [],
    joinedAt: "2026-12-18T00:00:00.000Z",
    live: {
      lastSeenAt,
      instances: lastSeenAt
        ? [{
          instanceId: "i-1",
          lastSeenAt,
          runtime: { team: null, startedAt: null, ready: true },
        }]
        : [],
    },
  };
}

/**
 * A request the mock answers with an error frame, as serve refuses one: the
 * mock host replies with an error when a stream source throws.
 */
export function failing(message: string) {
  return () => {
    throw new Error(message);
  };
}

/** A mock dashboard granting exactly what app.yaml asks for. */
export async function client(
  options: {
    clusters?: DataRecord[];
    revisions?: DataRecord[];
    members?: FederationMember[] | { error: string };
    now?: string;
    responses?: MockHostOptions["responses"];
    streams?: MockHostOptions["streams"];
    /** The grant the operator approved; app.yaml's by default. */
    grant?: { run?: string[]; methods?: NonNullable<typeof manifest.methods> };
  } = {},
) {
  const host = createMockHost({
    app: {
      capabilities: manifest.capabilities,
      run: options.grant?.run ?? manifest.run ?? [],
      methods: options.grant?.methods ?? manifest.methods ?? [],
    },
    responses: {
      "data.query": (payload: unknown) => {
        const { predicate } = payload as { predicate: string };
        const results = predicate.includes(REVISIONS_TYPE)
          ? options.revisions ?? []
          : options.clusters ?? [];
        return {
          data: { predicate, results, total: results.length, limited: false },
        };
      },
      "federation.member.list": () => ({
        members: Array.isArray(options.members) ? options.members : [],
        now: options.now,
      }),
      ...options.responses,
    },
    streams: {
      ...(options.members && !Array.isArray(options.members)
        ? { "federation.member.list": failing(options.members.error) }
        : {}),
      ...options.streams,
    },
  });
  return (await connectApp({}, host.port)).client;
}

/** aster-revisions' plan record of one run: what the wizard previews. */
export function planRecord(
  cluster: string,
  n: number,
  runId: string,
  status: "planned" | "refused" | "failed" = "planned",
  workers: { pool: string; ordinal: number }[] = [],
  reason = "",
) {
  return rev("plan", `plan-${cluster}-${n}`, {
    cluster,
    revision: n,
    digest: HASH,
    runId,
    status,
    reason,
    fingerprint: status === "planned" ? "f".repeat(64) : null,
    proposal: status === "planned" ? proposal(cluster, workers) : null,
    plannedAt: "2026-12-18T00:30:00.000Z",
  }, "2026-12-18T00:30:00.000Z");
}

/** aster-revisions' newest plan of a scale, an upgrade or a rotation. */
export function review(
  kind: "scale" | "upgrade" | "rotate",
  cluster: string,
  body: Record<string, unknown> | null,
  over: Record<string, unknown> = {},
) {
  const plannedAt = String(over.plannedAt ?? "2026-12-18T02:00:00.000Z");
  return rev("review", `${kind}-plan-${cluster}`, {
    cluster,
    kind,
    revision: 1,
    digest: HASH,
    runId: null,
    status: body ? "planned" : "refused",
    reason: "",
    fingerprint: body ? "c".repeat(64) : null,
    plan: body,
    plannedAt,
    ...over,
  }, plannedAt);
}

const sized = (memoryMb = 2048) => ({
  size: { cpus: 2, memoryMb, diskGb: 20 },
  labels: { role: "build" },
});
/** The cluster's `scalePlan` record: one kept, one replaced, one added. */
export const scaleBody = {
  simulated: false,
  environment: "development",
  cluster: "alpha",
  status: "planned",
  changes: [
    ["build-0", "keep", "running", sized(), sized(), ""],
    ["build-1", "replace", "running", sized(), sized(4096), "its size changed"],
    ["build-2", "add", "none", null, sized(4096), ""],
    ["deploy-0", "remove", "running", sized(), null, ""],
  ].map(([name, action, machine, from, to, reason]) => ({
    name,
    pool: String(name).split("-")[0],
    ordinal: Number(String(name).split("-")[1]),
    vmName: `alpha-${name}`,
    action,
    machine,
    providerId: null,
    from,
    to,
    reason,
  })),
  pools: [
    { pool: "build", replicas: 3, gap: false, reason: "" },
    {
      pool: "deploy",
      replicas: 0,
      gap: true,
      reason: "its only worker is taken out",
    },
  ],
  waiting: ["old-8"],
  fingerprint: "c".repeat(64),
  plannedAt: "2026-12-18T02:00:00.000Z",
};
export const NEXT = "20261223.042051.0-sha.880b5727";
/** The cluster's `plan` record while its operator names another build. */
export const upgradeBody = {
  ...proposal("alpha"),
  resolvedVersion: NEXT,
  upgrade: { from: VERSION, to: NEXT },
};
/** The cluster's `rotatePlan` record. */
export const rotateBody = {
  simulated: false,
  kinds: ["ssh-keys", "certificate"],
  parts: [
    { kind: "ssh-keys", of: "serve", result: "planned", reason: "" },
    { kind: "ssh-keys", of: "build-0", result: "planned", reason: "" },
    {
      kind: "certificate",
      of: "serve",
      result: "skipped",
      reason: "the vault has the one it runs with",
    },
  ],
  rotates: true,
  restarts: {
    serve: 1,
    workers: [{ name: "build-0", restarts: 2 }],
    seconds: { serve: 20, worker: 15 },
  },
  newCa: true,
  certificateEnd: {
    now: "2027-01-02T00:00:00.000Z",
    next: "2027-12-18T00:00:00.000Z",
  },
  backups: 1,
  notes: ["1 backup(s) hold the tokens from before it"],
  fingerprint: "c".repeat(64),
};

export const BACKUP = "7d1f0a52-0000-4000-8000-00000000b001";
/** A refresh with the cluster's drift report and its list of backups. */
export function refreshed(
  cluster: string,
  drift: Record<string, unknown> | null,
  observedAt = "2026-12-18T02:00:00.000Z",
  backups: { id: string; createdAt: string }[] = [
    { id: BACKUP, createdAt: "2026-12-17T22:00:00.000Z" },
  ],
) {
  return rev("observation", `observation-${cluster}`, {
    cluster,
    revision: 1,
    observedAt,
    runId: null,
    inspection: inspection(cluster, "running", [
      { pool: "build", ordinal: 0, state: "running" },
    ]),
    drift: drift && {
      simulated: false,
      run: "4d3c2b1a-0000-4000-8000-00000000d001",
      status: "drift",
      reason: "",
      environment: "development",
      cluster,
      repair: "available",
      repairReason: "",
      machines: [],
      findings: [
        {
          subject: { kind: "worker", name: "build-0" },
          cause: "stopped",
          lasting: "permanent",
          action: "restart",
          reason: "its unit does not run",
          providerId: "p-2",
        },
        {
          subject: { kind: "serve", name: "serve" },
          cause: "files-shadowed",
          lasting: "permanent",
          action: "person",
          reason: "a file in the repo hides the package's",
          providerId: "p-1",
        },
      ],
      credentials: [
        {
          of: "serve",
          kind: "tls-certificate",
          expiresAt: "2026-12-24T00:00:00.000Z",
          state: "soon",
        },
        {
          of: "build-0",
          kind: "enrollment-token",
          expiresAt: "2026-12-10T00:00:00.000Z",
          state: "expired",
        },
        {
          of: "serve",
          kind: "admin-token",
          expiresAt: "2027-06-01T00:00:00.000Z",
          state: "ok",
        },
      ],
      fingerprint: "b".repeat(64),
      startedAt: observedAt,
      finishedAt: observedAt,
      ...drift,
    },
    backups: {
      backups: backups.map((b) => ({
        ...b,
        version: VERSION,
        memberId: MEMBER_ID,
        machineId: "7d1f0a52-0000-4000-8000-00000000c001",
        size: 5_400_000,
        sha256: HASH,
        keyId: "k1",
        workers: ["build-0"],
      })),
      unreadable: 0,
      listedAt: observedAt,
    },
  }, observedAt);
}

/** aster-revisions' newest destroy plan of a cluster, holding the cluster's own. */
export function destroyPlan(
  cluster: string,
  status: "planned" | "nothing" = "planned",
  fingerprint = "d".repeat(64),
  over: Record<string, unknown> = {},
) {
  return rev("destroyPlan", `destroy-plan-${cluster}`, {
    cluster,
    runId: null,
    status,
    fingerprint,
    plan: {
      simulated: true,
      environment: "development",
      cluster,
      destroyed: false,
      status,
      machines: status === "nothing" ? [] : [
        {
          role: "serve",
          worker: null,
          pool: "serve",
          ordinal: 0,
          vmName: `${cluster}-serve-0`,
          providerId: "vm-1",
          state: "running",
          action: "delete",
          revokeTokens: false,
          reason: "",
        },
        {
          role: "worker",
          worker: "general-0",
          pool: "general",
          ordinal: 0,
          vmName: `${cluster}-general-0`,
          providerId: "vm-2",
          state: "running",
          action: "delete",
          revokeTokens: true,
          reason: "",
        },
      ],
      member: {
        name: cluster,
        memberId: status === "nothing" ? null : MEMBER_ID,
        action: status === "nothing" ? "none" : "remove",
        joinReservations: 0,
      },
      kept: ["state directory", "persistent data"],
      fingerprint,
      plannedAt: "2026-12-18T00:40:00.000Z",
      ...over,
    },
    plannedAt: "2026-12-18T00:40:00.000Z",
  }, "2026-12-18T00:40:00.000Z");
}

type EnvironmentRow = Record<string, unknown> & {
  cluster: string;
  status: string;
};

/** The machines of a cluster with one worker, by what became of each. */
export const outcomes = (
  cluster: string,
  serve: string | null,
  worker: string | null,
) =>
  [["serve", "serve-0", serve], ["build-0", "build-0", worker]].map((
    [name, vm, result],
  ) => ({
    name,
    vmName: `${cluster}-${vm}`,
    providerIdBefore: null,
    providerId: result && result !== "missing" && result !== "pending"
      ? `vm-${cluster}-${vm}`
      : null,
    result,
  }));

/** aster-revisions' record of one environment apply. */
export function environmentRun(
  environment: string,
  runId: string,
  status: string,
  clusters: EnvironmentRow[],
  version = 1,
  over: Record<string, unknown> = {},
) {
  const startedAt = "2026-12-18T01:00:00.000Z";
  const done = "2026-12-18T01:20:00.000Z";
  return rev(
    "environmentRun",
    `environment-run-${environment}-${runId}`,
    {
      environment,
      runId,
      status,
      fingerprint: null,
      clusters: clusters.map((c) => ({
        revision: 1,
        digest: HASH,
        runId: null,
        reason: "",
        phase: null,
        planFingerprint: null,
        simulated: null,
        machines: outcomes(c.cluster, null, null),
        ...c,
      })),
      startedAt,
      finishedAt: status === "running" ? null : done,
      ...over,
    },
    status === "running" ? startedAt : done,
    version,
  );
}

/** aster-revisions' record of one environment plan. */
export function environmentPlan(
  environment: string,
  runId: string,
  status: string,
  clusters: EnvironmentRow[],
  over: Record<string, unknown> = {},
) {
  const startedAt = "2026-12-18T00:50:00.000Z";
  return rev("environmentPlan", `environment-plan-${environment}-${runId}`, {
    environment,
    runId,
    status,
    fingerprint: status === "planned" || status === "partial"
      ? "e".repeat(64)
      : null,
    clusters: clusters.map((c) => ({
      revision: 1,
      digest: HASH,
      runId: null,
      reason: "",
      fingerprint: null,
      machines: [],
      ...c,
    })),
    startedAt,
    finishedAt: status === "planning" ? null : "2026-12-18T00:55:00.000Z",
    ...over,
  }, startedAt);
}
