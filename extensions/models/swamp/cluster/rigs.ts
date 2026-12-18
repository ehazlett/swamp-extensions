/**
 * Test rig: the two providers a cluster is tested over, each a real behavior
 * of the scratch swamp repo. The scenarios see only {@link ProviderRig}.
 *
 * - `nox`: `@ehazlett/provider/nox` on the fake Nox API. The fake's VM answers
 *   SSH at the harness sshd.
 * - `ssh`: `@ehazlett/provider/ssh` over an operator's `@swamp/ssh` fleet
 *   whose one host is the harness sshd.
 */
import assert from "node:assert/strict";
import { fleetHosts } from "../../provider/contract/contract.ts";
import { Fake } from "../../provider/nox/nox_fixture.ts";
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
  readonly operation?: {
    readonly id: string;
    /** How the create run ends. */
    end(status: string): void;
    /** The create is accepted and its reply is lost. */
    loseReply(): void;
    /** The machine the lost create made is seen, or not. */
    show(visible: boolean): void;
  };
  close(): Promise<void>;
}
export type RigKind = "nox" | "ssh";
interface Case {
  n: number;
  dir: string;
  vmName: string;
}

async function nox(bench: Bench, c: Case): Promise<ProviderRig> {
  const { sshd, repo } = bench;
  const behavior = "nox-" + c.n;
  const fleet = behavior + "-ssh";
  const stateDir = c.dir + "/provider";
  await Deno.mkdir(stateDir, { mode: 0o700 });
  const fake = new Fake(stateDir + "/" + c.vmName, c.vmName);
  // The VM is the harness sshd: its address, user, host key and port.
  fake.vm.overlay.ip = sshd.address;
  fake.vm.keys.loginUser = sshd.user;
  fake.vm.simHostKey = sshd.hostKey;
  fake.vm.simSshPort = sshd.port;
  // A VM gets the key the provider registered for it.
  fake.keyHook = (publicKey) => bench.authorize(publicKey);
  const baseUrl = await fake.open();
  const target = {
    baseUrl,
    project: "aster-test",
    network: "demo-lab",
    image: "debian-13",
    credentialRef: "vault:aster-test/nox",
    limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
  };
  await repo.define("@ehazlett/provider/nox", behavior, {
    stateDir,
    fleet,
    keyVault: VAULT,
    target,
    policy: {
      simulation: true,
      globalExclusion: true,
      freshInventory: true,
      immutableIdentity: true,
      worker: "node-1",
      deadlineMs: 5000,
    },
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
    cost: 1,
    made: () => Promise.resolve(fake.posts.length),
    occupy(taken) {
      // A VM of the machine's name that this provider did not make.
      fake.visible = taken;
      return Promise.resolve();
    },
    occupied: /VM name collision/,
    replace() {
      fake.vm.simMachineId = crypto.randomUUID();
      return Promise.resolve();
    },
    operation: {
      id: fake.runId,
      end(status) {
        fake.runStatus = status;
      },
      loseReply() {
        fake.createResponse = "drop";
      },
      show(visible) {
        fake.visible = visible;
      },
    },
    async close() {
      assert(!fake.error && !fake.receivedAuth, "the fake Nox was misused");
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
  const key = { vault: VAULT, key: "fleet-key" };
  const definition = (hostKey: string) => ({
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
    hosts: [{
      name: "box",
      address: sshd.address,
      tags: ["small"],
      attrs: { hostKeyPath: sshd.dir + "/host_key.pub" },
      transport: { hostKeys: [hostKey] },
    }],
  });
  await repo.define("@swamp/ssh", fleet, definition(sshd.hostKey));
  const file = repo.dir + "/models/@swamp/ssh/" + fleet + ".yaml";
  await repo.define("@ehazlett/provider/ssh", behavior, {
    fleet,
    key,
    sizeClasses: [{ name: "small", ...serve }],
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
  return {
    kind: "ssh",
    key: "byo-01",
    entry: { behavior, hosts: "tag:small", sizeClass: "small", limits: serve },
    behavior,
    serve,
    // The provider's own call, two resolves, the probe and the host key read.
    cost: 5,
    async made() {
      const claim = await bench.record(behavior, "claim", "claim-" + c.vmName);
      return claim ? 1 : 0;
    },
    async occupy(taken) {
      // Another logical machine holds the fleet's only host.
      if (taken) {
        await run("ensureMachine", {
          machine: stranger,
          size: serve,
          image: "existing",
        });
      } else await run("deleteMachine", { machine: stranger });
    },
    occupied: /no-free-host/,
    async replace() {
      // The host at the address no longer presents the key the fleet pins.
      const stored = JSON.parse(await Deno.readTextFile(file));
      stored.globalArguments = definition(bench.otherHostKey);
      await Deno.writeTextFile(file, JSON.stringify(stored));
      await bench.recycle?.();
    },
    close: () => Promise.resolve(),
  };
}

export const rigs: Record<
  RigKind,
  (bench: Bench, c: Case) => Promise<ProviderRig>
> = { nox, ssh };

/** Why a scenario that needs a create operation has no bring-your-own form. */
export const noOperation =
  "the provider claims a host that already exists: it starts no create " +
  "operation, so there is no run to fail and no reply to lose";
