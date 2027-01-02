import { KEY_CHECK } from "./address.ts";
import { describe, expect, test } from "bun:test";
import type { DataQueryReply, DataRecord } from "@swamp-club/app-sdk";
import {
  activeRunOf,
  CLUSTER_TYPE,
  clusterModels,
  clusterOfRun,
  clusterQuery,
  clusterRows,
  desiredOf,
  formatCount,
  formatSize,
  memberIdOf,
  observedOf,
  operations,
  placementsOf,
  poolCounts,
  replicasOf,
  REVISIONS_TYPE,
  revisionsQuery,
  statusTone,
} from "./clusters.ts";
import {
  appDir,
  apply,
  authoritative,
  client,
  inspect,
  inspection,
  manifest,
  manifestText,
  MEMBER_ID,
  observation,
  plan,
  proposal,
  record,
  revision,
  runRecord,
} from "../testing/fixtures.ts";

/** Both reads through the mock host, as the app sends them. */
async function read(clusters: DataRecord[], revisions: DataRecord[] = []) {
  const c = await client({ clusters, revisions });
  const [a, b] = await Promise.all([
    c.request<DataQueryReply>("data.query", { ...clusterQuery }),
    c.request<DataQueryReply>("data.query", { ...revisionsQuery }),
  ]);
  return { clusters: a.data.results, revisions: b.data.results };
}

async function listed(clusters: DataRecord[], revisions: DataRecord[] = []) {
  const r = await read(clusters, revisions);
  return clusterRows(r.clusters, r.revisions);
}

async function modelOf(
  name: string,
  clusters: DataRecord[],
  revisions: DataRecord[] = [],
) {
  const r = await read(clusters, revisions);
  const m = clusterModels(r.clusters, r.revisions).get(name);
  if (!m) throw new Error(`no model for ${name}`);
  return m;
}

describe("app.yaml", () => {
  test("declares only the reads it uses, the workflows it starts and the one method it runs", () => {
    expect(manifest.capabilities).toEqual([
      "data:read",
      "runs:read",
      "federation:read",
      "clipboard:write",
    ]);
    expect(manifest.run).toEqual([
      "@ehazlett/aster/aster-cluster-create",
      "@ehazlett/aster/aster-cluster-plan",
      "@ehazlett/aster/aster-cluster-apply",
      "@ehazlett/aster/aster-cluster-refresh",
      "@ehazlett/aster/aster-cluster-scale-plan",
      "@ehazlett/aster/aster-cluster-upgrade-plan",
      "@ehazlett/aster/aster-cluster-rotate-plan",
      "@ehazlett/aster/aster-cluster-scale",
      "@ehazlett/aster/aster-cluster-repair",
      "@ehazlett/aster/aster-cluster-backup",
      "@ehazlett/aster/aster-cluster-restore",
      "@ehazlett/aster/aster-cluster-upgrade",
      "@ehazlett/aster/aster-cluster-rotate",
      "@ehazlett/aster/aster-cluster-public",
      "@ehazlett/aster/aster-cluster-private",
      "@ehazlett/aster/aster-cluster-destroy-plan",
      "@ehazlett/aster/aster-cluster-destroy",
      "@ehazlett/aster/aster-cluster-purge",
      "@ehazlett/aster/aster-environment-plan",
      "@ehazlett/aster/aster-environment-apply",
    ]);
    expect(manifest.methods).toEqual([{
      behavior: "aster-revisions",
      type: "@ehazlett/aster/revisions",
      methods: ["propose"],
    }, {
      behavior: KEY_CHECK.behavior,
      type: KEY_CHECK.type,
      methods: [KEY_CHECK.method],
    }, {
      behavior: "aster-providers",
      type: "@ehazlett/aster/providers",
      methods: ["look", "check", "connect", "replaceCredential", "remove"],
    }]);
    expect(manifest.platform).toBe("1.11");
  });

  test("each workflow and method grant carries a comment saying why", () => {
    const lines = manifestText.split("\n");
    for (const name of manifest.run ?? []) {
      const at = lines.findIndex((l) => l.trim() === `- "${name}"`);
      expect({ name, commented: lines[at - 1]?.trim().startsWith("#") })
        .toEqual({ name, commented: true });
    }
    const at = lines.findIndex((l) =>
      l.trim() === "- behavior: aster-revisions"
    );
    expect(lines[at - 1]?.trim().startsWith("#")).toBe(true);
  });

  test("each capability carries a comment saying why", () => {
    const lines = manifestText.split("\n");
    for (const cap of manifest.capabilities) {
      const at = lines.findIndex((l) => l.trim() === `- ${cap}`);
      expect({ cap, commented: lines[at - 1]?.trim().startsWith("#") })
        .toEqual({ cap, commented: true });
    }
  });

  test("a write or a read outside the grant is refused by the mock host", async () => {
    const c = await client();
    for (
      const [type, payload] of [
        ["workflow.run", {
          workflowIdOrName: "@ehazlett/aster/aster-setup",
        }],
        ["model.method.run", {
          modelIdOrName: "aster-revisions",
          methodName: "stage",
        }],
        ["model.method.run", {
          modelIdOrName: "aster-cluster-template",
          methodName: "create",
        }],
        ["worker.list", {}],
        ["model.search", {}],
      ] as const
    ) {
      const refused = await c.request(type, payload)
        .then(() => null, (e: { code?: string }) => e.code);
      expect({ type, refused }).toEqual({
        type,
        refused: "app_capability_denied",
      });
    }
  });
});

describe("cluster list through the mock host", () => {
  test("no clusters: an empty list", async () => {
    expect(await listed([], [])).toEqual([]);
  });

  test("cluster records alone: one row each, plan and latest apply folded in", async () => {
    const rows = await listed([
      plan("beta"),
      plan("alpha"),
      apply("alpha", "ensure", "progress", "2026-12-18T00:01:00.000Z"),
      apply("alpha", "finalize", "verified", "2026-12-18T00:05:00.000Z"),
      apply("alpha", "smoke", "progress", "2026-12-18T00:04:00.000Z"),
      apply("gamma", "ensure", "blocked", "2026-12-18T00:02:00.000Z"),
    ]);
    expect(rows.map((r) => [r.name, r.status, r.phase])).toEqual([
      ["alpha", "verified", "finalize"],
      ["beta", "planned", null],
      ["gamma", "blocked", "ensure"],
    ]);
    const [alpha, beta, gamma] = rows;
    expect(alpha.provider).toBe("lab");
    expect(alpha.machine).toBe("alpha-serve-0");
    expect(alpha.size).toEqual({ cpus: 2, memoryMb: 4096, diskGb: 40 });
    expect(alpha.updatedAt).toBe("2026-12-18T00:05:00.000Z");
    expect(alpha.simulated).toBe(true);
    // no revision: the plan stands for desired, a standalone serve
    expect(alpha.desiredState).toBeNull();
    expect(alpha.topology).toBe("standalone");
    expect(alpha.serve).toEqual({ desired: 1, observed: 1 });
    expect(beta.action).toBe("create");
    expect(beta.serve).toEqual({ desired: 1, observed: null });
    expect(gamma.size).toBeNull();
    expect(gamma.reason).toBe("provider: unreachable");
  });

  test("standalone cluster with a revision and a refresh", async () => {
    const [row] = await listed(
      [
        plan("solo"),
        apply("solo", "finalize", "verified", "2026-12-18T00:05:00.000Z"),
      ],
      [
        revision("solo", 1, "standalone"),
        authoritative("solo", 1),
        runRecord("solo", "run1", "running", "2026-12-18T00:10:00.000Z", 1),
        runRecord("solo", "run1", "verified", "2026-12-18T00:20:00.000Z", 2),
        observation(
          "solo",
          inspection("solo", "running"),
          "2026-12-18T00:30:00.000Z",
        ),
      ],
    );
    expect(row).toMatchObject({
      name: "solo",
      desiredState: "present",
      topology: "standalone",
      revision: 1,
      status: "verified",
      phase: "finalize",
      activeRunId: null,
      serve: { desired: 1, observed: 1 },
      workers: { desired: null, observed: null },
      updatedAt: "2026-12-18T00:30:00.000Z",
    });
  });

  test("distributed cluster: desired pools against observed workers", async () => {
    const workers = [
      { pool: "build", ordinal: 0 },
      { pool: "build", ordinal: 1 },
      { pool: "test", ordinal: 0 },
    ];
    const clusters = [
      plan("ci", workers),
      inspect(
        "ci",
        inspection("ci", "running", [
          { pool: "build", ordinal: 0, state: "running" },
          { pool: "build", ordinal: 1, state: "running", healthy: false },
          { pool: "test", ordinal: 0, state: "running" },
          { pool: "old", ordinal: 0, state: "stopped" },
        ]),
        "2026-12-18T00:40:00.000Z",
      ),
    ];
    const revisions = [
      revision("ci", 1, "distributed", [{ name: "build", replicas: 1 }]),
      revision("ci", 2, "distributed", [
        { name: "build", replicas: 2 },
        { name: "test", replicas: 1 },
        { name: "gpu", replicas: 1 },
      ]),
      authoritative("ci", 1, "present", 1),
      authoritative("ci", 2, "present", 2),
      // an older refresh: the cluster's own inspect is newer and wins
      observation(
        "ci",
        inspection("ci", "stopped"),
        "2026-12-18T00:30:00.000Z",
      ),
    ];
    const [row] = await listed(clusters, revisions);
    expect(row).toMatchObject({
      topology: "distributed",
      revision: 2,
      serve: { desired: 1, observed: 1 },
      workers: { desired: 4, observed: 2 },
    });
    const m = await modelOf("ci", clusters, revisions);
    const observed = observedOf(m);
    expect(observed.source).toBe("inspect");
    expect(poolCounts(desiredOf(m), observed)).toEqual([
      { name: "build", desired: 2, observed: 1, seen: 2 },
      { name: "test", desired: 1, observed: 1, seen: 1 },
      { name: "gpu", desired: 1, observed: 0, seen: 0 },
      { name: "old", desired: null, observed: 0, seen: 1 },
    ]);
  });

  test("an absent revision is listed: desired zero, topology kept", async () => {
    const [row] = await listed(
      [
        plan("gone"),
        apply("gone", "finalize", "verified", "2026-12-18T00:05:00.000Z"),
      ],
      [
        revision("gone", 1, "standalone"),
        revision("gone", 2, null, [], "absent"),
        authoritative("gone", 2, "absent"),
      ],
    );
    expect(row).toMatchObject({
      name: "gone",
      desiredState: "absent",
      revision: 2,
      topology: "standalone",
      serve: { desired: 0, observed: 1 },
    });
  });

  test("a cluster with only a revision is listed as proposed", async () => {
    const [row] = await listed([], [
      revision("new", 1, "distributed", [{ name: "build", replicas: 2 }]),
      authoritative("new", 1),
    ]);
    expect(row).toMatchObject({
      name: "new",
      status: "proposed",
      provider: "lab-vms",
      size: { cpus: 2, memoryMb: 4096, diskGb: 40 },
      serve: { desired: 1, observed: null },
      workers: { desired: 2, observed: null },
    });
  });

  test("a running apply is followed from its run record", async () => {
    const [row] = await listed(
      [plan("alpha")],
      [
        revision("alpha", 1, "standalone"),
        authoritative("alpha", 1),
        runRecord("alpha", "run-a", "running", "2026-12-18T00:10:00.000Z"),
      ],
    );
    expect(row.status).toBe("running");
    expect(row.activeRunId).toBe("run-a");
  });

  test("skips other types, deleted items and unknown shapes", async () => {
    const rows = await listed(
      [
        record({
          modelName: "other",
          modelType: "@acme/thing",
          content: proposal("other"),
        }),
        record({
          modelName: "gone",
          lifecycle: "deleted",
          content: proposal("gone"),
        }),
        record({
          modelName: "odd",
          specName: "apply",
          content: { status: "exploded" },
        }),
      ],
      [
        record({
          modelName: "aster-revisions",
          modelType: REVISIONS_TYPE,
          specName: "run",
          name: "run-x-1",
          content: { cluster: "x", runId: "1", status: "exploded" },
        }),
        record({
          modelName: "aster-revisions",
          modelType: REVISIONS_TYPE,
          specName: "authoritative",
          name: "authoritative-y",
          content: { revision: 1 },
        }),
      ],
    );
    // x is named by a record, but with no shape the app trusts
    expect(rows.map((r) => [r.name, r.status])).toEqual([["x", "proposed"]]);
  });

  test("reads attributes when content is not an object", async () => {
    const [row] = await listed([
      record({ content: JSON.stringify(proposal("alpha")) }),
    ]);
    expect(row.provider).toBe("lab");
    const [fromAttributes] = await listed([
      record({ content: null, attributes: proposal("alpha") }),
    ]);
    expect(fromAttributes.machine).toBe("alpha-serve-0");
  });
});

describe("cluster details", () => {
  test("observed from apply checks when nothing was inspected", async () => {
    const m = await modelOf("ci", [
      plan("ci", [{ pool: "build", ordinal: 0 }, {
        pool: "build",
        ordinal: 1,
      }]),
      apply("ci", "worker", "progress", "2026-12-18T00:05:00.000Z", {
        serve: "verified",
        workers: [
          {
            name: "build-0",
            pool: "build",
            vmName: "ci-build-0",
            status: "verified",
            reason: "",
          },
          {
            name: "build-1",
            pool: "build",
            vmName: "ci-build-1",
            status: "pending",
            reason: "booting",
          },
        ],
        placements: [
          {
            pool: "build",
            runId: "smoke-1",
            worker: "build-0",
            digest: null,
            status: "verified",
            reason: "",
          },
        ],
      }),
    ]);
    const observed = observedOf(m);
    expect(observed.source).toBe("apply");
    expect(poolCounts(desiredOf(m), observed)).toEqual([
      { name: "build", desired: 2, observed: 1, seen: 2 },
    ]);
    expect(placementsOf(m)).toEqual([
      {
        pool: "build",
        status: "verified",
        worker: "build-0",
        runId: "smoke-1",
        reason: "",
      },
    ]);
    expect(replicasOf(m).map((r) => [r.name, r.status, r.reason])).toEqual([
      ["build-0", "verified", ""],
      ["build-1", "pending", "booting"],
    ]);
    expect(memberIdOf(m)).toBe(MEMBER_ID);
  });

  test("runs and plans link to the operations view by run id", async () => {
    const records = await read([plan("alpha")], [
      revision("alpha", 1, "standalone"),
      authoritative("alpha", 1),
      runRecord("alpha", "run-old", "verified", "2026-12-18T00:05:00.000Z", 1, {
        startedAt: "2026-12-18T00:01:00.000Z",
      }),
      runRecord("alpha", "run-new", "running", "2026-12-18T00:10:00.000Z"),
      runRecord("beta", "run-b", "blocked", "2026-12-18T00:07:00.000Z", 1, {
        startedAt: "2026-12-18T00:06:00.000Z",
      }),
    ]);
    const models = clusterModels(records.clusters, records.revisions);
    const alpha = models.get("alpha")!;
    expect(alpha.runs.map((r) => r.runId)).toEqual(["run-new", "run-old"]);
    expect(activeRunOf(alpha)?.runId).toBe("run-new");
    expect(operations(models).map((r) => [r.cluster, r.runId])).toEqual([
      ["alpha", "run-new"],
      ["beta", "run-b"],
      ["alpha", "run-old"],
    ]);
    expect(clusterOfRun(models, "run-b")).toBe("beta");
    expect(clusterOfRun(models, "nope")).toBeNull();
  });

  test("the newest version of a run record wins", async () => {
    const m = await modelOf("alpha", [], [
      runRecord("alpha", "run1", "verified", "2026-12-18T00:20:00.000Z", 2),
      runRecord("alpha", "run1", "running", "2026-12-18T00:10:00.000Z", 1),
    ]);
    expect(m.runs.map((r) => [r.runId, r.status])).toEqual([
      ["run1", "verified"],
    ]);
  });
});

describe("queries and formatting", () => {
  test("each query names one type", () => {
    expect(clusterQuery.predicate).toBe(
      `modelType == "${CLUSTER_TYPE}" && lifecycle != "deleted"`,
    );
    expect(revisionsQuery.predicate).toBe(
      `modelType == "${REVISIONS_TYPE}" && lifecycle != "deleted"`,
    );
  });

  test("status tones and sizes", () => {
    expect(statusTone("verified")).toBe("success");
    expect(statusTone("blocked")).toBe("danger");
    expect(statusTone("missing")).toBe("danger");
    expect(statusTone("stale")).toBe("warning");
    expect(statusTone("progress")).toBe("running");
    expect(statusTone("cancelled")).toBe("cancelled");
    expect(statusTone("planned")).toBe("info");
    expect(formatSize(null)).toBe("–");
    expect(formatSize({ cpus: 2, memoryMb: 4096, diskGb: 40 })).toBe(
      "2 CPU · 4 GiB · 40 GB",
    );
    expect(formatSize({ cpus: 1, memoryMb: 512, diskGb: 10 })).toBe(
      "1 CPU · 512 MiB · 10 GB",
    );
    expect(formatCount(null, 2)).toBe("–/2");
  });
});

test("nothing names Nox, hub-01 or a host", async () => {
  const files = [
    "app.yaml",
    "index.html",
    ...[
      ...new Bun.Glob("src/**/*.{ts,tsx,css}").scanSync({
        cwd: appDir.pathname,
      }),
    ]
      .filter((f) => !f.endsWith(".test.ts")),
  ];
  for (const f of files) {
    const body = await Bun.file(new URL(f, appDir)).text();
    expect({
      f,
      hit:
        /\bnox\b|hub-01|https?:\/\/[a-z0-9]|\b\d+\.\d+\.\d+\.\d+\b|\.(io|com|net|lan)\b/i
          .test(body),
    })
      .toEqual({ f, hit: false });
  }
});

test("views color status only through the --swamp-* tokens", async () => {
  for (
    const f of new Bun.Glob("src/**/*.tsx").scanSync({ cwd: appDir.pathname })
  ) {
    const body = await Bun.file(new URL(f, appDir)).text();
    // no literal colors: every color comes from the theme
    expect({ f, hit: /#[0-9a-f]{3,8}\b|rgb\(|hsl\(|oklch\(/i.test(body) })
      .toEqual({ f, hit: false });
  }
});
