/**
 * Test rig: the two providers a cluster is tested over, each a real behavior
 * of the scratch swamp repo. The scenarios see only {@link ProviderRig}.
 *
 * - `nox`: `@ehazlett/aster/provider/nox` on the fake Nox API, with its API token in
 *   the vault. The fake's VM answers SSH at the harness sshd.
 * - `ssh`: `@ehazlett/aster/provider/ssh` over an operator's `@swamp/ssh` fleet
 *   whose one host is the harness sshd.
 */
import assert from "node:assert/strict";
import { fleetHosts } from "../../provider/contract/contract.ts";
import { Fake, type FakeRule, TOKEN } from "../../provider/nox/nox_fixture.ts";
import type { Sshd } from "../../provider/contract/ssh_harness.ts";
import type { Bench } from "./fixture.ts";

const VAULT = "default";

export interface ProviderRig {
  /** A label for test names. No scenario reads it. */
  readonly kind: RigKind;
  /** The provider name the cluster spec selects. */
  readonly key: string;
  /** The operator's entry for it. It names the behavior. */
  readonly entry: Record<string, unknown>;
  readonly behavior: string;
  /** The serve size this provider can hand over. */
  readonly serve: { cpus: number; memoryMb: number; diskGb: number };
  /** The size class worker pools ask for: what this provider can make. */
  readonly poolClass: {
    name: string;
    cpus: number;
    memoryMb: number;
    diskGb: number;
  };
  /** `runModel` calls one provider method may cause, its own included. */
  readonly cost: number;
  /** How many machines the provider made or claimed for the cluster. */
  made(): Promise<number>;
  /** Someone else holds what the cluster's machine needs, or lets go of it. */
  occupy(taken: boolean): Promise<void>;
  /** What an apply says while it is occupied. */
  readonly occupied: RegExp;
  /** Another machine now stands where the cluster's machine was. */
  replace(): Promise<void>;
  /**
   * The provider's create operation, for a provider that has one. A provider
   * that hands over hosts that already exist starts none.
   */
  /**
   * Every act of making or claiming a machine the provider's backend has on
   * record, in order: the writes of the fake API for one, the claims for the
   * other. A plan and a repeated apply leave it as it was.
   */
  creates(): Promise<string[]>;
  /**
   * The provider's own id of the machine it holds for the cluster's serve
   * (or for the machine of that name), or null.
   */
  owned(vmName?: string): Promise<string | null>;
  /**
   * The ways the answer to the one create or claim gets lost, each for one
   * apply, in this order, and how the cluster ends up after them.
   */
  readonly lostCreate: {
    /** `held`: the machines the backend has for the cluster afterwards. */
    faults: (Fault & { held: 0 | 1 })[];
    /** `recovered`: the next apply has the machine. `ambiguous`: it stops. */
    ends: "recovered" | "ambiguous";
    /** What every stopped apply says. */
    reason: RegExp;
  };
  /** The ways the machine's name or host is someone else's already. */
  readonly collisions: (Fault & {
    reason: RegExp;
    /** Machines the provider holds for the cluster when the apply stops. */
    held: 0 | 1;
  })[];
  /**
   * Every create takes this long to be accepted, inside the provider's call.
   * Only where the provider makes machines.
   */
  slowCreate?(ms: number): void;
  /**
   * The provider has room for this many machines in all, counting those it
   * made, or (null) for every one again.
   */
  limit(machines: number | null): Promise<void>;
  /** What an apply says when there is no room. */
  readonly limited: RegExp;
  /**
   * Only where the provider makes machines. Creates past this many wait
   * unanswered: `reached` resolves once one does, and `drop` loses those that
   * wait, as if they were never sent, and lets every later one through.
   */
  holdCreates?(machines: number): { reached: Promise<void>; drop(): void };
  /**
   * Only where the provider makes machines. Someone else's machine stands
   * under this name: returns its id.
   */
  foreign?(vmName: string): string;
  /** That machine as the provider's backend has it: its id and CPUs. */
  backend?(vmName: string): { id: string | null; cpus: number } | null;
  /** Its owner gives the machine another number of CPUs, behind the provider. */
  resize?(vmName: string, cpus: number): void;
  /**
   * The network between the machines lets no worker through, whatever its
   * rules say, or follows them again. Workers of the double heed it.
   */
  cut(off: boolean): Promise<void>;
  /** Only where the provider manages the network: its rules, by owner. */
  readonly network?: {
    owned(): Record<string, FakeRule[]>;
    /** How many times a rule set was written. */
    writes(): number;
    /** Hold it to a provider that cannot write rule sets, or let go. */
    old(on: boolean): void;
  };
  /**
   * The worker's machine is there no more, behind the provider: its VM was
   * deleted, or its host taken out of the fleet.
   */
  lose(vmName: string): Promise<void>;
  /** What a scale plan calls such a machine. */
  readonly lost: "gone" | "unreachable";
  /**
   * Only where the provider makes machines. How the operations on this
   * machine end from now on: `running` is one that does not.
   */
  operations?(vmName: string, status: "running" | "failed" | "succeeded"): void;
  /** Only where the provider makes machines: its owner stops this one. */
  halt?(vmName: string): void;
  /** Write the backend's own log where the secret scan reads it. */
  flush(): Promise<void>;
  readonly operation?: {
    readonly id: string;
    /** How the create run ends. */
    end(status: string): void;
    /** Every reply to the create is lost after it took effect, or none. */
    loseReply(lost: boolean): void;
  };
  close(): Promise<void>;
}
export type RigKind = "nox" | "ssh";
/** Something that goes wrong around the provider, set up and taken away. */
export interface Fault {
  name: string;
  arrange(): Promise<void>;
  clear(): Promise<void>;
}
interface Case {
  n: number;
  dir: string;
  vmName: string;
  /** The member double's directory: its `state.json` is what it answers. */
  memberDir: string;
  /** Worker machines by machine name: an sshd each. */
  workers?: Map<string, Sshd>;
  /** The serve machines of the other clusters that share the provider. */
  serves?: Map<string, Sshd>;
  /** How long one call of the provider may take: 5 s when left out. */
  deadlineMs?: number;
}

/**
 * What the network between the machines lets through, for the worker double:
 * lines of `<from> <to> tcp <port>`, or null for everything.
 */
async function openPaths(dir: string, lines: string[] | null) {
  const file = dir + "/network.json";
  if (lines) await Deno.writeTextFile(file, JSON.stringify(lines));
  else await Deno.remove(file).catch(() => {});
}

async function nox(bench: Bench, c: Case): Promise<ProviderRig> {
  const { sshd, repo } = bench;
  const behavior = "nox-" + c.n;
  const fleet = behavior + "-ssh";
  const stateDir = c.dir + "/provider";
  await Deno.mkdir(stateDir, { mode: 0o700 });
  const fake = new Fake(stateDir + "/" + c.vmName, c.vmName);
  // The VM is the harness sshd: its address, user and host key, which Nox
  // reads in the guest.
  fake.vm.overlay.ip = sshd.address;
  fake.vm.keys.loginUser = sshd.user;
  fake.guestKey = sshd.hostKey;
  // A VM gets the key the provider registered for it.
  fake.keyHook = (publicKey) => bench.authorize(publicKey);
  fake.dropHook = (publicKey) => bench.revoke?.(publicKey);
  // Every other VM is its machine's sshd: its address, user and host key.
  const machines = new Map([...c.serves ?? [], ...c.workers ?? []]);
  fake.multi = machines.size > 0;
  fake.onPeer = (peer) => {
    const m = machines.get(peer.name);
    if (!m) return;
    peer.vm.overlay.ip = m.address;
    peer.vm.keys.loginUser = m.user;
    peer.guestKey = m.hostKey;
  };
  const vmOf = (vmName: string) =>
    vmName === c.vmName ? fake : fake.peers.get(vmName);
  // Rules of a person and of another owner: no cluster may touch them.
  const theirs = {
    rules: [{ from: "web", to: "db", ports: "tcp 5432" }],
    owned: [{
      owner: "gateway",
      rules: [{ from: "edge", to: "web", ports: "tcp 443" }],
    }],
  };
  Object.assign(fake.network, structuredClone(theirs));
  // The network drops what no rule allows: the worker double reads this.
  let severed = false;
  const address = (vm: string) =>
    vm === "vm:" + c.vmName
      ? sshd.address
      : machines.get(vm.replace("vm:", ""))?.address;
  const connect = () =>
    openPaths(
      c.dir,
      severed ? [] : fake.network.owned.flatMap((o) => o.rules).flatMap((r) => {
        const from = address(r.from);
        const to = address(r.to);
        return from && to ? [`${from} ${to} ${r.ports}`] : [];
      }),
    );
  fake.rulesHook = connect;
  await connect();
  const kept = () =>
    [fake, ...fake.peers.values()].reduce((n, f) => n + f.kept.size, 0);
  const baseUrl = await fake.open();
  await repo.putSecret(VAULT, "nox-token", TOKEN);
  const target = {
    baseUrl,
    project: "aster-test",
    network: "demo-lab",
    image: "debian-13",
    credentialRef: "vault:" + VAULT + "/nox-token",
    limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
  };
  await repo.define("@ehazlett/aster/provider/nox", behavior, {
    stateDir,
    fleet,
    keyVault: VAULT,
    target,
    // Clusters that share the provider may meet a slow create (slowCreate).
    policy: {
      worker: "node-1",
      deadlineMs: c.deadlineMs ?? (c.serves ? 120000 : 5000),
    },
    // No jump host here: the sandbox's sshd listens on a port of its own.
    sshPort: sshd.port,
  });
  await repo.define("@swamp/ssh", fleet, {
    name: fleet,
    identityContentMode: "agent",
    // A new connection for every command: a key that stops working is seen.
    transport: { kind: "ssh", controlMaster: { enabled: false } },
    hosts: fleetHosts(behavior),
  });
  return {
    kind: "nox",
    key: "nox-01",
    entry: { behavior, ...target },
    behavior,
    serve: { cpus: 2, memoryMb: 4096, diskGb: 40 },
    poolClass: { name: "small", cpus: 2, memoryMb: 4096, diskGb: 40 },
    cost: 1,
    slowCreate(ms) {
      fake.createDelayMs = ms;
    },
    limit(machines) {
      fake.admit = () =>
        Promise.resolve(
          machines !== null && kept() >= machines ? "full" : "ok",
        );
      return Promise.resolve();
    },
    limited: /worker unavailable/,
    holdCreates(machines) {
      const reached = Promise.withResolvers<void>();
      const dropped = Promise.withResolvers<void>();
      fake.admit = async () => {
        if (kept() < machines) return "ok";
        reached.resolve();
        await dropped.promise;
        return "lost";
      };
      return {
        reached: reached.promise,
        drop() {
          fake.admit = () => Promise.resolve("ok");
          dropped.resolve();
        },
      };
    },
    foreign(vmName) {
      const vm = vmName === c.vmName ? fake : fake.peer(vmName);
      vm.foreign();
      return vm.vm.id!;
    },
    backend(vmName) {
      const vm = vmOf(vmName);
      return vm?.visible ? { id: vm.vm.id, cpus: vm.vm.vcpus } : null;
    },
    resize(vmName, cpus) {
      vmOf(vmName)!.vm.vcpus = cpus;
    },
    lose(vmName) {
      const vm = vmOf(vmName)!;
      vm.visible = vm.completed = false;
      return Promise.resolve();
    },
    lost: "gone",
    operations(vmName, status) {
      (vmName === c.vmName ? fake : fake.peer(vmName)).runStatus = status;
    },
    halt(vmName) {
      vmOf(vmName)!.vm.state = "stopped";
    },
    // One VM per create request Nox kept; a request sent again is not one.
    made: () => Promise.resolve(fake.kept.size),
    creates: () =>
      Promise.resolve(
        [fake, ...fake.peers.values()].flatMap((f) =>
          [...f.kept.values()].map((k) => "create " + k.id)
        ),
      ),
    owned(vmName = c.vmName) {
      const vm = vmOf(vmName);
      return Promise.resolve(vm?.visible && vm.completed ? vm.vm.id : null);
    },
    lostCreate: {
      faults: [{
        held: 1,
        name: "the create is accepted and its replies are lost",
        arrange() {
          fake.createResponse = "drop";
          return Promise.resolve();
        },
        clear() {
          // From here on the API answers again, and the same request gets
          // the create's own answer.
          fake.createResponse = "ok";
          return Promise.resolve();
        },
      }],
      ends: "recovered",
      reason: /create reply lost/,
    },
    collisions: [{
      name: "a VM of the machine's name that this provider did not make",
      arrange() {
        fake.foreign();
        return Promise.resolve();
      },
      clear() {
        fake.visible = false;
        return Promise.resolve();
      },
      reason: /VM name collision/,
      held: 0,
    }],
    async flush() {
      await Deno.writeTextFile(
        c.dir + "/fake-nox-api.log",
        JSON.stringify({ requests: fake.requests, sent: fake.sent }),
      );
    },
    occupy(taken) {
      // A VM of the machine's name that this provider did not make.
      if (taken) fake.foreign();
      else fake.visible = false;
      return Promise.resolve();
    },
    occupied: /VM name collision/,
    replace() {
      fake.replace();
      return Promise.resolve();
    },
    operation: {
      id: fake.runId,
      end(status) {
        fake.runStatus = status;
      },
      loseReply(lost) {
        fake.createResponse = lost ? "drop" : "ok";
      },
    },
    cut(off) {
      severed = off;
      return connect();
    },
    network: {
      owned: () =>
        Object.fromEntries(
          fake.network.owned.filter((o) => o.owner !== "gateway").map((
            o,
          ) => [o.owner, o.rules]),
        ),
      writes: () => fake.ruleWrites.length,
      old(on) {
        fake.rulesResponse = on ? "old" : "ok";
      },
    },
    async close() {
      assert(!fake.error && !fake.badAuth.length, "the fake Nox was misused");
      const { rules, owned } = fake.network;
      assert.deepEqual(
        { rules, owned: owned.filter((o) => o.owner === "gateway") },
        theirs,
        "someone else's network rules changed",
      );
      for (const body of fake.sent) {
        assert(!/PRIVATE KEY|b3BlbnNzaC1rZXkt/.test(body), "key sent to Nox");
      }
      await fake.close();
    },
  };
}

async function ssh(bench: Bench, c: Case): Promise<ProviderRig> {
  const { sshd, repo } = bench;
  const behavior = "byo-" + c.n;
  const fleet = behavior + "-hosts";
  const serve = { cpus: 1, memoryMb: 256, diskGb: 1 };
  // Worker hosts are a class of their own, so the serve never takes one.
  const pool = { cpus: 1, memoryMb: 512, diskGb: 1 };
  const key = { vault: VAULT, key: "fleet-key" };
  /** Worker hosts an operator took out of the fleet. */
  const lost = new Set<string>();
  /** The fleet, with every worker host or only the first `workers`. */
  const definition = (hostKey: string, workers?: number) => ({
    name: fleet,
    identityContentMode: "agent",
    transport: {
      kind: "ssh",
      user: sshd.user,
      port: sshd.port,
      identitiesOnly: true,
      identityContent: "${{ vault.get('" + key.vault + "', '" + key.key +
        "') }}",
      controlMaster: { enabled: false },
    },
    hosts: [
      {
        name: "box",
        address: sshd.address,
        tags: ["small"],
        attrs: { hostKeyPath: sshd.dir + "/host_key.pub" },
        transport: { hostKeys: [hostKey] },
      },
      ...[...c.serves?.values() ?? []].map((m, i) => ({
        name: "box-" + (i + 2),
        address: m.address,
        tags: ["small"],
        attrs: { hostKeyPath: m.dir + "/host_key.pub" },
        transport: { hostKeys: [m.hostKey] },
      })),
      ...[...c.workers?.values() ?? []].slice(0, workers).map((m, i) => ({
        name: "worker-" + i,
        address: m.address,
        tags: ["worker"],
        attrs: { hostKeyPath: m.dir + "/host_key.pub" },
        transport: { hostKeys: [m.hostKey] },
      })).filter((h) => !lost.has(h.name)),
    ],
  });
  await repo.define("@swamp/ssh", fleet, definition(sshd.hostKey));
  const file = repo.dir + "/models/@swamp/ssh/" + fleet + ".yaml";
  await repo.define("@ehazlett/aster/provider/ssh", behavior, {
    fleet,
    key,
    sizeClasses: [{ name: "small", ...serve }, { name: "worker", ...pool }],
  });
  const stranger = {
    environment: "elsewhere",
    cluster: "dev",
    role: "serve",
    pool: "serve",
    ordinal: 0,
  };
  const run = async (method: string, args: Record<string, unknown>) => {
    // The stranger acts through the same provider behavior, from the CLI.
    await repo.swamp([
      "behavior",
      "run",
      behavior,
      method,
      ...Object.entries(args).flatMap(([k, v]) => [
        "--input",
        k + ":json=" + JSON.stringify(v),
      ]),
    ]);
  };
  const occupy = async (taken: boolean) => {
    // Another logical machine holds the fleet's only host.
    if (taken) {
      await run("ensureMachine", {
        machine: stranger,
        size: serve,
        image: "existing",
      });
    } else await run("deleteMachine", { machine: stranger });
  };
  // A file the fleet needs, taken away for one apply.
  const hidden = (name: string, path: string): Fault => ({
    name,
    arrange: () => Deno.rename(path, path + ".hidden"),
    clear: () => Deno.rename(path + ".hidden", path),
  });
  const claimed = async () => {
    const found = await repo.swamp([
      "data",
      "query",
      'model("' + behavior + '") && name.startsWith("claim-")',
      "--select",
      "content",
    ]);
    return (found.results as {
      machine: string;
      host: string;
      claimedAt: string;
    }[]).toSorted((a, b) => a.claimedAt < b.claimedAt ? -1 : 1);
  };
  const setFleet = async (hostKey: string, workers?: number) => {
    const stored = JSON.parse(await Deno.readTextFile(file));
    stored.globalArguments = definition(hostKey, workers);
    await Deno.writeTextFile(file, JSON.stringify(stored));
    await bench.recycle?.();
  };
  const memberState = c.memberDir + "/state.json";
  let guest: unknown;
  return {
    kind: "ssh",
    key: "byo-01",
    entry: {
      behavior,
      hosts: "tag:small",
      sizeClass: "small",
      limits: c.workers?.size ? { ...serve, memoryMb: pool.memoryMb } : serve,
    },
    behavior,
    serve,
    poolClass: { name: "worker", ...pool },
    // The provider's own call, two resolves, the probe and the host key read.
    cost: 5,
    async made() {
      const claim = await bench.record(behavior, "claim", "claim-" + c.vmName);
      return claim ? 1 : 0;
    },
    async creates() {
      return (await claimed()).map((claim) =>
        claim.machine + " on " + claim.host + " at " + claim.claimedAt
      );
    },
    async owned(vmName = c.vmName) {
      const mine = (await claimed()).find((claim) => claim.machine === vmName);
      return mine ? fleet + "/" + mine.host : null;
    },
    lostCreate: {
      faults: [
        // The fleet cannot be asked: the claim is refused before its record.
        {
          ...hidden("the claim is lost before its record is written", file),
          held: 0,
        },
        // The claim is on record. The host key it reads next is not there, so
        // the method fails and the caller never learns what it claimed.
        {
          ...hidden(
            "the claim is on record and its reply is lost",
            sshd.dir + "/host_key.pub",
          ),
          held: 1,
        },
      ],
      ends: "recovered",
      reason: /^provider: /,
    },
    collisions: [{
      name: "another logical machine holds the fleet's only host",
      arrange: () => occupy(true),
      clear: () => occupy(false),
      reason: /no-free-host/,
      held: 0,
    }, {
      name: "the host carries a serve installation that is not this cluster's",
      async arrange() {
        const state = JSON.parse(await Deno.readTextFile(memberState));
        guest = structuredClone(state.guest);
        // What another cluster's serve left there, under its own scope.
        Object.assign(state.guest, {
          scope: "e".repeat(64),
          repo: true,
          running: true,
          link: "joined",
        });
        await Deno.writeTextFile(memberState, JSON.stringify(state));
      },
      async clear() {
        const state = JSON.parse(await Deno.readTextFile(memberState));
        await Deno.writeTextFile(
          memberState,
          JSON.stringify({ ...state, guest }),
        );
      },
      reason: /^collision: the machine carries a serve installation/,
      // Claiming writes a record in swamp. Nothing is written on the host.
      held: 1,
    }],
    flush: () => Promise.resolve(),
    // The operator's network: open, until something closes it.
    cut: (off) => openPaths(c.dir, off ? [] : null),
    occupy,
    occupied: /no-free-host/,
    async replace() {
      // The host at the address no longer presents the key the fleet pins.
      await setFleet(bench.otherHostKey);
    },
    async limit(machines) {
      // Fewer worker hosts in the fleet; every serve host stays.
      const serves = 1 + (c.serves?.size ?? 0);
      assert(machines === null || machines >= serves, "a serve needs a host");
      await setFleet(
        sshd.hostKey,
        machines === null ? undefined : machines - serves,
      );
    },
    limited: /no-free-host/,
    async lose(vmName) {
      lost.add((await claimed()).find((m) => m.machine === vmName)!.host);
      await setFleet(sshd.hostKey);
    },
    lost: "unreachable",
    close: () => Promise.resolve(),
  };
}

export const rigs: Record<
  RigKind,
  (bench: Bench, c: Case) => Promise<ProviderRig>
> = { nox, ssh };

/**
 * Why a scenario that needs a create operation has no bring-your-own form.
 * `lostCreate` above is what stands in its place.
 */
export const noOperation =
  "the provider claims a host that already exists: it starts no create " +
  "operation, so there is no run to fail and no reply to lose";
