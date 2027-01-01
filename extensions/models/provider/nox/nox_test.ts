import assert from "node:assert/strict";
import {
  assertNoKeyMaterial,
  type Capabilities,
  clusterName,
  fingerprint,
  jumpProxyCommand,
  KEY_MATERIAL,
  type Machine,
  machineName,
  type NetworkPaths,
  type Operation,
  type PublicAddress,
  sshHostRecord,
} from "../contract/contract.ts";
import { checkProvider, Recorder } from "../contract/conformance.ts";
import { sandbox } from "../contract/ssh_harness.ts";
import { Client, DEADLINE, STOPPED } from "./client.ts";
import { ensureJumpKey, jumpKeyFile } from "./jump.ts";
import { generateKey, keyName, publicKeyOf, type Vaults } from "./keys.ts";
import { model } from "./nox.ts";
import { logins, pause } from "./rotate.ts";
import { balancerName } from "./address.ts";
import {
  address,
  Fake,
  type FakeRule,
  hostKey,
  hostKeys,
  TOKEN,
} from "./nox_fixture.ts";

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
const JUMP_KEY = "/etc/aster/jump-key";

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
    policy: { worker: "node-1", deadlineMs },
  } as {
    stateDir: string;
    fleet: string;
    keyVault: string;
    target: Record<string, unknown> & { limits: unknown };
    policy: Record<string, unknown>;
    jumpIdentityFile?: string;
    jump?: "auto";
    sshPort?: number;
  };
}

/** swamp's vault service, in memory. */
class Vault {
  readonly values = new Map<string, string>([["aster-test/nox", TOKEN]]);
  /** Every value it was ever given by the provider. */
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
  /** The vault keys the provider holds, without the API token. */
  get keys() {
    return [...this.values.keys()].filter((k) => k !== "aster-test/nox");
  }
}

/** The provider behavior, run through the contract's recording context. */
class Provider {
  readonly vault = new Vault();
  readonly logs: string[] = [];
  readonly recorder: Recorder;
  readonly globalArgs: ReturnType<typeof settings>;
  constructor(
    stateDir: string,
    baseUrl: string,
    deadlineMs: number,
    extra: Partial<ReturnType<typeof settings>> = {},
  ) {
    this.globalArgs = { ...settings(stateDir, baseUrl, deadlineMs), ...extra };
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
  rotate = (rotation = "r-1") =>
    this.recorder.run<Machine>("rotateKey", { machine: identity, rotation });
  /** The private key the machine's SSH target names. */
  live = () => this.recorder.secrets.get("host." + sshHostRecord(name))!;
  paths = (args: unknown) =>
    this.recorder.run<NetworkPaths>("setNetworkPaths", args);
  publish = (port = 9080) =>
    this.recorder.run<PublicAddress>("ensurePublicAddress", {
      cluster,
      to: identity,
      port,
    });
  published = () =>
    this.recorder.run<PublicAddress>("inspectPublicAddress", { cluster });
  unpublish = () =>
    this.recorder.run<PublicAddress>("deletePublicAddress", { cluster });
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

async function files(dir: string, skip: string, out: string[] = []) {
  for await (const entry of Deno.readDir(dir)) {
    const path = dir + "/" + entry.name;
    if (path === skip) continue;
    if (entry.isDirectory) await files(path, skip, out);
    else out.push(await Deno.readTextFile(path));
  }
  return out;
}

/**
 * No private key in data, logs, the state directory or anything sent to Nox,
 * and the API token nowhere but in its header. The one file that holds a key is
 * the provider's own for the jump host, and that key is nowhere else.
 */
async function audit(root: string, f: Fake, p?: Provider) {
  const jumpKey = jumpKeyFile(root + "/state");
  const surfaces = [...await files(root, jumpKey), ...f.sent];
  const secrets: string[] = [];
  const own = await Deno.readTextFile(jumpKey).catch(() => null);
  if (own !== null) {
    assert.equal((await Deno.stat(jumpKey)).mode! & 0o777, 0o600);
    secrets.push(own);
  }
  if (p) {
    surfaces.push(JSON.stringify([...p.recorder.records]), ...p.logs);
    secrets.push(...p.vault.seen, ...p.recorder.secrets.values());
  }
  surfaces.forEach((text, i) => assertNoKeyMaterial(text, "surface " + i));
  for (const text of surfaces) assert(!text.includes(TOKEN), "the API token");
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
    "POST /vms/[a-z0-9-]+/actions/(start|stop)|DELETE /vms/[a-z0-9-]+|" +
    "POST /vms/[a-z0-9-]+/keys|DELETE /vms/[a-z0-9-]+/keys/[A-Za-z0-9%-]+|" +
    "PUT /networks/demo-lab/rules/cluster-[a-z0-9-]+|" +
    "POST /lbs|(PUT|DELETE) /lbs/[a-z0-9-]+)$",
);

async function scenario(
  test: (f: Fake, p: Provider, root: string) => Promise<void>,
  timeout = 2000,
  extra: Partial<ReturnType<typeof settings>> = {},
) {
  const root = await Deno.makeTempDir();
  const stateDir = root + "/state";
  await Deno.mkdir(stateDir, { mode: 0o700 });
  const f = new Fake(stateDir + "/" + name, name);
  // The guest answers for the keys it was given.
  pause.ms = 0;
  logins.attempt = (_target, key) =>
    Promise.resolve(
      f.authorized.has(publicKeyOf(key)) ? "accepted" : "refused",
    );
  try {
    const p = new Provider(stateDir, await f.open(), timeout, extra);
    await test(f, p, root);
    assert(!f.error);
    assert(f.requests.every((r) => allowed.test(r)), "only known routes");
    // At most one VM, ever: every create that started a run is one key's.
    assert(f.kept.size <= 1, "a second create");
    await audit(root, f, p);
  } finally {
    await f.close();
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("direct loopback methods read one VM without writes, create once with a request key, wait, bind and reuse", () =>
  scenario(async (f, p) => {
    const file = f.dir + "/checkpoint.json";
    const offer = await p.capabilities();
    assert.deepEqual(offer, {
      images: ["debian-13"],
      sizeClasses: [],
      limits: p.globalArgs.target.limits,
      networks: ["demo-lab"],
      features: ["stop", "rotate-key", "public-address"],
    });
    const absent = { identity, name, state: "absent", addresses: [] };
    assert.deepEqual(await p.inspect(), absent);
    assert(f.requests.every((r) => r.startsWith("GET ")));
    await assert.rejects(Deno.stat(f.dir), Deno.errors.NotFound);
    // Nox does not show the VM for two reads after its run succeeded, its
    // reads answer 503 during a rollout, and its run is slow to start.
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
    assert.equal(key.name, keyName(name));
    assert(key.name.length <= 32 && name.length > 32);
    const { requestId } = f.posts[0];
    assert.match(String(requestId), /^[A-Za-z0-9_-]{16,128}$/);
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
      requestId,
    }]);
    // Intent was saved before the POST, and nothing was polled yet.
    assert.deepEqual(f.phases, ["intent"]);
    assert.equal(f.checkpoint().requestId, requestId);
    assert.equal(f.checkpoint().runId, f.runId);
    assert.equal(f.checkpoint().machineId, f.vmId);
    assert.equal(p.host(), undefined);
    const writes = f.requests.length;
    assert.deepEqual(await p.inspect(), pending);
    assert.equal(f.requests.length, writes);
    f.unavailable = 2;
    const done = await p.converge(pending);
    assert.equal(done.status, "succeeded");
    // Four waiting states (a 429 and a 503 are read again at once), then a
    // success whose VM is not shown for two more reads.
    assert.equal(done.polls, 7);
    // The run ID was saved before every poll.
    assert.deepEqual(f.phases.slice(1), Array(9).fill(f.runId));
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
      providerId: f.vmId,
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
    assert.deepEqual(await p.inspect(), { ...made, state: "stopped" });
    assert.equal(f.posts.length, 1);
    assert.equal(f.count("POST /keys"), 1);
    assert.deepEqual(f.badAuth, []);
    const surfaces = JSON.stringify([
      [...p.recorder.records],
      await Deno.readTextFile(file),
    ]);
    for (const value of [f.marker, "vault:", "127.0.0.1", TOKEN]) {
      assert(!surfaces.includes(value));
    }
  }));

Deno.test("a lost create reply is recovered by sending the same request, never a second VM", async () => {
  // The create takes effect and every reply is lost until the deadline.
  await scenario(async (f, p) => {
    f.createResponse = "drop";
    await assert.rejects(p.ensure(), { message: "create reply lost" });
    const intent = f.checkpoint();
    assert.equal(intent.status, "intent");
    assert(f.posts.length > 1, "the request was sent again");
    assert(f.posts.every((b) => b.requestId === intent.requestId));
    // Until the next ensure, the machine is pending with no operation.
    for (const visible of [false, true]) {
      f.visible = visible;
      const seen = await p.inspect();
      assert.equal(seen.state, "pending");
      assert.equal(seen.operation, undefined);
      assert.equal(seen.providerId, undefined);
      for (const act of [p.start, p.stop, p.remove]) {
        await assert.rejects(act(), /machine not owned/);
      }
    }
    f.createResponse = "ok";
    const pending = await p.ensure();
    assert.equal(pending.operation?.id, f.runId);
    const made = await p.make();
    assert.equal(made.providerId, f.vmId);
    assert.equal(f.kept.size, 1);
    assert.equal(f.count("POST /keys"), 1);
  }, 400);
  // 502 swamp_error after the create took effect: sent again at once.
  await scenario(async (f, p) => {
    f.createResponse = "bad-gateway";
    const pending = await p.ensure();
    assert.equal(pending.operation?.id, f.runId);
    assert.equal(f.posts.length, 2);
    assert.equal(f.posts[0].requestId, f.posts[1].requestId);
    assert.equal((await p.converge(pending)).status, "succeeded");
  });
  // A reply that is not Nox's: the next ensure asks again.
  await scenario(async (f, p) => {
    f.createResponse = "invalid";
    await assert.rejects(p.ensure(), /invalid create reply/);
    assert.equal(f.checkpoint().status, "intent");
    f.createResponse = "ok";
    assert.equal((await p.ensure()).operation?.id, f.runId);
    assert.equal(f.kept.size, 1);
  });
});

Deno.test("a request key Nox refuses for good is for an operator, and a refused create starts afresh", async () => {
  for (
    const [reply, reason] of [
      ["conflict", "create request conflict"],
      ["expired", "create request expired"],
    ] as const
  ) {
    await scenario(async (f, p) => {
      f.createResponse = reply;
      await assert.rejects(p.ensure(), { message: reason });
      assert.equal(f.checkpoint().refused, reason);
      f.createResponse = "ok";
      const seen = await p.inspect();
      assert.equal(seen.state, "failed");
      await assert.rejects(p.ensure(), { message: reason });
      for (const act of [p.start, p.stop, p.remove]) {
        await assert.rejects(act(), /machine not owned/);
      }
      assert.equal(f.posts.length, 1);
      assert.equal(f.kept.size, 0);
    });
  }
  await scenario(async (f, p) => {
    f.createResponse = "refuse";
    await assert.rejects(p.ensure(), { message: "image or size unavailable" });
    assert.equal(f.checkpoint().status, "empty");
    f.createResponse = "ok";
    await p.make();
    // Nothing was kept under the first key: the second is a new one.
    assert.equal(f.posts.length, 2);
    assert.notEqual(f.posts[0].requestId, f.posts[1].requestId);
    assert.equal(f.count("POST /keys"), 1);
  });
});

Deno.test("unowned names block every method before writes, including matching keys", () =>
  scenario(async (f, p) => {
    f.foreign();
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
    // A create of the name that Nox knows and this provider does not.
    f.visible = false;
    f.createResponse = "race";
    await assert.rejects(p.ensure(), /VM name collision/);
    assert.equal(f.checkpoint().status, "empty");
    await assert.rejects(p.ensure(), /VM name collision/);
    assert.equal(f.posts.length, 2);
    assert.equal(f.kept.size, 0);
  }));

Deno.test("a name taken between the key and the create stops before the create", () =>
  scenario(async (f, p) => {
    let reads = 0;
    f.listHook = () => {
      if (++reads === 2) f.foreign();
    };
    await assert.rejects(p.ensure(), /VM name collision/);
    assert.equal(f.posts.length, 0);
    assert.equal(f.checkpoint().status, "empty");
    // The key made for the create that was not sent is removed with it.
    assert.equal(f.library.length, 1);
    assert(p.staged());
    f.listHook = () => {};
    f.visible = false;
    assert.equal((await p.remove()).state, "absent");
    assert.equal(f.library.length, 0);
    assert.deepEqual(p.vault.keys, []);
    await assert.rejects(Deno.stat(f.dir), Deno.errors.NotFound);
  }));

Deno.test("a library entry that is not exactly this machine's unused key is refused", () =>
  scenario(async (f, p) => {
    const foreign = {
      id: "sshkey-0000000f",
      name: keyName(name),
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

    // A vault that cannot be read is not an empty vault: no second key. (The
    // API token cannot be read either, so nothing reaches Nox.)
    const requests = f.requests.length;
    p.vault.fail.add("get");
    await assert.rejects(p.ensure(), /vault read failed/);
    p.vault.fail.clear();
    assert.equal(f.requests.length, requests);

    // The registration arrives and its reply is lost, then the create is
    // stopped by a late collision. Nox has the key, and so does the vault.
    f.drop.add("POST /keys");
    let reads = 0;
    f.listHook = () => f.visible = ++reads === 2;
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
    assert.deepEqual(f.posts.map((b) => b.keys), [[f.library[0].id]]);
    assert.deepEqual(f.vm.keys.keys.map((k) => k.fingerprint), [print]);
    assert.deepEqual(f.checkpoint().key, {
      id: f.library[0].id,
      fingerprint: print,
    });
    // The host record now holds the key, and the first vault key is gone.
    assert.deepEqual([...p.recorder.secrets.values()], [staged]);
    assert.deepEqual(p.vault.keys, []);
    assert(made.ssh);
    assert.equal(p.recorder.secrets.get(made.ssh.key.key), staged);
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
    assert.deepEqual(p.vault.keys, []);

    // With no private half the machine is not handed over as reachable.
    await scenario(async (f2, p2) => {
      const op = (await p2.ensure()).operation;
      p2.vault.values.delete("keys/ssh-nox-" + name);
      const lost = await p2.operation(op);
      assert.equal(lost.status, "failed");
      assert.equal(lost.diagnostic, "SSH private key missing");
      await assert.rejects(p2.inspect(), /SSH private key missing/);
      assert.equal(f2.count("POST /keys"), 1);
    });
  }));

Deno.test("the API token is read from the vault in each method and goes nowhere else", () =>
  scenario(async (f, p) => {
    p.vault.values.delete("aster-test/nox");
    for (const act of [p.capabilities, p.inspect, p.ensure, p.remove]) {
      await assert.rejects(act(), { message: "Nox credential missing" });
    }
    p.vault.values.set("aster-test/nox", "short");
    await assert.rejects(p.ensure(), { message: "invalid Nox credential" });
    assert.equal(f.requests.length, 0);
    p.vault.values.set("aster-test/nox", "nox_" + "x".repeat(40));
    await assert.rejects(p.ensure(), { message: "Nox credential refused" });
    assert.equal(f.count("POST "), 0);
    assert.equal(f.badAuth.length, 1);
    p.vault.values.set("aster-test/nox", TOKEN);
    // A refusal mid-operation stops the method and leaves the operation be.
    const pending = await p.ensure();
    p.vault.values.set("aster-test/nox", "nox_" + "y".repeat(40));
    await assert.rejects(
      p.operation(pending.operation),
      { message: "Nox credential refused" },
    );
    p.vault.values.set("aster-test/nox", TOKEN);
    assert.equal((await p.converge(pending)).status, "succeeded");
    assert(!f.badAuth.some((a) => a.includes(TOKEN)));
  }));

Deno.test("settings: an HTTPS or loopback origin, a vault reference, and no simulation settings", () => {
  const base = settings("/tmp/x", "https://nox.example.test", 2000);
  const parse = (change: Record<string, unknown>) =>
    model.globalArguments.safeParse({ ...base, ...change }).success;
  assert(parse({}));
  for (
    const baseUrl of [
      "https://nox.example.test:8443",
      "http://127.0.0.1:8080",
    ]
  ) assert(parse({ target: { ...base.target, baseUrl } }), baseUrl);
  for (
    const baseUrl of [
      "http://nox.example.test",
      "http://127.0.0.1",
      "https://nox.example.test/",
      "https://nox.example.test/api",
      "https://user@nox.example.test",
      "ftp://nox.example.test",
    ]
  ) assert(!parse({ target: { ...base.target, baseUrl } }), baseUrl);
  for (const credentialRef of ["nox_token", "vault:x", "vault:/x"]) {
    assert(!parse({ target: { ...base.target, credentialRef } }));
  }
  assert(!parse({ policy: { ...base.policy, simulation: true } }));
  assert(parse({ jumpIdentityFile: JUMP_KEY }));
  assert(parse({ sshPort: 2222 }));
  assert(!parse({ jumpIdentityFile: JUMP_KEY, sshPort: 2222 }));
  assert(!parse({ jumpIdentityFile: "relative/key" }));
  assert(parse({ jump: "auto" }));
  assert(!parse({ jump: "auto", sshPort: 2222 }));
  assert(!parse({ jump: "auto", jumpIdentityFile: JUMP_KEY }));
});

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
    f.foreign();
    await assert.rejects(p.ensure(), /VM name collision/);
    f.visible = false;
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
      const change of [
        { target: { project: "other" } },
        { policy: { worker: "other" } },
        { target: { baseUrl: "https://nox.example.test" } },
      ]
    ) {
      const moved = new Provider(root + "/state", "http://127.0.0.1:1", 2000);
      const args = moved.globalArgs as unknown as Record<string, object>;
      Object.assign(args.target, p.globalArgs.target);
      for (const [key, value] of Object.entries(change)) {
        Object.assign(args[key], value);
      }
      await assert.rejects(moved.ensure(), /provider settings changed/);
      await assert.rejects(moved.inspect(), /provider settings changed/);
    }
    await Deno.writeTextFile(f.dir + "/checkpoint.json", "{");
    await assert.rejects(p.ensure(), /invalid provider state/);
    await Deno.remove(f.dir + "/checkpoint.json");
    await assert.rejects(p.ensure(), /invalid provider state/);
    await Deno.chmod(root + "/state", 0o755);
    await assert.rejects(p.ensure(), /invalid state directory/);
    assert.equal(f.requests.length, 0);
  }));

Deno.test("the binding is the VM's id and create key: a rename or a migration keeps it, a replacement or drift does not", () =>
  scenario(async (f, p) => {
    const made = await p.make();
    const original = structuredClone(f.vm);
    // Renamed and moved to another worker: the same machine, found by id.
    f.rename("renamed-vm");
    f.vm.worker = "node-2";
    assert.deepEqual(await p.inspect(), made);
    assert.deepEqual(await p.ensure(), made);
    // Start and stop act on it under its new name.
    const stopping = await p.stop();
    assert(f.requests.includes("POST /vms/renamed-vm/actions/stop"));
    f.rename(name);
    // The run carries the name the stop was sent under.
    assert.equal((await p.converge(stopping)).status, "succeeded");
    f.vm.state = "running";
    for (
      const patch of [
        { createRequestId: "another-request-key-0" },
        { createRequestId: null },
        { project: "other" },
        { project: null },
        { overlay: { ...original.overlay, network: "other" } },
        { image: "other" },
        { vcpus: 1 },
        { memoryMb: 512 },
        { rootVolume: { ...original.rootVolume!, sizeBytes: 1 } },
        {
          keys: {
            ...original.keys,
            keys: [{ ...original.keys.keys[0], fingerprint: "copied" }],
          },
        },
      ]
    ) {
      Object.assign(f.vm, original, patch);
      for (const act of [p.ensure, p.inspect]) {
        await assert.rejects(
          act(),
          /binding missing or changed/,
          JSON.stringify(patch),
        );
      }
    }
    // The machine is this provider's, but no longer where its target says.
    for (
      const patch of [
        { overlay: { ...original.overlay, ip: "10.42.0.8" } },
        { sshHostKeys: await hostKeys((await generateKey()).publicKey) },
        { keys: { ...original.keys, loginUser: "admin" } },
      ]
    ) {
      Object.assign(f.vm, original, patch);
      await assert.rejects(p.inspect(), /SSH target changed/);
    }
    // Gone, by whatever means, or another VM under its name: by its own id
    // this machine is absent, which is no error of a read. An ensure does not
    // make it again.
    const checkpoint = structuredClone(f.checkpoint());
    for (
      const gone of [
        () => f.vm.id = crypto.randomUUID(),
        () => f.visible = f.completed = false,
      ]
    ) {
      Object.assign(f.vm, original);
      gone();
      const seen = await p.inspect();
      assert.equal(seen.state, "absent");
      assert.equal(seen.providerId, undefined);
      assert.equal(seen.ssh, undefined);
      await assert.rejects(p.ensure(), /binding missing or changed/);
      assert.deepEqual(f.checkpoint(), checkpoint);
    }
    assert.equal(f.posts.length, 1);
    assert.equal(f.count("DELETE "), 0);
  }));

Deno.test("the host key is pinned from what Nox read in the guest, once it has", () =>
  scenario(async (f, p) => {
    f.hostKeysAfter = 2;
    const pending = await p.ensure();
    // The create succeeded and the VM runs. Its guest is not ready: no target.
    assert.equal((await p.converge(pending)).status, "succeeded");
    assert.equal(p.host(), undefined);
    const waiting = await p.inspect();
    assert.equal(waiting.state, "running");
    assert.equal(waiting.ssh, undefined);
    assert(p.staged());
    const made = await p.inspect();
    assert.equal(made.ssh?.hostKey, hostKey);
    assert.equal(made.ssh?.hostKeyFingerprint, await fingerprint(hostKey));
    assert(p.host());
    // A guest with no Ed25519 key is not handed over.
    await scenario(async (f2, p2) => {
      const listed = await hostKeys(hostKey);
      f2.vm.sshHostKeys = [listed[0]];
      f2.vm.sshHostKeysObservedAt = new Date().toISOString();
      const op = (await p2.ensure()).operation;
      f2.vm.sshHostKeys = [listed[0]];
      const result = await p2.operation(op);
      assert.equal(result.diagnostic, "VM has no Ed25519 host key");
      // A listed key that is not what its fingerprint says.
      f2.vm.sshHostKeys = [{
        ...listed[1],
        fingerprint: listed[0].fingerprint,
      }];
      await assert.rejects(p2.inspect(), /invalid SSH host key/);
      assert.equal(p2.host(), undefined);
    });
  }));

Deno.test("through Nox's jump host, a member is <name>.<network> on port 22 with the jump pinned", () =>
  scenario(
    async (f, p) => {
      const made = await p.make();
      const jump = {
        address: "edge.example.test",
        port: 2222,
        user: "aster",
        hostKey,
        hostKeyFingerprint: await fingerprint(hostKey),
        identityFile: JUMP_KEY,
      };
      assert.deepEqual(made.ssh, {
        address: name + ".demo-lab",
        port: 22,
        user: "root",
        hostKey,
        hostKeyFingerprint: await fingerprint(hostKey),
        key: made.ssh!.key,
        fleet: "nox-ssh",
        host: name,
        jump,
      });
      const record = p.host()!.attributes as {
        transport: Record<string, unknown>;
      };
      assert.equal(record.transport.proxyCommand, jumpProxyCommand(jump));
      assert.equal(record.transport.port, 22);
      // The jump host's key changes: the target is not handed over again.
      const other = (await generateKey()).publicKey;
      f.ssh.hostKey = other;
      await assert.rejects(p.inspect(), /SSH target changed/);
      f.ssh.hostKey = hostKey;
      assert.deepEqual(await p.inspect(), made);
      // Nox turned it off: no target, whatever the record says.
      f.ssh.enabled = false;
      await assert.rejects(p.inspect(), /Nox jump host unavailable/);
      f.ssh.enabled = true;
      // No overlay address is needed through the jump host, only the network.
      await scenario(
        async (f2, p2) => {
          f2.ssh.host = null;
          const op = (await p2.ensure()).operation;
          await assert.rejects(p2.operation(op), /Nox jump host unavailable/);
          assert.equal(f2.checkpoint().status, "bound");
          f2.ssh.host = "edge.example.test";
          assert.equal((await p2.operation(op)).status, "succeeded");
          assert.equal((await p2.inspect()).ssh?.address, name + ".demo-lab");
        },
        2000,
        { jumpIdentityFile: JUMP_KEY },
      );
    },
    2000,
    { jumpIdentityFile: JUMP_KEY },
  ));

Deno.test("jump auto: one key of its own, registered before there is a machine", () =>
  scenario(
    async (f, p) => {
      const op = (await p.ensure()).operation;
      const mine = () => f.library.filter((k) => k.name.startsWith("aster-"));
      const [key] = mine().filter((k) => k.name.startsWith("aster-jump-"));
      assert(key);
      assert(
        f.requests.indexOf("POST /keys") < f.requests.indexOf("POST /vms"),
      );
      assert.equal((await p.operation(op)).status, "succeeded");
      const made = await p.inspect();
      const file = made.ssh!.jump!.identityFile;
      assert.match(file, /^\/.*\/jump-key$/);
      assert.equal(Deno.statSync(file).mode! & 0o777, 0o600);
      const secret = Deno.readTextFileSync(file);
      assert.equal(publicKeyOf(secret), key.publicKey);
      assert(!f.sent.some((s) => s.includes(secret)));
      assert.equal(made.ssh!.address, name + ".demo-lab");
      // It is on no machine, and is made and registered once.
      assert(
        !f.posts[0].keys || !(f.posts[0].keys as string[]).includes(key.id),
      );
      assert.deepEqual(await p.inspect(), made);
      await p.ensure();
      assert.equal(Deno.readTextFileSync(file), secret);
      assert.equal(
        mine().filter((k) => k.name.startsWith("aster-jump-")).length,
        1,
      );
      // The jump host is gone: this machine is not reached another way.
      f.ssh.enabled = false;
      await assert.rejects(p.inspect(), /Nox jump host unavailable/);
    },
    2000,
    { jump: "auto" },
  ));

Deno.test("jump auto, and a Nox without a jump host: the VM's own address, for good", () =>
  scenario(
    async (f, p) => {
      f.ssh.enabled = false;
      const made = await p.make();
      assert.equal(made.ssh?.address, address);
      assert.equal(made.ssh?.jump, undefined);
      assert(!f.library.some((k) => k.name.startsWith("aster-jump-")));
      f.ssh.enabled = true;
      assert.deepEqual(await p.inspect(), made);
    },
    2000,
    { jump: "auto" },
  ));

Deno.test("jump key: made at once by several, there is one; an open file is refused", () =>
  scenario(async (f, p) => {
    const dir = await Deno.makeTempDir();
    try {
      const client = new Client(
        p.globalArgs.target.baseUrl as string,
        TOKEN,
        2000,
      );
      const files = await Promise.all(
        Array.from({ length: 6 }, () => ensureJumpKey(client, dir)),
      );
      assert.equal(new Set(files).size, 1);
      assert.deepEqual([...Deno.readDirSync(dir)].map((e) => e.name), [
        "jump-key",
      ]);
      assert.equal(f.library.length, 1);
      await Deno.chmod(files[0], 0o644);
      await assert.rejects(
        ensureJumpKey(client, dir),
        /invalid jump host key/,
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }));

Deno.test("without a host in the policy, Nox is left to choose one that will do", () =>
  scenario(
    async (f, p) => {
      f.host.online = false;
      await assert.rejects(p.ensure(), /worker unavailable/);
      f.host.online = true;
      f.network.members = [];
      await assert.rejects(p.ensure(), /network unavailable/);
      f.network.members = [{ worker: "node-1" }];
      f.images.images[0].arches = ["aarch64"];
      await assert.rejects(p.ensure(), /image or size unavailable/);
      f.images.images[0].arches = ["x86_64"];
      assert.equal(f.posts.length, 0);
      await p.make();
      assert.equal(f.posts.length, 1);
      assert(!("host" in f.posts[0]));
    },
    2000,
    { policy: { deadlineMs: 2000 } },
  ));

Deno.test("without a jump host the target takes the configured SSH port", () =>
  scenario(
    async (_f, p) => {
      const made = await p.make();
      assert.equal(made.ssh?.port, 2222);
      assert.equal(made.ssh?.address, address);
      assert.equal(made.ssh?.jump, undefined);
    },
    2000,
    { sshPort: 2222 },
  ));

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
    assert.equal((await p.inspect()).providerId, f.vmId);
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
    f.runStatus = "interrupted";
    await failed("create operation interrupted");
    f.runStatus = "bogus";
    await failed("unknown create status");
    f.runStatus = "succeeded";
    f.runCode = 404;
    await failed("Nox read refused");
    f.runCode = 200;
    f.runInputs = { name: "other" };
    await failed("invalid create operation");
    f.runInputs = { id: crypto.randomUUID() };
    await failed("invalid create operation");
    f.runInputs = { id: undefined };
    await failed("invalid create operation");
    f.runInputs = {};
    f.vm.createRequestId = "another-request-key-0";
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

Deno.test("storage failure before the intent sends nothing, after the create it is recovered", async () => {
  for (const when of ["intent", "submitted"]) {
    await scenario(async (f, p) => {
      const file = f.dir + "/checkpoint.json";
      const interrupt = () => {
        Deno.renameSync(file, file + ".saved");
        Deno.mkdirSync(file);
      };
      if (when === "intent") {
        let reads = 0;
        f.listHook = () => {
          if (++reads === 2) interrupt();
        };
      } else f.postHook = interrupt;
      await assert.rejects(p.ensure(), /checkpoint write failed/);
      f.listHook = () => {};
      await Deno.remove(file);
      await Deno.rename(file + ".saved", file);
      assert.equal(f.posts.length, when === "intent" ? 0 : 1);
      assert.equal(f.count("GET /runs/"), 0);
      if (when === "submitted") {
        // The intent was saved: the same request gets the same create.
        assert.equal(f.checkpoint().status, "intent");
        assert.equal((await p.ensure()).operation?.id, f.runId);
        assert.equal(f.posts.length, 2);
        assert.equal(f.kept.size, 1);
      }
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
      await assert.rejects(p.ensure(), { message: DEADLINE });
      assert.equal(f.count("POST "), 0);
    } finally {
      await trap.shutdown();
    }
  }, 250));

Deno.test("a held run read leaves a fifth of the deadline for its answer", () =>
  scenario(async (f, p) => {
    const machine = await p.ensure();
    f.runStatus = "running";
    assert.equal((await p.operation(machine.operation)).status, "pending");
    const wait = Number(
      f.requests.map((r) => /\?wait=(\d+)$/.exec(r)?.[1]).findLast(Boolean),
    );
    assert(wait >= 40 && wait <= 48, "waits " + wait + " s of 60");
    f.runStatus = "succeeded";
    assert.equal((await p.converge(machine)).status, "succeeded");
  }, 60000));

Deno.test("a cancelled run stops asking Nox at once, and its create is made once", () =>
  scenario(async (f, p) => {
    const cancelled = async (act: () => Promise<unknown>, message: string) => {
      const run = new AbortController();
      p.recorder.context.signal = run.signal;
      const started = performance.now();
      const timer = setTimeout(() => run.abort(), 200);
      await assert.rejects(act(), { message });
      clearTimeout(timer);
      assert(performance.now() - started < 5000, "stopped at once");
      // Nor does it start anything after.
      const asked = f.requests.length;
      await p.inspect().catch((e) => assert.equal(e.message, STOPPED));
      assert.equal(f.requests.length, asked);
      p.recorder.context.signal = new AbortController().signal;
    };
    f.stall = true;
    await cancelled(p.ensure, STOPPED);
    await cancelled(() => p.paths(wanted(1)), STOPPED);
    f.stall = false;
    assert.equal(f.posts.length, 0);
    let answer = () => {};
    f.hold = new Promise((resolve) => answer = resolve);
    await cancelled(p.ensure, "create reply lost");
    assert.equal(f.posts.length, 1);
    answer();
    f.hold = undefined;
    await p.make();
    assert.equal(f.kept.size, 1);
  }, 60000));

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
  scenario(
    async (f, p, root) => {
      const recorder = await checkProvider(model, {
        globalArgs: p.globalArgs,
        request,
        definition: "nox",
        context: p.context,
      });
      assert.equal(f.posts.length, 1);
      // The first key and the one a rotation put in its place.
      assert.equal(f.count("POST /keys"), 2);
      assert.equal(f.count("DELETE /keys/"), 2);
      assert.equal(f.count("DELETE /vms/" + name + "/keys/"), 1);
      assert.equal(
        f.requests.filter((r) => r === "DELETE /vms/" + name).length,
        1,
      );
      assert.deepEqual(f.library, []);
      // Nothing of the machine is left: no state, no vault key, no host record.
      assert.deepEqual([...Deno.readDirSync(root + "/state")], []);
      assert.deepEqual(p.vault.keys, []);
      assert.equal(p.vault.seen.size, 2);
      assert(!recorder.records.has(sshHostRecord(name)));
      assert.deepEqual(recorder.deleted, [sshHostRecord(name)]);
      // Both deletes say what is left in the vault.
      assert.equal(p.logs.length, 2);
      for (const line of p.logs) assert.match(line, /"left":"nothing"/);
      // One load balancer was made and is gone.
      assert.equal(f.count("POST /lbs"), 1);
      assert.equal(f.balancers.size, 0);
    },
    2000,
  ));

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

    // Someone else's machine under the id is never touched.
    const writes = f.count("POST ") + f.count("DELETE ");
    f.vm.createRequestId = "another-request-key-0";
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
    // Renamed since: the DELETE names it by its new name, and confirms it.
    f.rename("renamed-vm");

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
    assert(f.sent.includes("renamed-vm"));
    assert(f.requests.includes("DELETE /vms/renamed-vm"));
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
    assert.deepEqual(p.vault.keys, []);
    await assert.rejects(Deno.stat(f.dir), Deno.errors.NotFound);
    assert.match(p.logs.at(-1)!, /left in the vault/);

    // Deleted is deleted: every answer is the end state.
    assert.deepEqual(await p.inspect(), absent);
    assert.deepEqual(await p.remove(), absent);
    assert.equal((await p.operation(again.operation)).status, "succeeded");
    assert.equal(f.count("DELETE /vms/"), 2);
  }));

Deno.test("a delete that Nox interrupted is reported, and the next one sends anew", () =>
  scenario(async (f, p) => {
    await p.make();
    const deleting = await p.remove();
    f.runStatus = "interrupted";
    f.vm.state = "running";
    // Until its run is read, a delete that is asked for again is the same one.
    assert.deepEqual(await p.remove(), deleting);
    const ended = await p.operation(deleting.operation);
    assert.equal(ended.status, "failed");
    assert.equal(ended.diagnostic, "delete operation interrupted");
    assert.equal(f.checkpoint().deleteRunId, null);
    f.runStatus = "succeeded";
    const again = await p.remove();
    assert.notEqual(again.operation?.id, deleting.operation?.id);
    assert.equal(f.count("DELETE /vms/"), 2);
    assert.equal((await p.operation(again.operation)).status, "succeeded");
    assert.equal((await p.inspect()).state, "absent");
  }));

Deno.test("delete removes the host record before its vault key, and names a key the vault keeps", () =>
  scenario(async (_f, p) => {
    const made = await p.make();
    const key = "conformance/" + made.ssh!.key.key;
    const deleting = await p.remove();
    p.vault.fail.add("delete");
    const done = await p.converge(deleting);
    // No fleet is left with a host whose key is gone.
    assert.equal(p.host(), undefined);
    assert.equal(done.status, "succeeded");
    assert.equal(done.diagnostic, "left in the vault: " + key);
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
    assert.equal(p.vault.keys.length, 1);
    assert.equal(p.host(), undefined);

    await scenario(async (f2, p2) => {
      await p2.make();
      f2.visible = f2.completed = false;
      assert.equal((await p2.remove()).state, "absent");
      assert.equal(f2.count("DELETE /vms/"), 0);
      assert.deepEqual(f2.library, []);
      assert.equal(p2.host(), undefined);
      assert.deepEqual(p2.vault.keys, []);
    });
  }));

Deno.test({
  name: "an HTTPS origin with a certificate nobody vouches for gets no request",
  ignore: (await Deno.permissions.query({ name: "run", command: "openssl" }))
    .state !== "granted",
  async fn() {
    const dir = await Deno.makeTempDir();
    let hits = 0;
    try {
      const made = await new Deno.Command("openssl", {
        args: [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-subj",
          "/CN=127.0.0.1",
          "-addext",
          "subjectAltName=IP:127.0.0.1",
          "-days",
          "1",
          "-keyout",
          dir + "/key.pem",
          "-out",
          dir + "/cert.pem",
        ],
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).output();
      assert(made.success);
      const server = Deno.serve({
        hostname: "127.0.0.1",
        port: 0,
        cert: await Deno.readTextFile(dir + "/cert.pem"),
        key: await Deno.readTextFile(dir + "/key.pem"),
        onListen: () => {},
        onError: () => new Response(null, { status: 500 }),
      }, () => {
        hits++;
        return Response.json([]);
      });
      try {
        await Deno.mkdir(dir + "/state", { mode: 0o700 });
        const p = new Provider(
          dir + "/state",
          "https://127.0.0.1:" + server.addr.port,
          300,
        );
        for (const act of [p.capabilities, p.inspect]) {
          await assert.rejects(act(), { message: DEADLINE });
        }
        assert.equal(hits, 0);
      } finally {
        await server.shutdown();
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

const cluster = { environment: "sandbox", cluster: "dev" };
const worker = (ordinal: number, of = cluster) => ({
  ...of,
  role: "worker" as const,
  pool: "build",
  ordinal,
});
/** What a cluster with this many workers asks for. */
const wanted = (workers: number, of = cluster) => ({
  cluster: of,
  paths: Array.from({ length: workers }, (_, i) => ({
    from: worker(i, of),
    to: { ...identity, ...of },
    port: 9443,
  })),
});
/** The rules those paths are, by the machines' names. */
const rulesOf = (workers: number, of = cluster) =>
  Promise.all(
    wanted(workers, of).paths.map(async (p): Promise<FakeRule> => ({
      from: "vm:" + await machineName(p.from),
      to: "vm:" + await machineName(p.to),
      ports: "tcp 9443",
    })),
  );
const writesOf = (f: Fake) => f.count("PUT ");

Deno.test("a cluster's paths are one owned rule set, kept apart from every other rule", () =>
  scenario(async (f, p) => {
    // A person's own list, the gateway's set and another cluster's: two whose
    // names run together the same way are still two owners.
    const own = [{ from: "web", to: "db", ports: "tcp 5432" }];
    const gateway = { owner: "gateway", rules: [...own] };
    f.network.rules = [...own];
    f.network.owned = [gateway];
    const near = [
      { environment: "a-b", cluster: "c" },
      { environment: "a", cluster: "b-c" },
    ];
    const owners = await Promise.all(near.map(clusterName));
    assert.notEqual(owners[0], owners[1]);
    for (const of of near) {
      assert.equal((await p.paths(wanted(1, of))).status, "set");
    }

    const owner = await clusterName(cluster);
    assert.match(owner, /^cluster-sandbox-dev-[0-9a-f]{16}$/);
    const set = () => f.network.owned.find((o) => o.owner === owner)?.rules;
    const others = structuredClone(f.network.owned);
    const untouched = () => {
      assert.deepEqual(f.network.rules, own);
      assert.deepEqual(
        f.network.owned.filter((o) => o.owner !== owner),
        others,
      );
    };

    // No machine is made yet: the paths may come first.
    assert.equal((await p.paths(wanted(2))).status, "set");
    assert.deepEqual(set(), await rulesOf(2));
    untouched();
    // Again: no write and no second rule.
    const writes = writesOf(f);
    assert.equal((await p.paths(wanted(2))).status, "unchanged");
    assert.equal(writesOf(f), writes);
    // The set follows the replicas, up and down, and goes away.
    for (const n of [3, 1]) {
      assert.equal((await p.paths(wanted(n))).status, "set");
      assert.deepEqual(set(), await rulesOf(n));
      untouched();
    }
    assert.equal((await p.paths(wanted(0))).status, "set");
    assert.equal(set(), undefined);
    untouched();
    assert.equal((await p.paths(wanted(0))).status, "unchanged");
    // The longest names still make an owner Nox takes.
    const long = await clusterName({
      environment: "e".repeat(41),
      cluster: "c".repeat(41),
    });
    assert.match(long, /^[a-z0-9][a-z0-9-]{0,62}$/);
  }));

Deno.test("a rule names the VM as it is called now", () =>
  scenario(async (f, p) => {
    await p.make();
    await p.paths(wanted(1));
    f.rename("renamed-vm");
    // Nox moves the rules along with the rename.
    for (const o of f.network.owned) {
      for (const r of o.rules) r.to = "vm:renamed-vm";
    }
    assert.equal((await p.paths(wanted(1))).status, "unchanged");
    await p.paths(wanted(2));
    for (const r of f.network.owned[0].rules) {
      assert.equal(r.to, "vm:renamed-vm");
    }
  }));

Deno.test("a rule write that is lost, slow or shown late ends in one set", async () => {
  const cases: [string, (f: Fake) => void][] = [
    ["lost before it took effect", (f) => f.lose.add("PUT rules")],
    ["its reply lost", (f) => f.drop.add("PUT rules")],
    ["longer than Nox waits", (f) => {
      f.rulesResponse = "slow";
      f.statuses = ["running", "running"];
    }],
    ["suspended for a while", (f) => {
      f.rulesResponse = "slow";
      f.statuses = ["suspended", "running"];
    }],
    ["shown a read later", (f) => f.rulesResponse = "late"],
    ["a run that fails once", (f) => {
      f.rulesResponse = "failed";
      setTimeout(() => f.rulesResponse = "ok", 5);
    }],
  ];
  for (const [what, arrange] of cases) {
    await scenario(async (f, p) => {
      arrange(f);
      assert.equal((await p.paths(wanted(2))).status, "set", what);
      assert.equal(f.ruleWrites.length, 1, what);
      assert.equal(f.network.owned.length, 1, what);
      assert.deepEqual(f.network.owned[0].rules, await rulesOf(2), what);
    });
  }
});

Deno.test("rules that cannot be set say why, and change nothing", async () => {
  const cases: [string, RegExp, (f: Fake) => void, unknown?][] = [
    [
      "a Nox without the route",
      /this Nox cannot set a cluster's network rules: update Nox/,
      (f) => f.rulesResponse = "old",
    ],
    ["refused", /network rules refused/, (f) => f.rulesResponse = "refuse"],
    ["failing", /network rules failed/, (f) => f.rulesResponse = "failed"],
    [
      "another network",
      /network not offered/,
      () => {},
      { ...wanted(1), network: "elsewhere" },
    ],
    [
      "another cluster's machine",
      /network path of another cluster/,
      () => {},
      {
        cluster,
        paths: [{
          from: worker(0),
          to: { ...identity, cluster: "x" },
          port: 1,
        }],
      },
    ],
  ];
  for (const [what, reason, arrange, args] of cases) {
    await scenario(async (f, p) => {
      arrange(f);
      await assert.rejects(p.paths(args ?? wanted(1)), reason, what);
      assert.deepEqual(f.network.owned, [], what);
      assert(!p.recorder.records.size, what);
    });
  }
});

/** Call again until it is not pending, as a caller does. */
async function reach(act: () => Promise<PublicAddress>) {
  for (let calls = 1;; calls++) {
    const now = await act();
    if (now.state !== "pending") return now;
    assert(calls < 20, "it ends");
  }
}

Deno.test("a cluster gets one load balancer with a generated name that stays", () =>
  scenario(
    async (f, p) => {
      assert.deepEqual((await p.capabilities()).features, [
        "stop",
        "rotate-key",
        "public-address",
      ]);
      assert.equal((await p.published()).state, "absent");
      const up = await reach(() => p.publish());
      assert.equal(up.state, "running");
      assert.match(up.hostname!, /\.apps\.example\.test$/);
      assert.equal(up.source, "10.42.0.9");
      const lb = await balancerName(cluster);
      assert.match(lb, /^sandbox-dev-[0-9a-f]{16}$/);
      assert.deepEqual(f.balancerWrites, [{
        name: lb,
        network: "demo-lab",
        project: "aster-test",
        domain: "apps.example.test",
        pools: [{
          name: "serve",
          select: "vm:" + name,
          port: 9080,
          healthCheck: "tcp",
        }],
      }]);
      // Again: nothing is written. Another port: the name stays.
      assert.deepEqual(await p.publish(), up);
      assert.equal(f.balancerWrites.length, 1);
      assert.deepEqual(await reach(() => p.publish(9081)), up);
      assert.equal(f.count("PUT /lbs/"), 1);
      assert.equal(f.balancers.get(lb)!.pools[0].port, 9081);
      assert.equal((await reach(p.unpublish)).state, "absent");
      assert.equal((await p.unpublish()).state, "absent");
      assert.equal(f.count("DELETE /lbs/"), 1);
      // The longest names still make one Nox takes.
      const long = { environment: "e".repeat(41), cluster: "c".repeat(41) };
      assert.match(await balancerName(long), /^[a-z][a-z0-9-]{0,29}$/);
    },
    2000,
  ));

Deno.test("a public address is made once, whatever is lost or slow", async () => {
  const cases: [string, (f: Fake) => void][] = [
    ["the create lost", (f) => f.lose.add("POST lb")],
    ["its reply lost", (f) => f.drop.add("POST lb")],
    ["slow", (f) => f.statuses = ["queued", "running", "running"]],
    ["shown late", (f) => f.balancerLate = 9],
  ];
  for (const [what, arrange] of cases) {
    await scenario(
      async (f, p) => {
        arrange(f);
        assert.equal((await reach(() => p.publish())).state, "running", what);
        assert.equal(f.balancerWrites.length, 1, what);
        assert.equal(f.balancers.size, 1, what);
      },
      2000,
    );
  }
});

Deno.test("a delete waits for a create under way, and survives a lost reply", async () => {
  for (const reply of ["lose", "drop"] as const) {
    await scenario(
      async (f, p) => {
        f.drop.add("POST lb");
        assert.equal((await p.publish()).state, "pending");
        f.statuses = ["running"];
        assert.equal((await p.unpublish()).state, "pending");
        f[reply].add("DELETE lb");
        assert.equal((await reach(p.unpublish)).state, "absent");
        assert.equal(f.balancers.size, 0);
      },
      2000,
    );
  }
});

Deno.test("the domain is Nox's own: its default, or the first that names", async () => {
  const [a, b] = ["a.example.test", "b.example.test"];
  const cases: [string, Fake["domains"], string | null][] = [
    ["none", [], null],
    ["an older Nox", null, null],
    ["none generates", [{ name: a, default: true }], null],
    ["no default", [{ name: a }, { name: b, generatedNames: true }], b],
    ["a default that does not generate", [
      { name: a, default: true },
      { name: b, generatedNames: true },
    ], b],
    ["a default", [
      { name: a, generatedNames: true },
      { name: b, generatedNames: true, default: true },
    ], b],
  ];
  for (const [what, domains, want] of cases) {
    await scenario(async (f, p) => {
      f.domains = domains;
      // Whatever Nox says of domains, the rest of the offer stands.
      assert.deepEqual((await p.capabilities()).features, [
        "stop",
        "rotate-key",
        ...want ? ["public-address"] : [],
      ], what);
      if (want) {
        const up = await reach(() => p.publish());
        assert(up.hostname!.endsWith("." + want), what);
        // The name stays, also once Nox has no such domain.
        f.domains = [];
        assert.deepEqual(await reach(() => p.publish(9081)), up, what);
      } else {
        await assert.rejects(p.publish(), /no domain for public addresses/);
        assert.equal(f.count("POST /lbs"), 0, what);
      }
      assert.equal((await reach(p.unpublish)).state, "absent", what);
    });
  }
});

Deno.test("a public address that cannot be made says why", async () => {
  await scenario(
    async (f, p) => {
      f.statuses = ["failed"];
      const failed = await p.publish();
      assert.equal(failed.state, "failed");
      assert.equal(failed.diagnostic, "load balancer change failed");
      assert.equal((await p.published()).state, "failed");
      // The next call starts afresh.
      assert.equal((await reach(() => p.publish())).state, "running");
      // One of the name on another network is not this cluster's.
      f.balancers.get(await balancerName(cluster))!.network = "elsewhere";
      await assert.rejects(p.publish(), /on another network/);
      await assert.rejects(p.unpublish(), /on another network/);
      assert.equal(f.balancers.size, 1);
      await assert.rejects(
        p.recorder.run("ensurePublicAddress", {
          cluster,
          to: { ...identity, cluster: "x" },
          port: 1,
        }),
        /public address of another cluster/,
      );
    },
    2000,
  );
});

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

/** What a rotation leaves: one key, everywhere the same, and none waiting. */
async function oneKey(f: Fake, p: Provider) {
  const now = publicKeyOf(p.live());
  assert.deepEqual([...f.authorized], [now]);
  assert.deepEqual(f.library.map((k) => k.publicKey), [now]);
  assert.deepEqual(f.vm.keys.keys.map((k) => k.publicKey), [now]);
  assert.equal(f.checkpoint().key.fingerprint, await fingerprint(now));
  assert.equal(f.checkpoint().rotation, undefined);
  assert.deepEqual(p.vault.keys, []);
  return now;
}
/** The key the machine's target names opens it: whatever else is going on. */
const reachable = (f: Fake, p: Provider, when: string) =>
  assert(f.authorized.has(publicKeyOf(p.live())), "locked out " + when);

Deno.test("a new key is proven before the old one goes, and the SSH target stays", () =>
  scenario(async (f, p) => {
    const made = await p.make();
    const first = await oneKey(f, p);
    const seen: string[] = [];
    const attempt = logins.attempt;
    logins.attempt = async (target, key) => {
      assert.deepEqual(target, made.ssh);
      const answer = await attempt(target, key);
      seen.push((publicKeyOf(key) === first ? "old " : "new ") + answer);
      return answer;
    };
    f.dropHook = () => {
      assert.deepEqual(seen, ["new accepted"], "removed before it was proven");
      assert.notEqual(publicKeyOf(p.live()), first);
    };
    const open = await p.rotate();
    assert.deepEqual(open, {
      ...made,
      operation: { id: "r-1", kind: "rotate-key", machine: identity },
    });
    assert.deepEqual(await p.inspect(), open);
    // Nothing else is done to the machine meanwhile.
    for (const act of [p.start, p.stop, () => p.rotate("r-2")]) {
      await assert.rejects(act(), /operation in progress/);
    }
    assert.equal((await p.converge(open)).status, "succeeded");
    assert.deepEqual(seen, ["new accepted", "new accepted", "old refused"]);
    assert.deepEqual(await p.inspect(), made);
    const second = await oneKey(f, p);
    assert.notEqual(second, first);
    // The same rotation again is done; another one makes another key.
    const writes = f.requests.filter((r) => !r.startsWith("GET ")).length;
    assert.deepEqual(await p.rotate(), made);
    assert.equal(
      f.requests.filter((r) => !r.startsWith("GET ")).length,
      writes,
    );
    f.dropHook = () => {};
    assert.equal((await p.converge(await p.rotate("r-2"))).status, "succeeded");
    assert.notEqual(await oneKey(f, p), second);
    assert.equal(f.library[0].name, keyName(name));
    // And the machine is still this provider's to stop and delete.
    await p.converge(await p.stop());
    await assert.rejects(p.rotate("r-3"), /machine is not running/);
    assert.equal((await p.converge(await p.remove())).status, "succeeded");
    assert.deepEqual(f.library, []);
    assert.deepEqual(p.vault.keys, []);
  }));

Deno.test("a rotation cut off anywhere leaves a key that works, and goes on", async () => {
  // Every vault access, checkpoint and login, each cut off in its turn.
  const rename = Deno.rename;
  let points = 0;
  for (let n = 1; !points; n++) {
    await scenario(async (f, p) => {
      await p.make();
      let at = 0;
      const cut = () => {
        if (++at === n) throw new Error("cut off");
      };
      const { service } = p.vault;
      const { get, put } = service;
      service.get = (v, k) => {
        if (k !== "nox") cut();
        return get(v, k);
      };
      // The value is stored, and the caller never learns it.
      service.put = async (v, k, value) => {
        await put(v, k, value);
        cut();
      };
      const attempt = logins.attempt;
      logins.attempt = (t, k) => {
        cut();
        return attempt(t, k);
      };
      Deno.rename = async (a, b) => {
        cut();
        await rename(a, b);
      };
      try {
        for (let i = 0;; i++) {
          assert(i < 40, "the rotation ends");
          let machine: Machine | null = null;
          try {
            machine = await p.rotate();
          } catch (e) {
            assert.equal(at, n, String(e));
          }
          reachable(f, p, "at point " + n);
          if (machine && !machine.operation) break;
        }
      } finally {
        Deno.rename = rename;
        service.get = get;
        service.put = put;
      }
      await oneKey(f, p);
      if (at < n) points = n - 1;
    });
  }
  assert(points > 20, "only " + points + " points");
  // Every write to Nox, lost before and after it took effect.
  for (
    const write of [
      "POST /keys",
      "POST vm key",
      "DELETE vm key",
      "DELETE /keys",
    ]
  ) {
    for (const way of ["lose", "drop"] as const) {
      await scenario(async (f, p) => {
        await p.make();
        f[way].add(write);
        for (let i = 0;; i++) {
          assert(i < 40, write + " " + way + ": the rotation ends");
          const machine = await p.rotate().catch(() => null);
          reachable(f, p, write + " " + way);
          if (machine && !machine.operation) break;
        }
        assert(!f[way].size, write + " was not sent");
        await oneKey(f, p);
      });
    }
  }
});

Deno.test("a new key the machine does not take is taken back, and the old one stays", async () => {
  for (
    const [how, reason] of [
      ["ignored", "the machine refuses the new key"],
      ["failed", "the new key could not be added"],
    ] as const
  ) {
    await scenario(async (f, p) => {
      const made = await p.make();
      const first = await oneKey(f, p);
      f.keyRun = how;
      const ended = await p.converge(await p.rotate());
      assert.deepEqual([ended.status, ended.diagnostic], ["failed", reason]);
      assert.equal(await oneKey(f, p), first);
      assert.deepEqual(await p.inspect(), made);
      // Asked again, the same rotation starts over.
      const again = await p.converge(await p.rotate());
      assert.equal(again.status, "succeeded");
      assert.notEqual(await oneKey(f, p), first);
    });
  }
});

Deno.test("a rotation waits for a machine that does not answer, and for an old key that still works", () =>
  scenario(async (f, p) => {
    await p.make();
    const first = publicKeyOf(p.live());
    const { attempt } = logins;
    logins.attempt = () => Promise.resolve("unclear");
    const open = await p.rotate();
    for (let i = 0; i < 4; i++) {
      assert.equal((await p.operation(open.operation)).status, "pending");
    }
    assert.equal(publicKeyOf(p.live()), first);
    // The guest keeps the old key though its run said otherwise.
    logins.attempt = () => Promise.resolve("accepted");
    await assert.rejects(p.converge(open), /still takes the old key/);
    assert.equal(f.checkpoint().rotation.step, "refuse");
    reachable(f, p, "with the old key left");
    logins.attempt = attempt;
    assert.equal((await p.converge(open)).status, "succeeded");
    await oneKey(f, p);
    assert.equal(
      (await p.operation({ ...open.operation, id: "r-9" })).status,
      "failed",
    );
  }));

Deno.test("a delete takes an open rotation's keys with it", async () => {
  for (const step of ["prove", "refuse"]) {
    await scenario(async (f, p) => {
      await p.make();
      const { attempt } = logins;
      let asked = 0;
      logins.attempt = (t, k) =>
        step === "refuse" && !asked++
          ? attempt(t, k)
          : Promise.resolve("unclear");
      for (let i = 0; i < 6; i++) await p.rotate();
      assert.equal(f.checkpoint().rotation.step, step);
      assert.equal(f.library.length, 2);
      assert.equal((await p.converge(await p.remove())).status, "succeeded");
      assert.deepEqual(f.library, []);
      assert.deepEqual(p.vault.keys, []);
    });
  }
});
