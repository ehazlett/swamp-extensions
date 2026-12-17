/**
 * The offline SSH check. Inside the sandbox, with a real swamp repo:
 *
 * 1. a `@swamp/ssh` fleet reaches the sshd with a key from a vault and a
 *    pinned host key, called through `context.runModel` from a behavior;
 * 2. a provider makes two machines at run time, each with its own key, and
 *    the same behavior reaches them through the provider's fleet;
 * 3. no private key is in any data, log, report or output.
 *
 * Run it with `./check_ssh.sh`, or as a test (`ssh_harness_test.ts`).
 */
import assert from "node:assert/strict";
import {
  fingerprint,
  fleetHosts,
  type Machine,
  machine,
  type Operation,
  sshTarget,
} from "./contract.ts";
import {
  generateKey,
  insideSandbox,
  Repo,
  sandbox,
  Sshd,
} from "./ssh_harness.ts";

const here = (file: string) => new URL(file, import.meta.url);
const VAULT = "default";

async function check() {
  const base = Deno.env.get("TMPDIR")!;
  const sshd = await Sshd.start(base);
  try {
    const repo = await Repo.init(base);
    await repo.installSsh();
    await repo.addFiles("contract", [
      here("contract.ts"),
      here("fixture_provider.ts"),
      here("fixture_caller.ts"),
    ]);
    await repo.swamp(["behavior", "create", "@test/ssh-caller", "caller"]);
    const exec = async (target: unknown, fail = false) => {
      const marker = crypto.randomUUID();
      const result = await repo.swamp([
        "behavior",
        "run",
        "caller",
        "exec",
        "--input",
        "target:json=" + JSON.stringify(target),
        "--input",
        "command=echo " + marker,
      ], { fail });
      if (fail) return;
      const { exitCode, stdout } = result.dataArtifacts[0].attributes;
      assert.equal(exitCode, "0");
      assert.equal(stdout, marker + "\n");
    };
    const lastAccepted = async () => (await sshd.accepted()).at(-1);

    // 1. A fleet as authored: the key from a vault, the host key pinned.
    const fixed = await sshd.authorize();
    await repo.putSecret(VAULT, "fixed-key", fixed.privateKey);
    const transport = {
      kind: "ssh",
      user: sshd.user,
      port: sshd.port,
      identitiesOnly: true,
      identityContent: "${{ vault.get('" + VAULT + "', 'fixed-key') }}",
      hostKeys: [sshd.hostKey],
      controlMaster: { enabled: false },
    };
    const fleet = (name: string, change: Record<string, unknown> = {}) =>
      repo.define("@swamp/ssh", name, {
        name,
        identityContentMode: "agent",
        transport: { ...transport, ...change },
        hosts: [{ name: "box", address: sshd.address }],
      });
    const fixedTarget = sshTarget.parse({
      address: sshd.address,
      port: sshd.port,
      user: sshd.user,
      hostKey: sshd.hostKey,
      hostKeyFingerprint: sshd.hostKeyFingerprint,
      key: { vault: VAULT, key: "fixed-key" },
      fleet: "fixed",
      host: "box",
    });
    await fleet("fixed");
    await exec(fixedTarget);
    assert.equal(await lastAccepted(), fixed.fingerprint);

    // A host that presents another key is refused before any login.
    const logins = (await sshd.accepted()).length;
    const other = await generateKey(base, "other_host_key");
    await fleet("wrong-host", { hostKeys: [other.pair.publicKey] });
    await exec({ ...fixedTarget, fleet: "wrong-host" }, true);
    // A key the machine does not know is refused by the machine.
    const stranger = await generateKey(base, "stranger_key");
    await repo.putSecret(VAULT, "stranger-key", stranger.pair.privateKey);
    await fleet("wrong-key", {
      identityContent: "${{ vault.get('" + VAULT + "', 'stranger-key') }}",
    });
    await exec({ ...fixedTarget, fleet: "wrong-key" }, true);
    assert.equal((await sshd.accepted()).length, logins);
    await Deno.remove(other.path);
    await Deno.remove(stranger.path);

    // 2. Machines made at run time, each with its own key in the vault.
    const state = base + "/provider-state";
    await Deno.mkdir(state);
    await repo.swamp([
      "behavior",
      "create",
      "@test/provider",
      "provider",
      "--global-arg",
      "stateDir=" + state,
      "--global-arg",
      "fleet=provider-ssh",
      "--global-arg",
      "address=" + sshd.address,
      "--global-arg",
      "port:json=" + sshd.port,
      "--global-arg",
      "user=" + sshd.user,
      "--global-arg",
      "hostKey=" + sshd.hostKey,
      "--global-arg",
      "authorizedKeys=" + sshd.authorizedKeysFile,
    ]);
    await repo.swamp([
      "behavior",
      "create",
      "@swamp/ssh",
      "provider-ssh",
      "--global-arg",
      "name=provider-ssh",
      "--global-arg",
      "identityContentMode=agent",
      "--global-arg",
      'transport:json={"kind":"ssh","controlMaster":{"enabled":false}}',
      "--global-arg",
      "hosts=" + fleetHosts("provider"),
    ]);
    // @swamp/ssh wants at least one host, so a fleet with no machine yet
    // does not validate. It does once the provider has made one.
    await repo.swamp(["behavior", "validate", "provider-ssh"], { fail: true });
    const provider = async <T>(
      method: string,
      input: Record<string, unknown>,
    ) => {
      const result = await repo.swamp([
        "behavior",
        "run",
        "provider",
        method,
        ...Object.entries(input).flatMap((
          [key, value],
        ) => ["--input", key + ":json=" + JSON.stringify(value)]),
      ]);
      return result.dataArtifacts[0].attributes as T;
    };
    const make = async (role: "serve" | "worker") => {
      const identity = {
        environment: "lab",
        cluster: "alpha",
        role,
        pool: role === "serve" ? "serve" : "build",
        ordinal: 0,
      };
      const pending = await provider<Machine>("ensureMachine", {
        machine: identity,
        size: { cpus: 1, memoryMb: 512, diskGb: 4 },
        image: "loopback",
      });
      assert(pending.operation, "ensure starts an operation");
      const done = await provider<Operation>("inspectOperation", {
        operation: pending.operation,
      });
      assert.equal(done.status, "succeeded");
      const made = machine.parse(
        await provider<Machine>("inspectMachine", { machine: identity }),
      );
      assert(made.ssh && made.state === "running");
      return { identity, ssh: made.ssh };
    };
    const serve = await make("serve");
    const worker = await make("worker");
    const validation = await repo.swamp([
      "behavior",
      "validate",
      "provider-ssh",
    ]);
    assert(validation.passed, "the provider's fleet definition validates");
    const [, serveKey, workerKey] = await sshd.authorizedKeys();
    assert(serveKey && workerKey && serveKey !== workerKey);
    assert.notDeepEqual(serve.ssh.key, worker.ssh.key);
    for (
      const [made, key] of [[serve, serveKey], [worker, workerKey]] as const
    ) {
      assert.equal(made.ssh.hostKeyFingerprint, sshd.hostKeyFingerprint);
      await exec(made.ssh);
      assert.equal(await lastAccepted(), await fingerprint(key));
    }

    // A workflow hands the target over from the provider's data.
    await Deno.writeTextFile(
      repo.dir + "/workflows/workflow-reach.yaml",
      JSON.stringify({
        id: crypto.randomUUID(),
        name: "reach",
        inputs: {
          type: "object",
          required: ["machine"],
          properties: { machine: { type: "string" } },
        },
        jobs: [{
          name: "main",
          steps: [{
            name: "exec",
            task: {
              type: "behavior",
              behavior: "caller",
              methodName: "exec",
              inputs: {
                target:
                  '${{ data.latest("provider", inputs.machine).attributes.ssh }}',
                command: "echo from-a-workflow",
              },
            },
          }],
        }],
      }),
    );
    assert((await repo.swamp(["workflow", "validate", "reach"])).passed);
    const run = await repo.swamp([
      "workflow",
      "run",
      "reach",
      "--input",
      "machine=" + worker.ssh.host,
    ]);
    assert.equal(run.status, "succeeded");
    assert.equal(await lastAccepted(), await fingerprint(workerKey));

    // A deleted machine leaves the fleet and its key no longer logs in.
    const gone = await provider<Machine>("deleteMachine", {
      machine: serve.identity,
    });
    assert.equal(gone.state, "absent");
    assert.deepEqual(await sshd.authorizedKeys(), [fixed.publicKey, workerKey]);
    await exec(serve.ssh, true);
    await exec(worker.ssh);

    // 3. No private key anywhere but the sshd's own throwaway key files.
    const files = await repo.audit(base, [sshd.dir]);
    assert(files > 50);
    // The audit does find a key when there is one.
    const leak = repo.dir + "/.swamp/leak";
    await Deno.writeTextFile(leak, JSON.stringify({ key: fixed.privateKey }));
    await assert.rejects(() => repo.audit(base, [sshd.dir]), /key material/);
    await Deno.remove(leak);
    assert.match(await sshd.log(), /Accepted publickey/);
    console.log(
      "ok: vault key and pinned host key through runModel; two run-time " +
        "machines with their own keys; " + files + " files hold no key",
    );
  } finally {
    await sshd.stop();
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
