/**
 * The revisions acceptance: a standalone and a distributed spec, each
 * proposed to `aster-revisions`, refused once by the provider's catalog,
 * planned, applied and refreshed through the shipped Aster workflows, then
 * given a second revision. Every row runs in the cluster package's sandbox
 * and its bench, through the swamp CLI:
 *
 * - `nox: …`, `ssh: …`: the simulation (fixture.ts), each provider rig;
 * - `nox: environment`: two standalone clusters through the environment
 *   workflows, one of which cannot reach its Hub;
 * - `live: …`: the cluster's live mode (live_fixture.ts): a real Hub serve
 *   runs the workflows, the member is real, the provider is the Nox rig.
 *
 *     deno run --cached-only --allow-read --allow-write --allow-env \
 *       --allow-net=127.0.0.1 --allow-run check_revisions.ts [<row> ...]
 *
 * After every row the audit reads what swamp printed and everything under
 * the management repo's `.swamp` (data, runs, logs) for every secret of the
 * bench. revisions_acceptance_test.ts runs it. It needs what the cluster's
 * acceptance needs (bubblewrap, sshd, the pinned swamp and `@swamp/ssh`, a
 * cached sign-in).
 */
import assert from "node:assert/strict";
import { insideSandbox } from "../provider/contract/ssh_harness.ts";
import { runGroups } from "../swamp/test_plan.ts";
import { pinnedArchive } from "../swamp/serve/check_member.ts";
import { release } from "../swamp/serve/state.ts";
import { distributed as clusterPools } from "../swamp/cluster/acceptance.ts";
import {
  Audit,
  generateTlsKey,
  walk,
  WHOLE_KEY,
} from "../swamp/cluster/audit.ts";
import { offline } from "../swamp/cluster/check_acceptance.ts";
import { Fixture, openBench, VAULT } from "../swamp/cluster/fixture.ts";
import {
  json,
  LiveBench,
  LiveCase,
  printed as livePrinted,
  run,
} from "../swamp/cluster/live_fixture.ts";
import type { ProviderRig, RigKind } from "../swamp/cluster/rigs.ts";
import { newest } from "../swamp/serve/state.ts";
import {
  type LifecycleRow,
  lifecycleRows,
  type Rowed,
} from "./check_lifecycle.ts";

const here = (file: string) => new URL(file, import.meta.url);
const TOPOLOGIES = ["standalone", "distributed"] as const;
/** The row of the environment workflows: {@link environmentRow}. */
const ENVIRONMENT = "nox: environment";
type Topology = typeof TOPOLOGIES[number];
export const simKinds: RigKind[] = ["nox", "ssh"];
export const rowNames = [
  ...simKinds.flatMap((k) => TOPOLOGIES.map((t) => k + ": " + t)),
  ...TOPOLOGIES.map((t) => "live: " + t),
  ENVIRONMENT,
  ...Object.keys(lifecycleRows),
];
/** What each row proves, for the test names. */
export const rowTitle = (name: string) =>
  lifecycleRows[name]
    ? lifecycleRows[name].title
    : name === ENVIRONMENT
    ? "one cluster verified, then a second created from the template and " +
      "planned with it; its Hub down, the first still verifies; a stale " +
      "plan refuses each cluster on its own; the retry reuses"
    : "catalog refusal, plan and apply by revision, refresh leaves desired " +
      "state alone, a second revision, the narrow destroy and its repeat";

export interface RowLine {
  name: string;
  ok: boolean;
  ms: number;
  error?: string;
  /** Files the audit read under the repo's .swamp. */
  audited?: number;
  /** The run records the row's applies left, for the test. */
  runs?: { revision: number; status: string; simulated: boolean | null }[];
}

/** The Aster sources a repo needs for the revisions behavior. */
const ASTER_FILES = [
  "revisions.ts",
  "revision.ts",
  "store.ts",
  "lifecycle.ts",
  "propose.ts",
  "environment.ts",
  "settings.ts",
  "size_class.ts",
  "template.ts",
  "purge.ts",
  "provider_guide.ts",
  "providers.ts",
  "tls.ts",
  "cli.ts",
  // What connecting a provider shares with the setup.
  "setup.ts",
  "schedule.ts",
  "themes.ts",
  "themes_packaged.ts",
  "theme_seal.ts",
  "vault_ref.ts",
];
const WORKFLOWS = [
  "aster-cluster-plan",
  "aster-cluster-apply",
  "aster-cluster-refresh",
  "aster-cluster-scale-plan",
  "aster-cluster-scale",
  "aster-cluster-repair",
  "aster-cluster-backup",
  "aster-cluster-restore",
  "aster-cluster-upgrade-plan",
  "aster-cluster-upgrade",
  "aster-cluster-rotate-plan",
  "aster-cluster-rotate",
  "aster-cluster-public",
  "aster-cluster-private",
  "aster-fleet-refresh",
  "aster-cluster-destroy-plan",
  "aster-cluster-destroy",
  "aster-environment-create",
  "aster-environment-plan",
  "aster-environment-apply",
];
export const REVISIONS = "aster-revisions";

/** The swamp commands a row makes, simulated or through the Hub serve. */
export interface Driver extends Cli {
  live: boolean;
  rig: ProviderRig;
  /** The cluster behavior and the cluster's name in its identity. */
  cluster: string;
  clusterName: string;
}

/** swamp in the management repo. */
export interface Cli {
  /** `swamp <args> --json`; `expect: "fail"` asserts it fails. */
  swamp(args: string[], expect?: "ok" | "fail" | "any"): Promise<{
    ok: boolean;
    out: string;
    value: unknown;
  }>;
  /** `swamp data query <predicate> --select <select>` in the repo. */
  query(predicate: string, select?: string): Promise<unknown[]>;
}

const parsed = (out: string) => {
  try {
    return json(out);
  } catch {
    return null;
  }
};

export async function latest(d: Cli, behavior: string, name: string) {
  const found = await d.query(
    `model("${behavior}") && name == "${name}"`,
    '{"version": version, "content": content}',
  ) as { version: number; content: Record<string, unknown> }[];
  return found.toSorted((a, b) => b.version - a.version)[0]?.content ?? null;
}

/** Every desired-state record of the cluster: name, version, content. */
async function desiredState(d: Driver) {
  const found = await d.query(
    `model("${REVISIONS}") && specName in ["revision", "authoritative", ` +
      `"staged", "plan", "run"] && name.contains("-${d.cluster}-") || ` +
      `model("${REVISIONS}") && name in ["authoritative-${d.cluster}", ` +
      `"staged-${d.cluster}"]`,
    '{"name": name, "version": version, "content": content}',
  ) as { name: string; version: number }[];
  return JSON.stringify(
    found.toSorted((a, b) =>
      a.name.localeCompare(b.name) || a.version - b.version
    ),
  );
}

export async function propose(
  d: Cli & { cluster: string },
  spec: unknown,
  expect: "ok" | "fail" = "ok",
) {
  return await d.swamp([
    "behavior",
    "run",
    REVISIONS,
    "propose",
    "--input",
    "cluster=" + d.cluster,
    "--input",
    "spec:json=" + JSON.stringify(spec),
  ], expect);
}

/** One workflow run to its end: its ID and status. */
export async function workflow(
  d: Cli,
  name: string,
  inputs: Record<string, unknown>,
) {
  const r = await d.swamp([
    "workflow",
    "run",
    "@ehazlett/aster/" + name,
    ...Object.entries(inputs).flatMap(([k, v]) => [
      "--input",
      typeof v === "string" ? k + "=" + v : k + ":json=" + JSON.stringify(v),
    ]),
  ], "any");
  const id = (r.value as { id?: string } | null)?.id;
  assert(id, name + " printed no run: " + r.out.slice(-3000));
  const history = (await d.swamp(["workflow", "history", "get", id]))
    .value as { status: string };
  return { id, status: history.status };
}

/** The spec of a row, in the rig's sizes. */
function specOf(d: Driver, topology: Topology) {
  const { name: poolClass } = d.rig.poolClass;
  return {
    environment: "sandbox",
    name: d.clusterName,
    topology,
    provider: d.rig.behavior,
    // Standalone by size class, distributed by sizes: both spellings.
    serve: topology === "standalone"
      ? { sizeClass: serveClass(d.rig) }
      : { ...d.rig.serve },
    ...topology === "distributed"
      ? {
        workerPools: clusterPools.pools.map((p) => ({
          name: p.name,
          replicas: p.replicas,
          labels: p.labels,
          sizeClass: poolClass,
        })),
      }
      : {},
  };
}
/** The spec of a lifecycle row, with these pools in the rig's pool class. */
const pooled = (d: Driver) => (pools: LifecycleRow["pools"]) => ({
  environment: "sandbox",
  name: d.clusterName,
  topology: "distributed",
  provider: d.rig.behavior,
  serve: { ...d.rig.serve },
  workerPools: pools.map((p) => ({ ...p, sizeClass: d.rig.poolClass.name })),
});
async function lifecycleRow(d: Driver, line: RowLine, on: Rowed) {
  await d.swamp(["behavior", "run", d.rig.behavior, "capabilities"]);
  await lifecycleRows[line.name].run({ d, ...on, spec: pooled(d) });
  await listRuns(d, line);
}
const serveClass = (rig: ProviderRig) => "serve-" + rig.kind;

/** The size classes a rig's rows use, as `aster-setup` would make them. */
function sizeClasses(rig: ProviderRig) {
  const { name, ...pool } = rig.poolClass;
  return [{ name: serveClass(rig), ...rig.serve }, { name, ...pool }];
}

const WORKERS = ["general-0", "build-0", "build-1", "deploy-0"];

async function row(d: Driver, topology: Topology, line: RowLine) {
  const equal: typeof assert.equal = assert.equal;
  const spec = specOf(d, topology);
  await d.swamp(["behavior", "run", d.rig.behavior, "capabilities"]);

  // The catalog refusal: more CPUs than the provider makes. No revision.
  const tooBig = {
    ...spec,
    serve: {
      cpus: 64,
      memoryMb: d.rig.serve.memoryMb,
      diskGb: d.rig.serve.diskGb,
    },
  };
  const refused = await propose(d, tooBig, "fail");
  assert.match(
    refused.out,
    new RegExp(
      "catalog: spec\\.serve needs 64 CPUs, .* provider " + d.rig.behavior +
        " makes at most",
    ),
  );
  equal(await latest(d, REVISIONS, "authoritative-" + d.cluster), null);

  // Revision 1.
  await propose(d, spec);
  const auth = await latest(d, REVISIONS, "authoritative-" + d.cluster);
  equal(auth?.revision, 1);
  equal(auth?.state, "present");

  // Plan: by revision, and nothing made.
  const plan = await workflow(d, "aster-cluster-plan", { cluster: d.cluster });
  equal(plan.status, "succeeded");
  const planned = await latest(d, REVISIONS, `plan-${d.cluster}-1`) as {
    status: string;
    runId: string;
    fingerprint: string;
    proposal: {
      action: string;
      simulated: boolean;
      serve: { execution: string };
      workers: { name: string; action: string }[];
    };
  };
  equal(planned.status, "planned");
  equal(planned.runId, plan.id);
  equal(planned.proposal.action, "create");
  equal(planned.proposal.simulated, !d.live);
  equal(
    planned.proposal.serve.execution,
    topology === "standalone" ? "local" : "remote-only",
  );
  assert.deepEqual(
    planned.proposal.workers.map((w) => w.name).toSorted(),
    topology === "standalone" ? [] : WORKERS.toSorted(),
  );
  assert.deepEqual(await d.rig.creates(), []);
  equal(await d.rig.made(), 0);

  // Apply with the reviewed plan's fingerprint: verified, by revision, and
  // every phase of the cluster recorded this run's ID.
  const apply = await workflow(d, "aster-cluster-apply", {
    cluster: d.cluster,
    fingerprint: planned.fingerprint,
  });
  const ran = await latest(d, REVISIONS, `run-${d.cluster}-${apply.id}`) as {
    status: string;
    revision: number;
    runId: string;
    phase: string;
    reason: string;
    fingerprint: string;
    simulated: boolean;
    finishedAt: string | null;
  };
  equal(ran.status, "verified", ran.reason);
  equal(apply.status, "succeeded");
  equal(ran.revision, 1);
  equal(ran.phase, "finalize");
  equal(ran.fingerprint, planned.fingerprint);
  equal(ran.simulated, !d.live);
  assert(ran.finishedAt);
  const finalize = await latest(d, d.cluster, "finalize-" + apply.id) as {
    status: string;
    applyRunId: string;
  };
  equal(finalize.status, "verified");
  equal(finalize.applyRunId, apply.id);
  const made = await d.rig.made();
  assert(made >= 1);

  // Refresh: an observation; desired state as it was, record for record.
  const before = await desiredState(d);
  const refresh = await workflow(d, "aster-cluster-refresh", {
    cluster: d.cluster,
  });
  equal(refresh.status, "succeeded");
  equal(await desiredState(d), before);
  const seen = await latest(d, REVISIONS, "observation-" + d.cluster) as {
    revision: number;
    inspection: {
      serve: { bound: boolean; state: string };
      workers: { name: string; bound: boolean; healthy: boolean | null }[];
    };
  };
  equal(seen.revision, 1);
  equal(seen.inspection.serve.bound, true);
  assert.deepEqual(
    seen.inspection.workers.filter((w) => w.bound && w.healthy).map((w) =>
      w.name
    ).toSorted(),
    topology === "standalone" ? [] : WORKERS.toSorted(),
  );

  if (topology === "standalone") {
    // Revision 2 halves the serve's memory: the catalog has it, the cluster
    // refuses it (a resize is phase 6's), and the refusal is recorded.
    const smaller = {
      ...spec,
      serve: { ...d.rig.serve, memoryMb: d.rig.serve.memoryMb / 2 },
    };
    await propose(d, smaller);
    equal(
      (await latest(d, REVISIONS, "authoritative-" + d.cluster))?.revision,
      2,
    );
    // An apply of revision 1, no longer authoritative, stops before anything.
    const stale = await workflow(d, "aster-cluster-apply", {
      cluster: d.cluster,
      revision: 1,
    });
    equal(stale.status, "failed");
    equal(await latest(d, REVISIONS, `run-${d.cluster}-${stale.id}`), null);
    const replan = await workflow(d, "aster-cluster-plan", {
      cluster: d.cluster,
    });
    equal(replan.status, "failed");
    const refusedPlan = await latest(d, REVISIONS, `plan-${d.cluster}-2`) as {
      status: string;
      reason: string;
    };
    equal(refusedPlan.status, "refused");
    assert.match(refusedPlan.reason, /the serve's identity changed/);
    // Revision 3 is the first spec again: applied, the machine reused.
    await propose(d, spec);
    equal(
      (await latest(d, REVISIONS, "authoritative-" + d.cluster))?.revision,
      3,
    );
    const again = await workflow(d, "aster-cluster-apply", {
      cluster: d.cluster,
    });
    const third = await latest(
      d,
      REVISIONS,
      `run-${d.cluster}-${again.id}`,
    ) as {
      status: string;
      revision: number;
      reason: string;
    };
    equal(third.status, "verified", third.reason);
    equal(third.revision, 3);
    equal(await d.rig.made(), made);
  } else {
    // Revision 2 adds a label to the build pool: a scale's to change, so it
    // gets no plan.
    const labelled = {
      ...spec,
      workerPools: spec.workerPools!.map((p) =>
        p.name === "build" ? { ...p, labels: { ...p.labels, tier: "fast" } } : p
      ),
    };
    await propose(d, labelled);
    const stale = await workflow(d, "aster-cluster-apply", {
      cluster: d.cluster,
      revision: 1,
    });
    equal(stale.status, "failed");
    equal(await latest(d, REVISIONS, `run-${d.cluster}-${stale.id}`), null);
    const replan = await workflow(d, "aster-cluster-plan", {
      cluster: d.cluster,
      revision: 2,
    });
    equal(replan.status, "failed");
    const second = await latest(d, REVISIONS, `plan-${d.cluster}-2`) as {
      status: string;
      reason: string;
    };
    // The cluster's own reason: a label is a scale's to change.
    equal(second.status, "failed");
    assert.match(second.reason, /cluster-scale/);
    // Revision 1's plan is as it was.
    equal(
      (await latest(d, REVISIONS, `plan-${d.cluster}-1`) as { runId: string })
        .runId,
      plan.id,
    );
  }
  // The narrow destroy: a reviewed plan, a stale fingerprint refused with
  // nothing removed, the destroy of that plan, and a repeat that changes
  // nothing. Desired state goes absent through aster-revisions.
  const destroyPlan = await workflow(d, "aster-cluster-destroy-plan", {
    cluster: d.cluster,
  });
  equal(destroyPlan.status, "succeeded");
  const reviewed = await latest(d, REVISIONS, "destroy-plan-" + d.cluster) as {
    status: string;
    runId: string;
    fingerprint: string;
    plan: { machines: { role: string; action: string }[]; kept: string[] };
  };
  equal(reviewed.status, "planned");
  equal(reviewed.runId, destroyPlan.id);
  assert.deepEqual(
    reviewed.plan.machines.map((m) => m.action),
    reviewed.plan.machines.map(() => "delete"),
  );
  equal(
    reviewed.plan.machines.filter((m) => m.role === "worker").length,
    topology === "standalone" ? 0 : WORKERS.length,
  );
  const owned = await d.rig.owned();
  assert(owned, "no machine held before the destroy");
  const staleDestroy = await workflow(d, "aster-cluster-destroy", {
    cluster: d.cluster,
    fingerprint: "0".repeat(64),
  });
  equal(staleDestroy.status, "failed");
  equal(await d.rig.owned(), owned);
  equal(
    (await latest(d, REVISIONS, "authoritative-" + d.cluster))?.state,
    "present",
  );
  const destroy = await workflow(d, "aster-cluster-destroy", {
    cluster: d.cluster,
    fingerprint: reviewed.fingerprint,
  });
  const destroyed = await latest(
    d,
    REVISIONS,
    `run-${d.cluster}-${destroy.id}`,
  ) as { status: string; kind: string; reason: string; revision: number };
  equal(destroyed.status, "verified", destroyed.reason);
  equal(destroyed.kind, "destroy");
  equal(destroy.status, "succeeded");
  const absent = await latest(d, REVISIONS, "authoritative-" + d.cluster);
  equal(absent?.state, "absent");
  equal(absent?.revision, destroyed.revision);
  equal(await d.rig.owned(), null);
  const journal = await latest(d, d.cluster, "destroy-" + destroy.id) as {
    status: string;
    member: { result: string };
  };
  equal(journal.status, "destroyed");
  equal(journal.member.result, "removed");
  // The repeat: nothing to remove, no new revision, nothing touched.
  const creates = await d.rig.creates();
  const repeatPlan = await workflow(d, "aster-cluster-destroy-plan", {
    cluster: d.cluster,
  });
  equal(repeatPlan.status, "succeeded");
  const nothing = await latest(d, REVISIONS, "destroy-plan-" + d.cluster) as {
    status: string;
    fingerprint: string;
  };
  equal(nothing.status, "nothing");
  const repeat = await workflow(d, "aster-cluster-destroy", {
    cluster: d.cluster,
    fingerprint: nothing.fingerprint,
  });
  equal(repeat.status, "succeeded");
  equal(
    (await latest(d, REVISIONS, "authoritative-" + d.cluster))?.revision,
    absent?.revision,
  );
  assert.deepEqual(await d.rig.creates(), creates);
  // An apply after the destroy is refused before anything.
  const after = await workflow(d, "aster-cluster-apply", {
    cluster: d.cluster,
  });
  equal(after.status, "failed");

  await listRuns(d, line);
}

/** The run records the row left, for the test. */
async function listRuns(d: Driver, line: RowLine) {
  const runs = await d.query(
    `model("${REVISIONS}") && specName == "run" && ` +
      `name.startsWith("run-${d.cluster}-")`,
    '{"version": version, "content": content}',
  ) as {
    content: { revision: number; status: string; simulated: boolean | null };
  }[];
  line.runs = runs.map((r) => ({
    revision: r.content.revision,
    status: r.content.status,
    simulated: r.content.simulated,
  }));
}

/**
 * A Hub for the environment row's second cluster: it knows no member and no
 * token, and answers nothing at all while `down`.
 */
function emptyHub() {
  const hub = {
    down: false,
    url: "",
    server: undefined as Deno.HttpServer<Deno.NetAddr> | undefined,
  };
  hub.server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen: () => {},
  }, async (req) => {
    const { op } = await req.json();
    if (hub.down) return new Response(null, { status: 503 });
    return Response.json({
      hub: "test-hub",
      data: op === "federation.token.list"
        ? { tokens: [] }
        : { now: new Date().toISOString(), member: null },
    });
  });
  hub.url = "http://127.0.0.1:" + hub.server.addr.port;
  return hub;
}

/**
 * The environment workflows. The bench's own cluster is one of the
 * environment; the other is made by aster-environment-create, and its Hub
 * goes down before it is applied, so it never reaches a machine.
 */
async function environmentRow(
  d: Driver,
  line: RowLine,
  hub: ReturnType<typeof emptyHub>,
) {
  const equal: typeof assert.equal = assert.equal;
  const environment = "sandbox";
  const other = "other";
  type Machine = { name: string; providerId: string; result: string };
  type Run = {
    status: string;
    fingerprint: string | null;
    clusters: {
      cluster: string;
      status: string;
      runId: string | null;
      revision: number;
      reason: string;
      simulated: boolean | null;
      machines: Machine[];
    }[];
  };
  const apply = async (fingerprint = "") => {
    const run = await workflow(d, "aster-environment-apply", {
      environment,
      ...fingerprint ? { fingerprint } : {},
    });
    const record = await latest(
      d,
      REVISIONS,
      `environment-run-${environment}-${run.id}`,
    ) as Run | null;
    assert(record, "no environment run record of " + run.id);
    const of = (name: string) =>
      record.clusters.find((c) => c.cluster === name)!;
    return { ...run, record, mine: of(d.cluster), other: of(other) };
  };
  await d.swamp(["behavior", "run", d.rig.behavior, "capabilities"]);
  const mine = specOf(d, "standalone");
  const serve = mine.serve;

  // An environment of one cluster: verified, by the cluster's own run.
  await propose(d, mine);
  const first = await apply();
  equal(first.record.status, "verified", first.mine.reason);
  equal(first.status, "succeeded");
  equal(first.mine.machines[0].result, "created");
  const own = await latest(
    d,
    REVISIONS,
    `run-${d.cluster}-${first.mine.runId}`,
  );
  equal(own?.status, "verified");
  equal(own?.environmentRunId, first.id);
  const { providerId } = first.mine.machines[0];
  equal(providerId, await d.rig.owned());
  const creates = await d.rig.creates();

  // A second cluster from the template, planned with the first.
  const create = await workflow(d, "aster-environment-create", {
    environment,
    clusters: [{
      cluster: other,
      spec: {
        name: other,
        topology: "standalone",
        provider: d.rig.behavior,
        serve,
      },
    }],
  });
  const planned = await latest(
    d,
    REVISIONS,
    `environment-plan-${environment}-${create.id}`,
  ) as {
    status: string;
    fingerprint: string;
    clusters: {
      cluster: string;
      status: string;
      reason: string;
      machines: { action: string }[];
    }[];
  };
  equal(planned?.status, "planned", JSON.stringify(planned?.clusters));
  equal(create.status, "succeeded");
  assert.deepEqual(
    planned.clusters.map((c) => [c.cluster, c.machines[0].action]),
    [[d.cluster, "reuse"], [other, "create"]],
  );

  // The reviewed plan applied with the second cluster's Hub down: the first
  // verifies all the same, and the run says which did not and why.
  hub.down = true;
  const partial = await apply(planned.fingerprint);
  equal(partial.record.status, "partial", JSON.stringify(partial.record));
  equal(partial.status, "failed");
  equal(partial.record.fingerprint, planned.fingerprint);
  equal(partial.mine.status, "verified", partial.mine.reason);
  equal(partial.mine.machines[0].result, "reused");
  equal(partial.mine.machines[0].providerId, providerId);
  equal(partial.other.status, "pending");
  assert.match(partial.other.reason, /Hub unavailable/);
  equal(partial.other.machines[0].result, "missing");
  assert(partial.other.runId && partial.other.runId !== partial.mine.runId);

  // A newer revision of the second cluster: under the old plan it is refused
  // before it starts, and the first cluster still goes by its own plan.
  await d.swamp([
    "behavior",
    "run",
    REVISIONS,
    "propose",
    "--input",
    "cluster=" + other,
    "--input",
    "spec:json=" + JSON.stringify({
      environment,
      name: other,
      topology: "standalone",
      provider: d.rig.behavior,
      serve: { ...d.rig.serve, memoryMb: d.rig.serve.memoryMb / 2 },
    }),
  ]);
  const stale = await apply(planned.fingerprint);
  equal(stale.status, "failed");
  equal(stale.other.status, "refused");
  equal(stale.other.runId, null);
  assert.match(stale.other.reason, /reviewed plan is of revision 1/);
  equal(stale.mine.status, "verified", stale.mine.reason);

  // The second one destroyed: nothing of it is listed or kept but the count of
  // its name's members, and the first is as it was.
  hub.down = false;
  const plan = await workflow(d, "aster-cluster-destroy-plan", {
    cluster: other,
  });
  equal(plan.status, "succeeded");
  const reviewed = await latest(d, REVISIONS, "destroy-plan-" + other);
  const destroy = await workflow(d, "aster-cluster-destroy", {
    cluster: other,
    fingerprint: reviewed!.fingerprint,
  });
  equal(destroy.status, "succeeded");
  const left = await d.query(
    `model("${REVISIONS}") && name.contains("-${other}") || ` +
      `name == "cluster-${other}" || model("${other}") && ` +
      `specName in ["initialization", "destroy", "apply"]`,
    "name",
  );
  assert.deepEqual(left, []);
  equal(
    (await latest(d, REVISIONS, "authoritative-" + d.cluster))?.state,
    "present",
  );

  // Nothing was made but the first cluster's one machine, ever.
  assert.deepEqual(await d.rig.creates(), creates);
  equal(await d.rig.owned(), providerId);
  line.runs = [first, partial, stale].map((r) => ({
    revision: r.mine.revision,
    status: r.mine.status,
    simulated: r.mine.simulated,
  }));
}

/** Install the Aster sources, workflows and behaviors in a repo. */
export async function installAster(
  repo: { dir: string; addFiles(dir: string, files: URL[]): Promise<void> },
  define: (type: string, name: string, args: unknown) => Promise<void>,
  rigs: ProviderRig[],
) {
  await repo.addFiles("aster", ASTER_FILES.map((f) => here("./" + f)));
  await repo.addFiles("provider/contract", [
    here("../provider/contract/setup.ts"),
  ]);
  for (const name of WORKFLOWS) {
    await Deno.copyFile(
      here("../../workflows/aster/" + name + ".yaml"),
      repo.dir + "/workflows/workflow-" + name + ".yaml",
    );
  }
  await define("@ehazlett/aster/revisions", REVISIONS, {});
  const made = new Set<string>();
  for (const rig of rigs) {
    for (const c of sizeClasses(rig)) {
      if (made.has(c.name)) continue;
      made.add(c.name);
      await define("@ehazlett/aster/size-class", "aster-size-" + c.name, c);
    }
  }
  return [...made];
}

/** Audit what swamp printed and the repo's data, runs and logs. */
async function audit(
  secrets: Record<string, string>,
  printed: string[],
  root: string,
) {
  const a = new Audit();
  for (const [name, value] of Object.entries(secrets)) a.add(name, value);
  const all = printed.join("\n");
  a.check(all, "what swamp printed");
  assert(!WHOLE_KEY.test(all), "a private key is in what swamp printed");
  let files = 0;
  for await (const path of walk(root + "/.swamp")) {
    const content = new TextDecoder("latin1").decode(await Deno.readFile(path));
    a.check(content, path);
    files++;
  }
  return { files, audit: a };
}

/** The swamp CLI in a repo: what it prints goes to `printed` too. */
export function repoCli(repo: { dir: string }, printed: string[]): Cli {
  const swamp: Cli["swamp"] = async (args, expect = "ok") => {
    const result = await new Deno.Command("swamp", {
      cwd: repo.dir,
      args: [...args, "--json"],
      signal: AbortSignal.timeout(900000),
      stdin: "null",
    }).output();
    const out = new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr);
    printed.push(out);
    if (expect !== "any" && result.success !== (expect === "ok")) {
      throw new Error(
        "swamp " + args.slice(0, 4).join(" ") + " exited " + result.code +
          "\n" + out.slice(-4000),
      );
    }
    return {
      ok: result.success,
      out,
      value: parsed(new TextDecoder().decode(result.stdout)),
    };
  };
  return {
    swamp,
    query: async (predicate, select = "content") =>
      ((await swamp(["data", "query", predicate, "--select", select]))
        .value as { results: unknown[] }).results,
  };
}

async function simulated(kind: RigKind, names: string[]) {
  const base = Deno.env.get("TMPDIR")!;
  await offline();
  const bench = await openBench(base, { key: await generateTlsKey() });
  const { repo } = bench;
  const printed: string[] = [];
  const { swamp: cli, query } = repoCli(repo, printed);
  let classes: string[] = [];
  let failed = false;
  try {
    for (const name of names) {
      const environment = name === ENVIRONMENT;
      const lifecycle = lifecycleRows[name];
      const topology = environment || lifecycle
        ? "standalone"
        : name.slice(kind.length + 2) as Topology;
      const hub = environment ? emptyHub() : undefined;
      const line: RowLine = { name, ok: true, ms: 0 };
      const started = performance.now();
      let f: Fixture | undefined;
      try {
        f = await Fixture.open(
          bench,
          kind,
          undefined,
          undefined,
          lifecycle
            ? {
              execution: "remote-only",
              pools: lifecycle.pools,
              upTo: lifecycle.upTo,
            }
            : topology === "distributed"
            ? clusterPools
            : undefined,
        );
        if (!classes.length) {
          classes = await installAster(
            repo,
            (t, n, a) => repo.define(t, n, a),
            [f.rig],
          );
          for (const c of classes) {
            await cli(["behavior", "run", "aster-size-" + c, "record"]);
          }
        }
        const cluster = "cluster-" + f.n;
        await cli([
          "behavior",
          "create",
          "@ehazlett/swamp/cluster",
          cluster,
          "--global-arg",
          "stateDir=" + f.root,
        ]);
        const driver: Driver = {
          live: false,
          rig: f.rig,
          cluster,
          clusterName: "dev",
          swamp: cli,
          query,
        };
        if (hub) {
          const { behavior: _, ...entry } = f.rig.entry;
          await repo.define(
            "@ehazlett/aster/cluster-template",
            "aster-cluster-template",
            {
              stateRoot: f.dir + "/clusters",
              hub: hub.url,
              hubName: "test-hub",
              memberToken: {
                club: { vault: VAULT, key: "serve-club" },
                signin: { vault: VAULT, key: "serve-signin" },
              },
              tlsVault: VAULT,
              profiles: { stable: release.version },
              providers: { [f.rig.behavior]: entry },
            },
          );
          await environmentRow(driver, line, hub);
        } else if (lifecycle) await lifecycleRow(driver, line, { f });
        else await row(driver, topology, line);
      } catch (error) {
        line.ok = false;
        line.error = String((error as Error).stack ?? error).slice(0, 4000);
        const report = await cli([
          "report",
          "get",
          "@swamp/workflow-summary",
          "--workflow",
          environment
            ? "@ehazlett/aster/aster-environment-apply"
            : "@ehazlett/aster/aster-cluster-apply",
        ], "any").catch(() => null);
        if (report) line.error += "\n" + report.out.slice(-2500);
      }
      try {
        await f?.rig.flush();
        const result = await audit(bench.secrets, printed, repo.dir);
        line.audited = result.files;
        if (result.audit.find(JSON.stringify(line))) {
          line.ok = false;
          line.error = "a secret is in a failure";
        }
      } catch (error) {
        line.ok = false;
        line.error = String((error as Error).message).slice(0, 500) + "\n" +
          (line.error ?? "");
      }
      await hub?.server?.shutdown();
      await f?.close().catch(() => {});
      line.ms = Math.round(performance.now() - started);
      failed ||= !line.ok;
      console.log(JSON.stringify(line));
    }
  } finally {
    await bench.sshd.stop();
  }
  if (failed) Deno.exit(1);
}

async function live(archive: string, next: string, names: string[]) {
  const base = Deno.env.get("TMPDIR")!;
  await offline();
  const bench = await LiveBench.open(
    base,
    archive,
    next === "-" ? undefined : next,
  );
  const cases: Record<string, LiveCase> = {};
  let failed = false;
  try {
    // Every row's cluster, and Aster, before the Hub starts: a serve loads
    // its definitions at start.
    for (const name of names) {
      cases[name] = await LiveCase.open(
        bench,
        lifecycleRows[name]
          ? { execution: "remote-only", pools: lifecycleRows[name].pools }
          : name === "live: distributed"
          ? clusterPools
          : undefined,
      );
    }
    const classes = await installAster(
      bench.repo,
      (t, n, a) => bench.repo.define(t, n, a),
      Object.values(cases).map((c) => c.rig),
    );
    await bench.startHub();
    const hub = async (
      args: string[],
      expect: "ok" | "fail" | "any" = "ok",
    ) => {
      const r = await bench.hub(args, "any");
      if (expect !== "any" && r.success !== (expect === "ok")) {
        throw new Error(
          "swamp " + args.slice(0, 4).join(" ") + " via the Hub exited " +
            r.code + "\n" + r.out.slice(-3000) + r.err.slice(-3000),
        );
      }
      return { ok: r.success, out: r.out + r.err, value: parsed(r.out) };
    };
    for (const c of classes) {
      await hub(["behavior", "run", "aster-size-" + c, "record"]);
    }
    for (const name of names) {
      const c = cases[name];
      const topology = name.slice("live: ".length) as Topology;
      const line: RowLine = { name, ok: true, ms: 0 };
      const started = performance.now();
      try {
        await c.begin();
        await bench.relay.up();
        const query = async (predicate: string, select = "content") => {
          const r = await run("swamp", [
            "data",
            "query",
            predicate,
            "--select",
            select,
            "--json",
          ], { cwd: bench.repo.dir });
          return json(r.out).results as unknown[];
        };
        const driver: Driver = {
          live: true,
          rig: c.rig,
          cluster: c.cluster,
          clusterName: "live-" + c.n,
          swamp: hub,
          query,
        };
        if (lifecycleRows[name]) await lifecycleRow(driver, line, { c });
        else await row(driver, topology, line);
      } catch (error) {
        line.ok = false;
        line.error = String((error as Error).stack ?? error).slice(0, 4000);
        const report = await hub([
          "report",
          "get",
          "@swamp/workflow-summary",
          "--workflow",
          "@ehazlett/aster/aster-cluster-apply",
        ], "any").catch(() => null);
        if (report) line.error += "\n" + report.out.slice(-2500);
        if (Object.keys(c.machineDirs).length) {
          line.error += "\n" + await c.diagnose().catch((e) => String(e));
        }
      }
      try {
        await c.rig.flush();
        const result = await audit(bench.secrets, livePrinted, bench.repo.dir);
        line.audited = result.files;
        if (result.audit.find(JSON.stringify(line))) {
          line.ok = false;
          line.error = "a secret is in a failure";
        }
      } catch (error) {
        line.ok = false;
        line.error = String((error as Error).message).slice(0, 500) + "\n" +
          (line.error ?? "");
      }
      await c.end().catch(() => {});
      line.ms = Math.round(performance.now() - started);
      failed ||= !line.ok;
      console.log(JSON.stringify(line));
    }
  } finally {
    await bench.close();
  }
  if (failed) Deno.exit(1);
}

/** Run the rows: one sandbox per simulated rig, one for the live rows. */
export async function runRows(names: string[]) {
  const groups: string[][] = [];
  // Each in a sandbox of its own: they are the long ones.
  const lifecycle = names.filter((n) => lifecycleRows[n]);
  for (const n of lifecycle) {
    groups.push(
      n.startsWith("live: ")
        ? [await pinnedArchive(), await pinnedArchive(newest.version), n]
        : ["-", "-", n],
    );
  }
  for (const kind of simKinds) {
    const mine = names.filter((n) =>
      n.startsWith(kind + ": ") && n !== ENVIRONMENT && !lifecycleRows[n]
    );
    if (mine.length) groups.push(["-", "-", ...mine]);
  }
  // In a sandbox of its own: every bench cluster has one name, and the row
  // leaves its clusters present.
  if (names.includes(ENVIRONMENT)) groups.push(["-", "-", ENVIRONMENT]);
  const liveRows = names.filter((n) =>
    n.startsWith("live: ") && !lifecycleRows[n]
  );
  if (liveRows.length) groups.push([await pinnedArchive(), "-", ...liveRows]);
  return await runGroups<RowLine>(here("./check_revisions.ts"), groups);
}

if (import.meta.main) {
  if (insideSandbox()) {
    const [archive, next, ...names] = Deno.args;
    for (const n of names) assert(rowNames.includes(n), "unknown: " + n);
    assert.equal(release.version.length > 0, true);
    if (names[0].startsWith("live: ")) await live(archive, next, names);
    else {
      const kind = simKinds.find((k) => names[0].startsWith(k + ": "))!;
      assert(names.every((n) => n.startsWith(kind + ": ")));
      await simulated(kind, names);
    }
  } else {
    const names = Deno.args.length ? Deno.args : rowNames;
    const result = await runRows(names);
    console.log(result.stdout.trim());
    if (result.code !== 0) {
      console.error(result.stderr.slice(-8000));
      Deno.exit(1);
    }
  }
}
