// The cluster template (create, check, certify) and the destroy records of
// aster-revisions (recordDestroyPlan, retire, recordDestroy). The method
// context is an in-memory data store and vault; `create` runs the real
// cluster `initialize` (in a temporary state root) behind a fake runModel.
import assert from "node:assert/strict";
import { model as clusterModel } from "../swamp/cluster/cluster.ts";
import { current } from "../swamp/cluster/setup.ts";
import { load, save } from "../swamp/cluster/state.ts";
import { release } from "../swamp/serve/state.ts";
import { names, SpecError } from "./revision.ts";
import {
  type Context as RevisionsContext,
  findTarget,
  propose,
  recordDestroy,
  recordDestroyPlan,
  retire,
} from "./revisions.ts";
import {
  certify,
  check,
  checkKey,
  checkNames,
  type Context,
  create,
  createEnvironment,
  io,
  madeRecord,
  memberAddress,
  tlsKeys,
} from "./template.ts";
import { forgetClusters, purgeClusters } from "./purge.ts";
import { certificateAddresses, signedBy } from "./tls.ts";

type Row = {
  behavior: string;
  spec: string;
  name: string;
  version: number;
  createdAt: string;
  attributes: Record<string, unknown>;
};

class Store {
  rows: Row[] = [];
  vault = new Map<string, string>();
  behaviors = new Map<string, { type: string; globalArguments: unknown }>();
  runs: { modelType: string; name: string; method: string }[] = [];
  #clock = 0;
  put(behavior: string, spec: string, name: string, attributes: unknown) {
    const version =
      this.rows.filter((r) => r.behavior === behavior && r.name === name)
        .length + 1;
    this.rows.push({
      behavior,
      spec,
      name,
      version,
      createdAt: new Date(Date.UTC(2026, 11, 21) + ++this.#clock * 1000)
        .toISOString(),
      attributes: structuredClone(attributes) as Record<string, unknown>,
    });
    return { name };
  }
  latest(behavior: string, name: string) {
    return this.rows.filter((r) => r.behavior === behavior && r.name === name)
      .at(-1)?.attributes;
  }
  read = (behavior: string, spec?: string) =>
    Promise.resolve(
      this.rows.filter((r) =>
        r.behavior === behavior && (!spec || r.spec === spec)
      ),
    );
  vaultService = {
    get: (v: string, k: string) => {
      const value = this.vault.get(v + "/" + k);
      return value === undefined
        ? Promise.reject(new Error("no such key"))
        : Promise.resolve(value);
    },
    put: (v: string, k: string, value: string) => {
      this.vault.set(v + "/" + k, value);
      return Promise.resolve();
    },
    delete: (v: string, k: string) => {
      assert(this.vault.delete(v + "/" + k), "no such key");
      return Promise.resolve();
    },
    getVaultNames: () => ["aster", "joins"],
  };
  drop = (behavior: string) => (name: string) => {
    this.rows = this.rows.filter((r) =>
      r.behavior !== behavior || r.name !== name
    );
    return Promise.resolve();
  };
  /** The cluster's own `forget`, over this store's rows. */
  async forget(name: string) {
    try {
      await clusterModel.methods.forget.execute({}, {
        ...this.behaviors.get(name),
        globalArgs: this.behaviors.get(name)!.globalArguments,
        dataRepository: {
          findAllForModel: () => this.read(name),
          delete: (_type: unknown, _id: unknown, record: string) =>
            this.drop(name)(record),
        },
      } as never);
      return { ok: true as const, resources: [] };
    } catch (error) {
      return { ok: false as const, error: error as Error };
    }
  }
  revisions(): RevisionsContext {
    return {
      definition: { name: "aster-revisions" },
      vaultService: this.vaultService,
      writeResource: (spec, n, data) =>
        Promise.resolve(this.put("aster-revisions", spec, n, data)),
      deleteResource: this.drop("aster-revisions"),
      readModelData: this.read,
    };
  }
  template(globalArgs: unknown): Context {
    return {
      repoDir: "/nowhere",
      globalArgs,
      definition: { name: "aster-cluster-template" },
      vaultService: this.vaultService,
      writeResource: (spec, n, data) =>
        Promise.resolve(this.put("aster-cluster-template", spec, n, data)),
      deleteResource: this.drop("aster-cluster-template"),
      readModelData: this.read,
      runModel: async ({ modelType, name, method, arguments: args }) => {
        this.runs.push({ modelType, name, method });
        if (method === "forget") return await this.forget(name);
        const { stateDir, ...rest } = args as Record<string, unknown>;
        // runModel by type saves the definition before the method runs.
        this.behaviors.set(name, {
          type: modelType,
          globalArguments: { stateDir },
        });
        const m = clusterModel.methods[
          method as "initialize"
        ];
        await m.execute(rest, {
          globalArgs: { stateDir },
          readModelData: this.read,
          writeResource: (spec: string, n: string, data: unknown) =>
            Promise.resolve(this.put(name, spec, n, data)),
        });
        return { ok: true as const, resources: [{ name: "initialization" }] };
      },
    };
  }
}

/** `swamp behavior get` over the store's behaviors. */
function runner(store: Store) {
  io.runner = (args) => {
    const name = args[2];
    const b = store.behaviors.get(name);
    return Promise.resolve(
      b
        ? {
          code: 0,
          stdout: new TextEncoder().encode(JSON.stringify(b)),
        }
        : {
          code: 1,
          stdout: new Uint8Array(),
          stderr: new TextEncoder().encode(
            JSON.stringify({ error: "Behavior not found: " + name }),
          ),
        },
    );
  };
}

const ENTRY = {
  baseUrl: "http://127.0.0.1:18080",
  project: "aster-test",
  network: "demo-lab",
  image: "debian-13",
  credentialRef: "vault:aster/api",
  limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
};
const settings = (stateRoot: string) => ({
  stateRoot,
  live: false,
  hub: "http://127.0.0.1:18081",
  hubName: "test-hub",
  memberToken: {
    club: { vault: "aster", key: "member-club" },
    signin: { vault: "aster", key: "member-signin" },
  },
  tlsVault: "aster",
  profiles: { stable: release.version },
  providers: { "lab-vms": ENTRY },
});
const spec = {
  environment: "development",
  name: "ci",
  topology: "standalone",
  provider: "lab-vms",
  serve: { sizeClass: "small" },
};

async function bench() {
  const store = new Store();
  store.put("aster-size-small", "sizeClass", "sizeClass", {
    name: "small",
    cpus: 2,
    memoryMb: 4096,
    diskGb: 40,
  });
  store.put("lab-vms", "capabilities", "capabilities", {
    images: ["debian-13"],
    sizeClasses: [],
    limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
    networks: ["demo-lab"],
    features: [],
  });
  runner(store);
  const dir = await Deno.makeTempDir();
  return { store, dir, t: settings(dir + "/clusters") };
}

Deno.test("create: a cluster from its authoritative revision, its TLS files, and again nothing", async () => {
  const { store, dir, t } = await bench();
  try {
    await propose({ cluster: "ci", spec }, store.revisions());
    const made = await create({ cluster: "ci" }, store.template(t));
    assert.equal(made.status, "created");
    assert.equal(made.tls.action, "created");
    assert.equal(made.stateDir, t.stateRoot + "/ci");
    assert.deepEqual(store.runs, [{
      modelType: "@ehazlett/swamp/cluster",
      name: "ci",
      method: "initialize",
    }]);
    // The cluster's own state: the template's settings, the revision's
    // desired spec, the provider's operator entry.
    const c = await current(made.stateDir, (await load(made.stateDir)).scope);
    // Never the cluster's own name: the Hub keeps a behavior by it.
    assert.equal(c.member, "ci_member");
    assert.equal(made.member, "ci_member");
    assert.equal(c.hubName, "test-hub");
    assert.deepEqual(c.sources.cert, { vault: "aster", key: "ci-cert" });
    assert.deepEqual(c.sources.club, { vault: "aster", key: "member-club" });
    assert.equal(c.plan.cluster, "ci");
    assert.equal(c.plan.serve.cpus, 2);
    assert.equal(c.target.behavior, "lab-vms");
    // The member's TLS files: a CA and its certificate for localhost.
    const k = tlsKeys("ci");
    const cert = store.vault.get("aster/" + k.cert)!;
    const ca = store.vault.get("aster/" + k.ca)!;
    assert(await signedBy(cert, ca));
    assert.deepEqual(certificateAddresses(cert), ["127.0.0.1"]);
    assert(store.vault.get("aster/" + k.key)!.includes("PRIVATE KEY"));
    assert(store.vault.get("aster/" + k.caKey)!.includes("PRIVATE KEY"));

    // The same again: nothing changes, the TLS files are kept.
    const vault = new Map(store.vault);
    const journal = await Deno.readTextFile(made.stateDir + "/controller.json");
    const again = await create({ cluster: "ci" }, store.template(t));
    assert.equal(again.status, "exists");
    assert.equal(again.tls.action, "kept");
    assert.deepEqual(store.vault, vault);
    assert.equal(
      await Deno.readTextFile(made.stateDir + "/controller.json"),
      journal,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("create: a cluster made with its own name as member keeps it", async () => {
  const { store, dir, t } = await bench();
  try {
    await propose({ cluster: "ci", spec }, store.revisions());
    const { stateDir } = await create({ cluster: "ci" }, store.template(t));
    // As versions before made it.
    const file = stateDir + "/config.json";
    const config = JSON.parse(await Deno.readTextFile(file));
    await Deno.writeTextFile(file, JSON.stringify({ ...config, member: "ci" }));
    const again = await create({ cluster: "ci" }, store.template(t));
    assert.equal(again.status, "exists");
    assert.equal(again.member, "ci");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("create: the name of a destroyed cluster again is a new cluster and member", async () => {
  const { store, dir, t } = await bench();
  try {
    await propose({ cluster: "ci", spec }, store.revisions());
    const { stateDir } = await create({ cluster: "ci" }, store.template(t));
    for (const [n, member] of [[1, "ci_m2"], [2, "ci_m3"]] as const) {
      const old = await load(stateDir);
      await save(stateDir, { ...old, destroyed: true });
      await Deno.mkdir(stateDir + "/backups", { mode: 0o700 });
      await Deno.writeTextFile(stateDir + "/backups/kept", String(n));
      const again = await create({ cluster: "ci" }, store.template(t));
      assert.deepEqual([again.status, again.member], ["created", member]);
      const s = await load(stateDir);
      assert.equal(s.destroyed, undefined);
      assert.equal((await current(stateDir, s.scope)).member, member);
      // The old one is whole beside it, with its backups.
      const kept = `${stateDir}.destroyed-${n}`;
      assert.equal((await load(kept)).destroyed, true);
      assert.equal(await Deno.readTextFile(kept + "/backups/kept"), String(n));
      // The same again is this cluster, not a third.
      const same = await create({ cluster: "ci" }, store.template(t));
      assert.deepEqual([same.status, same.member], ["exists", member]);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("checkNames: a name another behavior has is refused, a cluster's is not", async () => {
  const { store, dir } = await bench();
  try {
    const context = { repoDir: "/nowhere" };
    const names = (...clusters: string[]) => checkNames({ clusters }, context);
    store.behaviors.set("ci", {
      type: "@ehazlett/swamp/cluster",
      globalArguments: {},
    });
    assert.deepEqual((await names("ci", "new")).clusters, ["ci", "new"]);
    store.behaviors.set("old", {
      type: "swamp/serve-member",
      globalArguments: {},
    });
    await assert.rejects(
      () => names("new", "old"),
      /name old is taken by the Hub's record of a member.*behavior delete old/,
    );
    store.behaviors.set("lab", { type: "@example/lab", globalArguments: {} });
    await assert.rejects(() => names("lab"), /taken by a behavior of type @ex/);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("create: a connected provider needs no entry, and says when its fleet is missing", async () => {
  const { store, dir, t } = await bench();
  try {
    await propose({ cluster: "ci", spec }, store.revisions());
    store.put("aster-providers", "connection", "connection-lab-vms", {
      name: "lab-vms",
      type: "@acme/vms",
      title: "VMs",
      status: "connected",
      reason: "",
      answers: {},
      credentials: { token: { vault: "aster", key: "api" } },
      stateDir: "/var/lib/aster/providers/lab-vms",
      fleet: "lab-vms-ssh",
      entry: ENTRY,
      connectedAt: "2026-12-31T00:00:00.000Z",
      at: "2026-12-31T00:00:00.000Z",
    });
    const context = store.template({ ...t, providers: {} });
    await assert.rejects(
      () => create({ cluster: "ci" }, context),
      /no SSH fleet yet. Make it with: swamp behavior create @swamp\/ssh lab-vms-ssh /,
    );
    assert.deepEqual(store.runs, []);
    store.behaviors.set("lab-vms-ssh", {
      type: "@swamp/ssh",
      globalArguments: {},
    });
    const made = await create({ cluster: "ci" }, context);
    assert.equal(made.status, "created");
    const c = await current(made.stateDir, (await load(made.stateDir)).scope);
    assert(JSON.stringify(c).includes(ENTRY.credentialRef));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("create: refusals come back from the behavior that makes them", async () => {
  const { store, dir, t } = await bench();
  try {
    // No revision yet.
    await assert.rejects(
      () => create({ cluster: "ci" }, store.template(t)),
      /has no revision: propose one first/,
    );
    // A name that cannot be a member name.
    await assert.rejects(
      () => create({ cluster: "CI" }, store.template(t)),
      /lowercase name/,
    );
    await propose({ cluster: "ci", spec }, store.revisions());
    // A provider that is not connected, and that the template has no entry for.
    await assert.rejects(
      () => create({ cluster: "ci" }, store.template({ ...t, providers: {} })),
      /provider .* is not connected: connect it with aster-providers/,
    );
    // An operator-made cluster of that name is not the template's.
    store.behaviors.set("ci", {
      type: "@ehazlett/swamp/cluster",
      globalArguments: { stateDir: "/elsewhere/ci" },
    });
    await assert.rejects(
      () => create({ cluster: "ci" }, store.template(t)),
      /the template did not make it/,
    );
    store.behaviors.delete("ci");
    // The cluster's own validation: a loopback provider in the simulation.
    await assert.rejects(
      () =>
        create(
          { cluster: "ci" },
          store.template({
            ...t,
            providers: {
              "lab-vms": { ...ENTRY, baseUrl: "https://nox.example" },
            },
          }),
        ),
      /cluster: loopback provider required/,
    );
    // Some TLS keys there and not others: nothing is replaced.
    const other = await bench();
    await propose({ cluster: "ci", spec }, other.store.revisions());
    other.store.vault.set("aster/ci-cert", "someone else's");
    await assert.rejects(
      () => create({ cluster: "ci" }, other.store.template(other.t)),
      (e) => e instanceof SpecError && /replaces none/.test(e.message),
    );
    await Deno.remove(other.dir, { recursive: true });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("createEnvironment: one refused cluster stops no other", async () => {
  const { store, dir, t } = await bench();
  try {
    for (const name of ["a", "b", "c"]) {
      await propose(
        { cluster: name, spec: { ...spec, name } },
        store.revisions(),
      );
    }
    store.behaviors.set("b", {
      type: "@ehazlett/swamp/cluster",
      globalArguments: { stateDir: "/elsewhere/b" },
    });
    const input = { environment: "development", clusters: ["a", "b", "c"] };
    await createEnvironment(input, store.template(t));
    const made = () =>
      store.latest("aster-cluster-template", "environment-development") as {
        clusters: { cluster: string; status: string }[];
        refused: { cluster: string; reason: string }[];
      };
    assert.deepEqual(made().clusters.map((c) => [c.cluster, c.status]), [
      ["a", "created"],
      ["b", "refused"],
      ["c", "created"],
    ]);
    assert.deepEqual(made().refused.map((c) => c.cluster), ["b"]);
    assert.match(made().refused[0].reason, /the template did not make it/);
    // Each made cluster has its own record, as create's: certify reads it.
    assert(store.latest("aster-cluster-template", "cluster-a"));
    assert.equal(
      store.latest("aster-cluster-template", "cluster-b"),
      undefined,
    );
    await createEnvironment(input, store.template(t));
    assert.deepEqual(made().clusters.map((c) => c.status), [
      "exists",
      "refused",
      "exists",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("createEnvironment: a changed spec of a cluster that exists goes on to its plan", async () => {
  const { store, dir, t } = await bench();
  try {
    const input = { environment: "development", clusters: ["ci"] };
    const made = () =>
      store.latest("aster-cluster-template", "environment-development") as {
        clusters: { status: string; reason: string }[];
        refused: unknown[];
      };
    store.put("aster-size-large", "sizeClass", "sizeClass", {
      name: "large",
      cpus: 4,
      memoryMb: 8192,
      diskGb: 64,
    });
    await propose({ cluster: "ci", spec }, store.revisions());
    await createEnvironment(input, store.template(t));
    assert.equal(made().clusters[0].status, "created");
    await propose(
      { cluster: "ci", spec: { ...spec, serve: { sizeClass: "large" } } },
      store.revisions(),
    );
    await createEnvironment(input, store.template(t));
    // Whether the cluster can take it is its revise's to say.
    assert.deepEqual(made().clusters.map((c) => [c.status, c.reason]), [
      ["exists", ""],
    ]);
    assert.deepEqual(made().refused, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("certify: the member certificate names the serve machine's address", async () => {
  const { store, dir, t } = await bench();
  try {
    await propose({ cluster: "ci", spec }, store.revisions());
    const made = await create({ cluster: "ci" }, store.template(t));
    store.put(
      "aster-cluster-template",
      "cluster",
      "cluster-ci",
      madeRecord.parse(made),
    );
    // No machine name yet.
    assert.equal(
      (await certify({ cluster: "ci" }, store.revisions())).status,
      "waiting",
    );
    store.put("ci", "apply", "ensure-run", { vmName: "ci-serve-0" });
    store.put("lab-vms", "machine", "ci-serve-0", {
      name: "ci-serve-0",
      addresses: ["127.0.0.1", "10.0.48.7", "fd00::7"],
    });
    const k = tlsKeys("ci");
    const ca = store.vault.get("aster/" + k.ca)!;
    const issued = await certify({ cluster: "ci" }, store.revisions());
    assert.equal(issued.status, "issued", issued.reason);
    assert.equal(issued.address, "10.0.48.7");
    const cert = store.vault.get("aster/" + k.cert)!;
    assert.deepEqual(certificateAddresses(cert), ["127.0.0.1", "10.0.48.7"]);
    // Same CA; a new key.
    assert.equal(store.vault.get("aster/" + k.ca), ca);
    assert(await signedBy(cert, ca));
    const kept = await certify({ cluster: "ci" }, store.revisions());
    assert.equal(kept.status, "kept");
    assert.equal(store.vault.get("aster/" + k.cert), cert);
    // A cluster the template did not make is left alone.
    assert.equal(
      (await certify({ cluster: "demo-lab" }, store.revisions())).status,
      "skipped",
    );
    // A failure is a record, never a failed method.
    store.vault.delete("aster/" + k.caKey);
    store.put("lab-vms", "machine", "ci-serve-0", {
      name: "ci-serve-0",
      addresses: ["10.0.48.9"],
    });
    const failed = await certify({ cluster: "ci" }, store.revisions());
    assert.equal(failed.status, "failed");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("memberAddress: the first IPv4 that is not loopback", () => {
  assert.equal(memberAddress(["127.0.0.1", "fd00::1", "10.0.0.2"]), "10.0.0.2");
  assert.equal(memberAddress(["0.0.0.0", "::1"]), null);
});

Deno.test("check: the providers' catalogs and the vaults the template names", async () => {
  const { store, dir, t } = await bench();
  try {
    const ok = await check(store.template(t));
    assert.equal(ok.ok, true, ok.problems.join("; "));
    const bad = await check(store.template({
      ...t,
      tlsVault: "tls",
      providers: { ...t.providers, racks: {} },
    }));
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.providers, ["lab-vms", "racks"]);
    assert.match(bad.problems.join("\n"), /racks has no capabilities/);
    assert.match(bad.problems.join("\n"), /vault tls does not exist/);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("checkKey: says whether the shared key will do, and never the key", async () => {
  const { store, dir, t } = await bench();
  const { scopes } = io;
  const asked: string[] = [];
  const says = (s: string[] | null | undefined) =>
    io.scopes = (key) => {
      asked.push(key);
      return Promise.resolve(s);
    };
  try {
    says(["serve:*", "oauth:manage"]);
    const none = await checkKey(store.template(t));
    assert.equal(none.status, "refused");
    assert.match(none.reason, /vault aster gives no shared .*member-club/);
    assert.deepEqual(asked, []);

    store.vault.set("aster/member-club", "the-secret\n");
    for (
      const [s, status, reason] of [
        [["serve:*", "oauth:manage"], "fits", /^$/],
        [["*", "oauth:manage"], "fits", /^$/],
        [["serve:*"], "refused", /lacks oauth:manage: make a new one/],
        [[], "refused", /lacks serve:\* and oauth:manage/],
        [null, "refused", /refuses the shared key/],
        [undefined, "unknown", /no answer/],
      ] as const
    ) {
      says(s && [...s]);
      const said = await checkKey(store.template(t));
      assert.equal(said.status, status);
      assert.match(said.reason, reason);
      assert.deepEqual(said.club, t.memberToken.club);
      assert(!JSON.stringify(said).includes("the-secret"));
    }
    assert.deepEqual(new Set(asked), new Set(["the-secret"]));
  } finally {
    io.scopes = scopes;
    await Deno.remove(dir, { recursive: true });
  }
});

const FINGERPRINT = "a".repeat(64);
function clusterPlan(store: Store, status: "planned" | "nothing", fp: string) {
  store.behaviors.set("ci", {
    type: "@ehazlett/swamp/cluster",
    globalArguments: {},
  });
  store.put("ci", "destroyPlan", "destroy-plan", {
    status,
    fingerprint: fp,
    machines: [],
  });
}

Deno.test("destroy: retire acts only on the reviewed plan, and desired goes absent once", async () => {
  const { store, dir } = await bench();
  try {
    await propose({ cluster: "ci", spec }, store.revisions());
    const run = "4d3c2b1a-0000-4000-8000-00000000d001";
    // No reviewed plan yet.
    await assert.rejects(
      () =>
        retire(
          { cluster: "ci", fingerprint: FINGERPRINT, run },
          store.revisions(),
        ),
      /no reviewed destroy plan/,
    );
    clusterPlan(store, "planned", FINGERPRINT);
    await recordDestroyPlan(
      { cluster: "ci", run: "plan-run" },
      store.revisions(),
    );
    const recorded = store.latest("aster-revisions", names.destroyPlan("ci"))!;
    assert.equal(recorded.fingerprint, FINGERPRINT);
    assert.equal(recorded.status, "planned");
    // A fingerprint that is not the newest plan's.
    await assert.rejects(
      () =>
        retire(
          { cluster: "ci", fingerprint: "b".repeat(64), run },
          store.revisions(),
        ),
      /not cluster ci's newest destroy plan/,
    );
    await retire(
      { cluster: "ci", fingerprint: FINGERPRINT, run },
      store.revisions(),
    );
    const a = store.latest("aster-revisions", names.authoritative("ci"))!;
    assert.equal(a.state, "absent");
    assert.equal(a.revision, 2);
    const r = store.latest("aster-revisions", names.revision("ci", 2))!;
    assert.equal(r.state, "absent");
    assert.equal(r.spec, null);
    assert.equal(r.previous, 1);
    const started = store.latest("aster-revisions", names.run("ci", run))!;
    assert.equal(started.kind, "destroy");
    assert.equal(started.status, "running");

    // The cluster's destroy record decides the outcome.
    store.put("ci", "destroy", "destroy-" + run, {
      status: "destroyed",
      phase: "finish",
      reason: "",
      simulated: true,
    });
    await recordDestroy({ cluster: "ci", run }, store.revisions());
    const ended = store.latest("aster-revisions", names.run("ci", run))!;
    assert.equal(ended.status, "verified");
    assert.equal(ended.kind, "destroy");
    assert.equal(ended.phase, "finish");

    // A repeat: already absent, no new revision; its outcome is its own.
    const again = "4d3c2b1a-0000-4000-8000-00000000d002";
    clusterPlan(store, "nothing", "c".repeat(64));
    await recordDestroyPlan({ cluster: "ci", run: "" }, store.revisions());
    await retire(
      { cluster: "ci", fingerprint: "c".repeat(64), run: again },
      store.revisions(),
    );
    assert.equal(
      store.latest("aster-revisions", names.authoritative("ci"))!.revision,
      2,
    );
    assert.equal(
      store.rows.filter((x) => x.spec === "revision").length,
      2,
    );
    store.put("ci", "destroy", "destroy-" + again, {
      status: "nothing",
      phase: "destroy",
      reason: "nothing to remove",
      simulated: true,
    });
    await recordDestroy({ cluster: "ci", run: again }, store.revisions());
    assert.equal(
      store.latest("aster-revisions", names.run("ci", again))!.status,
      "verified",
    );
    // A refused destroy (a stale plan) and one that recorded nothing.
    const stale = "4d3c2b1a-0000-4000-8000-00000000d003";
    await retire(
      { cluster: "ci", fingerprint: "c".repeat(64), run: stale },
      store.revisions(),
    );
    store.put("ci", "destroy", "destroy-" + stale, {
      status: "refused",
      phase: "destroy",
      reason: "stale destroy plan",
      simulated: true,
    });
    await recordDestroy({ cluster: "ci", run: stale }, store.revisions());
    const refused = store.latest("aster-revisions", names.run("ci", stale))!;
    assert.equal(refused.status, "refused");
    assert.equal(refused.reason, "stale destroy plan");
    const lost = "4d3c2b1a-0000-4000-8000-00000000d004";
    await retire(
      { cluster: "ci", fingerprint: "c".repeat(64), run: lost },
      store.revisions(),
    );
    await recordDestroy({ cluster: "ci", run: lost }, store.revisions());
    assert.equal(
      store.latest("aster-revisions", names.run("ci", lost))!.status,
      "failed",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("destroy: a present cluster with nothing left to remove goes absent", async () => {
  const { store, dir } = await bench();
  try {
    await propose({ cluster: "ci", spec }, store.revisions());
    const run = "4d3c2b1a-0000-4000-8000-00000000d005";
    clusterPlan(store, "nothing", FINGERPRINT);
    await recordDestroyPlan({ cluster: "ci", run: "" }, store.revisions());
    await retire(
      { cluster: "ci", fingerprint: FINGERPRINT, run },
      store.revisions(),
    );
    store.put("ci", "destroy", "destroy-" + run, {
      status: "nothing",
      phase: "destroy",
      reason: "nothing to remove",
      simulated: true,
    });
    await recordDestroy({ cluster: "ci", run }, store.revisions());
    const ended = store.latest("aster-revisions", names.run("ci", run))!;
    assert.equal(ended.status, "verified");
    assert.equal(ended.outcome, "nothing");
    const a = store.latest("aster-revisions", names.authoritative("ci"))!;
    assert.equal(a.state, "absent");
    assert.equal(a.revision, 2);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("destroy: a cluster whose create was refused goes off the map", async () => {
  const { store, dir, t } = await bench();
  try {
    const c = store.revisions();
    const absent = () =>
      store.latest("aster-revisions", names.authoritative("ci"))!.state;
    const plan = async () => {
      await recordDestroyPlan({ cluster: "ci", run: "" }, c);
      return store.latest("aster-revisions", names.destroyPlan("ci")) as {
        status: string;
        fingerprint: string;
        plan: { made: boolean; refusals: string[] };
      };
    };
    await assert.rejects(
      () => findTarget({ cluster: "ci" }, c),
      /no cluster ci/,
    );
    await propose({ cluster: "ci", spec }, c);
    // Another behavior has the name: the cluster was never made.
    store.behaviors.set("ci", {
      type: "swamp/serve-member",
      globalArguments: {},
    });
    await assert.rejects(
      () => create({ cluster: "ci" }, store.template(t)),
      /name ci is taken/,
    );
    await findTarget({ cluster: "ci" }, c);
    assert.equal(store.latest("aster-revisions", "target-ci")!.made, false);
    const p = await plan();
    assert.equal(p.status, "nothing");
    assert.deepEqual(p.plan.refusals, []);

    // Made in between: that plan no longer holds.
    const run = "4d3c2b1a-0000-4000-8000-00000000d006";
    const { fingerprint } = p;
    const other = store.behaviors.get("ci")!;
    store.behaviors.set("ci", {
      type: "@ehazlett/swamp/cluster",
      globalArguments: {},
    });
    await findTarget({ cluster: "ci" }, c);
    assert.equal(store.latest("aster-revisions", "target-ci")!.made, true);
    await assert.rejects(
      () => retire({ cluster: "ci", fingerprint, run }, c),
      /made since its destroy plan/,
    );
    assert.equal(absent(), "present");
    store.behaviors.set("ci", other);

    // A swamp that can't be asked says nothing about the cluster.
    const { runner: asked } = io;
    io.runner = () =>
      Promise.resolve({
        code: 1,
        stdout: new Uint8Array(),
        stderr: new TextEncoder().encode('{"error":"datastore is locked"}'),
      });
    await assert.rejects(() => findTarget({ cluster: "ci" }, c));
    await assert.rejects(() => retire({ cluster: "ci", fingerprint, run }, c));
    io.runner = asked;
    assert.equal(absent(), "present");

    await retire({ cluster: "ci", fingerprint, run }, c);
    assert.equal(absent(), "absent");
    await recordDestroy({ cluster: "ci", run }, c);
    const ended = store.latest("aster-revisions", names.run("ci", run))!;
    assert.equal(ended.status, "verified");
    assert.equal(ended.outcome, "nothing");

    // Made after that, and its behavior deleted: machines may be left.
    await propose({ cluster: "ci", spec }, c);
    store.put("aster-cluster-template", "cluster", "cluster-ci", {
      cluster: "ci",
      stateDir: "/nowhere/ci",
      member: "ci_member",
      revision: 3,
      provider: "lab-vms",
      status: "created",
      tls: { vault: "aster", action: "created" },
      createdAt: new Date().toISOString(),
    });
    const { plan: lost } = await plan();
    assert.equal(lost.refusals.length, 1);
    await assert.rejects(
      async () =>
        retire(
          { cluster: "ci", fingerprint: (await plan()).fingerprint, run },
          c,
        ),
      /was made, and its behavior is gone/,
    );
    assert.equal(absent(), "present");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** A cluster that was made and then destroyed, as its journal says it. */
async function destroyed(b: Awaited<ReturnType<typeof bench>>, name: string) {
  const { store, t } = b;
  await propose({ cluster: name, spec: { ...spec, name } }, store.revisions());
  await create({ cluster: name }, store.template(t)).then((made) =>
    store.put("aster-cluster-template", "cluster", "cluster-" + name, made)
  );
  const root = t.stateRoot + "/" + name;
  const s = await load(root);
  s.destroyed = true;
  await save(root, s);
  store.put("aster-revisions", "authoritative", "authoritative-" + name, {
    cluster: name,
    revision: 2,
    digest: "a".repeat(64),
    state: "absent",
    since: "2026-12-21T00:00:00.000Z",
  });
  return root;
}
const input = (...clusters: string[]) => ({ clusters, backups: false });

Deno.test("purge: nothing of a destroyed cluster stays but the count of its members", async () => {
  const b = await bench();
  const { store, dir, t } = b;
  try {
    const root = await destroyed(b, "ci");
    await destroyed(b, "other");
    store.vault.set("aster/trust-ci_member", "x");
    store.vault.set("aster/ci-else", "not the cluster's");
    const keys = () => [...store.vault.keys()].filter((k) => /\bci/.test(k));
    assert.equal(keys().length, 6);

    const cleared = await purgeClusters(input("ci"), store.template(t));
    assert.deepEqual([cleared.cleared, cleared.refused], [["ci"], []]);
    assert.deepEqual(keys(), ["aster/ci-else"]);
    const own = (n: string) =>
      store.rows.filter((r) => r.behavior === n).length;
    assert(own("ci") === 0 && own("other") > 0);
    assert.equal(
      store.latest("aster-cluster-template", "cluster-ci"),
      undefined,
    );
    const left = [...Deno.readDirSync(t.stateRoot)].map((e) => e.name).sort();
    assert.deepEqual(left, ["ci.destroyed-1", "other"]);
    assert.deepEqual([...Deno.readDirSync(root + ".destroyed-1")], []);

    // An environment goes with its last cluster.
    for (const environment of ["old", spec.environment]) {
      for (
        const [kind, name] of [["Proposal", ""], ["Plan", "-1"], ["Run", "-1"]]
      ) {
        store.put(
          "aster-revisions",
          "environment" + kind,
          `environment-${kind.toLowerCase()}-${environment}${name}`,
          { environment, clusters: [{ cluster: "ci" }] },
        );
      }
    }
    await forgetClusters({ clusters: ["ci"] }, store.revisions());
    const environments = store.rows.filter((r) =>
      r.name.startsWith("environment-")
    ).map((r) => r.attributes.environment);
    assert.deepEqual(environments, Array(3).fill(spec.environment));
    const named = (n: string) =>
      store.rows.filter((r) =>
        r.behavior === "aster-revisions" && r.attributes.cluster === n
      ).length;
    assert.equal(named("ci"), 0);
    assert(named("other") > 0);

    // The name again: from revision 1, as a member the Hub has not seen.
    await propose({ cluster: "ci", spec }, store.revisions());
    const again = await create({ cluster: "ci" }, store.template(t));
    assert.deepEqual([again.revision, again.member], [1, "ci_m2"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("purge: the Hub lists its member no more, also when a backup keeps the cluster", async () => {
  const b = await bench();
  const { store, dir, t } = b;
  try {
    const live = {
      ...t,
      federation: { behavior: "hub-federation", vault: "aster" },
    };
    const root = await destroyed(b, "ci");
    await Deno.mkdir(root + "/backups");
    await Deno.writeTextFile(root + "/backups/one.backup", "x");
    const asked: unknown[] = [];
    let hub: string | null = null;
    const context = () => {
      const c = store.template(live as typeof t);
      return {
        ...c,
        runModel: ((o) => {
          if (o.method !== "forgetMember") return c.runModel!(o);
          asked.push([o.modelType, o.name, o.arguments]);
          return Promise.resolve(
            hub
              ? { ok: false as const, error: { message: hub } }
              : { ok: true as const, resources: [] },
          );
        }) as NonNullable<typeof c.runModel>,
      };
    };
    const left = await purgeClusters(
      { clusters: ["ci"], leaveBackups: true },
      context(),
    );
    assert.deepEqual([left.cleared, left.refused, left.left], [[], [], ["ci"]]);
    assert.deepEqual(asked, [[
      "@ehazlett/swamp/federation",
      "hub-federation",
      { member: "ci_member" },
    ]]);
    assert((await Deno.stat(root + "/backups/one.backup")).isFile);
    // A Hub that does not answer: nothing else went, and it says so.
    hub = "unavailable";
    const input = { clusters: ["ci"], backups: true };
    const refused = await purgeClusters(input, context());
    assert.match(refused.refused[0].reason, /the Hub's member: unavailable/);
    assert((await Deno.stat(root + "/controller.json")).isFile);
    hub = null;
    assert.deepEqual((await purgeClusters(input, context())).cleared, ["ci"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("purge: a cluster that was never more than a plan goes, and each is told", async () => {
  const b = await bench();
  const { store, dir, t } = b;
  const told: string[] = [];
  const logger = {
    info: (m: string, p: Record<string, unknown> = {}) =>
      void told.push(m.replace(/\{(\w+)\}/g, (_, k) => String(p[k]))),
  };
  try {
    // Its destroy had nothing to remove, which leaves the journal as it was.
    const root = await destroyed(b, "ci");
    const s = await load(root);
    delete s.destroyed;
    await save(root, s);
    await destroyed(b, "other");
    const both = input("ci", "other");
    const r = await purgeClusters(both, { ...store.template(t), logger });
    assert.deepEqual([r.cleared, r.refused], [["ci", "other"], []]);
    await forgetClusters(both, { ...store.revisions(), logger });
    assert.deepEqual(told, [
      "Deleting the keys and files of ci, 1 of 2",
      "Deleting the keys and files of other, 2 of 2",
      "Deleting the records of ci, 1 of 2",
      "Deleting the records of other, 2 of 2",
    ]);
    assert.equal(
      store.rows.filter((x) => x.attributes.cluster === "ci").length,
      0,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("purge: a cluster that is there, half destroyed or with backups is refused alone", async () => {
  const b = await bench();
  const { store, dir, t } = b;
  const purge = async (clusters: string[], backups = false) =>
    Object.fromEntries(
      (await purgeClusters({ clusters, backups }, store.template(t))).refused
        .map((r) => [r.cluster, r.reason]),
    );
  try {
    const root = await destroyed(b, "kept");
    await Deno.mkdir(root + "/backups", { recursive: true });
    await Deno.writeTextFile(root + "/backups/one.backup", "x");
    store.vault.set("aster/backup-kept_member", "x");
    const half = await destroyed(b, "half");
    const s = await load(half);
    delete s.destroyed;
    s.providerId = "vm-1";
    await save(half, s);
    await destroyed(b, "gone");
    await propose({ cluster: "ci", spec }, store.revisions());
    await create({ cluster: "ci" }, store.template(t));
    const vault = store.vault.size;

    const why = await purge(["ci", "half", "kept", "gone", "nobody"]);
    assert.match(why.ci, /destroy it first/);
    assert.match(why.half, /does not say destroyed/);
    assert.match(why.kept, /1 kept backup:/);
    assert.match(why.nobody, /no such cluster/);
    const own = (n: string) =>
      store.rows.filter((r) => r.behavior === n).length;
    assert(!("gone" in why) && own("gone") === 0);
    // Only the four keys of the one that went.
    assert.equal(store.vault.size, vault - 4);
    for (const n of ["ci", "half", "kept"]) assert(own(n) > 0, n);
    await Deno.stat(root + "/backups/one.backup");

    // What Aster recorded of it stays while its own records do.
    const { refused } = await forgetClusters(
      { clusters: ["kept"] },
      store.revisions(),
    );
    assert.match(refused[0].reason, /own records are still there/);
    assert(store.latest("aster-revisions", "authoritative-kept"));

    assert.deepEqual(await purge(["kept"], true), {});
    assert(!store.vault.has("aster/backup-kept_member"));
    assert.deepEqual([...Deno.readDirSync(root + ".destroyed-1")], []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("purge: one that stopped half way goes on", async () => {
  const b = await bench();
  const { store, dir, t } = b;
  try {
    await destroyed(b, "ci");
    const first = await purgeClusters(input("ci"), {
      ...store.template(t),
      runModel: () =>
        Promise.resolve({ ok: false, error: { message: "interrupted" } }),
    });
    assert.match(first.refused[0].reason, /interrupted/);
    const then = await purgeClusters(input("ci"), store.template(t));
    assert.deepEqual(then.cleared, ["ci"]);
    const left = [...Deno.readDirSync(t.stateRoot)].map((e) => e.name);
    assert.deepEqual(left, ["ci.destroyed-1"]);
    // And once more: only its records are left to ask about.
    assert.deepEqual(
      (await purgeClusters(input("ci"), store.template(t))).cleared,
      ["ci"],
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
