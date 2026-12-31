/**
 * Test fixture: a loopback fake of the Nox `/api/v1` routes the provider
 * uses, with the shapes and rules of the live API (nox `docs/design/api.md`,
 * "VM identity, idempotent create and SSH host keys"). Its state is
 * independent of the provider. Checkpoint samples observe ordering only,
 * never decide whether a request succeeds.
 */
import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { fingerprint } from "../contract/contract.ts";
import { generateKey } from "./keys.ts";

/** The guest SSH host key and address every fake VM reports. */
export const hostKey = (await generateKey()).publicKey;
export const address = "10.42.0.7";
/** The API token the fake accepts. */
export const TOKEN = "nox_" + crypto.randomUUID().replaceAll("-", "");
const END = { start: "running", stop: "stopped" } as const;

/** The guest's host keys as Nox lists them. */
export async function hostKeys(ed25519: string) {
  const ecdsa = "ecdsa-sha2-nistp256 " + btoa("not a real ecdsa key, a fake");
  return [
    {
      type: "ecdsa-sha2-nistp256",
      publicKey: ecdsa,
      fingerprint: await fingerprint(ecdsa),
    },
    {
      type: "ssh-ed25519",
      publicKey: ed25519,
      fingerprint: await fingerprint(ed25519),
    },
  ];
}

function machine(vmName: string) {
  return {
    name: vmName,
    id: null as string | null,
    createRequestId: null as string | null,
    project: "aster-test" as string | null,
    worker: "node-1",
    host: "node-1",
    overlay: {
      network: "demo-lab",
      ip: address,
      tags: [] as string[],
      fqdn: vmName + ".demo-lab.internal",
    },
    ip: null,
    image: "debian-13" as string | null,
    vcpus: 2,
    memoryMb: 4096,
    rootVolume: { sizeBytes: 40 * 2 ** 30, allocatedBytes: 0, path: "/x" } as
      | { sizeBytes: number; allocatedBytes: number; path: string }
      | null,
    state: "running",
    agent: { version: "1", current: true, staged: false },
    pending: null,
    lastError: null,
    nested: false,
    keys: {
      status: "in-sync",
      loginUser: "root" as string | null,
      keys: [] as { label: string; publicKey: string; fingerprint: string }[],
    },
    sshHostKeys: null as
      | { type: string; publicKey: string; fingerprint: string }[]
      | null,
    sshHostKeysObservedAt: null as string | null,
  };
}

interface Run {
  workflow: string;
  inputs: Record<string, unknown>;
  done: () => unknown;
  /** How it ended, once a read of it said so. */
  ended?: string;
}

export interface FakeBalancer {
  name: string;
  network: string;
  vm: string;
  hostnames: string[];
  pools: { name: string; select: string; port: number }[];
  vmState: string;
  address: string | null;
  state: { serving: boolean; reloadError: string | null } | null;
  project: string | null;
}

export interface FakeRule {
  from: string;
  to: string;
  ports: string;
}
export interface FakeNetwork {
  name: string;
  members: { worker: string }[];
  /** The network's own list, which people edit. */
  rules: FakeRule[];
  /** Rule sets by owner. An empty one is not listed. */
  owned: { owner: string; rules: FakeRule[] }[];
}

interface Kept {
  body: string;
  user: string;
  runId: string;
  id: string;
}

/** A request body with its keys sorted: Nox compares bodies this way. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((k) =>
      JSON.stringify(k) + ":" +
      canonical((value as Record<string, unknown>)[k])
    ).join(",") + "}";
  }
  return JSON.stringify(value);
}

export class Fake {
  readonly vm: ReturnType<typeof machine>;
  /** The run ID of the (first) create. */
  readonly runId = crypto.randomUUID();
  /** The id Nox mints for the (first) VM. */
  readonly vmId = crypto.randomUUID();
  readonly runs = new Map<string, Run>();
  readonly requests: string[] = [];
  readonly phases: string[] = [];
  /** Every create body that reached the fake. */
  readonly posts: Record<string, unknown>[] = [];
  /** Creates that started a run: one per request key. */
  readonly kept = new Map<string, Kept>();
  /** Everything the provider sent: bodies and the confirm header. */
  readonly sent: string[] = [];
  /** Every Authorization header that was not the token. */
  readonly badAuth: string[] = [];
  host = {
    worker: "node-1",
    ready: true,
    online: true,
    arch: "x86_64",
    cpus: 4,
    memoryAvailableBytes: 8192 * 2 ** 20,
    storage: { freeBytes: 64 * 2 ** 30 },
  };
  network: FakeNetwork = {
    name: "demo-lab",
    members: [{ worker: "node-1" }],
    rules: [],
    owned: [],
  };
  /**
   * How a rule set is written while set: `old` is a Nox without the route,
   * `refuse` a 400, `failed` a run that fails (502), `slow` one that outlasts
   * Nox's wait (504) and stores the set when its run is read, `late` a read
   * that shows the set only the second time.
   */
  rulesResponse: "ok" | "old" | "refuse" | "failed" | "slow" | "late" = "ok";
  /** Every rule set stored, in order. */
  readonly ruleWrites: { owner: string; rules: FakeRule[] }[] = [];
  /** Called after a rule set changed. */
  rulesHook: () => void | Promise<void> = () => {};
  private stale: FakeNetwork | undefined;
  /** The load balancers, by name, once their create's run ended. */
  readonly balancers = new Map<string, FakeBalancer>();
  /** Null: a Nox from before it had domains to list. */
  domains:
    | { name: string; generatedNames?: boolean; default?: boolean }[]
    | null = [
      { name: "other.example.test", generatedNames: true, default: false },
      { name: "apps.example.test", generatedNames: true, default: true },
    ];
  /** Every load balancer body that started a run. */
  readonly balancerWrites: Record<string, unknown>[] = [];
  /** Reads that do not show a load balancer yet after its run ended. */
  balancerLate = 0;
  images = {
    images: [{
      id: "debian-13",
      hosts: ["node-1"],
      arches: ["x86_64"],
      minDiskGb: 3,
      loginUser: "debian",
    }],
    memoryMb: [4096],
    diskGb: [32, 48],
    presets: [{ memoryMb: 8192, diskGb: 40 }],
  };
  projects = [{ name: "aster-test" }];
  /** `GET /ssh`: the edge jump host. */
  ssh = {
    enabled: true,
    host: "edge.example.test" as string | null,
    port: 2222 as number | null,
    hostKey: hostKey + " root@edge" as string | null,
    knownHosts: null,
    user: "aster",
    allowed: true,
    keys: 1,
    jump: "aster@edge.example.test:2222",
    command: null,
    edges: [],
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
  /** The VM is published (shown by the reads). */
  visible = false;
  /** The create run succeeded: the VM is published from the next read on. */
  completed = false;
  /** Reads by id after the create that do not show the VM yet. */
  hiddenLists = 0;
  /** Reads that answer 503 `fleet_unavailable` first. */
  unavailable = 0;
  /** Reads of the VM before Nox has read its host keys. */
  hostKeysAfter = 0;
  /** The guest's Ed25519 host key, once Nox read it. */
  guestKey = hostKey;
  statuses: string[] = [];
  runStatus = "succeeded";
  /** Overrides of the create run's inputs. */
  runInputs: Record<string, unknown> = {};
  runCode = 200;
  /**
   * How the create is answered while set: `drop` loses every reply after
   * the create took effect, `bad-gateway` answers one 502 `swamp_error`
   * after the create took effect, `race` is another create of the name,
   * `conflict` and `expired` are Nox refusing the key, `refuse` a 400.
   */
  createResponse:
    | "ok"
    | "drop"
    | "bad-gateway"
    | "race"
    | "conflict"
    | "expired"
    | "refuse"
    | "invalid" = "ok";
  postHook = () => {};
  /** How long a create waits for its answer. */
  createDelayMs = 0;
  /** Called with each public key a VM gets, and each one it loses. */
  keyHook: (publicKey: string) => void | Promise<void> = () => {};
  dropHook: (publicKey: string) => void | Promise<void> = () => {};
  /** The public keys the guest lets in, as its runs left them. */
  readonly authorized = new Set<string>();
  /** A VM's guest does not take the next key: its run ends as asked. */
  keyRun: "ok" | "failed" | "ignored" = "ok";
  listHook = () => {};
  hold: Promise<void> | undefined;
  /**
   * Asked before a new create takes effect: `full` is Nox without a host for
   * it, `lost` a request that never reached Nox. A replay is not asked about.
   */
  admit: () => Promise<"ok" | "full" | "lost"> = () => Promise.resolve("ok");
  redirect = "";
  stall = false;
  marker = crypto.randomUUID();
  error = false;
  /**
   * The other VMs of the same API, by name: a Fake each, answered through
   * this one's server, with this one's host, images and key library. A VM
   * a create names that is not this one's becomes a peer.
   */
  readonly peers = new Map<string, Fake>();
  /** Set up each new peer (its address, login user, guest key, keys). */
  onPeer: (peer: Fake) => void = () => {};
  /** Answer for VMs of other names (peers). Off: one VM, as before. */
  multi = false;
  readonly server = createServer((req, res) => {
    const route = req.method + " " + req.url!.slice("/api/v1".length);
    this.requests.push(route);
    const confirm = req.headers["x-nox-confirm"];
    if (typeof confirm === "string") this.sent.push(confirm);
    let body = "";
    req.on("data", (chunk) => body += chunk);
    req.on("end", () => {
      this.sent.push(body);
      this.routed(route, body).reply(req, res, route, body, confirm).catch(
        () => {
          this.error = true;
          res.destroy();
        },
      );
    });
  });
  /** The peer of that name, made on first use. */
  peer(name: string): Fake {
    let peer = this.peers.get(name);
    if (!peer) {
      peer = new Fake(
        this.dir.slice(0, this.dir.lastIndexOf("/") + 1) + name,
        name,
      );
      peer.library = this.library;
      peer.host = this.host;
      peer.network = this.network;
      peer.images = this.images;
      peer.ssh = this.ssh;
      peer.createDelayMs = this.createDelayMs;
      peer.admit = () => this.admit();
      peer.keyHook = (publicKey) => this.keyHook(publicKey);
      peer.dropHook = (publicKey) => this.dropHook(publicKey);
      this.onPeer(peer);
      this.peers.set(name, peer);
    }
    return peer;
  }
  /** Which VM's Fake answers a request: by the name or id it carries. */
  private routed(route: string, body: string): Fake {
    if (!this.multi) return this;
    if (!this.peers.size && route !== "POST /vms") return this;
    let name: string | undefined;
    if (route === "POST /vms") {
      try {
        name = JSON.parse(body).name;
      } catch { /* the fake refuses it */ }
      return typeof name === "string" && name !== this.name
        ? this.peer(name)
        : this;
    }
    const byId = /^GET \/vms\?id=(.*)$/.exec(route);
    if (byId) {
      return [...this.peers.values()].find((p) => p.vm.id === byId[1]) ??
        this;
    }
    const named = /^(?:GET|DELETE|POST) \/vms\/([a-z0-9-]+)/.exec(route);
    if (named) return this.peers.get(named[1]) ?? this;
    const poll = /^GET \/runs\/([0-9a-f-]+)/.exec(route);
    if (poll) {
      return [...this.peers.values()].find((p) =>
        p.runs.has(poll[1]) ||
        [...p.kept.values()].some((k) => k.runId === poll[1])
      ) ?? this;
    }
    return this;
  }
  constructor(readonly dir: string, readonly name: string) {
    this.vm = machine(name);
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
  /** Rename the VM, as `POST /vms/<name>/rename` would. */
  rename(to: string) {
    this.vm.name = to;
    this.vm.overlay.fqdn = to + ".demo-lab.internal";
    for (const key of this.library) {
      key.vms = key.vms.map((vm) => vm === this.name ? to : vm);
    }
  }
  /** Replace the VM by another of the same name: a new id. */
  replace() {
    this.vm.id = crypto.randomUUID();
  }
  /** Show a VM of the name that the provider did not make. */
  foreign() {
    this.vm.id = crypto.randomUUID();
    this.vm.createRequestId = null;
    this.visible = true;
  }
  /** True when the write named `key` should vanish at this point. */
  private gone(set: Set<string>, key: string, res: ServerResponse) {
    if (!set.delete(key)) return false;
    res.destroy();
    return true;
  }
  private admitKey(publicKey: string) {
    this.authorized.add(publicKey);
    return this.keyHook(publicKey);
  }
  /** The open run of a key change: it ends whether anyone asks or not. */
  private keysDone: (() => Promise<void>) | undefined;
  private keysReads = 0;
  /** The VM as the reads show it, host keys included once Nox read them. */
  private async shown() {
    if (this.keysDone && this.keyRun === "ok" && ++this.keysReads > 3) {
      await this.keysDone();
    }
    if (
      this.completed && this.vm.state === "running" &&
      this.vm.sshHostKeys === null
    ) {
      if (this.hostKeysAfter > 0) this.hostKeysAfter--;
      else {
        this.vm.sshHostKeys = await hostKeys(this.guestKey);
        this.vm.sshHostKeysObservedAt = new Date().toISOString();
      }
    }
    return this.vm;
  }
  async reply(
    req: IncomingMessage,
    res: ServerResponse,
    route: string,
    body: string,
    confirm: unknown,
  ) {
    const send = (data: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const problem = (error: string, status: number) =>
      send({ error, message: this.marker }, status);
    const shownKeys = () => ({ keys: this.library, defaultKey: null });
    if (req.headers.authorization !== "Bearer " + TOKEN) {
      this.badAuth.push(String(req.headers.authorization));
      return problem("bad_token", 401);
    }
    if (req.headers.cookie) return problem("bad_request", 400);
    if (this.redirect) {
      res.setHeader("location", this.redirect);
      return send({}, 307);
    }
    if (this.stall) {
      res.writeHead(200);
      res.write("[");
      return;
    }
    const get = route.startsWith("GET ");
    if (get && this.unavailable > 0) {
      this.unavailable--;
      return problem("fleet_unavailable", 503);
    }
    if (route === "GET /hosts") return send([this.host]);
    if (route === "GET /networks/demo-lab") {
      const shown = this.stale ?? this.network;
      this.stale = undefined;
      return send(shown);
    }
    const owner = /^PUT \/networks\/demo-lab\/rules\/(.+)$/.exec(route)?.[1];
    if (owner !== undefined) {
      if (this.rulesResponse === "old") return problem("not_found", 404);
      if (this.gone(this.lose, "PUT rules", res)) return;
      const { rules } = JSON.parse(body) as { rules: FakeRule[] };
      // Any owner but Nox's own: the gateway and the load balancers.
      if (
        !/^[a-z0-9][a-z0-9-]{0,62}$/.test(owner) ||
        /^(gateway$|lb-)/.test(owner)
      ) {
        return problem("bad_owner", 400);
      }
      if (this.rulesResponse === "refuse") return problem("bad_rules", 400);
      // A bad endpoint or port fails the run, as in the form Nox stores.
      if (
        !rules.every((r) =>
          /^vm:[a-z0-9-]+$/.test(r.from) && /^vm:[a-z0-9-]+$/.test(r.to) &&
          /^tcp \d+$/.test(r.ports)
        )
      ) return problem("swamp_error", 502);
      if (this.rulesResponse === "failed") return problem("swamp_error", 502);
      const store = async () => {
        this.network = {
          ...this.network,
          owned: [
            ...this.network.owned.filter((o) => o.owner !== owner),
            ...rules.length ? [{ owner, rules }] : [],
          ].toSorted((a, b) => a.owner < b.owner ? -1 : 1),
        };
        this.ruleWrites.push({ owner, rules });
        await this.rulesHook();
      };
      const runId = crypto.randomUUID();
      if (this.rulesResponse === "slow") {
        this.runs.set(runId, {
          workflow: "network-set-rules",
          inputs: { network: "demo-lab", owner },
          done: store,
        });
        return send({ error: "still_running", runId }, 504);
      }
      if (this.rulesResponse === "late") this.stale = this.network;
      await store();
      if (this.gone(this.drop, "PUT rules", res)) return;
      return send({ runId, rules: rules.length });
    }
    if (route === "GET /domains") {
      return this.domains
        ? send(this.domains)
        : send({ error: "not_found" }, 404);
    }
    if (route.startsWith("GET /runs?")) {
      const q = new URLSearchParams(route.split("?")[1]).get("q");
      return send(
        [...this.runs].filter(([, r]) => r.inputs.name === q).map((
          [id, r],
        ) => ({
          id,
          workflow: r.workflow,
          status: r.ended ?? "running",
          inputs: r.inputs,
        })).reverse(),
      );
    }
    const lb = /^(GET|POST|PUT|DELETE) \/lbs(?:\/([a-z0-9-]+))?$/.exec(route);
    if (lb) return this.balancer(res, lb[1], lb[2], body, confirm);
    if (route === "GET /images") return send(this.images);
    if (route === "GET /projects") return send(this.projects);
    if (route === "GET /networks") return send([this.network]);
    if (route === "GET /keys") return send(shownKeys());
    if (route === "GET /ssh") return send(this.ssh);
    const byId = /^GET \/vms\?id=(.*)$/.exec(route);
    if (byId) {
      if (!/^[0-9a-f-]{36}$/.test(byId[1])) return problem("bad_field", 400);
      this.listHook();
      if (this.hiddenLists > 0) this.hiddenLists--;
      else if (this.completed) this.visible = true;
      return send(
        this.visible && this.vm.id === byId[1] ? [await this.shown()] : [],
      );
    }
    if (route.startsWith("GET /vms/")) {
      this.listHook();
      if (this.completed && !this.hiddenLists) this.visible = true;
      return this.visible && route === "GET /vms/" + this.vm.name
        ? send(await this.shown())
        : problem("unknown_vm", 404);
    }
    if (route === "POST /keys") {
      if (this.gone(this.lose, route, res)) return;
      const input = JSON.parse(body);
      if (!/^[A-Za-z0-9._+-]{1,32}$/.test(input.name)) {
        return problem("bad_field", 400);
      }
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
      if (this.gone(this.drop, route, res)) return;
      return send(shownKeys());
    }
    if (route.startsWith("DELETE /keys/")) {
      if (this.gone(this.lose, "DELETE /keys", res)) return;
      const index = this.library.findIndex((k) =>
        "DELETE /keys/" + k.id === route
      );
      if (index < 0) return problem("unknown_key", 404);
      this.library.splice(index, 1);
      if (this.gone(this.drop, "DELETE /keys", res)) return;
      return send({ ...shownKeys(), removedFrom: [] });
    }
    if (route === "POST /vms") {
      if (this.createDelayMs) {
        await new Promise((r) => setTimeout(r, this.createDelayMs));
      }
      return this.create(res, body);
    }
    const vmKeys = /^(POST|DELETE) \/vms\/([a-z0-9-]+)\/keys(?:\/(.+))?$/
      .exec(route);
    if (vmKeys) {
      const adding = vmKeys[1] === "POST";
      if (!this.visible || vmKeys[2] !== this.vm.name) {
        return problem("unknown_vm", 404);
      }
      if (this.gone(this.lose, vmKeys[1] + " vm key", res)) return;
      const { keys } = this.vm;
      const runId = crypto.randomUUID();
      const run = (inputs: Record<string, unknown>, act: () => unknown) =>
        this.runs.set(runId, {
          workflow: "vm-keys",
          inputs: { name: this.vm.name, host: "node-1", ...inputs },
          done: this.keysDone = async () => {
            this.keysDone = undefined;
            this.keysReads = 0;
            await act();
            keys.status = "in-sync";
          },
        });
      if (adding) {
        const key = this.library.find((k) => k.id === JSON.parse(body).keyId);
        if (!key) return problem("unknown_key", 404);
        if (keys.keys.some((k) => k.fingerprint === key.fingerprint)) {
          return problem("key_exists", 409);
        }
        const label = key.name + "@aster";
        if (keys.keys.some((k) => k.label === label)) {
          return problem("key_label_taken", 409);
        }
        const { publicKey, fingerprint } = key;
        keys.keys.push({ label, publicKey, fingerprint });
        key.vms.push(this.vm.name);
        const ignored = this.keyRun === "ignored";
        this.keyRun = this.keyRun === "ignored" ? "ok" : this.keyRun;
        run(
          { action: "add", label, publicKey, addedBy: "aster" },
          () => ignored ? undefined : this.admitKey(publicKey),
        );
      } else {
        const label = decodeURIComponent(vmKeys[3]);
        const key = keys.keys.find((k) => k.label === label);
        if (!key) return problem("unknown_key", 404);
        keys.keys = keys.keys.filter((k) => k !== key);
        for (const k of this.library) {
          if (k.fingerprint === key.fingerprint) {
            k.vms = k.vms.filter((vm) => vm !== this.vm.name);
          }
        }
        run(
          { action: "remove", key: label },
          () => {
            this.authorized.delete(key.publicKey);
            return this.dropHook(key.publicKey);
          },
        );
      }
      keys.status = "pending";
      if (this.gone(this.drop, vmKeys[1] + " vm key", res)) return;
      return send({ runId }, 202);
    }
    const action = /^POST \/vms\/([a-z0-9-]+)\/actions\/([a-z]+)$/.exec(route);
    if (action) {
      if (!this.visible || action[1] !== this.vm.name) {
        return problem("unknown_vm", 404);
      }
      const kind = action[2] as "start" | "stop";
      if (!(kind in END)) return problem("unknown_action", 404);
      if (this.gone(this.lose, "POST action", res)) return;
      const runId = crypto.randomUUID();
      this.vm.state = kind === "start" ? "starting" : "stopping";
      this.runs.set(runId, {
        workflow: "vm-action",
        inputs: {
          name: this.vm.name,
          host: "node-1",
          action: kind,
          force: false,
        },
        done: () => this.vm.state = END[kind],
      });
      if (this.gone(this.drop, "POST action", res)) return;
      return send({ runId }, 202);
    }
    const remove = /^DELETE \/vms\/([a-z0-9-]+)$/.exec(route);
    if (remove) {
      if (confirm !== remove[1]) return problem("confirmation_required", 400);
      if (!this.visible || remove[1] !== this.vm.name) {
        return problem("unknown_vm", 404);
      }
      if (this.gone(this.lose, "DELETE vm", res)) return;
      const runId = crypto.randomUUID();
      this.vm.state = "deleting";
      this.runs.set(runId, {
        workflow: "delete-vm",
        inputs: {
          id: this.vm.id,
          name: this.vm.name,
          host: "node-1",
          overlay: "demo-lab",
        },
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
      const create = [...this.kept.values()].find((k) => k.runId === poll[1]);
      const run = this.runs.get(poll[1]);
      if (!create && !run) return problem("not_found", 404);
      if (create) this.phases.push(this.checkpoint().runId);
      let status = this.statuses.shift() ?? this.runStatus;
      if (run?.workflow === "vm-keys" && this.keyRun === "failed") {
        this.keyRun = "ok";
        this.keysDone = undefined;
        this.vm.keys.status = "error";
        status = "failed";
      }
      if (status === "throttle") return send({}, 429);
      if (status === "unavailable") return problem("owner_elsewhere", 503);
      if (run && ["succeeded", "failed"].includes(status)) run.ended = status;
      // A delete that failed left the VM as it was.
      if (status === "failed" && run?.workflow === "delete-vm") {
        this.vm.state = "running";
      }
      if (status === "succeeded" && this.runCode === 200) {
        if (create) this.completed = true;
        else if (run!.workflow !== "vm-keys") await run!.done();
        // A key change that ended by itself does not happen again.
        else if (run!.done === this.keysDone) await this.keysDone();
      }
      return send({
        id: poll[1],
        workflow: create ? "create-vm" : run!.workflow,
        status,
        startedAt: null,
        finishedAt: null,
        inputs: create
          ? {
            id: create.id,
            name: this.name,
            host: "node-1",
            ...this.runInputs,
          }
          : run!.inputs,
        initiatedBy: "nox",
        steps: [],
        error: this.marker,
      }, this.runCode);
    }
    throw new Error("unexpected request");
  }
  /** The load balancer routes. A write is a run that changes things at its end. */
  private balancer(
    res: ServerResponse,
    method: string,
    path: string | undefined,
    body: string,
    confirm: unknown,
  ) {
    const send = (data: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const problem = (error: string, status: number) =>
      send({ error, message: this.marker }, status);
    const input = body ? JSON.parse(body) : {};
    const name: string = path ?? input.name;
    const found = this.balancers.get(name);
    if (method === "GET") {
      if (!found || this.balancerLate-- > 0) return problem("unknown_lb", 404);
      return send(found);
    }
    const busy = [...this.runs.values()].some((r) =>
      r.workflow.startsWith("lb-") && r.inputs.name === name && !r.ended
    );
    if (busy) return problem("name_busy", 409);
    if (method === "POST" ? found : !found) {
      return found ? problem("name_taken", 409) : problem("unknown_lb", 404);
    }
    if (method === "DELETE" && confirm !== name) {
      return problem("confirmation_required", 400);
    }
    if (
      !/^[a-z][a-z0-9-]{0,29}$/.test(name) ||
      input.domain && !this.domains?.some((d) => d.name === input.domain)
    ) return problem("bad_field", 400);
    if (this.gone(this.lose, method + " lb", res)) return;
    const runId = crypto.randomUUID();
    this.runs.set(runId, {
      workflow: {
        POST: "lb-create",
        PUT: "lb-update",
        DELETE: "lb-delete",
      }[method]!,
      inputs: { name, network: "demo-lab" },
      done: () => {
        if (method === "DELETE") return this.balancers.delete(name);
        this.balancers.set(name, {
          name,
          network: input.network ?? found!.network,
          vm: "lb-" + name,
          hostnames: found?.hostnames ??
            [crypto.randomUUID().slice(0, 8) + "-x." + input.domain],
          pools: input.pools,
          vmState: "running",
          address: "10.42.0.9",
          state: { serving: true, reloadError: null },
          project: input.project ?? found?.project ?? null,
        });
      },
    });
    if (method !== "DELETE") this.balancerWrites.push(input);
    if (this.gone(this.drop, method + " lb", res)) return;
    return send({ runId }, 202);
  }
  private async create(res: ServerResponse, body: string) {
    const send = (data: unknown, status: number) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const problem = (error: string, status: number) =>
      send({ error, message: this.marker }, status);
    const input = JSON.parse(body);
    this.posts.push(input);
    this.phases.push(this.checkpoint().status);
    const { requestId } = input;
    if (
      requestId !== undefined &&
      !/^[A-Za-z0-9_-]{16,128}$/.test(String(requestId))
    ) return problem("bad_field", 400);
    if (this.createResponse === "conflict") {
      return problem("idempotency_conflict", 409);
    }
    if (this.createResponse === "expired") {
      return problem("idempotency_expired", 409);
    }
    const kept = requestId ? this.kept.get(requestId) : undefined;
    if (kept) {
      // The same key: the same body replays the first answer, and nothing
      // starts. Another body is a conflict.
      if (kept.body !== canonical(input)) {
        return problem("idempotency_conflict", 409);
      }
      if (this.createResponse === "drop") return res.destroy();
      return send({ runId: kept.runId, id: kept.id }, 202);
    }
    if (this.createResponse === "refuse") return problem("unknown_image", 400);
    const key = this.library.find((k) => k.id === input.keys[0]);
    if (input.keys.length !== 1 || !key) return problem("unknown_key", 404);
    if (this.createResponse === "race" || this.visible) {
      return problem("vm_exists", 409);
    }
    const admitted = await this.admit();
    if (admitted === "full") return problem("no_host", 409);
    if (admitted === "lost") return res.destroy();
    this.postHook();
    await this.hold;
    // The first create gets the fake's run and id, so tests can name them.
    const first = !this.kept.size;
    const made = {
      body: canonical(input),
      user: "aster",
      runId: first ? this.runId : crypto.randomUUID(),
      id: first ? this.vmId : crypto.randomUUID(),
    };
    if (requestId) this.kept.set(requestId, made);
    key.vms = [this.name];
    Object.assign(this.vm, {
      id: made.id,
      createRequestId: requestId ?? null,
      sshHostKeys: null,
      sshHostKeysObservedAt: null,
      state: "running",
    });
    // As large as it was asked for.
    this.vm.vcpus = input.vcpus;
    this.vm.memoryMb = input.memoryMb;
    this.vm.rootVolume = {
      sizeBytes: input.diskGb * 2 ** 30,
      allocatedBytes: 0,
      path: "/x",
    };
    this.vm.keys.keys = [{
      label: key.name + "@aster",
      publicKey: key.publicKey,
      fingerprint: key.fingerprint,
    }];
    await this.admitKey(key.publicKey);
    if (this.createResponse === "drop") return res.destroy();
    if (this.createResponse === "bad-gateway") {
      // Once: the same key then gets the create's own answer.
      this.createResponse = "ok";
      return problem("swamp_error", 502);
    }
    if (this.createResponse === "invalid") {
      return send({ runId: this.marker + "?" }, 202);
    }
    return send({ runId: made.runId, id: made.id }, 202);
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
