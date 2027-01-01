/**
 * The offline check through swamp itself. Inside the contract's sandbox, with
 * a real swamp repo and the fake Nox on the sandbox's loopback, the provider
 * behavior takes one machine through its life from the CLI:
 *
 * 1. the private key is in the vault before Nox has the public half;
 * 2. the running machine's host record validates as an `@swamp/ssh` fleet
 *    host, and its key is the only one left in the vault;
 * 3. delete removes the machine, the library key, the host record and the
 *    vault key;
 * 4. no private key, and not the API token, is in any data, log, report or
 *    output.
 *
 * Run it with `deno run --cached-only --allow-read --allow-write --allow-env
 * --allow-run check_swamp.ts`, or as a test (`nox_test.ts`).
 */
import assert from "node:assert/strict";
import {
  fleetHosts,
  type Machine,
  machine,
  machineName,
  type Operation,
} from "../contract/contract.ts";
import { insideSandbox, Repo, sandbox } from "../contract/ssh_harness.ts";
import { Fake, TOKEN } from "./nox_fixture.ts";

const here = (file: string) => new URL(file, import.meta.url);
const VAULT = "default";
const identity = {
  environment: "lab",
  cluster: "alpha",
  role: "serve",
  pool: "serve",
  ordinal: 0,
} as const;

async function check() {
  const base = Deno.env.get("TMPDIR")!;
  const name = await machineName(identity);
  const state = base + "/provider-state";
  await Deno.mkdir(state, { mode: 0o700 });
  const fake = new Fake(state + "/" + name, name);
  try {
    const baseUrl = await fake.open();
    const repo = await Repo.init(base);
    await repo.installSsh();
    await repo.addFiles(
      "provider/contract",
      ["contract.ts", "ssh_session.ts"].map((n) => here("../contract/" + n)),
    );
    await repo.addFiles(
      "provider/nox",
      [
        "nox.ts",
        "address.ts",
        "reconcile.ts",
        "rotate.ts",
        "network.ts",
        "state.ts",
        "keys.ts",
        "client.ts",
        "jump.ts",
      ].map(here),
    );
    const globals = {
      stateDir: state,
      fleet: "nox-ssh",
      keyVault: VAULT,
      target: {
        baseUrl,
        project: "aster-test",
        network: "demo-lab",
        image: "debian-13",
        credentialRef: "vault:" + VAULT + "/nox-token",
        limits: { cpus: 4, memoryMb: 8192, diskGb: 64 },
      },
      policy: { worker: "node-1", deadlineMs: 5000 },
    };
    // The API token: only in the vault, and in the requests' header.
    await repo.putSecret(VAULT, "nox-token", TOKEN);
    await repo.swamp([
      "behavior",
      "create",
      "@ehazlett/aster/provider/nox",
      "nox",
      ...Object.entries(globals).flatMap(([key, value]) => [
        "--global-arg",
        typeof value === "string"
          ? key + "=" + value
          : key + ":json=" + JSON.stringify(value),
      ]),
    ]);
    await repo.swamp([
      "behavior",
      "create",
      "@swamp/ssh",
      "nox-ssh",
      "--global-arg",
      "name=nox-ssh",
      "--global-arg",
      "identityContentMode=agent",
      "--global-arg",
      'transport:json={"kind":"ssh"}',
      "--global-arg",
      "hosts=" + fleetHosts("nox"),
    ]);
    const provider = async <T>(
      method: string,
      input: Record<string, unknown> = {},
    ) => {
      const result = await repo.swamp([
        "behavior",
        "run",
        "nox",
        method,
        ...Object.entries(input).flatMap((
          [key, value],
        ) => ["--input", key + ":json=" + JSON.stringify(value)]),
      ]);
      return result.dataArtifacts[0].attributes as T;
    };
    const finish = async (pending: Machine, kind: string) => {
      assert.equal(pending.operation?.kind, kind);
      for (let polls = 0;; polls++) {
        assert(polls < 10, kind + " ends");
        const result = await provider<Operation>("inspectOperation", {
          operation: pending.operation,
        });
        if (result.status === "pending") continue;
        assert.equal(result.status, "succeeded", result.diagnostic);
        return machine.parse(
          await provider<Machine>("inspectMachine", { machine: identity }),
        );
      }
    };
    const vaultKeys = async () => {
      const listed = await repo.swamp(["vault", "list-keys", VAULT]);
      return (listed.secretKeys as string[]).filter((k) => k !== "nox-token")
        .toSorted();
    };

    const offer = await provider<{ images: string[] }>("capabilities");
    assert.deepEqual(offer.images, ["debian-13"]);
    const before = await provider<Machine>("inspectMachine", {
      machine: identity,
    });
    assert.equal(before.state, "absent");
    await repo.swamp(["behavior", "validate", "nox-ssh"], { fail: true });

    // 1. The create is submitted with a key the vault already holds.
    fake.statuses = ["running"];
    const pending = await provider<Machine>("ensureMachine", {
      machine: identity,
      size: { cpus: 2, memoryMb: 4096, diskGb: 40 },
      image: "debian-13",
    });
    assert.equal(fake.library.length, 1);
    assert.deepEqual(await vaultKeys(), ["ssh-nox-" + name]);
    const made = await finish(pending, "ensure");
    assert(made.ssh && made.state === "running");

    // 2. The key moved to the host record, which is a valid fleet host.
    assert.deepEqual(await vaultKeys(), [made.ssh.key.key]);
    assert.equal(made.ssh.key.vault, VAULT);
    assert.equal(made.ssh.fleet, "nox-ssh");
    const validation = await repo.swamp(["behavior", "validate", "nox-ssh"]);
    assert(validation.passed, "the fleet over the host records validates");
    const again = await provider<Machine>("ensureMachine", {
      machine: identity,
      size: { cpus: 2, memoryMb: 4096, diskGb: 40 },
      image: "debian-13",
    });
    assert.deepEqual(again, made);
    const stopped = await finish(
      await provider<Machine>("stopMachine", { machine: identity }),
      "stop",
    );
    assert.equal(stopped.state, "stopped");
    const started = await finish(
      await provider<Machine>("startMachine", { machine: identity }),
      "start",
    );
    assert.deepEqual(started, made);

    // 3. Delete leaves nothing: no VM, no library key, no record, no vault key.
    const gone = await finish(
      await provider<Machine>("deleteMachine", { machine: identity }),
      "delete",
    );
    assert.equal(gone.state, "absent");
    assert.deepEqual(fake.library, []);
    assert.deepEqual(await vaultKeys(), []);
    await repo.swamp(["behavior", "validate", "nox-ssh"], { fail: true });
    assert.deepEqual([...Deno.readDirSync(state)], []);
    assert.equal(fake.posts.length, 1);
    assert(!fake.error && !fake.badAuth.length);

    // 4. No private key anywhere, nor in anything sent to Nox.
    const files = await repo.audit(base);
    assert(files > 50);
    for (const body of fake.sent) {
      assert(!/PRIVATE KEY|b3BlbnNzaC1rZXkt/.test(body), "key sent to Nox");
    }
    console.log(
      "ok: one machine through swamp, its key in the vault before Nox had " +
        "it and gone after delete; " + files + " files hold no key",
    );
  } finally {
    await fake.close();
  }
}

if (import.meta.main) {
  if (insideSandbox()) await check();
  else {
    const result = await sandbox(here(import.meta.url));
    console.log(result.stdout.trim());
    if (result.code !== 0) {
      console.error(result.stderr.trim());
      Deno.exit(1);
    }
  }
}
