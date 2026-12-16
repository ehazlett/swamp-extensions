import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { ensure, initializeSimulation, inspect, model, plan } from "./nox.ts";

const name = "sandbox-dev-serve-d04fc52c4f707d52";
const keyId = "key-42";
const fingerprint = "SHA256:" + "A".repeat(43);
const proposal = {
  schemaVersion: 1,
  environment: "sandbox",
  cluster: "dev",
  provider: "nox-01",
  serve: { execution: "local", cpus: 2, memoryMb: 4096, diskGb: 40 },
  workerPools: [],
  vmName: name,
  resolvedVersion: "20261213.225510.0-sha.9320de7f",
};
const createBody = {
  name,
  project: "aster-test",
  network: "demo-lab",
  image: "debian-13",
  host: "node-1",
  vcpus: 2,
  memoryMb: 4096,
  diskGb: 40,
  keys: [keyId],
};

async function fixture(baseUrl: string, deadlineMs: number) {
  const target = {
    baseUrl,
    project: "aster-test",
    network: "demo-lab",
    image: "debian-13",
    credentialRef: "vault:aster-test/nox",
    limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
  };
  const bytes = new TextEncoder().encode(JSON.stringify([proposal, target]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
    .toHex();
  return {
    plan: { ...proposal, digest },
    target,
    policy: {
      simulation: true,
      globalExclusion: true,
      freshInventory: true,
      immutableIdentity: true,
      worker: "node-1",
      keyId,
      fingerprint,
      deadlineMs,
    },
  };
}

function machine() {
  return {
    name,
    simMachineId: crypto.randomUUID() as string,
    project: "aster-test",
    worker: "node-1",
    overlay: { network: "demo-lab" },
    image: "debian-13",
    vcpus: 2,
    memoryMb: 4096,
    rootVolume: { sizeBytes: 40 * 2 ** 30 },
    state: "running",
    agent: { current: true, staged: false },
    pending: null,
    keys: { status: "in-sync", keys: [{ fingerprint }] },
  };
}

// Server state is independent of the provider. Checkpoint samples observe
// ordering only, never decide whether a request succeeds.
class Fake {
  readonly vm = machine();
  readonly runId = crypto.randomUUID();
  readonly requests: string[] = [];
  readonly phases: string[] = [];
  readonly posts: unknown[] = [];
  readonly headers: Record<string, string> = {
    "x-aster-inventory": "complete-fresh",
    "x-aster-exclusion": "global",
    "x-aster-identity": "immutable",
  };
  host = {
    worker: "node-1",
    ready: true,
    online: true,
    arch: "x86_64",
    cpus: 4,
    memoryAvailableBytes: 8192 * 2 ** 20,
    storage: { freeBytes: 64 * 2 ** 30 },
  };
  network = { name: "demo-lab", members: [{ worker: "node-1" }] };
  images = {
    images: [{
      id: "debian-13",
      hosts: ["node-1"],
      arches: ["x86_64"],
      minDiskGb: 3,
    }],
    memoryMb: [4096],
    diskGb: [32, 48],
    presets: [{ memoryMb: 8192, diskGb: 40 }],
  };
  keys = [{ id: keyId, fingerprint, vms: [] as string[] }];
  visible = false;
  hiddenLists = 0;
  statuses: string[] = [];
  runStatus = "succeeded";
  runName = name;
  runMachine: string | undefined = this.vm.simMachineId;
  runCode = 200;
  createResponse: "ok" | "drop" | "race" | "invalid" = "ok";
  postHook = () => {};
  listHook = () => {};
  redirect = "";
  stall = false;
  marker = crypto.randomUUID();
  error = false;
  receivedAuth = false;
  readonly server = createServer((req, res) => {
    const route = req.method + " " + req.url;
    this.requests.push(route);
    if (req.headers.authorization) this.receivedAuth = true;
    let body = "";
    req.on("data", (chunk) => body += chunk);
    req.on("end", () => {
      try {
        this.reply(res, route, body);
      } catch {
        this.error = true;
        res.destroy();
      }
    });
  });
  constructor(readonly dir: string) {}
  checkpoint() {
    return JSON.parse(Deno.readTextFileSync(this.dir + "/checkpoint.json"))
      .state;
  }
  reply(res: ServerResponse, route: string, body: string) {
    const send = (data: unknown, status = 200) => {
      res.writeHead(status, {
        ...this.headers,
        "content-type": "application/json",
      });
      res.end(JSON.stringify(data));
    };
    if (this.redirect) {
      res.setHeader("location", this.redirect);
      return send({}, 307);
    }
    if (this.stall) {
      res.writeHead(200);
      res.write("[");
      return;
    }
    if (route === "GET /api/v1/hosts") return send([this.host]);
    if (route === "GET /api/v1/networks/demo-lab") return send(this.network);
    if (route === "GET /api/v1/images") return send(this.images);
    if (route === "GET /api/v1/keys") return send({ keys: this.keys });
    if (route === "GET /api/v1/vms") {
      this.listHook();
      if (this.hiddenLists > 0) this.hiddenLists--;
      else if (this.completed) this.visible = true;
      return send(this.visible ? [this.vm] : []);
    }
    if (route === "GET /api/v1/vms/" + name) {
      return this.visible && this.vm.name === name
        ? send(this.vm)
        : send({ error: "unknown_vm", message: this.marker }, 404);
    }
    if (route === "POST /api/v1/vms") {
      const input = JSON.parse(body);
      this.posts.push(input);
      this.phases.push(this.checkpoint().status);
      if (input.keys.length !== 1 || input.keys[0] !== keyId) {
        return send({ error: "unknown_key" }, 404);
      }
      this.postHook();
      if (this.createResponse === "race") {
        return send({ error: "vm_exists" }, 409);
      }
      if (this.createResponse === "drop") {
        this.visible = true;
        res.destroy();
        return;
      }
      return send({
        runId: this.createResponse === "invalid"
          ? this.marker + "?"
          : this.runId,
      }, 202);
    }
    if (route.startsWith("GET /api/v1/runs/" + this.runId + "?wait=")) {
      this.phases.push(this.checkpoint().runId);
      const status = this.statuses.shift() ?? this.runStatus;
      if (status === "throttle") return send({}, 429);
      if (status === "unavailable") return send({}, 503);
      if (status === "succeeded" && this.runCode === 200) this.completed = true;
      return send({
        id: this.runId,
        workflow: "create-vm",
        inputs: { name: this.runName },
        status,
        simMachineId: this.runMachine,
        error: this.marker,
      }, this.runCode);
    }
    throw new Error("unexpected request");
  }
  completed = false;
  async open() {
    await new Promise<void>((resolve) =>
      this.server.listen(0, "127.0.0.1", resolve)
    );
    const address = this.server.address();
    assert(address && typeof address === "object");
    return "http://127.0.0.1:" + address.port;
  }
  async close() {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

async function scenario(
  test: (f: Fake, digest: string) => Promise<void>,
  timeout = 2000,
) {
  const root = await Deno.makeTempDir();
  const f = new Fake(root + "/state");
  try {
    const config = await fixture(await f.open(), timeout);
    await initializeSimulation(f.dir, config);
    await test(f, config.plan.digest);
    assert(!f.error);
    assert(!f.receivedAuth);
    assert(
      f.requests.every((r) => r.startsWith("GET ") || r === "POST /api/v1/vms"),
    );
    assert.equal(
      f.posts.length,
      f.requests.filter((r) => r.startsWith("POST ")).length,
    );
  } finally {
    await f.close();
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("direct loopback methods plan one VM without writes, wait, bind and reuse", () =>
  scenario(async (f, d) => {
    const output: unknown[] = [];
    const context = {
      globalArgs: { stateDir: f.dir },
      writeResource: (_spec: string, _name: string, value: unknown) => {
        output.push(value);
        return Promise.resolve("handle");
      },
    };
    const file = f.dir + "/checkpoint.json";
    const before = await Deno.readTextFile(file);
    for (const method of [model.methods.inspect, model.methods.plan]) {
      await method.execute({ planDigest: d }, context);
    }
    const absent = {
      simulated: true,
      planDigest: d,
      vmName: name,
      serve: proposal.serve,
      status: "absent",
    };
    assert.deepEqual(output, [absent, { ...absent, action: "create" }]);
    assert.equal(await Deno.readTextFile(file), before);
    assert(f.requests.every((r) => r.startsWith("GET ")));
    f.postHook = () => f.hiddenLists = 2;
    f.statuses = [
      "pending",
      "queued",
      "running",
      "suspended",
      "throttle",
      "unavailable",
    ];
    await model.methods.ensure.execute({ planDigest: d }, context);
    assert.deepEqual(f.posts, [createBody]);
    assert.deepEqual(f.phases, ["intent", ...Array(7).fill(f.runId)]);
    const firstPoll = f.requests.findIndex((r) => r.includes("/runs/"));
    assert(
      f.requests.slice(firstPoll, firstPoll + 7).every((r) =>
        r.includes("/runs/")
      ),
    );
    assert.equal(f.requests.slice(firstPoll + 7).length, 6);
    assert.equal(f.checkpoint().status, "bound");
    assert.equal((await Deno.stat(file)).mode! & 0o777, 0o600);
    const again = await ensure(f.dir, d);
    assert.deepEqual(again, output[2]);
    assert.equal(again.machineId, f.vm.simMachineId);
    assert.equal(again.runId, f.runId);
    assert(again.running && again.agentReady);
    assert.match(again.providerBinding, /^[0-9a-f]{64}$/);
    assert.equal((await plan(f.dir, d)).action, "reuse");
    f.vm.state = "stopped";
    f.vm.agent.current = false;
    const observed = await inspect(f.dir, d);
    assert(
      observed.status === "owned" && !observed.running && !observed.agentReady,
    );
    assert.equal(f.posts.length, 1);
    const surfaces = JSON.stringify([output, await Deno.readTextFile(file)]);
    for (const value of [f.marker, fingerprint, "vault:", "127.0.0.1", keyId]) {
      assert(!surfaces.includes(value));
    }
  }));

Deno.test("accepted POST loses its response or acknowledgment, never adopted or repeated", async () => {
  for (const reply of ["drop", "invalid"] as const) {
    await scenario(async (f, d) => {
      f.createResponse = reply;
      await assert.rejects(ensure(f.dir, d), /ambiguous create/);
      assert.equal(f.checkpoint().status, "intent");
      for (const visible of [false, true]) {
        f.visible = visible;
        assert.equal((await inspect(f.dir, d)).status, "intent");
        await assert.rejects(plan(f.dir, d), /ambiguous create/);
        await assert.rejects(ensure(f.dir, d), /ambiguous create/);
      }
      assert.deepEqual(f.posts, [createBody]);
      assert(!f.requests.some((r) => r.includes("/runs/")));
    });
  }
});

Deno.test("unowned names block every method before writes, including matching keys", () =>
  scenario(async (f, d) => {
    f.visible = true;
    for (const project of ["another", "aster-test"]) {
      f.vm.project = project;
      const before = structuredClone(f.vm);
      for (const fn of [inspect, plan, ensure]) {
        await assert.rejects(fn(f.dir, d), /VM name collision/);
      }
      assert.deepEqual(f.vm, before);
    }
    assert.equal(f.posts.length, 0);
    assert.equal(f.checkpoint().status, "empty");
    f.visible = false;
    f.createResponse = "race";
    await assert.rejects(ensure(f.dir, d), /VM name collision/);
    await assert.rejects(ensure(f.dir, d), /ambiguous create/);
    assert.equal(f.posts.length, 1);
  }));
Deno.test("stale empty inventory and each missing guarantee forbid dispatch", () =>
  scenario(async (f, d) => {
    for (const header of Object.keys(f.headers)) {
      const saved = f.headers[header];
      delete f.headers[header];
      await assert.rejects(ensure(f.dir, d), /insufficient Nox guarantees/);
      f.headers[header] = saved;
    }
    f.headers["x-aster-inventory"] = "stale";
    await assert.rejects(ensure(f.dir, d), /insufficient Nox guarantees/);
    f.headers["x-aster-inventory"] = "complete-fresh";
    let lists = 0;
    f.listHook = () => {
      if (++lists === 2) f.visible = true;
    };
    await assert.rejects(ensure(f.dir, d), /collision/);
    assert.equal(f.posts.length, 0);
    assert.equal(f.checkpoint().status, "empty");
  }));

Deno.test("key mapping requires a unique unused library ID with trusted fingerprint", () =>
  scenario(async (f, d) => {
    const [key] = f.keys;
    for (
      const keys of [
        [],
        [{ ...key, id: "wrong" }],
        [{ ...key, fingerprint: "wrong" }],
        [{ ...key, vms: ["other"] }],
        [key, key],
      ]
    ) {
      f.keys = keys;
      await assert.rejects(ensure(f.dir, d), /unverified SSH key/);
    }
    assert.equal(f.posts.length, 0);
  }));

Deno.test("missing or modified operator inputs and checkpoints stop before HTTP", () =>
  scenario(async (f, d) => {
    const file = f.dir + "/operator.json";
    const original = await Deno.readTextFile(file);
    await assert.rejects(ensure(f.dir, "0".repeat(64)), /stale/);
    for (
      const change of [
        { policy: { globalExclusion: false } },
        { policy: { freshInventory: false } },
        { policy: { immutableIdentity: false } },
        { policy: { worker: "other" } },
        { target: { baseUrl: "https://example.invalid" } },
        { target: { baseUrl: "http://127.0.0.1:1000/path" } },
        { target: { project: "other" } },
        { plan: { vmName: "other" } },
        { plan: { serve: { ...proposal.serve, diskGb: 3 } } },
      ]
    ) {
      const config = JSON.parse(original);
      for (const [key, value] of Object.entries(change)) {
        Object.assign(config[key], value);
      }
      await Deno.writeTextFile(file, JSON.stringify(config));
      await assert.rejects(ensure(f.dir, d));
    }
    await Deno.writeTextFile(file, original);
    const badSize = await fixture(JSON.parse(original).target.baseUrl, 2000);
    badSize.target.limits.diskGb = 16;
    badSize.plan.digest = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify([proposal, badSize.target])),
      ),
    ).toHex();
    await Deno.writeTextFile(file, JSON.stringify(badSize));
    await assert.rejects(
      ensure(f.dir, badSize.plan.digest),
      /invalid machine size/,
    );
    await Deno.writeTextFile(file, original);
    await Deno.writeTextFile(f.dir + "/checkpoint.json", "{");
    await assert.rejects(ensure(f.dir, d), /invalid provider state/);
    await Deno.remove(f.dir + "/checkpoint.json");
    await assert.rejects(ensure(f.dir, d), /invalid provider state/);
    assert.equal(f.requests.length, 0);
  }));

Deno.test("bound identity cannot be replaced, renamed, lost or drifted", () =>
  scenario(async (f, d) => {
    await ensure(f.dir, d);
    f.completed = false;
    const original = structuredClone(f.vm);
    for (
      const patch of [
        { name: "renamed" },
        { simMachineId: crypto.randomUUID() },
        { project: "other" },
        { worker: "other" },
        { overlay: { network: "other" } },
        { image: "other" },
        { vcpus: 1 },
        { memoryMb: 512 },
        { rootVolume: { sizeBytes: 1 } },
        { keys: { ...original.keys, keys: [{ fingerprint: "copied" }] } },
      ]
    ) {
      Object.assign(f.vm, original, patch);
      await assert.rejects(ensure(f.dir, d), /binding missing or changed/);
    }
    f.visible = false;
    await assert.rejects(ensure(f.dir, d), /binding missing or changed/);
    assert.equal(f.posts.length, 1);
  }));

Deno.test("saved run survives deadline, then resumes by ID", () =>
  scenario(async (f, d) => {
    f.runStatus = "running";
    await assert.rejects(ensure(f.dir, d), /deadline/);
    assert.equal(f.checkpoint().runId, f.runId);
    assert.equal((await inspect(f.dir, d)).status, "submitted");
    assert.equal((await plan(f.dir, d)).action, "resume");
    f.runStatus = "succeeded";
    assert.equal((await ensure(f.dir, d)).machineId, f.runMachine);
    assert.equal(f.posts.length, 1);
  }, 450));

Deno.test("failed, missing, foreign or unprovable operations never bind or resubmit", () =>
  scenario(async (f, d) => {
    for (const status of ["failed", "cancelled", "bogus"]) {
      f.runStatus = status;
      await assert.rejects(ensure(f.dir, d), /failed|cancelled|unknown create/);
    }
    f.runStatus = "succeeded";
    f.runCode = 404;
    await assert.rejects(ensure(f.dir, d), /read refused/);
    f.runCode = 200;
    f.runName = "other";
    await assert.rejects(ensure(f.dir, d), /invalid create operation/);
    f.runName = name;
    f.runMachine = undefined;
    await assert.rejects(ensure(f.dir, d), /missing create identity/);
    f.runMachine = crypto.randomUUID();
    await assert.rejects(ensure(f.dir, d), /binding missing or changed/);
    assert.equal(f.checkpoint().status, "submitted");
    assert.equal(f.posts.length, 1);
  }));

Deno.test("two ensures serialize across the whole operation", () =>
  scenario(async (f, d) => {
    const dispatched = Promise.withResolvers<void>();
    f.postHook = () => dispatched.resolve();
    f.statuses = ["running", "running"];
    const first = ensure(f.dir, d);
    await dispatched.promise;
    await assert.rejects(ensure(f.dir, d), /provider busy/);
    await first;
    assert.equal(f.posts.length, 1);
  }));

Deno.test("storage failure before intent or after acceptance stops progression", async () => {
  for (const when of ["intent", "submitted"]) {
    await scenario(async (f, d) => {
      const file = f.dir + "/checkpoint.json";
      const interrupt = () => {
        Deno.renameSync(file, file + ".saved");
        Deno.mkdirSync(file);
      };
      if (when === "intent") {
        let lists = 0;
        f.listHook = () => {
          if (++lists === 2) interrupt();
        };
      } else f.postHook = interrupt;
      await assert.rejects(ensure(f.dir, d), /checkpoint write failed/);
      await Deno.remove(file);
      await Deno.rename(file + ".saved", file);
      if (when === "submitted") {
        await assert.rejects(ensure(f.dir, d), /ambiguous create/);
      }
      assert.equal(f.posts.length, when === "intent" ? 0 : 1);
      assert(!f.requests.some((r) => r.includes("/runs/")));
    });
  }
});

Deno.test("redirect trap gets zero requests and stalled body hits deadline", () =>
  scenario(async (f, d) => {
    let hit = false;
    const trap = Deno.serve({
      hostname: "127.0.0.1",
      port: 0,
      onListen: () => {},
    }, () => {
      hit = true;
      return new Response();
    });
    try {
      f.redirect = "http://127.0.0.1:" + trap.addr.port + "/" + f.marker;
      await assert.rejects(ensure(f.dir, d), { message: "Nox read refused" });
      assert(!hit);
      f.redirect = "";
      f.stall = true;
      await assert.rejects(ensure(f.dir, d), {
        message: "Nox deadline exceeded",
      });
      assert.equal(f.posts.length, 0);
    } finally {
      await trap.shutdown();
    }
  }, 250));
Deno.test("catalog, network and worker must support the requested shape", () =>
  scenario(async (f, d) => {
    f.host.online = false;
    await assert.rejects(ensure(f.dir, d), /worker unavailable/);
    f.host.online = true;
    f.network.members = [];
    await assert.rejects(ensure(f.dir, d), /network unavailable/);
    f.network.members = [{ worker: "node-1" }];
    f.images.presets = [];
    await assert.rejects(ensure(f.dir, d), /size unavailable/);
    assert.equal(f.posts.length, 0);
  }));
