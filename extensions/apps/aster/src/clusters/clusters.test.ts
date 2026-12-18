import { describe, expect, test } from "bun:test";
import {
  connectApp,
  createMockHost,
  type DataQueryReply,
  type DataRecord,
} from "@swamp-club/app-sdk";
import {
  CLUSTER_TYPE,
  clusterQuery,
  clusterRows,
  formatSize,
  statusTone,
} from "./clusters.ts";

const appDir = new URL("../../", import.meta.url);
const manifest = Bun.YAML.parse(
  await Bun.file(new URL("app.yaml", appDir)).text(),
) as {
  capabilities: string[];
  platform: string;
  run?: unknown;
  methods?: unknown;
};

let id = 0;
function record(over: Partial<DataRecord>): DataRecord {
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

const proposal = {
  simulated: true,
  provider: "lab",
  vmName: "alpha-serve-0",
  resolvedVersion: "20261213.225510.0-sha.9320de7f",
  serve: { execution: "local", cpus: 2, memoryMb: 4096, diskGb: 40 },
  action: "create",
  fingerprint: "0".repeat(64),
};

function apply(
  modelName: string,
  phase: string,
  status: string,
  createdAt: string,
) {
  return record({
    modelName,
    specName: "apply",
    name: `${phase}-run1`,
    createdAt,
    content: {
      schemaVersion: 2,
      simulated: true,
      applyRunId: "run1",
      provider: "lab",
      vmName: `${modelName}-serve-0`,
      resolvedVersion: proposal.resolvedVersion,
      status,
      phase,
      reason: status === "blocked" ? "provider: unreachable" : "",
    },
  });
}

/** A mock dashboard granting exactly what app.yaml asks for. */
async function client(results: DataRecord[]) {
  const host = createMockHost({
    app: { capabilities: manifest.capabilities },
    responses: {
      "data.query": (payload: { predicate: string }) => ({
        data: {
          predicate: payload.predicate,
          results,
          total: results.length,
          limited: false,
        },
      }),
    },
  });
  return (await connectApp({}, host.port)).client;
}

async function listed(results: DataRecord[]) {
  const reply = await (await client(results)).request<DataQueryReply>(
    "data.query",
    { ...clusterQuery },
  );
  return clusterRows(reply.data.results);
}

describe("app.yaml", () => {
  test("declares only data:read, no run: and no methods:", () => {
    expect(manifest.capabilities).toEqual(["data:read"]);
    expect(manifest.run).toBeUndefined();
    expect(manifest.methods).toBeUndefined();
    expect(manifest.platform).toBe("1.2");
  });

  test("a read outside data:read is refused by the mock host", async () => {
    const c = await client([]);
    const refused = await c.request("workflow.run.search", { since: "1d" })
      .then(() => null, (e: { code?: string }) => e.code);
    expect(refused).toBe("app_capability_denied");
  });
});

describe("cluster list through the mock host", () => {
  test("no clusters: an empty list", async () => {
    expect(await listed([])).toEqual([]);
  });

  test("clusters: one row each, plan and latest apply folded in", async () => {
    const rows = await listed([
      record({
        modelName: "beta",
        content: { ...proposal, vmName: "beta-serve-0" },
      }),
      record({ modelName: "alpha", content: proposal }),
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
    expect(beta.machine).toBe("beta-serve-0");
    expect(beta.action).toBe("create");
    expect(gamma.size).toBeNull();
    expect(gamma.reason).toBe("provider: unreachable");
  });

  test("skips other types, deleted items and unknown shapes", async () => {
    const rows = await listed([
      record({
        modelName: "other",
        modelType: "@acme/thing",
        content: proposal,
      }),
      record({ modelName: "gone", lifecycle: "deleted", content: proposal }),
      record({
        modelName: "odd",
        specName: "apply",
        content: { status: "exploded" },
      }),
    ]);
    expect(rows).toEqual([]);
  });

  test("reads attributes when content is not an object", async () => {
    const [row] = await listed([
      record({ content: JSON.stringify(proposal) }),
    ]);
    expect(row.provider).toBe("lab");
    const [fromAttributes] = await listed([
      record({ content: null, attributes: proposal }),
    ]);
    expect(fromAttributes.machine).toBe("alpha-serve-0");
  });
});

describe("query and formatting", () => {
  test("the query names only the cluster type", () => {
    expect(clusterQuery.predicate).toBe(
      `modelType == "${CLUSTER_TYPE}" && lifecycle != "deleted"`,
    );
  });

  test("status tones and sizes", () => {
    expect(statusTone("verified")).toBe("success");
    expect(statusTone("blocked")).toBe("danger");
    expect(statusTone("progress")).toBe("running");
    expect(statusTone("planned")).toBe("info");
    expect(formatSize(null)).toBe("–");
    expect(formatSize({ cpus: 2, memoryMb: 4096, diskGb: 40 })).toBe(
      "2 CPU · 4 GiB · 40 GB",
    );
    expect(formatSize({ cpus: 1, memoryMb: 512, diskGb: 10 })).toBe(
      "1 CPU · 512 MiB · 10 GB",
    );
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
        /\bnox\b|hub-01|https?:\/\/|\b\d+\.\d+\.\d+\.\d+\b|\.(io|com|net|lan)\b/i
          .test(body),
    })
      .toEqual({ f, hit: false });
  }
});
