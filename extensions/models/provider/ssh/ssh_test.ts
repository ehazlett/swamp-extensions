import assert from "node:assert/strict";
import {
  assertNoKeyMaterial,
  type Capabilities,
  fingerprint,
  type Machine,
  machineName,
  type NetworkPaths,
  type Operation,
} from "../contract/contract.ts";
import {
  checkProvider,
  type ProviderModel,
  Recorder,
} from "../contract/conformance.ts";
import { sandbox } from "../contract/ssh_harness.ts";
import {
  type Claim,
  IMAGE,
  model,
  parseProbe,
  ProviderRefusal,
} from "./ssh.ts";

const FLEET = "lab-hosts";
const HOST_KEY = "ssh-ed25519 " +
  btoa("\0\0\0\x0bssh-ed25519\0\0\0 " + "k".repeat(32));
const small = { cpus: 2, memoryMb: 4096, diskGb: 40 };
const globalArgs = {
  fleet: FLEET,
  key: { vault: "ssh", key: "lab-fleet" },
  sizeClasses: [
    { name: "small", ...small },
    { name: "large", cpus: 8, memoryMb: 16384, diskGb: 200, hosts: "tag:big" },
  ],
};
const identity = {
  environment: "lab",
  cluster: "alpha",
  role: "worker",
  pool: "build",
  ordinal: 0,
} as const;
const other = { ...identity, ordinal: 1 };
const request = { machine: identity, size: small, image: IMAGE };

interface FakeHost {
  name: string;
  address: string;
  tags: string[];
  port?: number;
  user?: string;
  attrs?: Record<string, unknown>;
  hostKeyPolicy?: string;
  /** What the kernel reports. */
  cpus?: number;
  memoryKb?: number;
  diskKb?: number;
  down?: boolean;
}

/** A `@swamp/ssh` fleet in memory: `resolve`, `exec`, the host key read. */
class Fleet {
  readonly calls: { method: string; hosts: string }[] = [];
  readonly data = new Map<string, { spec: string; attributes: unknown }>();
  constructor(readonly hosts: FakeHost[]) {}

  /** How many calls opened an SSH connection. */
  get connections() {
    return this.calls.filter((c) => c.method !== "resolve").length;
  }

  #select(selector: string) {
    const [kind, value] = selector.split(":");
    return this.hosts.filter((h) =>
      kind === "name" ? h.name === value : h.tags.includes(value)
    );
  }

  runModel = (options: {
    definition: string;
    method: string;
    arguments?: Record<string, unknown>;
  }) => {
    assert.equal(options.definition, FLEET);
    const args = options.arguments ?? {};
    const selector = String(args.hosts);
    this.calls.push({ method: options.method, hosts: selector });
    const matched = this.#select(selector);
    const write = (spec: string, name: string, attributes: unknown) => {
      this.data.set(name, { spec, attributes });
      return { name };
    };
    const fail = (message: string) =>
      Promise.resolve({ ok: false as const, error: { message } });
    const done = (resources: { name: string }[]) =>
      Promise.resolve({ ok: true as const, resources });
    if (options.method === "resolve") {
      return done([write("selection", "resolve-" + selector, {
        fleet: FLEET,
        selector,
        count: matched.length,
        hosts: matched.map((h) => ({
          name: h.name,
          address: h.address,
          port: h.port ?? 22,
          ...h.user === "" ? {} : { user: h.user ?? "swamp" },
          tags: h.tags,
          attrs: h.attrs ?? {},
          transport: "ssh",
          hostKeyPolicy: h.hostKeyPolicy ?? "pinned",
        })),
      })]);
    }
    const [host] = matched;
    if (!host || host.down) return fail("exec failed on 1/1 host(s)");
    if (options.method === "exec") {
      return done([write("runResult", "run-exec-" + host.name, {
        stdout: [
          "cpus=" + (host.cpus ?? small.cpus),
          "memoryKb=" + (host.memoryKb ?? small.memoryMb * 1024),
          "diskKb=" + (host.diskKb ?? small.diskGb * 1024 ** 2),
          "",
        ].join("\n"),
      })]);
    }
    if (options.method === "collect-host-public-key") {
      assert.equal(args.hostKeyPath, host.attrs?.hostKeyPath);
      // The fleet records the read itself too, as it does for any command.
      return done([
        write("runResult", "run-collect-host-public-key-" + host.name, {
          stdout: HOST_KEY + " root@" + host.name + "\n",
        }),
        write("hostPublicKey", "hostPublicKey-" + host.name, {
          publicKey: HOST_KEY + " root@" + host.name,
        }),
      ]);
    }
    return fail("unknown method");
  };

  read = (spec?: string) =>
    [...this.data].filter(([, r]) => !spec || r.spec === spec).map((
      [name, r],
    ) => ({ name, attributes: structuredClone(r.attributes) }));
}

/** The provider with a fleet behind `runModel` and `readModelData`. */
function over(fleet: Fleet): ProviderModel {
  const methods = Object.fromEntries(
    Object.entries(model.methods).map(([name, method]) => [name, {
      ...method,
      // deno-lint-ignore no-explicit-any
      execute: (args: any, context: any) =>
        // deno-lint-ignore no-explicit-any
        (method.execute as any)(args, {
          ...context,
          runModel: fleet.runModel,
          readModelData: (behavior: string, spec?: string) =>
            behavior === FLEET
              ? Promise.resolve(fleet.read(spec))
              : context.readModelData(behavior, spec),
        }),
    }]),
  );
  return { ...model, methods };
}

function box(name: string, change: Partial<FakeHost> = {}): FakeHost {
  return { name, address: "10.0.0." + name.length, tags: ["small"], ...change };
}

function start(hosts: FakeHost[]) {
  const fleet = new Fleet(hosts);
  const recorder = new Recorder(over(fleet), { globalArgs, request });
  const claims = () =>
    [...recorder.records].filter(([, r]) => r.spec === "claim").map(([, r]) =>
      r.attributes as unknown as Claim
    );
  return { fleet, recorder, claims };
}

function refused(code: string) {
  return (e: unknown) => {
    assert(e instanceof ProviderRefusal, String(e));
    assert.equal(e.code, code);
    assert.match(e.message, /^refused \([a-z-]+\): [^\r\n]{1,200}$/);
    return true;
  };
}

Deno.test("the provider conforms to the contract", async () => {
  const fleet = new Fleet([box("box-a"), box("box-b")]);
  const recorder = await checkProvider(over(fleet), { globalArgs, request });
  assert.deepEqual(
    [...recorder.records.values()].filter((r) => r.spec === "claim"),
    [],
    "delete leaves no claim",
  );
  assertNoKeyMaterial([...fleet.data], "fleet data");
});

Deno.test("capabilities list the size classes and no optional feature", async () => {
  const { recorder, fleet } = start([box("box-a")]);
  const offer = await recorder.run<Capabilities>("capabilities", {});
  assert.deepEqual(offer, {
    images: [IMAGE],
    sizeClasses: [
      { name: "small", ...small },
      { name: "large", cpus: 8, memoryMb: 16384, diskGb: 200 },
    ],
    limits: { cpus: 8, memoryMb: 16384, diskGb: 200 },
    networks: [],
    features: [],
  });
  assert.deepEqual(fleet.calls, []);
});

Deno.test("a claim: repeat, conflict, release and claim again", async () => {
  const { recorder, claims } = start([box("box-a"), box("box-b")]);
  const first = await recorder.run<Machine>("ensureMachine", request);
  assert.equal(first.state, "running");
  assert.equal(first.providerId, FLEET + "/box-a");
  assert.deepEqual(first.ssh, {
    address: "10.0.0.5",
    port: 22,
    user: "swamp",
    hostKey: HOST_KEY,
    hostKeyFingerprint: await fingerprint(HOST_KEY),
    key: globalArgs.key,
    fleet: FLEET,
    host: "box-a",
  });
  const [held] = claims();
  assert.equal(held.host, "box-a");
  assert.equal(held.machine, await machineName(identity));
  assert.deepEqual(held.probe?.resources, small);
  assert.equal(held.probe?.met, true);

  // The same machine gets the same host; another machine never does.
  const again = await recorder.run<Machine>("ensureMachine", request);
  assert.deepEqual(again, first);
  assert.equal(claims()[0].claimedAt, held.claimedAt);
  const second = await recorder.run<Machine>("ensureMachine", {
    ...request,
    machine: other,
  });
  assert.equal(second.ssh?.host, "box-b");
  await assert.rejects(
    recorder.run("ensureMachine", {
      ...request,
      machine: { ...identity, ordinal: 2 },
    }),
    refused("no-free-host"),
  );
  assert.equal(claims().length, 2);

  // A released host is free again, and its old machine is absent.
  const gone = await recorder.run<Machine>("deleteMachine", {
    machine: identity,
  });
  assert.equal(gone.state, "absent");
  assert.deepEqual(recorder.deleted, ["claim-" + first.name]);
  const third = await recorder.run<Machine>("ensureMachine", {
    ...request,
    machine: { ...identity, ordinal: 2 },
  });
  assert.equal(third.ssh?.host, "box-a");
  const back = await recorder.run<Machine>("inspectMachine", {
    machine: identity,
  });
  assert.equal(back.state, "absent");
});

Deno.test("two ensures racing for the last host give one winner", async () => {
  const { recorder, claims } = start([box("box-a")]);
  const results = await Promise.allSettled(
    [identity, other].map((machine) =>
      model.methods.ensureMachine.execute(
        { ...request, machine },
        // deno-lint-ignore no-explicit-any
        { ...recorder.context, ...raceContext(recorder) } as any,
      )
    ),
  );
  assert.deepEqual(results.map((r) => r.status).toSorted(), [
    "fulfilled",
    "rejected",
  ]);
  const lost = results.find((r) => r.status === "rejected");
  assert(refused("no-free-host")(lost?.reason));
  assert.equal(claims().length, 1);
});

/** The race drives the model directly, with a slow fleet behind it. */
function raceContext(recorder: Recorder) {
  const fleet = new Fleet([box("box-a")]);
  const own = recorder.context.readModelData as (
    behavior: string,
    spec?: string,
  ) => Promise<unknown>;
  return {
    runModel: async (options: Parameters<Fleet["runModel"]>[0]) => {
      await new Promise((r) => setTimeout(r, 5));
      return fleet.runModel(options);
    },
    readModelData: (behavior: string, spec?: string) =>
      behavior === FLEET ? Promise.resolve(fleet.read(spec)) : own(
        behavior,
        spec,
      ),
  };
}

Deno.test("a selector that matches nothing is a refusal, not an error dump", async () => {
  const { recorder, fleet, claims } = start([box("box-a", { tags: ["x"] })]);
  await assert.rejects(
    recorder.run("ensureMachine", request),
    (e: unknown) => {
      refused("no-free-host")(e);
      assert.equal(
        (e as Error).message,
        'refused (no-free-host): no free host for size class small: 0 matched "tag:small", 0 claimed, 0 without a pinned host key',
      );
      return true;
    },
  );
  assert.deepEqual(claims(), []);
  assert.equal(fleet.connections, 0);
});

Deno.test("requests it cannot serve are refused before any claim", async () => {
  const { recorder, fleet, claims } = start([box("box-a")]);
  const ensure = (change: Record<string, unknown>) =>
    recorder.run("ensureMachine", { ...request, ...change });
  await assert.rejects(ensure({ image: "debian-13" }), refused("unsupported"));
  await assert.rejects(ensure({ network: "lab" }), refused("unsupported"));
  await assert.rejects(
    ensure({ size: { ...small, cpus: 64 } }),
    refused("no-size-class"),
  );
  assert.deepEqual(claims(), []);
  assert.deepEqual(fleet.calls, []);
  // A request under a class takes that class; the class decides the check.
  await ensure({ size: { cpus: 1, memoryMb: 1024, diskGb: 10 } });
  assert.equal(claims()[0].sizeClass, "small");
  assert.deepEqual(claims()[0].size, small);
  await assert.rejects(
    ensure({ size: { ...small, cpus: 4 } }),
    refused("size-changed"),
  );
});

Deno.test("a host whose key is not pinned is never handed out", async () => {
  for (const policy of ["tofu", "accept-new", "insecure", undefined]) {
    const loose = box("box-a", { hostKeyPolicy: policy ?? "" });
    const { recorder, fleet, claims } = start([loose]);
    await assert.rejects(
      recorder.run("ensureMachine", request),
      refused("unpinned"),
    );
    assert.deepEqual(claims(), []);
    assert.equal(fleet.connections, 0);

    // A pinned host beside it is the one that is claimed.
    fleet.hosts.push(box("box-b"));
    const made = await recorder.run<Machine>("ensureMachine", request);
    assert.equal(made.ssh?.host, "box-b");

    // A claimed host that loses its pin yields no target.
    fleet.hosts[1].hostKeyPolicy = "accept-new";
    const before = fleet.connections;
    await assert.rejects(
      recorder.run("inspectMachine", { machine: identity }),
      refused("unpinned"),
    );
    assert.equal(fleet.connections, before);
    const polled = await recorder.run<Operation>("inspectOperation", {
      operation: { id: "op-1", kind: "ensure", machine: identity },
    });
    assert.equal(polled.status, "failed");
    assert.match(polled.diagnostic!, /not pinned/);
  }
});

Deno.test("hosts the target cannot describe are skipped", async () => {
  const { recorder } = start([
    box("Box_A"),
    box("box-b", { user: "" }),
    box("box-c", { attrs: { key: { vault: "ssh", key: "box-c" } } }),
  ]);
  const made = await recorder.run<Machine>("ensureMachine", request);
  assert.equal(made.ssh?.host, "box-c");
  assert.deepEqual(made.ssh?.key, { vault: "ssh", key: "box-c" });
});

Deno.test("the probe reports a host above, at and below its size class", async () => {
  const kb = small.memoryMb * 1024;
  const cases: [Partial<FakeHost>, Machine["resources"], string[]][] = [
    [{ cpus: 4, memoryKb: kb * 2, diskKb: 100 * 1024 ** 2 }, {
      cpus: 4,
      memoryMb: 8192,
      diskGb: 100,
    }, []],
    [{}, small, []],
    [{ memoryKb: kb - 1 }, { ...small, memoryMb: 4095 }, ["memoryMb"]],
    [{ cpus: 1, diskKb: 40 * 1024 ** 2 - 1 }, {
      cpus: 1,
      memoryMb: 4096,
      diskGb: 39,
    }, ["cpus", "diskGb"]],
  ];
  for (const [host, observed, short] of cases) {
    const { recorder, claims } = start([box("box-a", host)]);
    await recorder.run<Machine>("ensureMachine", request);
    const seen = await recorder.run<Machine>("inspectMachine", {
      machine: identity,
    });
    assert.equal(seen.state, "running");
    assert.deepEqual(seen.resources, observed);
    const { probe } = claims()[0];
    assert.equal(probe?.reachable, true);
    assert.deepEqual(probe?.resources, observed);
    assert.equal(probe?.met, short.length === 0);
    assert.deepEqual(probe?.short ?? [], short);
  }
});

Deno.test("only three plain numbers are believed", () => {
  const good = "cpus=2\nmemoryKb=4194304\ndiskKb=41943040\n";
  assert.deepEqual(parseProbe(good), small);
  for (
    const bad of [
      "",
      undefined,
      "cpus=2\nmemoryKb=4194304\n",
      good.replace("cpus=2", "cpus=two"),
      good.replace("cpus=2", "cpus=0"),
      good.replace("cpus=2", "cpus=2 extra"),
      good.replace("diskKb=41943040", "diskKb=1024"),
    ]
  ) assert.equal(parseProbe(bad), null, String(bad));
});

Deno.test("a host that cannot be reached is failed, with no target", async () => {
  const { recorder, fleet, claims } = start([box("box-a")]);
  await recorder.run<Machine>("ensureMachine", request);
  fleet.hosts[0].down = true;
  const seen = await recorder.run<Machine>("inspectMachine", {
    machine: identity,
  });
  assert.equal(seen.state, "failed");
  assert.equal(seen.ssh, undefined);
  assert.equal(seen.resources, undefined);
  assert.deepEqual(claims()[0].probe?.reachable, false);
  // Its host is still held: only delete releases it.
  await assert.rejects(
    recorder.run("ensureMachine", { ...request, machine: other }),
    refused("no-free-host"),
  );
  // A host that left the fleet is failed too.
  fleet.hosts.pop();
  const lost = await recorder.run<Machine>("inspectMachine", {
    machine: identity,
  });
  assert.equal(lost.state, "failed");
  assert.deepEqual(lost.addresses, []);
});

Deno.test("an operation is answered from the machine's end state", async () => {
  const { recorder, fleet } = start([box("box-a")]);
  const poll = (kind: string, machine = identity) =>
    recorder.run<Operation>("inspectOperation", {
      operation: { id: "op-" + kind, kind, machine },
    });
  assert.equal((await poll("ensure")).status, "failed");
  assert.equal((await poll("delete")).status, "succeeded");
  await recorder.run<Machine>("ensureMachine", request);
  assert.deepEqual(await poll("ensure"), {
    operation: { id: "op-ensure", kind: "ensure", machine: identity },
    status: "succeeded",
  });
  const held = await poll("delete");
  assert.equal(held.status, "failed");
  assert.equal(held.diagnostic, "the machine still holds box-a");
  for (const kind of ["start", "stop"]) {
    const answer = await poll(kind);
    assert.equal(answer.status, "failed");
    assert.match(answer.diagnostic!, /cannot (start|stop) a host/);
  }
  fleet.hosts[0].down = true;
  const down = await poll("ensure");
  assert.equal(down.status, "failed");
  assert.equal(down.diagnostic, "box-a is not reachable through the fleet");
});

Deno.test("start and stop are refused and change nothing", async () => {
  const { recorder, fleet } = start([box("box-a")]);
  const offer = await recorder.run<Capabilities>("capabilities", {});
  assert(!offer.features.includes("stop"));
  await recorder.run<Machine>("ensureMachine", request);
  const calls = fleet.calls.length;
  const records = new Map(recorder.records);
  for (const method of ["startMachine", "stopMachine"] as const) {
    await assert.rejects(
      recorder.run(method, { machine: identity }),
      refused("unsupported"),
    );
    await assert.rejects(
      recorder.run(method, { machine: other }),
      refused("unsupported"),
    );
  }
  assert.equal(fleet.calls.length, calls);
  assert.deepEqual(new Map(recorder.records), records);
});

Deno.test("network paths are the operator's: recorded, and nothing is called", async () => {
  const { fleet, recorder } = start([box("box-a")]);
  const cluster = { environment: "lab", cluster: "alpha" };
  const paths = [{ from: other, to: identity, port: 9443 }];
  const result = await recorder.run<NetworkPaths>("setNetworkPaths", {
    cluster,
    paths,
  });
  assert.deepEqual(result, { cluster, status: "unmanaged", paths });
  assert.deepEqual(fleet.calls, []);
});

Deno.test("delete calls nothing on the fleet", async () => {
  const { recorder, fleet, claims } = start([box("box-a")]);
  await recorder.run<Machine>("ensureMachine", request);
  const calls = fleet.calls.length;
  for (const machine of [identity, identity, other]) {
    const gone = await recorder.run<Machine>("deleteMachine", { machine });
    assert.equal(gone.state, "absent");
    assert.equal(gone.ssh, undefined);
  }
  assert.equal(fleet.calls.length, calls);
  assert.deepEqual(claims(), []);
});

Deno.test("global arguments are checked", () => {
  const parse = (change: Record<string, unknown>) =>
    model.globalArguments.safeParse({ ...globalArgs, ...change }).success;
  assert(parse({}));
  assert(!parse({ sizeClasses: [] }));
  assert(
    !parse({
      sizeClasses: [globalArgs.sizeClasses[0], { ...small, name: "small" }],
    }),
  );
  assert(!parse({ key: "a private key" }));
  assert(!parse({ fleet: "" }));
  assert(!parse({ identityContent: "x" }));
});

Deno.test({
  name:
    "offline: a real @swamp/ssh fleet and sshd, through conformance and the CLI",
  ignore: (await Deno.permissions.query({ name: "run" })).state !== "granted",
  async fn() {
    const result = await sandbox(new URL("./check_fleet.ts", import.meta.url));
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^ok: /m);
  },
});
