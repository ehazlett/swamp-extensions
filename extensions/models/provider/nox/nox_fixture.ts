/**
 * Test fixture: a loopback fake of the Nox `/api/v1` routes the provider
 * uses. Its state is independent of the provider. Checkpoint samples observe
 * ordering only, never decide whether a request succeeds.
 */
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { fingerprint } from "../contract/contract.ts";
import { generateKey } from "./keys.ts";

/** The SSH host key and address every fake VM reports. */
export const hostKey = (await generateKey()).publicKey;
export const address = "10.42.0.7";
const END = { start: "running", stop: "stopped" } as const;

function machine(vmName: string) {
  return {
    name: vmName,
    simMachineId: crypto.randomUUID() as string,
    project: "aster-test",
    worker: "node-1",
    overlay: { network: "demo-lab", ip: address },
    image: "debian-13",
    vcpus: 2,
    memoryMb: 4096,
    rootVolume: { sizeBytes: 40 * 2 ** 30 },
    state: "running",
    agent: { current: true, staged: false },
    pending: null,
    keys: {
      status: "in-sync",
      loginUser: "root",
      keys: [] as { fingerprint: string }[],
    },
    simHostKey: hostKey,
    /** Where the VM answers SSH, when a test has an sshd for it. */
    simSshPort: undefined as number | undefined,
  };
}

interface Run {
  workflow: string;
  inputs: Record<string, unknown>;
  done: () => void;
}

export class Fake {
  readonly vm: ReturnType<typeof machine>;
  readonly runId = crypto.randomUUID();
  readonly runs = new Map<string, Run>();
  readonly requests: string[] = [];
  readonly phases: string[] = [];
  readonly posts: unknown[] = [];
  /** Everything the provider sent: bodies and the confirm header. */
  readonly sent: string[] = [];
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
  library: {
    id: string;
    name: string;
    fingerprint: string;
    publicKey: string;
    vms: string[];
  }[] = [];
  /** Writes whose reply is lost after they took effect. One use each. */
  readonly drop = new Set<string>();
  /** Writes that are lost before they take effect. One use each. */
  readonly lose = new Set<string>();
  visible = false;
  completed = false;
  hiddenLists = 0;
  statuses: string[] = [];
  runStatus = "succeeded";
  runName: string;
  runMachine: string | undefined;
  runCode = 200;
  createResponse: "ok" | "drop" | "race" | "invalid" = "ok";
  postHook = () => {};
  /** Called with each public key the library takes, as a VM would get it. */
  keyHook: (publicKey: string) => void | Promise<void> = () => {};
  listHook = () => {};
  hold: Promise<void> | undefined;
  redirect = "";
  stall = false;
  marker = crypto.randomUUID();
  error = false;
  receivedAuth = false;
  readonly server = createServer((req, res) => {
    const route = req.method + " " + req.url!.slice("/api/v1".length);
    this.requests.push(route);
    if (req.headers.authorization) this.receivedAuth = true;
    const confirm = req.headers["x-nox-confirm"];
    if (typeof confirm === "string") this.sent.push(confirm);
    let body = "";
    req.on("data", (chunk) => body += chunk);
    req.on("end", () => {
      this.sent.push(body);
      this.reply(res, route, body, confirm).catch(() => {
        this.error = true;
        res.destroy();
      });
    });
  });
  constructor(readonly dir: string, readonly name: string) {
    this.vm = machine(name);
    this.runName = name;
    this.runMachine = this.vm.simMachineId;
  }
  checkpoint() {
    try {
      return JSON.parse(Deno.readTextFileSync(this.dir + "/checkpoint.json"))
        .state;
    } catch {
      return {};
    }
  }
  count(prefix: string) {
    return this.requests.filter((r) => r.startsWith(prefix)).length;
  }
  /** True when the write named `key` should vanish at this point. */
  private gone(set: Set<string>, key: string, res: ServerResponse) {
    if (!set.delete(key)) return false;
    res.destroy();
    return true;
  }
  async reply(
    res: ServerResponse,
    route: string,
    body: string,
    confirm: unknown,
  ) {
    const send = (data: unknown, status = 200) => {
      res.writeHead(status, {
        ...this.headers,
        "content-type": "application/json",
      });
      res.end(JSON.stringify(data));
    };
    const problem = (error: string, status: number) =>
      send({ error, message: this.marker }, status);
    const shown = () => ({ keys: this.library, defaultKey: null });
    if (this.redirect) {
      res.setHeader("location", this.redirect);
      return send({}, 307);
    }
    if (this.stall) {
      res.writeHead(200);
      res.write("[");
      return;
    }
    const vmPath = "/vms/" + this.name;
    if (route === "GET /hosts") return send([this.host]);
    if (route === "GET /networks/demo-lab") return send(this.network);
    if (route === "GET /images") return send(this.images);
    if (route === "GET /keys") return send(shown());
    if (route === "GET /vms") {
      this.listHook();
      if (this.hiddenLists > 0) this.hiddenLists--;
      else if (this.completed) this.visible = true;
      return send(this.visible ? [this.vm] : []);
    }
    if (route.startsWith("GET /vms/")) {
      return this.visible && route === "GET /vms/" + this.vm.name
        ? send(this.vm)
        : problem("unknown_vm", 404);
    }
    if (route === "POST /keys") {
      if (this.gone(this.lose, route, res)) return;
      const input = JSON.parse(body);
      const print = await fingerprint(input.publicKey);
      if (this.library.some((k) => k.name === input.name)) {
        return problem("key_name_taken", 409);
      }
      if (this.library.some((k) => k.fingerprint === print)) {
        return problem("key_exists", 409);
      }
      this.library.push({
        id: "sshkey-" + crypto.randomUUID().slice(0, 8),
        name: input.name,
        fingerprint: print,
        publicKey: input.publicKey,
        vms: [],
      });
      await this.keyHook(input.publicKey);
      if (this.gone(this.drop, route, res)) return;
      return send(shown(), 201);
    }
    if (route.startsWith("DELETE /keys/")) {
      if (this.gone(this.lose, "DELETE /keys", res)) return;
      const index = this.library.findIndex((k) =>
        "DELETE /keys/" + k.id === route
      );
      if (index < 0) return problem("unknown_key", 404);
      this.library.splice(index, 1);
      if (this.gone(this.drop, "DELETE /keys", res)) return;
      return send({ ...shown(), removedFrom: [] });
    }
    if (route === "POST /vms") {
      const input = JSON.parse(body);
      this.posts.push(input);
      this.phases.push(this.checkpoint().status);
      const key = this.library.find((k) => k.id === input.keys[0]);
      if (input.keys.length !== 1 || !key) return problem("unknown_key", 404);
      this.postHook();
      await this.hold;
      if (this.createResponse === "race") return problem("vm_exists", 409);
      key.vms = [this.name];
      this.vm.keys.keys = [{ fingerprint: key.fingerprint }];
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
    const action = /^POST \/vms\/[a-z0-9-]+\/actions\/([a-z]+)$/.exec(route);
    if (action) {
      if (!this.visible || !route.startsWith("POST " + vmPath + "/")) {
        return problem("unknown_vm", 404);
      }
      const kind = action[1] as "start" | "stop";
      if (!(kind in END)) return problem("unknown_action", 404);
      if (this.gone(this.lose, "POST action", res)) return;
      const runId = crypto.randomUUID();
      this.vm.state = kind === "start" ? "starting" : "stopping";
      this.runs.set(runId, {
        workflow: "vm-action",
        inputs: { name: this.name, host: "node-1", action: kind, force: false },
        done: () => this.vm.state = END[kind],
      });
      if (this.gone(this.drop, "POST action", res)) return;
      return send({ runId }, 202);
    }
    if (route === "DELETE " + vmPath) {
      if (confirm !== this.name) return problem("confirmation_required", 400);
      if (!this.visible) return problem("unknown_vm", 404);
      if (this.gone(this.lose, "DELETE vm", res)) return;
      const runId = crypto.randomUUID();
      this.vm.state = "deleting";
      this.runs.set(runId, {
        workflow: "delete-vm",
        inputs: { name: this.name, host: "node-1", overlay: "demo-lab" },
        done: () => {
          this.visible = this.completed = false;
          for (const key of this.library) key.vms = [];
        },
      });
      if (this.gone(this.drop, "DELETE vm", res)) return;
      return send({ runId }, 202);
    }
    const poll = /^GET \/runs\/([0-9a-f-]+)\?wait=\d+$/.exec(route);
    if (poll) {
      const create = poll[1] === this.runId;
      const run = this.runs.get(poll[1]);
      if (!create && !run) return problem("not_found", 404);
      if (create) this.phases.push(this.checkpoint().runId);
      const status = this.statuses.shift() ?? this.runStatus;
      if (status === "throttle") return send({}, 429);
      if (status === "unavailable") return send({}, 503);
      if (status === "succeeded" && this.runCode === 200) {
        if (create) this.completed = true;
        else run!.done();
      }
      return send({
        id: poll[1],
        workflow: create ? "create-vm" : run!.workflow,
        inputs: create ? { name: this.runName } : run!.inputs,
        status,
        simMachineId: create ? this.runMachine : undefined,
        error: this.marker,
      }, this.runCode);
    }
    throw new Error("unexpected request");
  }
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
