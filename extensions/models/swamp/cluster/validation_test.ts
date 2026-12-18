import {
  assert,
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import { planCluster, withValidatedCluster } from "./validation.ts";

const pin = "20261213.225510.0-sha.9320de7f";
const shape = {
  execution: "local" as const,
  cpus: 2,
  memoryMb: 4096,
  diskGb: 40,
};
const cluster = { name: "dev", serve: shape, workerPools: [] };
const desired = {
  name: "sandbox",
  provider: "nox-01",
  swampProfile: "stable",
  clusters: [cluster],
};
const target = {
  baseUrl: "http://127.0.0.1:18080",
  project: "aster-test",
  network: "demo-lab",
  image: "debian-13",
  credentialRef: "vault:aster-test/nox",
  limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
};
const operator = { profiles: { stable: pin }, providers: { "nox-01": target } };
const marker = "private-marker";
const withServe = (changes: Record<string, unknown>) => ({
  ...desired,
  clusters: [{ ...cluster, serve: { ...shape, ...changes } }],
});

async function rejectsApply(
  input: unknown,
  config: unknown,
  supplied: unknown,
  reason: string,
) {
  let writes = 0;
  const error = await assertRejects(
    () =>
      withValidatedCluster(input, config, supplied, () => {
        writes++;
      }),
    Error,
    reason,
  );
  assertEquals(writes, 0);
  assert(!error.message.includes(marker));
}

async function rejectsBoth(input: unknown, config: unknown, reason: string) {
  const error = await assertRejects(
    () => planCluster(input, config),
    Error,
    reason,
  );
  assert(!error.message.includes(marker));
  await rejectsApply(input, config, undefined, reason);
  await rejectsApply(
    input,
    config,
    await planCluster(desired, operator),
    reason,
  );
}

async function standalone(input: unknown, config: unknown) {
  const plan = await planCluster(input, config);
  assertMatch(plan.vmName, /^sandbox-dev-serve-[a-f0-9]{16}$/);
  assertMatch(plan.digest, /^[a-f0-9]{64}$/);
  // Check the entire public record, including absence of private provider fields.
  assertEquals(plan, {
    schemaVersion: 1,
    environment: "sandbox",
    cluster: "dev",
    provider: "nox-01",
    serve: shape,
    workerPools: [],
    vmName: plan.vmName,
    resolvedVersion: pin,
    digest: plan.digest,
  });
}

Deno.test("standalone plan resolves the exact operator build and allows omitted pools", async () => {
  await standalone(desired, operator);
  await standalone({
    ...desired,
    clusters: [{ name: cluster.name, serve: shape }],
  }, operator);
});

if (Deno.args.length) {
  const [root, configPath = `${root}/config/operator.example.json`] = Deno.args;
  const example = (name: string) =>
    parse(Deno.readTextFileSync(`${root}/examples/${name}.yaml`));
  const config = () => JSON.parse(Deno.readTextFileSync(configPath));
  Deno.test("Aster files: standalone.yaml and operator.example.json", async () => {
    await standalone(example("standalone"), config());
  });
  Deno.test("Aster files: distributed.yaml rejects worker pools before dispatch", async () => {
    await rejectsBoth(
      example("distributed"),
      config(),
      "workerPools must be empty",
    );
  });
  Deno.test("Aster files: multi-cluster.yaml rejects cluster count before dispatch", async () => {
    await rejectsBoth(
      example("multi-cluster"),
      config(),
      "exactly one cluster",
    );
  });
}

Deno.test("reject unsupported cluster counts, pools and execution independently", async () => {
  for (
    const clusters of [[], [cluster, { ...cluster, name: "other" }], null, {}]
  ) {
    await rejectsBoth(
      { ...desired, clusters },
      operator,
      "exactly one cluster",
    );
  }
  for (const workerPools of [[{ name: "build" }], null, {}, ""]) {
    await rejectsBoth(
      { ...desired, clusters: [{ ...cluster, workerPools }] },
      operator,
      "workerPools must be empty",
    );
  }
  await rejectsBoth(
    withServe({ execution: "remote-only" }),
    operator,
    "serve.execution must be local",
  );
});

Deno.test("require a named own provider and valid operator settings", async () => {
  await rejectsBoth(
    { ...desired, provider: undefined },
    operator,
    "provider must",
  );
  for (const provider of [marker, "constructor"]) {
    await rejectsBoth({ ...desired, provider }, operator, "unknown provider");
  }
  await rejectsBoth(desired, {
    ...operator,
    providers: Object.create(operator.providers),
  }, "unknown provider");
  for (
    const [key, value] of [
      ["baseUrl", "https://example.test/path"],
      ["baseUrl", "http://example.test"],
      ["baseUrl", "http://127.0.0.1?query"],
      ["baseUrl", `https://${marker}@example.test`],
      ["credentialRef", marker],
      ["image", marker],
      ["project", "x".repeat(32)],
      ["network", "../bad"],
      ["limits", { ...target.limits, cpus: 0 }],
    ] as const
  ) {
    await rejectsBoth(desired, {
      ...operator,
      providers: { "nox-01": { ...target, [key]: value } },
    }, `provider.${key}`);
  }
});

Deno.test("require stable and an exact directly pinned build", async () => {
  for (const swampProfile of [undefined, "latest", pin]) {
    await rejectsBoth(
      { ...desired, swampProfile },
      operator,
      "swampProfile must be stable",
    );
  }
  await rejectsBoth(desired, { providers: operator.providers }, "profiles");
  for (const profiles of [{}, Object.create(operator.profiles)]) {
    await rejectsBoth(desired, { ...operator, profiles }, "profiles.stable");
  }
  for (
    const stable of [
      undefined,
      null,
      1,
      {},
      "",
      "latest",
      "stable",
      "release",
      "*",
      "^1.2.3",
      "20261213.225510.0",
      "20261213.225510.0-sha.9320de7",
      "20260229.225510.0-sha.9320de7f",
      "20261213.246060.0-sha.9320de7f",
      pin + "\n",
      pin + "-dirty",
      " " + pin,
      marker,
    ]
  ) {
    await rejectsBoth(desired, {
      ...operator,
      profiles: { stable, release: pin },
    }, "profiles.stable must pin an exact");
  }
});

Deno.test("reject invalid names, overrides, malformed and unsupported sizes", async () => {
  for (const name of ["", "abc\n", "a".repeat(42), "Bad", "../bad"]) {
    await rejectsBoth({ ...desired, name }, operator, "name must");
    await rejectsBoth(
      { ...desired, clusters: [{ ...cluster, name }] },
      operator,
      "clusters[0].name",
    );
  }
  for (
    const key of [
      "baseUrl",
      "mode",
      "transport",
      "path",
      "credentialRef",
      "version",
      marker,
    ]
  ) {
    await rejectsBoth(
      { ...desired, [key]: marker },
      operator,
      "environment contains an unsupported field",
    );
    await rejectsBoth(
      { ...desired, clusters: [{ ...cluster, [key]: marker }] },
      operator,
      "clusters[0] contains an unsupported field",
    );
    await rejectsBoth(
      withServe({ [key]: marker }),
      operator,
      "serve contains an unsupported field",
    );
  }
  for (const key of ["cpus", "memoryMb", "diskGb"]) {
    for (const value of [0, -1, "2", 1.5, Number.MAX_SAFE_INTEGER + 1, null]) {
      await rejectsBoth(
        withServe({ [key]: value }),
        operator,
        `serve.${key} must be a positive integer`,
      );
    }
    await rejectsBoth(
      withServe({ [key]: 99999 }),
      operator,
      `serve.${key} exceeds provider limit`,
    );
  }
  await rejectsBoth(
    withServe({ memoryMb: 513 }),
    operator,
    "serve.memoryMb must be a provider catalog size",
  );
  await rejectsBoth(
    withServe({ diskGb: 17 }),
    operator,
    "serve.diskGb must be a provider catalog size",
  );
  await rejectsBoth(
    withServe({ diskGb: 2 }),
    operator,
    "serve.diskGb must be at least 3",
  );
  await planCluster(withServe({ diskGb: 10 }), operator);
});

Deno.test("fresh plan reflects new pin and rejects stale or tampered supplied plans", async () => {
  const plan = await planCluster(desired, operator);
  const stable = "20261214.103020.1-sha.1234abcd";
  const updated = { ...operator, profiles: { stable } };
  const next = await planCluster(desired, updated);
  assertEquals(next.resolvedVersion, stable);
  assertNotEquals(next.digest, plan.digest);
  assertEquals(next.vmName, plan.vmName);
  const stale = "plan is invalid or stale";
  await rejectsApply(desired, updated, plan, stale);
  await rejectsApply(withServe({ cpus: 3 }), operator, plan, stale);
  for (
    const change of [
      { project: marker },
      { network: marker },
      { baseUrl: "https://example.test" },
      { credentialRef: `vault:test/${marker}` },
      { limits: { ...target.limits, cpus: 3 } },
    ]
  ) {
    const config = {
      ...operator,
      providers: { "nox-01": { ...target, ...change } },
    };
    assert(
      !JSON.stringify(await planCluster(desired, config)).includes(marker),
    );
    await rejectsApply(desired, config, plan, stale);
  }
  for (
    const supplied of [
      null,
      {},
      false,
      { ...plan, digest: "" },
      { ...plan, resolvedVersion: stable },
      { ...plan, serve: { ...shape, cpus: 3 } },
      { ...plan, extra: marker },
      { ...plan, workerPools: [{}] },
    ]
  ) {
    await rejectsApply(desired, operator, supplied, stale);
  }
});

Deno.test("dispatch once with a detached validated snapshot with and without a supplied plan", async () => {
  const expected = await planCluster(desired, operator);
  const reordered = Object.fromEntries(Object.entries(expected).reverse());
  for (const supplied of [undefined, reordered]) {
    const input = structuredClone(desired);
    const config = structuredClone(operator);
    let writes = 0;
    const pending = withValidatedCluster(
      input,
      config,
      supplied,
      (plan, provider) => {
        writes++;
        assertEquals(plan, expected);
        // The operator's entry, and the behavior it selects: its own name.
        assertEquals(provider, { behavior: "nox-01", ...target });
        assert(plan !== supplied);
        return "dispatched";
      },
    );
    input.clusters[0].serve.cpus = 9;
    config.providers["nox-01"].limits.cpus = 9;
    config.providers["nox-01"].project = marker;
    config.profiles.stable = "latest";
    assertEquals(await pending, "dispatched");
    assertEquals(writes, 1);
  }
});

Deno.test("stable plans and distinct bounded names for ambiguous identities", async () => {
  const reversed = Object.fromEntries(Object.entries(desired).reverse());
  assertEquals(
    await planCluster(reversed, operator),
    await planCluster(desired, operator),
  );
  const names = new Set<string>();
  for (
    const [name, clusterName] of [["a-b", "c"], ["a", "b-c"], [
      "x".repeat(41),
      "a",
    ], ["x".repeat(41), "b"]]
  ) {
    const { vmName } = await planCluster({
      ...desired,
      name,
      clusters: [{ ...cluster, name: clusterName }],
    }, operator);
    assertMatch(vmName, /^[a-z][a-z0-9-]{0,40}$/);
    names.add(vmName);
  }
  assertEquals(names.size, 4);
});

// The second provider shape: hosts that already exist. No image, no network,
// a host selector and a size class.
const hosts = {
  hosts: "tag:small",
  sizeClass: "small",
  limits: { cpus: 2, memoryMb: 3800, diskGb: 38 },
};
const byo = { ...desired, provider: "lab" };
const both = {
  profiles: { stable: pin },
  providers: { "nox-01": target, lab: hosts },
};
const onHosts = (changes: Record<string, unknown>) => ({
  ...byo,
  clusters: [{ ...cluster, serve: { ...shape, ...changes } }],
});

Deno.test("the catalog admits a provider over existing hosts beside one that makes machines", async () => {
  // The first provider still plans as it did.
  await standalone(desired, both);
  const size = { cpus: 2, memoryMb: 3800, diskGb: 38 };
  const plan = await planCluster(onHosts(size), both);
  assertEquals(plan.provider, "lab");
  // A host is whatever size it is: no catalog sizes, no image minimum.
  assertEquals(plan.serve, { execution: "local", ...size });
  assertEquals(plan.vmName, (await planCluster(desired, both)).vmName);
  assertNotEquals(plan.digest, (await planCluster(desired, both)).digest);
  let seen: unknown;
  await withValidatedCluster(onHosts(size), both, plan, (_plan, provider) => {
    seen = provider;
  });
  assertEquals(seen, { behavior: "lab", ...hosts });
  // The entry may name the provider behavior. It is bound into the digest.
  const named = {
    ...both,
    providers: { ...both.providers, lab: { ...hosts, behavior: "byo-lab" } },
  };
  await withValidatedCluster(onHosts(size), named, undefined, (next, p) => {
    assertEquals(p.behavior, "byo-lab");
    assertNotEquals(next.digest, plan.digest);
  });
  await rejectsApply(onHosts(size), named, plan, "plan is invalid or stale");
});

Deno.test("reject unknown providers and unsupported shapes of either kind before any write", async () => {
  const withHosts = (change: Record<string, unknown>) => ({
    ...both,
    providers: { ...both.providers, lab: { ...hosts, ...change } },
  });
  const small = { cpus: 1, memoryMb: 512, diskGb: 10 };
  await rejectsBoth(
    { ...byo, provider: "elsewhere" },
    both,
    "unknown provider",
  );
  // A size above what the hosts are.
  for (const key of ["cpus", "memoryMb", "diskGb"]) {
    await rejectsBoth(
      onHosts({ ...small, [key]: 99999 }),
      both,
      `serve.${key} exceeds provider limit`,
    );
  }
  // Hosts have no image, network, API origin or credential of the cluster's.
  for (
    const key of ["image", "network", "baseUrl", "project", "credentialRef"]
  ) {
    await rejectsBoth(
      onHosts(small),
      withHosts({ [key]: (target as Record<string, unknown>)[key] }),
      "provider contains an unsupported field",
    );
  }
  // A provider that makes machines takes no selector or size class.
  for (
    const [key, value] of Object.entries({ hosts: "tag:x", sizeClass: "x" })
  ) {
    await rejectsBoth(desired, {
      ...both,
      providers: { ...both.providers, "nox-01": { ...target, [key]: value } },
    }, "provider contains an unsupported field");
  }
  for (
    const [key, value] of [
      ["hosts", undefined],
      ["hosts", ""],
      ["hosts", "tag:small\n" + marker],
      ["hosts", 7],
      ["sizeClass", undefined],
      ["sizeClass", "Small"],
      ["sizeClass", marker + "/x"],
      ["limits", undefined],
      ["limits", { ...hosts.limits, diskGb: 0 }],
      ["behavior", ""],
      ["behavior", "../" + marker],
      ["behavior", 3],
      [marker, true],
    ] as const
  ) {
    await rejectsBoth(
      onHosts(small),
      withHosts({ [key]: value }),
      key === marker ? "unsupported field" : `provider.${key}`,
    );
  }
  await rejectsBoth(desired, {
    ...both,
    providers: { ...both.providers, "nox-01": { ...target, behavior: "a b" } },
  }, "provider.behavior");
});
