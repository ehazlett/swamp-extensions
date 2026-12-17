import assert from "node:assert/strict";
import {
  assertNoKeyMaterial,
  type Capabilities,
  fingerprint,
  KEY_MATERIAL,
  type Machine,
  machineName,
  type Operation,
  sshHostRecord,
} from "../contract/contract.ts";
import { checkProvider, Recorder } from "../contract/conformance.ts";
import { sandbox } from "../contract/ssh_harness.ts";
import { generateKey, publicKeyOf, type Vaults } from "./keys.ts";
import { ensure, initializeSimulation, inspect, model, plan } from "./nox.ts";
import { address, Fake, hostKey } from "./nox_fixture.ts";

const identity = {
  environment: "sandbox",
  cluster: "dev",
  role: "serve",
  pool: "serve",
  ordinal: 0,
} as const;
const name = await machineName(identity);
const size = { cpus: 2, memoryMb: 4096, diskGb: 40 };
const request = { machine: identity, size, image: "debian-13" };

function settings(stateDir: string, baseUrl: string, deadlineMs: number) {
  return {
    stateDir,
    fleet: "nox-ssh",
    keyVault: "keys",
    target: {
      baseUrl,
      project: "aster-test",
      network: "demo-lab",
      image: "debian-13",
      credentialRef: "vault:aster-test/nox",
      limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
    },
    policy: {
      simulation: true,
      globalExclusion: true,
      freshInventory: true,
      immutableIdentity: true,
      worker: "node-1",
      deadlineMs,
    },
  };
}

/** swamp's vault service, in memory. */
class Vault {
  readonly values = new Map<string, string>();
  /** Every value it was ever given. */
  readonly seen = new Set<string>();
  fail = new Set<"get" | "put" | "delete">();
  /** False for a worker: its vault service has no delete. */
  canDelete = true;
  readonly service: Vaults = {
    get: (vault, key) => {
      if (this.fail.has("get")) return Promise.reject(new Error("backend"));
      const value = this.values.get(vault + "/" + key);
      if (value !== undefined) return Promise.resolve(value);
      const error = new Error("Secret '" + key + "' not found");
      error.name = "SecretNotFoundError";
      return Promise.reject(error);
    },
    put: (vault, key, value) => {
      if (this.fail.has("put")) return Promise.reject(new Error("backend"));
      this.seen.add(value);
      this.values.set(vault + "/" + key, value);
      return Promise.resolve();
    },
  };
  constructor() {
    Object.defineProperty(this.service, "delete", {
      get: () =>
        this.canDelete
          ? (vault: string, key: string) => {
            if (this.fail.has("delete")) {
              return Promise.reject(new Error("backend"));
            }
            this.values.delete(vault + "/" + key);
            return Promise.resolve();
          }
          : undefined,
    });
  }
}

/** The provider behavior, run through the contract's recording context. */
class Provider {
  readonly vault = new Vault();
  readonly logs: string[] = [];
  readonly recorder: Recorder;
  readonly globalArgs: ReturnType<typeof settings>;
  constructor(stateDir: string, baseUrl: string, deadlineMs: number) {
    this.globalArgs = settings(stateDir, baseUrl, deadlineMs);
    this.recorder = new Recorder(model, {
      globalArgs: this.globalArgs,
      request,
      definition: "nox",
      context: this.context,
    });
  }
  get context() {
    return {
      vaultService: this.vault.service,
      logger: {
        info: (...message: unknown[]) => {
          assertNoKeyMaterial(message, "log");
          this.logs.push(JSON.stringify(message));
        },
      },
    };
  }
  capabilities = () => this.recorder.run<Capabilities>("capabilities", {});
  ensure = (args: unknown = request) =>
    this.recorder.run<Machine>("ensureMachine", args);
  inspect = (machine: unknown = identity) =>
    this.recorder.run<Machine>("inspectMachine", { machine });
  start = () => this.recorder.run<Machine>("startMachine", this.target);
  stop = () => this.recorder.run<Machine>("stopMachine", this.target);
  remove = () => this.recorder.run<Machine>("deleteMachine", this.target);
  operation = (operation: unknown) =>
    this.recorder.run<Operation>("inspectOperation", { operation });
  readonly target = { machine: identity };
  /** Poll an operation to its end. Returns it and the number of polls. */
  async converge(machine: Machine) {
    assert(machine.operation, "an operation to poll");
    for (let polls = 1;; polls++) {
      assert(polls < 30, "the operation ends");
      const result = await this.operation(machine.operation);
      assert.deepEqual(result.operation, machine.operation);
      if (result.status !== "pending") return { ...result, polls };
    }
  }
  /** Make the machine and return it running. */
  async make() {
    const done = await this.converge(await this.ensure());
    assert.equal(done.status, "succeeded");
    const made = await this.inspect();
    assert.equal(made.state, "running");
    return made;
  }
  host() {
    return this.recorder.records.get(sshHostRecord(name));
  }
  /** The staged private key of the machine, while there is one. */
  staged() {
    return this.vault.values.get("keys/ssh-nox-" + name);
  }
}

async function files(dir: string, out: string[] = []) {
  for await (const entry of Deno.readDir(dir)) {
    const path = dir + "/" + entry.name;
    if (entry.isDirectory) await files(path, out);
    else out.push(await Deno.readTextFile(path));
  }
  return out;
}

/** No private key in data, logs, the state directory or anything sent to Nox. */
async function audit(root: string, f: Fake, p?: Provider) {
  const surfaces = [...await files(root), ...f.sent];
  const secrets: string[] = [];
  if (p) {
    surfaces.push(JSON.stringify([...p.recorder.records]), ...p.logs);
    secrets.push(...p.vault.seen, ...p.recorder.secrets.values());
  }
  surfaces.forEach((text, i) => assertNoKeyMaterial(text, "surface " + i));
  for (const secret of secrets) {
    assert.match(secret, KEY_MATERIAL);
    // A line from the middle of the key body, in case the armor is cut off.
    const line = secret.split("\n")[2];
    assert(line.length > 40);
    for (const text of surfaces) assert(!text.includes(line), "private key");
  }
}

const allowed = new RegExp(
  "^(GET .*|POST /vms|POST /keys|DELETE /keys/sshkey-[0-9a-f]{8}|" +
    "POST /vms/[a-z0-9-]+/actions/(start|stop)|DELETE /vms/[a-z0-9-]+)$",
);

async function scenario(
  test: (f: Fake, p: Provider, root: string) => Promise<void>,
  timeout = 2000,
) {
  const root = await Deno.makeTempDir();
  const stateDir = root + "/state";
  await Deno.mkdir(stateDir, { mode: 0o700 });
  const f = new Fake(stateDir + "/" + name, name);
  try {
    const p = new Provider(stateDir, await f.open(), timeout);
    await test(f, p, root);
    assert(!f.error);
    assert(!f.receivedAuth);
    assert(f.requests.every((r) => allowed.test(r)), "only known routes");
    assert.equal(f.posts.length, f.count("POST /vms") - f.count("POST /vms/"));
    await audit(root, f, p);
  } finally {
    await f.close();
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("direct loopback methods read one VM without writes, submit once, wait, bind and reuse", () =>
  scenario(async (f, p) => {
    const file = f.dir + "/checkpoint.json";
    const offer = await p.capabilities();
    assert.deepEqual(offer, {
      images: ["debian-13"],
      sizeClasses: [],
      limits: p.globalArgs.target.limits,
      networks: ["demo-lab"],
      features: ["stop"],
    });
    const absent = { identity, name, state: "absent", addresses: [] };
    assert.deepEqual(await p.inspect(), absent);
    assert(f.requests.every((r) => r.startsWith("GET ")));
    await assert.rejects(Deno.stat(f.dir), Deno.errors.NotFound);
    f.postHook = () => f.hiddenLists = 2;
    f.statuses = [
      "pending",
      "queued",
      "running",
      "suspended",
      "throttle",
      "unavailable",
    ];
    const pending = await p.ensure();
    const operation = { id: f.runId, kind: "ensure", machine: identity };
    assert.deepEqual(pending, { ...absent, state: "pending", operation });
    const [key] = f.library;
    assert.equal(key.name, name);
    assert.deepEqual(f.posts, [{
      name,
      project: "aster-test",
      network: "demo-lab",
      image: "debian-13",
      host: "node-1",
      vcpus: 2,
      memoryMb: 4096,
      diskGb: 40,
      keys: [key.id],
    }]);
    // Intent was saved before the POST, and nothing was polled yet.
    assert.deepEqual(f.phases, ["intent"]);
    assert.equal(f.checkpoint().runId, f.runId);
    assert.equal(p.host(), undefined);
    const writes = f.requests.length;
    assert.deepEqual(await p.inspect(), pending);
    assert(f.requests.slice(writes).every((r) => r.startsWith("GET /vms")));
    const done = await p.converge(pending);
    assert.equal(done.status, "succeeded");
    // Four waiting states, then a success that is not visible for one more
    // list (the inspect above used up the other).
    assert.equal(done.polls, 6);
    // The run ID was saved before every poll.
    assert.deepEqual(f.phases.slice(1), Array(8).fill(f.runId));
    assert.equal(f.checkpoint().status, "bound");
    assert.equal((await Deno.stat(file)).mode! & 0o777, 0o600);
    assert.equal((await Deno.stat(f.dir)).mode! & 0o777, 0o700);
    const made = await p.inspect();
    const { ssh } = made;
    assert(ssh);
    assert.deepEqual(made, {
      identity,
      name,
      state: "running",
      providerId: f.vm.simMachineId,
      addresses: [address],
      resources: size,
      ssh: {
        address,
        port: 22,
        user: "root",
        hostKey,
        hostKeyFingerprint: await fingerprint(hostKey),
        key: ssh.key,
        fleet: "nox-ssh",
        host: name,
      },
    });
    assert.deepEqual(await p.ensure(), made);
    f.vm.state = "stopped";
    f.vm.agent.current = false;
    assert.deepEqual(await p.inspect(), { ...made, state: "stopped" });
    assert.equal(f.posts.length, 1);
    assert.equal(f.count("POST /keys"), 1);
    const surfaces = JSON.stringify([
      [...p.recorder.records],
      await Deno.readTextFile(file),
    ]);
    for (const value of [f.marker, "vault:", "127.0.0.1"]) {
      assert(!surfaces.includes(value));
    }
  }));

Deno.test("accepted POST loses its response or acknowledgment, never adopted or repeated", async () => {
  for (const reply of ["drop", "invalid"] as const) {
    await scenario(async (f, p) => {
      f.createResponse = reply;
      await assert.rejects(p.ensure(), /ambiguous create/);
      assert.equal(f.checkpoint().status, "intent");
      for (const visible of [false, true]) {
        f.visible = visible;
        const seen = await p.inspect();
        assert.equal(seen.state, "failed");
        assert.equal(seen.operation, undefined);
        await assert.rejects(p.ensure(), /ambiguous create/);
        for (const act of [p.start, p.stop, p.remove]) {
          await assert.rejects(act(), /machine not owned/);
        }
      }
      assert.equal(f.posts.length, 1);
      assert.equal(f.count("POST /keys"), 1);
      assert.equal(f.count("GET /runs/"), 0);
    });
  }
});

Deno.test("unowned names block every method before writes, including matching keys", () =>
  scenario(async (f, p) => {
    f.visible = true;
    for (const project of ["another", "aster-test"]) {
      f.vm.project = project;
      const before = structuredClone(f.vm);
      for (const act of [p.inspect, p.start, p.stop, p.remove, p.ensure]) {
        await assert.rejects(act(), /VM name collision/);
      }
      assert.deepEqual(f.vm, before);
    }
    assert(f.requests.every((r) => r.startsWith("GET ")));
    assert.equal(f.checkpoint().status, "empty");
    f.visible = false;
    f.createResponse = "race";
    await assert.rejects(p.ensure(), /VM name collision/);
    await assert.rejects(p.ensure(), /ambiguous create/);
    assert.equal(f.posts.length, 1);
  }));

Deno.test("stale empty inventory and each missing guarantee forbid dispatch", () =>
  scenario(async (f, p) => {
    for (const header of Object.keys(f.headers)) {
      const saved = f.headers[header];
      delete f.headers[header];
      await assert.rejects(p.ensure(), /insufficient Nox guarantees/);
      f.headers[header] = saved;
    }
    f.headers["x-aster-inventory"] = "stale";
    await assert.rejects(p.ensure(), /insufficient Nox guarantees/);
    f.headers["x-aster-inventory"] = "complete-fresh";
    assert(f.requests.every((r) => r.startsWith("GET ")));
    let lists = 0;
    f.listHook = () => {
      if (++lists === 2) f.visible = true;
    };
    await assert.rejects(p.ensure(), /collision/);
    assert.equal(f.posts.length, 0);
    assert.equal(f.checkpoint().status, "empty");
    // The key made for the create that was not sent is removed with it.
    assert.equal(f.library.length, 1);
    assert(p.staged());
    f.visible = false;
    assert.equal((await p.remove()).state, "absent");
    assert.equal(f.library.length, 0);
    assert.equal(p.vault.values.size, 0);
    await assert.rejects(Deno.stat(f.dir), Deno.errors.NotFound);
  }));

Deno.test("a library entry that is not exactly this machine's unused key is refused", () =>
  scenario(async (f, p) => {
    const foreign = {
      id: "sshkey-0000000f",
      name,
      fingerprint: "SHA256:" + "A".repeat(43),
      publicKey: hostKey,
      vms: [] as string[],
    };
    f.library = [foreign];
    await assert.rejects(p.ensure(), /unverified SSH key/);
    const staged = p.staged();
    assert(staged);
    const own = {
      ...foreign,
      fingerprint: await fingerprint(publicKeyOf(staged)),
    };
    for (
      const library of [
        [{ ...own, name: "another" }],
        [{ ...own, vms: ["another"] }],
        [{ ...own, id: "not/an/id" }],
        [own, { ...own, id: "sshkey-0000000e" }],
        [own, { ...foreign, id: "sshkey-0000000e" }],
      ]
    ) {
      f.library = library;
      await assert.rejects(p.ensure(), /unverified SSH key/);
    }
    assert.equal(p.staged(), staged);
    assert.equal(f.count("POST "), 0);
    assert.equal(f.checkpoint().status, "empty");
  }));

Deno.test("the key is stored before it is registered and survives a dropped response at each step", () =>
  scenario(async (f, p) => {
    // The vault refuses the key: nothing is sent to Nox.
    p.vault.fail.add("put");
    await assert.rejects(p.ensure(), /vault write failed/);
    p.vault.fail.clear();
    assert.equal(f.count("POST "), 0);
    assert.equal(p.vault.seen.size, 0);

    // The registration never arrives. The key is in the vault already.
    f.lose.add("POST /keys");
    await assert.rejects(p.ensure(), /unverified SSH key/);
    const staged = p.staged();
    assert(staged);
    assert.match(staged, KEY_MATERIAL);
    assert.equal(f.library.length, 0);

    // A vault that cannot be read is not an empty vault: no second key.
    p.vault.fail.add("get");
    await assert.rejects(p.ensure(), /vault read failed/);
    p.vault.fail.clear();
    assert.equal(f.count("POST /keys"), 1);

    // The registration arrives and its reply is lost, then the create is
    // stopped by a late collision. Nox has the key, and so does the vault.
    f.drop.add("POST /keys");
    let lists = 0;
    f.listHook = () => f.visible = ++lists === 2;
    await assert.rejects(p.ensure(), /VM name collision/);
    f.listHook = () => {};
    f.visible = false;
    assert.equal(f.count("POST /keys"), 2);
    const print = await fingerprint(publicKeyOf(staged));
    assert.deepEqual(f.library.map((k) => k.fingerprint), [print]);
    assert.equal(p.staged(), staged);

    // The retry sends no key and makes none: it finds its own by fingerprint.
    const made = await p.make();
    assert.equal(f.count("POST /keys"), 2);
    assert.deepEqual(p.vault.seen, new Set([staged]));
    assert.deepEqual(f.posts.map((b) => (b as { keys: string[] }).keys), [[
      f.library[0].id,
    ]]);
    assert.deepEqual(f.vm.keys.keys, [{ fingerprint: print }]);
    assert.deepEqual(f.checkpoint().key, {
      id: f.library[0].id,
      fingerprint: print,
    });
    // The host record now holds the key, and the first vault key is gone.
    assert.deepEqual([...p.recorder.secrets.values()], [staged]);
    assert.equal(p.vault.values.size, 0);
    assert(made.ssh);
    assert.equal(
      p.recorder.secrets.get(made.ssh.key.key),
      staged,
    );
  }));

Deno.test("a key that cannot be moved to the host record is never lost", () =>
  scenario(async (f, p) => {
    const pending = await p.ensure();
    const staged = p.staged();
    assert(staged);
    // The first vault key cannot be removed once the host record is written.
    p.vault.fail.add("delete");
    await assert.rejects(p.operation(pending.operation), /vault delete failed/);
    assert.equal(f.checkpoint().status, "bound");
    assert.deepEqual([...p.recorder.secrets.values()], [staged]);
    p.vault.fail.clear();
    assert.equal((await p.operation(pending.operation)).status, "succeeded");
    const made = await p.inspect();
    assert(made.ssh);
    // The copy that could not be removed stays until the machine is deleted.
    assert.equal(p.staged(), staged);
    await p.converge(await p.remove());
    assert.equal(p.vault.values.size, 0);

    // With no private half the machine is not handed over as reachable.
    await scenario(async (f2, p2) => {
      const op = (await p2.ensure()).operation;
      p2.vault.values.clear();
      const lost = await p2.operation(op);
      assert.equal(lost.status, "failed");
      assert.equal(lost.diagnostic, "SSH private key missing");
      await assert.rejects(p2.inspect(), /SSH private key missing/);
      assert.equal(f2.count("POST /keys"), 1);
    });
  }));

Deno.test("missing or modified operator inputs and checkpoints stop before HTTP", () =>
  scenario(async (f, p, root) => {
    for (
      const [change, reason] of [
        [{ size: { ...size, diskGb: 3 } }, /invalid machine size/],
        [{ size: { ...size, cpus: 5 } }, /invalid machine size/],
        [{ image: "debian-12" }, /image not offered/],
        [{ network: "another" }, /network not offered/],
      ] as const
    ) {
      await assert.rejects(p.ensure({ ...request, ...change }), reason);
    }
    await assert.rejects(Deno.stat(f.dir), Deno.errors.NotFound);
    delete f.headers["x-aster-identity"];
    await assert.rejects(p.ensure(), /insufficient Nox guarantees/);
    f.requests.length = 0;
    const file = f.dir + "/operator.json";
    const original = await Deno.readTextFile(file);
    await assert.rejects(
      p.ensure({ ...request, size: { ...size, cpus: 1 } }),
      /machine exists with another size/,
    );
    for (
      const change of [
        { origin: { baseUrl: "https://example.invalid" } },
        { origin: { baseUrl: "http://127.0.0.1:1000" } },
        { origin: { project: "other" } },
        { origin: { worker: "other" } },
        { machine: { name: "other" } },
        { machine: { network: "other" } },
        { machine: { size: { ...size, diskGb: 3 } } },
        { machine: { identity: { ...identity, ordinal: 1 } } },
      ]
    ) {
      const config = JSON.parse(original);
      for (const [key, value] of Object.entries(change)) {
        Object.assign(config[key], value);
      }
      await Deno.writeTextFile(file, JSON.stringify(config));
      for (const act of [p.ensure, p.inspect, p.start, p.remove]) {
        await assert.rejects(act());
      }
    }
    await Deno.writeTextFile(file, original);
    // The provider settings changed under a machine made with others.
    for (
      const change of [{ target: { project: "other" } }, {
        policy: { worker: "other" },
      }, { policy: { simulation: false } }]
    ) {
      const moved = new Provider(root + "/state", "http://127.0.0.1:1", 2000);
      const args = moved.globalArgs as unknown as Record<string, object>;
      Object.assign(args.target, p.globalArgs.target);
      for (const [key, value] of Object.entries(change)) {
        Object.assign(args[key], value);
      }
      await assert.rejects(moved.ensure());
      await assert.rejects(moved.inspect());
    }
    await Deno.writeTextFile(f.dir + "/checkpoint.json", "{");
    await assert.rejects(p.ensure(), /invalid provider state/);
    await Deno.remove(f.dir + "/checkpoint.json");
    await assert.rejects(p.ensure(), /invalid provider state/);
    await Deno.chmod(root + "/state", 0o755);
    await assert.rejects(p.ensure(), /invalid simulation directory/);
    assert.equal(f.requests.length, 0);
  }));

Deno.test("bound identity cannot be replaced, renamed, lost or drifted", () =>
  scenario(async (f, p) => {
    await p.make();
    f.completed = false;
    const original = structuredClone(f.vm);
    for (
      const patch of [
        { name: "renamed" },
        { simMachineId: crypto.randomUUID() },
        { project: "other" },
        { worker: "other" },
        { overlay: { network: "other", ip: address } },
        { image: "other" },
        { vcpus: 1 },
        { memoryMb: 512 },
        { rootVolume: { sizeBytes: 1 } },
        { keys: { ...original.keys, keys: [{ fingerprint: "copied" }] } },
      ]
    ) {
      Object.assign(f.vm, original, patch);
      for (const act of [p.ensure, p.inspect]) {
        await assert.rejects(act(), /binding missing or changed/);
      }
    }
    // The machine is this provider's, but no longer where its target says.
    for (
      const patch of [
        { overlay: { network: "demo-lab", ip: "10.42.0.8" } },
        { simHostKey: (await generateKey()).publicKey },
        { keys: { ...original.keys, loginUser: "admin" } },
      ]
    ) {
      Object.assign(f.vm, original, patch);
      await assert.rejects(p.inspect(), /SSH target changed/);
    }
    Object.assign(f.vm, original);
    f.visible = false;
    await assert.rejects(p.ensure(), /binding missing or changed/);
    assert.equal(f.posts.length, 1);
    assert.equal(f.count("DELETE "), 0);
  }));

Deno.test("saved run survives a restart, then resumes by ID", () =>
  scenario(async (f, p) => {
    f.runStatus = "running";
    const pending = await p.ensure();
    assert.equal((await p.operation(pending.operation)).status, "pending");
    assert.equal(f.checkpoint().runId, f.runId);
    // Nothing but the checkpoint carries over: every call reads it again.
    assert.deepEqual(await p.inspect(), pending);
    assert.deepEqual(await p.ensure(), pending);
    assert.equal((await p.operation(pending.operation)).status, "pending");
    f.runStatus = "succeeded";
    assert.equal((await p.converge(pending)).status, "succeeded");
    assert.equal((await p.inspect()).providerId, f.runMachine);
    // A finished operation still answers.
    assert.equal((await p.operation(pending.operation)).status, "succeeded");
    assert.equal(f.posts.length, 1);
  }));

Deno.test("failed, missing, foreign or unprovable operations never bind or resubmit", () =>
  scenario(async (f, p) => {
    const pending = await p.ensure();
    const failed = async (diagnostic: string) => {
      const result = await p.operation(pending.operation);
      assert.deepEqual(result, {
        operation: pending.operation,
        status: "failed",
        diagnostic,
      });
    };
    f.runStatus = "failed";
    await failed("create operation failed");
    f.runStatus = "cancelled";
    await failed("create operation cancelled");
    f.runStatus = "bogus";
    await failed("unknown create status");
    f.runStatus = "succeeded";
    f.runCode = 404;
    await failed("Nox read refused");
    f.runCode = 200;
    f.runName = "other";
    await failed("invalid create operation");
    f.runName = name;
    f.runMachine = undefined;
    await failed("missing create identity");
    f.runMachine = crypto.randomUUID();
    await failed("VM binding missing or changed");
    assert.equal(f.checkpoint().status, "submitted");
    assert.deepEqual(await p.ensure(), pending);
    assert.equal(f.posts.length, 1);
    // An operation the provider did not start has failed.
    for (
      const operation of [
        { ...pending.operation, id: crypto.randomUUID() },
        { ...pending.operation, kind: "start" },
        { ...pending.operation, kind: "delete" },
        { ...pending.operation, machine: { ...identity, ordinal: 1 } },
      ]
    ) {
      const result = await p.operation(operation);
      assert.equal(result.status, "failed");
      assert.equal(result.diagnostic, "unknown operation");
    }
    assert(!JSON.stringify([...p.recorder.records]).includes(f.marker));
  }));

Deno.test("two calls on one machine serialize across the whole operation", () =>
  scenario(async (f, p) => {
    const dispatched = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.postHook = () => dispatched.resolve();
    f.hold = release.promise;
    const first = p.ensure();
    await dispatched.promise;
    for (const act of [p.ensure, p.inspect, p.stop, p.remove]) {
      await assert.rejects(act(), /provider busy/);
    }
    release.resolve();
    assert.equal((await first).state, "pending");
    assert.equal(f.posts.length, 1);
  }));

Deno.test("storage failure before intent or after acceptance stops progression", async () => {
  for (const when of ["intent", "submitted"]) {
    await scenario(async (f, p) => {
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
      await assert.rejects(p.ensure(), /checkpoint write failed/);
      await Deno.remove(file);
      await Deno.rename(file + ".saved", file);
      if (when === "submitted") {
        await assert.rejects(p.ensure(), /ambiguous create/);
      }
      assert.equal(f.posts.length, when === "intent" ? 0 : 1);
      assert.equal(f.count("GET /runs/"), 0);
    });
  }
});

Deno.test("redirect trap gets zero requests and stalled body hits deadline", () =>
  scenario(async (f, p) => {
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
      for (const act of [p.ensure, p.inspect, p.capabilities]) {
        await assert.rejects(act(), { message: "Nox read refused" });
      }
      assert(!hit);
      f.redirect = "";
      f.stall = true;
      await assert.rejects(p.ensure(), { message: "Nox deadline exceeded" });
      assert.equal(f.count("POST "), 0);
    } finally {
      await trap.shutdown();
    }
  }, 250));

Deno.test("catalog, network and worker must support the requested shape", () =>
  scenario(async (f, p) => {
    f.host.online = false;
    await assert.rejects(p.ensure(), /worker unavailable/);
    f.host.online = true;
    f.network.members = [];
    await assert.rejects(p.ensure(), /network unavailable/);
    assert.deepEqual((await p.capabilities()).networks, []);
    f.network.members = [{ worker: "node-1" }];
    f.images.presets = [];
    await assert.rejects(p.ensure(), /size unavailable/);
    f.images.images[0].hosts = [];
    await assert.rejects(p.capabilities(), /image or size unavailable/);
    assert.equal(f.count("POST "), 0);
  }));

Deno.test("the provider conforms to the contract", () =>
  scenario(async (f, p, root) => {
    const recorder = await checkProvider(model, {
      globalArgs: p.globalArgs,
      request,
      definition: "nox",
      context: p.context,
    });
    assert.equal(f.posts.length, 1);
    assert.equal(f.count("POST /keys"), 1);
    assert.equal(f.count("DELETE /keys/"), 1);
    assert.equal(f.count("DELETE /vms/"), 1);
    assert.deepEqual(f.library, []);
    // Nothing of the machine is left: no state, no vault key, no host record.
    assert.deepEqual([...Deno.readDirSync(root + "/state")], []);
    assert.equal(p.vault.values.size, 0);
    assert.equal(p.vault.seen.size, 1);
    assert(!recorder.records.has(sshHostRecord(name)));
    assert.deepEqual(recorder.deleted, [sshHostRecord(name)]);
    // Both deletes say what is left in the vault.
    assert.equal(p.logs.length, 2);
    for (const line of p.logs) assert.match(line, /"left":"nothing"/);
  }));

Deno.test("start and stop act once on an owned machine and return its end state", () =>
  scenario(async (f, p) => {
    // A machine that does not exist cannot be started or stopped.
    for (const act of [p.start, p.stop]) {
      await assert.rejects(act(), /machine not found/);
    }
    assert(f.requests.every((r) => r.startsWith("GET ")));
    const made = await p.make();
    assert.deepEqual(await p.start(), made);
    assert.equal(f.count("POST /vms/"), 0);

    const stopping = await p.stop();
    assert.equal(stopping.state, "pending");
    assert.equal(stopping.operation?.kind, "stop");
    assert.deepEqual(stopping.operation?.machine, identity);
    assert.deepEqual(await p.stop(), stopping);
    assert.deepEqual(await p.inspect(), stopping);
    for (const act of [p.start, p.remove]) {
      await assert.rejects(act(), /operation in progress/);
    }
    f.statuses = ["running"];
    assert.equal((await p.converge(stopping)).polls, 2);
    const stopped = await p.stop();
    assert.deepEqual(stopped, { ...made, state: "stopped" });
    assert.deepEqual(await p.inspect(), stopped);
    assert.equal((await p.operation(stopping.operation)).status, "succeeded");
    assert.equal(f.count("POST /vms/"), 1);
    assert.deepEqual(f.sent.filter((b) => b.includes("force")), [
      '{"force":false}',
    ]);

    const starting = await p.start();
    assert.equal(starting.operation?.kind, "start");
    assert.notEqual(starting.operation?.id, stopping.operation?.id);
    assert.equal((await p.converge(starting)).status, "succeeded");
    assert.deepEqual(await p.start(), made);
    assert.equal(f.count("POST /vms/"), 2);

    // A failed run is reported once and forgotten: the next stop sends anew.
    f.runStatus = "failed";
    const failing = await p.stop();
    const failed = await p.operation(failing.operation);
    assert.equal(failed.status, "failed");
    assert.equal(failed.diagnostic, "stop operation failed");
    assert.equal(
      (await p.operation(failing.operation)).diagnostic,
      "unknown operation",
    );
    f.runStatus = "succeeded";
    f.vm.state = "running";
    const retried = await p.stop();
    assert.notEqual(retried.operation?.id, failing.operation?.id);
    assert.equal((await p.converge(retried)).status, "succeeded");
    assert.equal(f.count("POST /vms/"), 4);

    // A run of another kind or name is not this operation.
    const foreign = await p.start();
    const [run] = [...f.runs.values()].slice(-1);
    run.inputs.action = "stop";
    assert.equal(
      (await p.operation(foreign.operation)).diagnostic,
      "invalid start operation",
    );
    run.inputs.action = "start";
    assert.equal((await p.converge(foreign)).status, "succeeded");

    // The reply to a stop is lost. The next call reads the VM first.
    f.drop.add("POST action");
    await assert.rejects(p.stop(), /Nox write failed/);
    assert.equal(f.vm.state, "stopping");
    const moving = await p.stop();
    assert.equal(moving.state, "pending");
    assert.equal(moving.operation, undefined);
    f.vm.state = "stopped";
    assert.deepEqual(await p.stop(), stopped);
    assert.equal(f.count("POST /vms/"), 6);

    // Someone else's machine under the name is never touched.
    const writes = f.count("POST ") + f.count("DELETE ");
    f.vm.simMachineId = crypto.randomUUID();
    for (const act of [p.start, p.stop, p.remove]) {
      await assert.rejects(act(), /binding missing or changed/);
    }
    assert.equal(f.count("POST ") + f.count("DELETE "), writes);
    assert.equal(f.checkpoint().status, "bound");
  }));

Deno.test("delete removes an owned machine, its library key, its host record and its state", () =>
  scenario(async (f, p) => {
    const absent = { identity, name, state: "absent", addresses: [] };
    // Nothing to delete is not an error, and nothing is sent.
    assert.deepEqual(await p.remove(), absent);
    assert(f.requests.every((r) => r.startsWith("GET ")));
    const made = await p.make();
    assert(p.host());

    // The DELETE needs Nox's confirmation header, and it is sent once.
    const deleting = await p.remove();
    assert.deepEqual(deleting, {
      identity,
      name,
      state: "pending",
      providerId: made.providerId,
      addresses: [],
      operation: deleting.operation,
    });
    assert.equal(deleting.operation?.kind, "delete");
    assert(f.sent.includes(name));
    assert.equal(f.checkpoint().status, "deleting");
    assert.deepEqual(await p.remove(), deleting);
    assert.deepEqual(await p.inspect(), deleting);
    for (const act of [p.ensure, p.start, p.stop]) {
      await assert.rejects(act(), /machine is being deleted/);
    }
    assert.equal(f.count("DELETE /vms/"), 1);

    // A failed run is reported and forgotten: the next delete sends anew.
    f.runStatus = "failed";
    const failed = await p.operation(deleting.operation);
    assert.equal(failed.diagnostic, "delete operation failed");
    f.runStatus = "succeeded";
    f.vm.state = "stopped";
    const again = await p.remove();
    assert.notEqual(again.operation?.id, deleting.operation?.id);
    assert.equal(f.count("DELETE /vms/"), 2);

    // The key's removal does not arrive: the delete is not finished.
    f.lose.add("DELETE /keys");
    const stuck = await p.operation(again.operation);
    assert.equal(stuck.diagnostic, "SSH key removal failed");
    assert.equal(f.library.length, 1);
    assert(p.host());
    assert.equal((await p.inspect()).state, "pending");
    // Its reply is lost: Nox is asked what it holds, and the delete ends.
    f.drop.add("DELETE /keys");
    const done = await p.operation(again.operation);
    assert.deepEqual(done, { operation: again.operation, status: "succeeded" });
    assert.equal(f.count("DELETE /keys/"), 2);
    assert.deepEqual(f.library, []);
    assert.equal(p.host(), undefined);
    assert.equal(p.recorder.deleted.length, 1);
    assert.equal(p.vault.values.size, 0);
    await assert.rejects(Deno.stat(f.dir), Deno.errors.NotFound);
    assert.match(p.logs.at(-1)!, /left in the vault/);

    // Deleted is deleted: every answer is the end state.
    assert.deepEqual(await p.inspect(), absent);
    assert.deepEqual(await p.remove(), absent);
    assert.equal((await p.operation(again.operation)).status, "succeeded");
    assert.equal(f.count("DELETE /vms/"), 2);
  }));

Deno.test("delete survives a lost reply and a machine that is already gone, and says what a worker leaves in the vault", () =>
  scenario(async (f, p) => {
    await p.make();
    p.vault.canDelete = false;
    f.drop.add("DELETE vm");
    await assert.rejects(p.remove(), /Nox write failed/);
    assert.equal(f.checkpoint().status, "deleting");
    assert.equal(f.checkpoint().deleteRunId, null);
    // Nox is deleting it: no second DELETE, and no run to poll.
    const moving = await p.remove();
    assert.equal(moving.state, "pending");
    assert.equal(moving.operation, undefined);
    assert.equal(f.count("DELETE /vms/"), 1);
    // Another VM took the name meanwhile: nothing of it is touched.
    const mine = f.vm.simMachineId;
    f.vm.simMachineId = crypto.randomUUID();
    await assert.rejects(p.remove(), /binding missing or changed/);
    f.vm.simMachineId = mine;
    // It is gone. The delete ends with the key and the state.
    f.visible = f.completed = false;
    const gone = await p.remove();
    assert.equal(gone.state, "absent");
    assert.deepEqual(f.library, []);
    assert.equal(f.count("DELETE /keys/"), 1);
    await assert.rejects(Deno.stat(f.dir), Deno.errors.NotFound);
    // A worker cannot delete vault keys. The record's key is left and named.
    assert.equal(p.host(), undefined);
    assert.match(p.logs.at(-1)!, /"left":"conformance\/host\.sshHost-/);
  }));

Deno.test("a bound machine that vanished is forgotten by delete, with what stays in the vault", () =>
  scenario(async (_f, p) => {
    // The first vault key cannot be removed here, so two keys are left.
    p.vault.canDelete = false;
    const made = await p.make();
    assert(p.staged());
    const deleting = await p.remove();
    const done = await p.converge(deleting);
    assert.equal(done.status, "succeeded");
    assert.equal(
      done.diagnostic,
      "left in the vault: keys/ssh-nox-" + name + ", conformance/" +
        made.ssh!.key.key,
    );
    assert.equal(p.vault.values.size, 1);
    assert.equal(p.host(), undefined);

    await scenario(async (f2, p2) => {
      await p2.make();
      f2.visible = f2.completed = false;
      assert.equal((await p2.remove()).state, "absent");
      assert.equal(f2.count("DELETE /vms/"), 0);
      assert.deepEqual(f2.library, []);
      assert.equal(p2.host(), undefined);
      assert.equal(p2.vault.values.size, 0);
    });
  }));

Deno.test("a generated key is one OpenSSH accepts", {
  ignore: (await Deno.permissions.query({ name: "run", command: "ssh-keygen" }))
    .state !== "granted",
}, async () => {
  const pair = await generateKey();
  assert.match(pair.privateKey, KEY_MATERIAL);
  assert.equal(publicKeyOf(pair.privateKey), pair.publicKey);
  assert.notEqual((await generateKey()).publicKey, pair.publicKey);
  for (const broken of ["", "x" + pair.privateKey, pair.privateKey.slice(40)]) {
    assert.throws(() => publicKeyOf(broken), /invalid stored SSH key/);
  }
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(dir + "/key", pair.privateKey, { mode: 0o600 });
    const derived = await new Deno.Command("ssh-keygen", {
      args: ["-y", "-f", dir + "/key"],
      stdin: "null",
    }).output();
    assert(derived.success, new TextDecoder().decode(derived.stderr));
    assert.equal(
      new TextDecoder().decode(derived.stdout).trim(),
      pair.publicKey,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name:
    "offline: one machine through a real swamp repo, its key only ever in the vault",
  ignore: (await Deno.permissions.query({ name: "run" })).state !== "granted",
  async fn() {
    const result = await sandbox(new URL("./check_swamp.ts", import.meta.url));
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^ok: /m);
  },
});

// The cluster package still calls these directly, by plan digest.
const clusterName = "sandbox-dev-serve-d04fc52c4f707d52";
const proposal = {
  schemaVersion: 1,
  environment: "sandbox",
  cluster: "dev",
  provider: "nox-01",
  serve: { execution: "local", cpus: 2, memoryMb: 4096, diskGb: 40 },
  workerPools: [],
  vmName: clusterName,
  resolvedVersion: "20261213.225510.0-sha.9320de7f",
};

Deno.test("the cluster package's functions plan, ensure and inspect by plan digest", async () => {
  const root = await Deno.makeTempDir();
  const f = new Fake(root + "/state", clusterName);
  try {
    const { target, policy } = settings("", await f.open(), 450);
    const bytes = new TextEncoder().encode(JSON.stringify([proposal, target]));
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
      .toHex();
    const config = { plan: { ...proposal, digest: d }, target, policy };
    await assert.rejects(
      initializeSimulation(root + "/other", {
        ...config,
        policy: { ...policy, keyId: "key-42" },
      }),
      /cannot initialize simulation/,
    );
    await initializeSimulation(f.dir, config);
    const before = await Deno.readTextFile(f.dir + "/checkpoint.json");
    const absent = {
      simulated: true,
      planDigest: d,
      vmName: clusterName,
      serve: proposal.serve,
      status: "absent",
    };
    assert.deepEqual(await inspect(f.dir, d), absent);
    assert.deepEqual(await plan(f.dir, d), { ...absent, action: "create" });
    assert.equal(await Deno.readTextFile(f.dir + "/checkpoint.json"), before);
    assert(f.requests.every((r) => r.startsWith("GET ")));
    await assert.rejects(ensure(f.dir, "0".repeat(64)), /stale cluster plan/);
    // The saved run survives the deadline and resumes by ID.
    f.runStatus = "running";
    await assert.rejects(ensure(f.dir, d), /deadline/);
    assert.equal(f.checkpoint().runId, f.runId);
    assert.deepEqual(await inspect(f.dir, d), {
      ...absent,
      status: "submitted",
      runId: f.runId,
    });
    assert.equal((await plan(f.dir, d)).action, "resume");
    f.runStatus = "succeeded";
    const made = await ensure(f.dir, d);
    assert.deepEqual(made, await ensure(f.dir, d));
    assert.equal(made.machineId, f.vm.simMachineId);
    assert.equal(made.runId, f.runId);
    assert(made.running && made.agentReady);
    assert.match(made.providerBinding, /^[0-9a-f]{64}$/);
    assert.equal((await plan(f.dir, d)).action, "reuse");
    f.vm.state = "stopped";
    const observed = await inspect(f.dir, d);
    assert(observed.status === "owned" && !observed.running);
    assert.equal(f.posts.length, 1);
    assert.equal(f.count("POST /keys"), 1);
    assert.deepEqual(f.posts.map((b) => (b as { keys: string[] }).keys), [[
      f.library[0].id,
    ]]);
    assert(!f.error);
    await audit(root, f);
  } finally {
    await f.close();
    await Deno.remove(root, { recursive: true });
  }
});
