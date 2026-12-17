/** Loopback protocol doubles only. No controller decisions are simulated here. */
import { GuestFixture } from "./guest_fixture.ts";
import {
  bytes,
  check,
  defaultLayout,
  digest,
  release,
  smokeWorkflow,
} from "../serve/state.ts";
import { fingerprint as keyFingerprint } from "../../provider/contract/contract.ts";
import { memberFlags } from "../serve/federation.ts";
import { initializeSimulation } from "./setup.ts";
import { model } from "../serve/measure.ts";
import { transition } from "./controller.ts";
import { type Observation } from "./state.ts";

const worker = "node-1";
const keyId = "sshkey-0000002a";
const name = "sandbox-dev-serve-d04fc52c4f707d52";
const iso = () => new Date().toISOString();

export class Fixture {
  readonly root: string;
  readonly guest = new GuestFixture();
  readonly calls = this.guest.calls;
  readonly files = this.guest.files;
  readonly memberId = this.guest.mid;
  readonly machineId = this.guest.expected.machineId;
  readonly runId = crypto.randomUUID();
  readonly vm = {
    name,
    simMachineId: this.machineId,
    project: "aster-test",
    worker,
    overlay: { network: "demo-lab" },
    image: "debian-13",
    vcpus: 2,
    memoryMb: 4096,
    rootVolume: { sizeBytes: 40 * 2 ** 30 },
    state: "running",
    agent: { current: true, staged: false },
    pending: null,
    keys: { status: "in-sync", keys: [] as { fingerprint: string }[] },
  };
  // The Nox key library: the provider registers one key per machine.
  library: { id: string; name: string; fingerprint: string; vms: string[] }[] =
    [];
  down = false;
  dropCreate = false;
  dropAfter = "";
  operation = "succeeded";
  visible = false;
  complete = false;
  issuedAt = 0;
  phases: string[] = [];
  memberCommand: (args: string[]) => Promise<unknown> = () =>
    Promise.reject(new Error("member unavailable"));
  measure: () => Promise<{ digest: string }> = () =>
    Promise.reject(new Error("guest unavailable"));
  readonly servers: Deno.HttpServer<Deno.NetAddr>[] = [];
  readonly nox: string;
  readonly hub: string;
  private listen(fn: (req: Request) => Promise<Response>) {
    const server = Deno.serve({
      hostname: "127.0.0.1",
      port: 0,
      onListen: () => {},
      onError: () => new Response(null, { status: 500 }),
    }, fn);
    this.servers.push(server);
    return "http://127.0.0.1:" + server.addr.port;
  }
  private constructor(readonly base: string) {
    this.root = base + "/controller";
    this.nox = this.listen((req) => this.provider(req));
    this.hub = this.listen((req) => this.federation(req));
    const g = this.guest;
    g.vmName = name;
    g.active = true;
    g.hubUrl = g.link.configuredHubUrl = g.link.hubUrl = this.hub;
    const start = new Date(Date.now() - 10000).toISOString();
    g.link.instances[0].startedAt = start;
    g.record.live.instances[0].runtime.startedAt = start;
    const original = g.exec.bind(g);
    g.exec = async (scope, op, args) => {
      if (op === "member") {
        const flags = memberFlags(defaultLayout);
        check(g.accepted && flags.every((x, i) => args[i] === x));
        return await this.memberCommand(args.slice(flags.length));
      }
      if (op === "measure") return await this.measure();
      if (op === "configure") {
        for (const key of ["club", "cert", "key", "ca", "signin"]) {
          const value = new TextDecoder().decode(g.files.get(key));
          g.secrets.set(
            key,
            key === "signin"
              ? value.trim().slice("SWAMP_SIGNIN_TOKEN=".length)
              : value,
          );
        }
      }
      if (op === "probe") g.link.instances[0].lastSuccessAt = iso();
      const value = await original(scope, op, args);
      if (op === "probe") return { ...(value as object), startedAt: start };
      return value;
    };
  }
  static async open(input?: unknown, config?: unknown) {
    const f = new Fixture(await Deno.makeTempDir());
    try {
      const workflow = await Deno.readFile(
        new URL("../serve/workflows/serve-smoke.yaml", import.meta.url),
      );
      const behavior = await Deno.readFile(
        new URL("../serve/measure.ts", import.meta.url),
      );
      const desired = input === undefined
        ? {
          name: "sandbox",
          provider: "nox-01",
          swampProfile: "stable",
          clusters: [{
            name: "dev",
            serve: { execution: "local", cpus: 2, memoryMb: 4096, diskGb: 40 },
            workerPools: [],
          }],
        }
        : input;
      const operator = config === undefined
        ? {
          profiles: { stable: release.version },
          providers: {
            "nox-01": {
              baseUrl: f.nox,
              project: "aster-test",
              network: "demo-lab",
              image: "debian-13",
              credentialRef: "vault:aster-test/nox",
              limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
            },
          },
        }
        : structuredClone(config);
      const target =
        (operator as { providers: Record<string, { baseUrl: string }> })
          .providers["nox-01"];
      check(
        /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(target.baseUrl) &&
          new URL(target.baseUrl).origin === target.baseUrl,
      );
      target.baseUrl = f.nox;
      await initializeSimulation(f.root, {
        desired,
        operator,
        hub: f.hub,
        hubName: "test-hub",
        member: "demo",
        policy: {
          simulation: true,
          globalExclusion: true,
          freshInventory: true,
          immutableIdentity: true,
          worker,
          deadlineMs: 3000,
        },
        serviceRevision: await digest(bytes("fixture")),
        workflowHash: await digest(workflow),
        behaviorHash: await digest(behavior),
      }, { workflow, behavior });
      simulatedMember(f);
      return f;
    } catch (e) {
      await f.close();
      throw e;
    }
  }
  async close() {
    await Promise.all(this.servers.map((s) => s.shutdown()));
    await Deno.remove(this.base, { recursive: true });
  }
  async federation(req: Request) {
    check(req.method === "POST" && new URL(req.url).pathname === "/federation");
    const { op, name, duration } = await req.json();
    check(name === "demo");
    this.calls.push(op);
    if (this.down) return new Response(null, { status: 503 });
    const g = this.guest;
    g.record.live.instances[0].lastSeenAt = iso();
    const token = {
      memberName: name,
      expiresAt: new Date(this.issuedAt + 600000).toISOString(),
    };
    let data;
    switch (op) {
      case "federation.member.get":
        data = { now: iso(), member: g.accepted ? g.record : null };
        break;
      case "federation.token.list":
        data = { tokens: g.issued && !g.accepted ? [token] : [] };
        break;
      case "federation.token.create":
        check(!g.issued && duration === "10m");
        g.issued = true;
        this.issuedAt = Date.now();
        data = {
          token: {
            ...token,
            expiresAt: new Date(this.issuedAt + 600000).toISOString(),
          },
          joinToken: g.secrets.get("join"),
        };
        break;
      default:
        throw new Error();
    }
    return Response.json({ hub: "test-hub", data });
  }
  async provider(req: Request) {
    const path = new URL(req.url).pathname.slice("/api/v1".length);
    const headers = {
      "x-aster-inventory": "complete-fresh",
      "x-aster-exclusion": "global",
      "x-aster-identity": "immutable",
    };
    const send = (data: unknown, status = 200) =>
      Response.json(data, { status, headers });
    const route = req.method + " " + path;
    this.calls.push(route);
    const checkpoint = async () =>
      JSON.parse(await Deno.readTextFile(this.root + "/nox/checkpoint.json"))
        .state;
    switch (route) {
      case "GET /vms":
        return send(this.visible ? [this.vm] : []);
      case "GET /vms/" + name:
        return this.visible
          ? send(this.vm)
          : send({ error: "unknown_vm" }, 404);
      case "GET /hosts":
        return send([{
          worker,
          online: true,
          ready: true,
          arch: "x86_64",
          cpus: 4,
          memoryAvailableBytes: 8192 * 2 ** 20,
          storage: { freeBytes: 64 * 2 ** 30 },
        }]);
      case "GET /networks/demo-lab":
        return send({ name: "demo-lab", members: [{ worker }] });
      case "GET /keys":
        return send({ keys: this.library, defaultKey: null });
      case "POST /keys": {
        const body = await req.json();
        check(body.name === name && !this.library.length);
        const fingerprint = await keyFingerprint(body.publicKey);
        this.library.push({ id: keyId, name, fingerprint, vms: [] });
        this.vm.keys.keys = [{ fingerprint }];
        return send({ keys: this.library, defaultKey: null }, 201);
      }
      case "GET /images":
        return send({
          images: [{
            id: "debian-13",
            hosts: [worker],
            arches: ["x86_64"],
            minDiskGb: 3,
          }],
          memoryMb: [4096],
          diskGb: [40],
          presets: [],
        });
      case "POST /vms": {
        const body = await req.json();
        check(body.name === name && body.keys[0] === keyId && !this.visible);
        this.phases.push((await checkpoint()).status);
        if (this.dropCreate) {
          this.visible = true;
          return new Response(null, { status: 502 });
        }
        return send({ runId: this.runId }, 202);
      }
      case "GET /runs/" + this.runId: {
        this.phases.push((await checkpoint()).runId);
        const status = this.phases.length === 2 ? "running" : this.operation;
        if (status === "succeeded") this.complete = this.visible = true;
        return send({
          id: this.runId,
          workflow: "create-vm",
          inputs: { name },
          status,
          simMachineId: this.machineId,
        });
      }
      default: {
        check(this.complete && this.visible && this.vm.agent.current);
        if (this.dropAfter) {
          this.guest.drop = this.dropAfter;
          this.dropAfter = "";
        }
        return await this.guest.handle(req);
      }
    }
  }
}

// Drive the production methods without invoking a signed-in Swamp CLI.
// The member envelope here is simulated. check_cli.ts replaces these callbacks.

export function simulatedMember(f: Fixture) {
  const workflowName = smokeWorkflow;
  const workflowId = crypto.randomUUID();
  const history = new Map<string, unknown>();
  f.measure = async () => {
    const machine = (await Deno.readTextFile("/etc/machine-id")).trim();
    const boot = await new Deno.Command("/usr/bin/cat", {
      args: ["/proc/sys/kernel/random/boot_id"],
      clearEnv: true,
      stderr: "null",
    }).output();
    check(boot.success);
    return {
      digest: await digest(
        bytes(
          [machine, new TextDecoder().decode(boot.stdout).trim()].join("\n"),
        ),
      ),
    };
  };
  f.memberCommand = async (args) => {
    check(args[0] === "workflow");
    if (args[1] === "validate") {
      return {
        workflowName,
        workflowId,
        passed: true,
        validations: [{ passed: true }],
      };
    }
    if (args[1] === "history") return history.get(args[3]);
    check(args[1] === "run" && args[2] === workflowName);
    const challenge = args[4].slice("challenge=".length);
    const runId = crypto.randomUUID();
    const result = await model.methods.measure.execute({ challenge }, {
      writeResource: (_spec, _name, data) => Promise.resolve(data),
    });
    history.set(runId, {
      id: runId,
      workflowName,
      workflowId,
      inputs: { challenge },
      status: "succeeded",
      jobs: [{
        name: "main",
        status: "succeeded",
        steps: [{
          name: "measure",
          status: "succeeded",
          outputs: result.dataHandles[0],
        }],
      }],
    });
    return { runId, workflowName, detached: true };
  };
}
export async function apply(
  f: Fixture,
  fingerprint?: string,
): Promise<Observation> {
  const run = crypto.randomUUID();
  const validation = await transition(f.root, "validate", { run });
  if (validation.status !== "progress") return validation;
  const claim = await transition(f.root, "claim", { run });
  if (!claim.generation) return claim;
  const args = { run, generation: claim.generation, fingerprint };
  for (const phase of ["propose", "ensure", "bootstrap", "smoke"] as const) {
    const result = await transition(f.root, phase, args);
    if (result.status !== "progress") break;
  }
  return await transition(f.root, "finalize", args);
}
