/**
 * Test rig. Inside the contract's sandbox: an sshd, a scratch swamp repo that
 * holds the pinned `@swamp/ssh`, both providers, serve and this package, a
 * loopback Hub, and one member behind the sshd. No controller decision is made
 * here.
 *
 * A {@link Fixture} is one cluster over one provider (rigs.ts).
 * `Fixture.openShared` makes several clusters over one provider behavior, one
 * `@swamp/ssh` fleet and one worker behavior, as clusters of one Hub are: each
 * has a serve machine, worker machines, a member and a Hub simulation of its
 * own. A fixture's member is
 * serve's helper double (`../serve/member_fixture.ts`) plus member_double.ts
 * for the member's CLI and measurement.
 */
import assert from "node:assert/strict";
import { machineName } from "../../provider/contract/contract.ts";
import {
  generateKey,
  type KeyPair,
  Repo,
  Sshd,
} from "../../provider/contract/ssh_harness.ts";
import type { MemberState } from "../serve/member_fixture.ts";
import { principal } from "../serve/install.ts";
import { bytes, digest, release, smokeWorkflow, unit } from "../serve/state.ts";
import { transition } from "./controller.ts";
import { driftLook, driftReport } from "./drift.ts";
import type { Drift } from "./finding.ts";
import type { SmokeControl } from "./member_double.ts";
import type { Context } from "./provider.ts";
import { type ProviderRig, type RigKind, rigs } from "./rigs.ts";
import { initializeSimulation, reconfigure, revise } from "./setup.ts";
import { load, type Observation, read } from "./state.ts";
import { serveIdentity, workerIdentity } from "./validation.ts";

const here = (file: string) => new URL(file, import.meta.url);
export const VAULT = "default";
export const member = "demo";
/** The secrets of a run. The Hub's join token and the member's five files. */
const sentinels = ["join", "club", "signin", "access", "cert", "ca", "key"];
const files = ["club", "signin", "key", "cert", "ca"] as const;
const iso = (t = Date.now()) => new Date(t).toISOString();

/** What every fixture of one sandbox shares. */
export interface Bench {
  base: string;
  sshd: Sshd;
  repo: Repo;
  /** A host key the sshd does not have. */
  otherHostKey: string;
  /** The key an operator's fleet logs in with. It is in the vault. */
  fleetKey: KeyPair;
  secrets: Record<string, string>;
  secretsFile: string;
  /** The keys that may log in. `ssh(false)` hides them from the sshd. */
  authorize(publicKey: string): Promise<void>;
  /** The machines take this key no more. Not on every bench. */
  revoke?(publicKey: string): Promise<void>;
  ssh(open: boolean): Promise<void>;
  /** A swamp context whose calls happen inside swamp. Not in the CLI check. */
  context?: Required<Context>;
  /** Have the next call start a new swamp process. */
  recycle?: () => Promise<void>;
  /** Worker machines: an sshd each, with a machine identity of its own. */
  machines: Sshd[];
  /** The next loopback address a worker machine gets. */
  nextAddress: number;
  /** The directory of every worker machine there has been. */
  machineDirs: string[];
  /** One record of a behavior, by name, or null. */
  record(
    behavior: string,
    spec: string,
    name: string,
  ): Promise<Record<string, unknown> | null>;
  cases: number;
}

/** The files a swamp repo needs to hold both providers, serve and this package. */
export const shipped: Record<string, string[]> = {
  "provider/contract": ["contract.ts", "ssh_session.ts"],
  "provider/nox": [
    "nox.ts",
    "address.ts",
    "reconcile.ts",
    "rotate.ts",
    "network.ts",
    "state.ts",
    "keys.ts",
    "client.ts",
    "jump.ts",
  ],
  "provider/ssh": ["ssh.ts"],
  "swamp/serve": [
    "state.ts",
    "remote.ts",
    "deliver.ts",
    "install.ts",
    "federation.ts",
    "member_helper.ts",
    "member_helper_previous.ts",
    "publish.ts",
    "runtime.ts",
    "repair.ts",
    "serve.ts",
    "runtime.ts",
    "backup.ts",
    "upgrade.ts",
    "exchange.ts",
    "seal.ts",
    "measure.ts",
  ],
  "swamp/cluster": [
    "cluster.ts",
    "controller.ts",
    "provider.ts",
    "setup.ts",
    "smoke.ts",
    "state.ts",
    "validation.ts",
    "hub.ts",
    "workers.ts",
    "destroy.ts",
    "destroyed.ts",
    "machines.ts",
    "backup.ts",
    "upgrade.ts",
    "rotate.ts",
    "scale.ts",
    "finding.ts",
    "drift.ts",
    "repair.ts",
    "payloads.ts",
    "public.ts",
    "club_key.ts",
  ],
};

export async function openBench(
  base: string,
  /** Secrets to use in place of the made-up ones, by name. */
  given: Record<string, string> = {},
): Promise<Bench> {
  // A machine of its own, as every member's is: a destroy refuses the one the
  // controller runs on.
  const sshd = await Sshd.start(base, {
    machineId: crypto.randomUUID().replaceAll("-", ""),
  });
  try {
    const repo = await Repo.init(base);
    await repo.installSsh();
    for (const [pkg, names] of Object.entries(shipped)) {
      await repo.addFiles(
        pkg,
        names.map((n) => here("../../" + pkg + "/" + n)),
      );
    }
    await repo.addFiles(
      "swamp/cluster",
      ["relay.ts", "relay_behavior.ts", "worker_double.ts"].map(here),
    );
    const fleetKey = await sshd.authorize();
    await repo.putSecret(VAULT, "fleet-key", fleetKey.privateKey);
    const other = await generateKey(base, "other_host_key");
    await Deno.remove(other.path);
    // The sentinels reach the member double in a file and the vault over
    // stdin, never as an argument: swamp keeps the arguments of a run.
    const secrets = Object.fromEntries(
      sentinels.map((name) => [name, given[name] ?? crypto.randomUUID()]),
    );
    const secretsFile = base + "/sentinels.json";
    await Deno.writeTextFile(secretsFile, JSON.stringify(secrets), {
      mode: 0o600,
    });
    for (const name of files) {
      await repo.swamp(["vault", "put", VAULT, "serve-" + name], {
        stdin: secrets[name],
      });
    }
    const keys = await sshd.authorizedKeys();
    let open = true;
    // Every machine accepts every key the bench was given: the fleet's, and
    // the one the provider makes for each machine.
    const write = async () => {
      for (const s of [sshd, ...bench.machines]) {
        await Deno.writeTextFile(
          s.authorizedKeysFile,
          open ? keys.map((k) => k + "\n").join("") : "",
        );
      }
    };
    const bench: Bench = {
      base,
      sshd,
      repo,
      otherHostKey: other.pair.publicKey,
      fleetKey,
      secrets,
      secretsFile,
      cases: 0,
      machines: [],
      nextAddress: 10,
      machineDirs: [],
      async authorize(publicKey) {
        keys.push(publicKey);
        await write();
      },
      async ssh(on) {
        open = on;
        await write();
      },
      async record(behavior, spec, name) {
        if (bench.context) {
          const found = (await bench.context.readModelData(behavior, spec))
            .find((r) => r.name === name);
          return found?.attributes ?? null;
        }
        const found = await repo.swamp([
          "data",
          "query",
          'model("' + behavior + '") && name == "' + name + '"',
          "--select",
          "content",
        ]).catch(() => null);
        return found?.results?.[0] ?? null;
      },
    };
    return bench;
  } catch (error) {
    await sshd.stop();
    throw error;
  }
}

export class Fixture {
  readonly dir: string;
  /** The controller's state directory. */
  readonly root: string;
  readonly memberDir: string;
  readonly memberRoot: string;
  readonly helper: string;
  readonly memberId = crypto.randomUUID();
  readonly instance = crypto.randomUUID();
  readonly started = iso(Date.now() - 180000);
  /** Every Hub operation, provider method and member operation, in order. */
  readonly calls: string[] = [];
  /** The most `runModel` calls one method caused, nested ones included. */
  budget = 0;
  rig!: ProviderRig;
  vmName = "";
  /** What the steps told whoever follows the run, before their names go in. */
  readonly said: string[] = [];
  /** The serve's machine, when it is not the bench's sshd. */
  serveMachine?: Sshd;
  /** Worker machines by machine name, and machine ids by address. */
  readonly workerMachines = new Map<string, Sshd>();
  readonly machineIds: Record<string, string> = {};
  /** The worker double's definition and state directory. */
  workers: string;
  workersDir: string;
  /** The cluster's place in the desired spec and in its machines' names. */
  readonly environment: { environment: string; cluster: string };
  hub = "";
  down = false;
  /** What each step of the last drift report cost, in `runModel` calls. */
  looks: number[] = [];
  /** The Hub goes down once the smoke run is submitted. */
  downAfterSubmit = false;
  /** The Hub goes down once the sshd has let someone in after this many. */
  downAfterLogin: number | null = null;
  hubStatus = "online";
  /** The provider answers no call. */
  providerDown = false;
  /** What the Hub's list says the member is. */
  hubRole = "member";
  /** The narrow destroy removed the member at the Hub. */
  memberRemoved = false;
  /** The narrow destroy revoked the member's unused join token. */
  joinRevoked = false;
  /** Lose the acknowledgement of this member operation, once. */
  dropAfter = "";
  /** Have this call fail before it does anything, once. */
  refuse = "";
  #spent = 0;
  /** When the one join token the Hub issued expires. */
  #expires = "";
  #server?: Deno.HttpServer<Deno.NetAddr>;

  private constructor(
    readonly bench: Bench,
    readonly n: number,
    cluster = "dev",
  ) {
    this.environment = { environment: "sandbox", cluster };
    this.dir = bench.base + "/case-" + n;
    this.root = this.dir + "/controller";
    this.memberDir = bench.base + "/members/case-" + n;
    this.memberRoot = this.memberDir + "/root";
    this.helper = this.memberDir + "/helper";
    this.workers = "workers-" + n;
    this.workersDir = this.dir + "/workers";
  }

  /**
   * Runs between a call's end and the read of its result, when the lock of
   * the called behavior is gone: with the behavior, and the last call's label.
   */
  beforeRead?: (behavior: string, lastCall: string) => Promise<void>;

  /**
   * The context the controller gets. Outside the CLI check it is the relay's,
   * with every call recorded and the test's faults applied around it.
   */
  readonly context: Context = {
    logger: {
      info: (message, props) => {
        this.said.push(message);
        this.bench.context!.logger?.info(message, props);
      },
    },
    runModel: async (options) => {
      const relay = this.bench.context!;
      const { definition, method } = options;
      const args = options.arguments ?? {};
      const argv = Array.isArray(args.argv) ? args.argv : [];
      const provider = definition === this.rig.behavior;
      const label = provider
        ? "provider:" + method
        : argv[0] === this.helper
        ? String(argv[2])
        : "ssh:" + method;
      if (label === "provider:inspectOperation") {
        // The operation is in the journal before its first poll.
        const journal = JSON.parse(
          await Deno.readTextFile(this.root + "/controller.json"),
        );
        // The serve's, or a worker replica's.
        const saved = [
          journal.data.operation,
          ...Object.values(
            (journal.data.workers ?? {}) as Record<
              string,
              { operation: unknown }
            >,
          ).map((w) => w.operation),
        ];
        assert(
          saved.some((o) =>
            JSON.stringify(o) === JSON.stringify(args.operation)
          ),
          "an operation polled before it was saved",
        );
      }
      this.calls.push(label);
      this.#spent += provider ? this.rig.cost : 1;
      if (this.providerDown && provider) {
        return { ok: false, error: { message: "connection timed out" } };
      }
      if (this.refuse && label === this.refuse) {
        this.refuse = "";
        return { ok: false, error: { message: "refused by the test" } };
      }
      const result = await relay.runModel(options);
      if (this.dropAfter && label === this.dropAfter) {
        this.dropAfter = "";
        return { ok: false, error: { message: "acknowledgement lost" } };
      }
      return result;
    },
    readModelData: async (behavior, spec) => {
      await this.beforeRead?.(behavior, this.calls.at(-1) ?? "");
      return await this.bench.context!.readModelData(behavior, spec);
    },
    queryData: (predicate) => this.bench.context!.queryData(predicate),
    vaultService: {
      get: (vault, key) => this.bench.context!.vaultService.get(vault, key),
    },
  };

  static async open(
    bench: Bench,
    kind: RigKind,
    /** A change to the operator's provider entry. */
    entry: (entry: Record<string, unknown>) => Record<string, unknown> = (e) =>
      e,
    /** The serve layout's owner, when not the member's login user. */
    owner?: string,
    /**
     * Worker pools (each `{name, replicas, labels}`, in the rig's pool size
     * class), and the serve's execution. The member's placed smoke lands on
     * the first worker of its pool unless `placed.misplace` says otherwise.
     */
    workers?: {
      pools: {
        name: string;
        replicas: number;
        labels: Record<string, string>;
      }[];
      execution: "local" | "remote-only";
      /** Start without them; `addPools` gives them later. */
      later?: boolean;
      /**
       * Machines there are for a pool beyond its replicas, for a scale: how
       * many workers of it there can be.
       */
      upTo?: Record<string, number>;
    },
  ) {
    const f = new Fixture(bench, ++bench.cases);
    try {
      await f.#setup(kind, entry, owner, workers);
      return f;
    } catch (error) {
      await f.close();
      throw error;
    }
  }

  /**
   * Several clusters of one environment, by name, over one provider behavior,
   * one fleet and one worker behavior. Every cluster gets the same pools, so
   * worker names repeat. Close each of them.
   */
  static async openShared(
    bench: Bench,
    kind: RigKind,
    clusters: string[],
    workers: NonNullable<Parameters<typeof Fixture.open>[4]>,
  ): Promise<Fixture[]> {
    const all = clusters.map((name) => new Fixture(bench, ++bench.cases, name));
    const [first, ...others] = all;
    try {
      for (const f of all) {
        f.workers = first.workers;
        f.workersDir = first.workersDir;
        await f.#members();
        await f.#machines(workers, f !== first);
      }
      // A provider over existing hosts gives a cluster any free one: every
      // fixture knows every machine.
      const ids = Object.assign({}, ...all.map((f) => f.machineIds));
      for (const f of all) Object.assign(f.machineIds, ids);
      // One rig: the first cluster's, with every other machine in it.
      first.rig = await rigs[kind](bench, {
        n: first.n,
        dir: first.dir,
        vmName: first.vmName,
        memberDir: first.memberDir,
        workers: new Map(all.flatMap((f) => [...f.workerMachines])),
        serves: new Map(others.map((f) => [f.vmName, f.serveMachine!])),
      });
      for (const f of others) {
        f.rig = {
          ...first.rig,
          owned: (vmName = f.vmName) => first.rig.owned(vmName),
          // The first cluster closes the one there is.
          close: () => Promise.resolve(),
        };
      }
      for (const f of all) {
        await f.#initialize((e) => e, undefined, workers, f === first);
      }
      return all;
    } catch (error) {
      for (const f of all) await f.close();
      throw error;
    }
  }

  async #setup(
    kind: RigKind,
    entry: (entry: Record<string, unknown>) => Record<string, unknown>,
    layoutOwner?: string,
    workers?: Parameters<typeof Fixture.open>[4],
  ) {
    await this.#members();
    await this.#machines(workers);
    this.rig = await rigs[kind](this.bench, {
      n: this.n,
      dir: this.dir,
      vmName: this.vmName,
      memberDir: this.memberDir,
      workers: this.workerMachines,
    });
    await this.#initialize(entry, layoutOwner, workers);
  }

  /** The cluster's directory, its Hub simulation and its member's double. */
  async #members() {
    const { bench } = this;
    await Deno.mkdir(this.dir, { mode: 0o700 });
    await Deno.mkdir(this.memberDir, { recursive: true, mode: 0o700 });
    this.#server = Deno.serve({
      hostname: "127.0.0.1",
      port: 0,
      onListen: () => {},
      onError: () => new Response(null, { status: 500 }),
    }, (req) => this.#federation(req));
    this.hub = "http://127.0.0.1:" + this.#server.addr.port;

    // The member: its helper, and what its doubles answer from.
    const owner = bench.sshd.user;
    const deno = Deno.execPath();
    await Deno.writeTextFile(
      this.helper,
      [
        "#!/bin/sh",
        // Every operation the member is asked for, in order.
        'echo "$2" >> \'' + this.memberDir + "/ops.log'",
        // A test can have one operation hang before it does anything.
        "if [ \"$(cat '" + this.memberDir + "/stall' 2>/dev/null)\" = " +
        '"$2" ]; then',
        "  mv '" + this.memberDir + "/stall' '" + this.memberDir + "/stalled'",
        "  exec sleep 300",
        "fi",
        'case "$2" in',
        "  member|measure) script='" + here("member_double.ts").pathname +
        "' ;;",
        "  *) script='" + here("../serve/member_fixture.ts").pathname + "' ;;",
        "esac",
        "DENO_DIR='" + this.memberDir + "/deno' exec '" + deno +
        "' run --quiet --no-config --no-lock --allow-all \"$script\" '" +
        this.memberDir + '\' "$@"',
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    const state: MemberState = {
      root: this.memberRoot,
      owner,
      unit,
      hubUrl: this.hub,
      version: release.version,
      principal,
      secretsFile: bench.secretsFile,
      guest: {
        arch: "x86_64",
        os: "linux",
        scope: null,
        binary: null,
        version: null,
        repo: false,
        workflow: null,
        behavior: null,
        service: null,
        client: "absent",
        configuredHub: null,
        running: false,
        link: "unjoined",
        listen: null,
        admin: false,
      },
      grants: [],
      accepted: false,
      issued: false,
      joinDigest: null,
      loseExchange: false,
      nativeJoin: null,
      badOwner: "",
      fault: "",
      alter: {},
      probes: 0,
      probePatch: {},
      probePatchOn: 0,
      instance: this.instance,
      started: this.started,
      link: {
        state: "joined",
        memberName: member,
        hubName: "test-hub",
        hubUrl: this.hub,
        configuredHubUrl: this.hub,
        memberId: this.memberId,
        instances: [{
          instanceId: this.instance,
          startedAt: this.started,
          stoppedAt: null,
          result: "ok",
          lastSuccessAt: iso(),
        }],
      },
      replies: {},
      measure: null,
    };
    await Deno.writeTextFile(
      this.memberDir + "/state.json",
      JSON.stringify(state),
    );
    const control: SmokeControl = {
      mode: "fixed",
      workflowId: crypto.randomUUID(),
      workflowName: smokeWorkflow,
      digest: "a".repeat(64),
      runs: {},
    };
    await Deno.writeTextFile(
      this.memberDir + "/smoke.json",
      JSON.stringify(control),
    );
  }

  /** An sshd at a loopback address of its own, with its own machine id. */
  async #machine() {
    const { bench } = this;
    const machineId = crypto.randomUUID().replaceAll("-", "");
    const address = "127.0.0." + bench.nextAddress++;
    const m = await Sshd.start(bench.base, {
      name: "machine-" + address,
      address,
      port: bench.sshd.port,
      machineId,
    });
    bench.machines.push(m);
    bench.machineDirs.push(m.dir);
    await bench.ssh(true);
    this.machineIds[address] = machineId;
    return m;
  }

  /**
   * The machines behind the provider. The serve's is the bench's sshd, or
   * one of its own when several clusters share the bench.
   */
  async #machines(
    workers?: Parameters<typeof Fixture.open>[4],
    ownServe = false,
  ) {
    this.vmName = await machineName(serveIdentity(this.environment));
    if (ownServe) this.serveMachine = await this.#machine();
    const pools: Record<string, number> = { ...workers?.upTo };
    for (const { name, replicas } of workers?.pools ?? []) {
      pools[name] = Math.max(pools[name] ?? 0, replicas);
    }
    for (const [name, replicas] of Object.entries(pools)) {
      for (let ordinal = 0; ordinal < replicas; ordinal++) {
        const vmName = await machineName(
          workerIdentity(this.environment, name, ordinal),
        );
        this.workerMachines.set(vmName, await this.#machine());
      }
    }
  }

  /** The cluster's state directory, over the rig. */
  async #initialize(
    entry: (entry: Record<string, unknown>) => Record<string, unknown>,
    layoutOwner?: string,
    workers?: Parameters<typeof Fixture.open>[4],
    /** Make the worker double's definition too. */
    defineWorkers = true,
  ) {
    const { bench, environment } = this;
    const owner = bench.sshd.user;
    const workflow = await Deno.readFile(
      here("../serve/workflows/serve-smoke.yaml"),
    );
    const behavior = await Deno.readFile(here("../serve/measure.ts"));
    const placedWorkflow = await Deno.readFile(
      here("../serve/workflows/serve-smoke-placed.yaml"),
    );
    if (workers) {
      if (defineWorkers) {
        await Deno.mkdir(this.workersDir, { mode: 0o700 });
        await bench.repo.define("@test/worker-double", this.workers, {
          stateDir: this.workersDir,
        });
      }
      await this.editSmoke((control) => {
        control.placed = {
          journal: this.root + "/controller.json",
          machines: this.machineIds,
        };
      });
    }
    const { name: poolClass, ...poolSize } = this.rig.poolClass;
    const settings = async (pooled: boolean, size = poolSize) => ({
      desired: {
        name: environment.environment,
        provider: this.rig.key,
        swampProfile: "stable",
        clusters: [{
          name: environment.cluster,
          serve: {
            execution: pooled ? workers!.execution : "local",
            ...this.rig.serve,
          },
          workerPools: (pooled ? workers!.pools : []).map((p) => ({
            ...p,
            sizeClass: poolClass,
          })),
        }],
      },
      operator: {
        profiles: { stable: release.version },
        providers: { [this.rig.key]: entry(this.rig.entry) },
        ...pooled ? { sizeClasses: { [poolClass]: size } } : {},
      },
      ...pooled
        ? {
          workers: { behavior: this.workers },
          placedWorkflowHash: await digest(placedWorkflow),
          // The member's address for workers: loopback, but not 127.0.0.1.
          listen: "127.0.0.2",
        }
        : {},
      hub: this.hub,
      hubName: "test-hub",
      member,
      layout: {
        root: this.memberRoot,
        owner: layoutOwner ?? owner,
        helper: this.helper,
      },
      sources: Object.fromEntries(
        files.map((name) => [name, { vault: VAULT, key: "serve-" + name }]),
      ) as Record<typeof files[number], { vault: string; key: string }>,
      serviceRevision: await digest(bytes("fixture")),
      workflowHash: await digest(workflow),
      behaviorHash: await digest(behavior),
    });
    const pooled = !!workers && !workers.later;
    await initializeSimulation(
      this.root,
      await settings(pooled),
      { workflow, behavior, ...pooled ? { placedWorkflow } : {} },
    );
    if (workers?.later) {
      this.addPools = async (size) =>
        await reconfigure(this.root, await settings(true, size), {
          workflow,
          behavior,
          placedWorkflow,
        });
    }
  }

  /**
   * For a fixture opened with `workers.later`: give the cluster its pools,
   * remote-only and the worker settings, as an operator's `reconfigure`.
   * `size` replaces the size of the rig's pool class.
   */
  addPools: (size?: Omit<ProviderRig["poolClass"], "name">) => Promise<void> =
    () => {
      throw new Error("the fixture has no later pools");
    };

  /**
   * Stage other pools, and another execution, as `revise` does. Each pool
   * is in the rig's size class unless it says otherwise.
   */
  async respec(
    pools: Record<string, unknown>[],
    execution?: "local" | "remote-only",
  ) {
    const desired = await read(this.root + "/desired.json") as {
      clusters: {
        serve: Record<string, unknown>;
        workerPools: Record<string, unknown>[];
      }[];
    };
    const [cluster] = desired.clusters;
    cluster.workerPools = pools.map((p) => ({
      labels: {},
      ..."cpus" in p ? {} : { sizeClass: this.rig.poolClass.name },
      ...p,
    }));
    if (execution) cluster.serve.execution = execution;
    await revise(this.root, desired);
  }
  /** The machine name of one worker. */
  worker(name: string) {
    const [, pool, ordinal] = /^(.*)-(\d+)$/.exec(name)!;
    return machineName(
      workerIdentity(this.environment, pool, Number(ordinal)),
    );
  }
  /** What the worker double did, in order: `<worker>@<address> <method>`. */
  async workerCalls(): Promise<string[]> {
    const log = await Deno.readTextFile(this.workersDir + "/calls.log").catch(
      () => "",
    );
    return log.split("\n").filter(Boolean);
  }

  /** The double's key of each worker this cluster has reached, by name. */
  async workerKeys(): Promise<Record<string, string>> {
    const { workers } = await load(this.root);
    return Object.fromEntries(
      Object.entries(workers ?? {}).filter(([, w]) => w.target).map((
        [name, w],
      ) => [name, name + "@" + w.target!.address]),
    );
  }
  /** A worker double's state, by worker name. */
  async workerState(name: string) {
    // A destroy takes the worker out of the journal: the one there was.
    const left = [...Deno.readDirSync(this.workersDir)].map((e) => e.name)
      .filter((e) => e.startsWith(name + "@")).map((e) => e.slice(0, -5));
    const key = (await this.workerKeys())[name] ??
      (left.length === 1 ? left[0] : undefined);
    assert(key, name + " was not reached");
    return JSON.parse(
      await Deno.readTextFile(this.workersDir + "/" + key + ".json"),
    ) as {
      installed: boolean;
      token: boolean;
      serverToken: boolean;
      started: boolean;
      starts: number;
      machineId: string;
      removed?: number;
      revoked?: number;
      labels: Record<string, string> | null;
    };
  }
  /** The tokens the worker double delivered, by worker name. */
  async workerTokens(): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    for (const [name, key] of Object.entries(await this.workerKeys())) {
      for (const t of ["token", "server-token"]) {
        const value = await Deno.readTextFile(
          this.workersDir + "/secrets/" + key + "/" + t,
        ).catch(() => "");
        if (value) found[name + " " + t] = value;
      }
    }
    return found;
  }

  count(op: string) {
    return this.calls.filter((x) => x === op).length;
  }
  async memberState(): Promise<MemberState> {
    return JSON.parse(await Deno.readTextFile(this.memberDir + "/state.json"));
  }
  /** The operations the member was asked for, in order. */
  async memberOps(): Promise<string[]> {
    const log = await Deno.readTextFile(this.memberDir + "/ops.log").catch(
      () => "",
    );
    return log.split("\n").filter(Boolean);
  }
  /** Have the member hang at its next `op`. Resolves once it does. */
  async stallAt(op: string) {
    await Deno.writeTextFile(this.memberDir + "/stall", op);
    return async () => {
      for (let i = 0; i < 3000; i++) {
        try {
          await Deno.stat(this.memberDir + "/stalled");
          await Deno.remove(this.memberDir + "/stalled");
          return;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      throw new Error("the member never reached " + op);
    };
  }
  async smoke(): Promise<SmokeControl> {
    return JSON.parse(await Deno.readTextFile(this.memberDir + "/smoke.json"));
  }
  /** Change what the member's CLI and measurement answer. */
  async editSmoke(change: (control: SmokeControl) => void) {
    const control = await this.smoke();
    change(control);
    await Deno.writeTextFile(
      this.memberDir + "/smoke.json",
      JSON.stringify(control),
    );
  }
  /** Change the member behind serve's back. */
  async editMember(change: (state: MemberState) => void) {
    const state = await this.memberState();
    change(state);
    await Deno.writeTextFile(
      this.memberDir + "/state.json",
      JSON.stringify(state),
    );
  }
  /** Change one worker of the double behind the cluster's back. */
  async editWorker(name: string, change: (w: Record<string, unknown>) => void) {
    const file = this.workersDir + "/" + (await this.workerKeys())[name] +
      ".json";
    const state = JSON.parse(await Deno.readTextFile(file));
    change(state);
    await Deno.writeTextFile(file, JSON.stringify(state));
  }
  /** A drift report, step by step, as `cluster-inspect` makes it. */
  async drift(expiresWithinDays?: number): Promise<Drift> {
    const run = crypto.randomUUID();
    const look = async (slot: number) => {
      this.#spent = 0;
      const step = await driftLook(this.root, { run, slot }, this.context);
      this.budget = Math.max(this.budget, this.#spent);
      this.looks[slot] = this.#spent;
      return step;
    };
    const { parts } = await look(0);
    for (let slot = 1; slot < parts; slot++) await look(slot);
    return await driftReport(this.root, { run, expiresWithinDays });
  }
  /** One method execution of the cluster, its `runModel` calls counted. */
  async counted<T>(method: () => Promise<T>): Promise<T> {
    this.#spent = 0;
    try {
      return await method();
    } finally {
      this.budget = Math.max(this.budget, this.#spent);
    }
  }
  /** One controller method, as one swamp method execution would run it. */
  async step(op: Parameters<typeof transition>[1], args: {
    run: string;
    generation?: string;
    fingerprint?: string;
    slot?: number;
  }) {
    this.#spent = 0;
    const result = await transition(this.root, op, args, this.context);
    this.budget = Math.max(this.budget, this.#spent);
    return result;
  }

  async #federation(req: Request) {
    assert(
      req.method === "POST" && new URL(req.url).pathname === "/federation",
    );
    const { op, name, duration } = await req.json();
    assert.equal(name, member);
    this.calls.push(op);
    const submitted = Object.keys((await this.smoke()).runs).length > 0;
    if (
      this.downAfterLogin !== null &&
      (await this.bench.sshd.accepted()).length > this.downAfterLogin
    ) {
      this.downAfterLogin = null;
      this.down = true;
    }
    if (this.down || (this.downAfterSubmit && submitted)) {
      return new Response(null, { status: 503 });
    }
    const s = await this.memberState();
    // A Hub says the same expiry for a token every time it is asked.
    if (op === "federation.token.create") {
      this.#expires = iso(Date.now() + 600000);
    }
    const expiresAt = this.#expires;
    // One reading of the clock: the member is never seen after "now".
    const now = iso();
    let data;
    switch (op) {
      case "federation.member.get":
        data = {
          now,
          member: s.accepted && !this.memberRemoved
            ? {
              name: member,
              memberId: this.memberId,
              status: this.hubStatus,
              role: this.hubRole,
              fingerprint: {
                swampVersion: release.version,
                tls: true,
                // As the member's serve runs now: its unit says.
                remoteOnly: (await Deno.readTextFile(
                  this.memberRoot + "/unit",
                ).catch(() => "")).includes(" --remote-only"),
                workers: { total: 0 },
                authMode: "token",
              },
              live: {
                // The member's running instance: a restart makes another.
                instances: [{
                  instanceId: s.instance,
                  lastSeenAt: now,
                  runtime: { startedAt: s.started, ready: true },
                }],
              },
            }
            : null,
        };
        break;
      case "federation.token.list":
        data = {
          tokens: s.issued && !s.accepted && !this.joinRevoked
            ? [{ memberName: member, expiresAt }]
            : [],
        };
        break;
      case "federation.token.create": {
        assert(!s.issued && duration === "10m");
        s.issued = true;
        s.joinDigest = await digest(bytes(this.bench.secrets.join));
        await Deno.writeTextFile(
          this.memberDir + "/state.json",
          JSON.stringify(s),
        );
        data = {
          token: { memberName: member, expiresAt },
          joinToken: this.bench.secrets.join,
        };
        break;
      }
      case "federation.member.remove":
        this.memberRemoved = true;
        data = {};
        break;
      case "federation.token.revoke":
        this.joinRevoked = true;
        data = {};
        break;
      default:
        throw new Error("unexpected Hub operation");
    }
    return Response.json({ hub: "test-hub", data });
  }

  async close() {
    await this.bench.ssh(true);
    await this.rig?.close();
    await this.#server?.shutdown();
    for (
      const m of [
        ...this.workerMachines.values(),
        ...this.serveMachine ? [this.serveMachine] : [],
      ]
    ) {
      await m.stop();
      this.bench.machines.splice(this.bench.machines.indexOf(m), 1);
    }
  }
}

/** One apply, phase by phase, as the workflow runs it. */
export async function apply(
  f: Fixture,
  fingerprint?: string,
): Promise<Observation> {
  const run = crypto.randomUUID();
  const validation = await f.step("validate", { run });
  if (validation.status !== "progress") return validation;
  const claim = await f.step("claim", { run });
  if (!claim.generation) return claim;
  const args = { run, generation: claim.generation, fingerprint };
  // As the workflow runs them: a worker step per slot and a place step per
  // slot (a slot past the last does nothing), each its own method.
  const phases = [
    "propose",
    "ensure",
    "bootstrap",
    ...Array.from({ length: 8 }, (_, slot) => ["worker", slot] as const),
    "workers",
    ...Array.from({ length: 8 }, (_, slot) => ["place", slot] as const),
    "smoke",
  ] as const;
  for (const phase of phases) {
    const [op, slot] = typeof phase === "string" ? [phase] : phase;
    const result = await f.step(op, { ...args, slot });
    if (result.status !== "progress") break;
  }
  return await f.step("finalize", args);
}

/**
 * One scale, step by step, as `cluster-scale` runs it. `stop` ends it after
 * that many `change` steps, with its claim held, as a killed run leaves it.
 */
export async function scale(
  f: Fixture,
  fingerprint: string,
  stop?: number,
): Promise<Observation> {
  const run = crypto.randomUUID();
  const validation = await f.step("validate", { run });
  if (validation.status !== "progress") return validation;
  const claim = await f.step("claim", { run });
  if (!claim.generation) return claim;
  const args = { run, generation: claim.generation, fingerprint };
  const phases = [
    "scale",
    "ensure",
    "bootstrap",
    ...Array.from({ length: 24 }, (_, slot) => ["change", slot] as const),
    "workers",
    ...Array.from({ length: 8 }, (_, slot) => ["place", slot] as const),
    "smoke",
  ] as const;
  for (const phase of phases) {
    const [op, slot] = typeof phase === "string" ? [phase] : phase;
    if (op === "change" && slot === stop) return (await load(f.root)).attempt!;
    const result = await f.step(op, { ...args, slot });
    if (result.status !== "progress") break;
  }
  return await f.step("finalize", args);
}

/**
 * One repair, step by step, as `cluster-repair` runs it. `stop` ends it
 * before that step, with its claim held, as a killed run leaves it.
 */
export async function repair(
  f: Fixture,
  fingerprint: string,
  stop?: string,
): Promise<Observation> {
  const run = crypto.randomUUID();
  const validation = await f.step("validate", { run });
  if (validation.status !== "progress") return validation;
  const claim = await f.step("claim", { run });
  if (!claim.generation) return claim;
  const args = { run, generation: claim.generation, fingerprint };
  const slots = <T extends string>(op: T, length: number) =>
    Array.from({ length }, (_, slot) => [op, slot] as const);
  const phases = [
    ...slots("review", 9),
    "repair",
    "ensure",
    ...slots("mend", 3),
    "bootstrap",
    ...slots("change", 24),
    "workers",
    ...slots("place", 8),
    "smoke",
  ] as const;
  for (const phase of phases) {
    const [op, slot] = typeof phase === "string" ? [phase] : phase;
    if (stop === op + (slot ?? "")) return (await load(f.root)).attempt!;
    const result = await f.step(op, { ...args, slot });
    if (result.status !== "progress") break;
  }
  return await f.step("finalize", args);
}
