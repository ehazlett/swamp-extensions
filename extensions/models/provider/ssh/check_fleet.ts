/**
 * The offline check against a real `@swamp/ssh` fleet. Inside the contract's
 * sandbox, with a real swamp repo, an sshd on the sandbox's loopback and a
 * fleet whose hosts all point at it:
 *
 * 1. the contract's conformance helper passes with the real fleet behind
 *    `runModel`;
 * 2. from the CLI: claim, repeat claim, conflict, a race for the last host,
 *    release and claim again;
 * 3. a selector that matches nothing and a host without a pinned key are
 *    refused in one line, and no connection is opened for them;
 * 4. the probe reports a host above, at and below its size class;
 * 5. start and stop are refused, and delete opens no SSH connection;
 * 6. no private key is in any data, log, report or output.
 *
 * Run it with `deno run --cached-only --allow-read --allow-write --allow-env
 * --allow-run check_fleet.ts`, or as a test (`ssh_test.ts`).
 */
import assert from "node:assert/strict";
import {
  type Machine,
  machine,
  type MachineIdentity,
  type MachineResources,
  type Operation,
  sshTarget,
} from "../contract/contract.ts";
import { checkProvider } from "../contract/conformance.ts";
import { insideSandbox, Repo, sandbox, Sshd } from "../contract/ssh_harness.ts";
import { type Claim, IMAGE, model } from "./ssh.ts";

const here = (file: string) => new URL(file, import.meta.url);
const VAULT = "default";
const FLEET = "hosts";
const KEY = { vault: VAULT, key: "fleet-key" };

function identity(ordinal: number): MachineIdentity {
  return {
    environment: "lab",
    cluster: "alpha",
    role: "worker",
    pool: "build",
    ordinal,
  };
}

interface Artifact {
  name: string;
  attributes: Record<string, unknown>;
  tags?: Record<string, string>;
}

async function check() {
  const base = Deno.env.get("TMPDIR")!;
  const sshd = await Sshd.start(base);
  try {
    const repo = await Repo.init(base);
    await repo.installSsh();
    await repo.addFiles("provider/contract", [
      here("../contract/contract.ts"),
      here("../contract/fixture_caller.ts"),
    ]);
    await repo.addFiles("provider/ssh", [here("ssh.ts")]);
    const connections = async () =>
      [...(await sshd.log()).matchAll(/^.*Connection from /gm)].length;

    // The operator's fleet: one key in a vault, every host key pinned but one.
    const login = await sshd.authorize();
    await repo.putSecret(KEY.vault, KEY.key, login.privateKey);
    const pinned = (name: string, tag: string) => ({
      name,
      address: sshd.address,
      tags: [tag],
      attrs: { hostKeyPath: sshd.dir + "/host_key.pub" },
      transport: { hostKeys: [sshd.hostKey] },
    });
    await repo.define("@swamp/ssh", FLEET, {
      name: FLEET,
      identityContentMode: "agent",
      transport: {
        kind: "ssh",
        user: sshd.user,
        port: sshd.port,
        identitiesOnly: true,
        identityContent: "${{ vault.get('" + KEY.vault + "', '" + KEY.key +
          "') }}",
        controlMaster: { enabled: false },
      },
      hosts: [
        pinned("box-a", "small"),
        pinned("box-b", "small"),
        pinned("box-at", "at"),
        pinned("box-low", "low"),
        pinned("box-high", "high"),
        {
          name: "box-loose",
          address: sshd.address,
          tags: ["loose"],
          transport: { hostKeyPolicy: "accept-new" },
        },
      ],
    });
    assert((await repo.swamp(["behavior", "validate", FLEET])).passed);

    const run = async (
      behavior: string,
      method: string,
      input: Record<string, unknown> = {},
    ) => {
      const result = await repo.swamp([
        "behavior",
        "run",
        behavior,
        method,
        ...Object.entries(input).flatMap((
          [key, value],
        ) => ["--input", key + ":json=" + JSON.stringify(value)]),
      ]);
      return result.dataArtifacts as Artifact[];
    };
    const define = (name: string, sizeClasses: unknown[]) =>
      repo.swamp([
        "behavior",
        "create",
        model.type,
        name,
        "--global-arg",
        "fleet=" + FLEET,
        "--global-arg",
        "key:json=" + JSON.stringify(KEY),
        "--global-arg",
        "sizeClasses:json=" + JSON.stringify(sizeClasses),
      ]);
    const tiny = { cpus: 1, memoryMb: 1, diskGb: 1 };

    // 1. Conformance, with the real fleet behind runModel. The provider's
    // own records stay in the helper's recorder.
    const fleetData = new Map<string, Artifact>();
    const bridged = {
      ...model,
      methods: Object.fromEntries(
        Object.entries(model.methods).map(([name, method]) => [name, {
          ...method,
          // deno-lint-ignore no-explicit-any
          execute: (args: any, context: any) =>
            // deno-lint-ignore no-explicit-any
            (method.execute as any)(args, {
              ...context,
              runModel: async (options: {
                definition: string;
                method: string;
                arguments?: Record<string, unknown>;
              }) => {
                try {
                  const wrote = await run(
                    options.definition,
                    options.method,
                    options.arguments,
                  );
                  for (const artifact of wrote) {
                    fleetData.set(artifact.name, artifact);
                  }
                  return { ok: true, resources: wrote };
                } catch {
                  return { ok: false, error: { message: "fleet run failed" } };
                }
              },
              readModelData: (behavior: string, spec?: string) =>
                behavior === FLEET
                  ? Promise.resolve(
                    [...fleetData.values()].filter((a) =>
                      !spec || a.tags?.specName === spec
                    ),
                  )
                  : context.readModelData(behavior, spec),
            }),
        }]),
      ),
    };
    const before = await connections();
    await checkProvider(bridged, {
      globalArgs: {
        fleet: FLEET,
        key: KEY,
        sizeClasses: [{ name: "small", ...tiny }],
      },
      request: { machine: identity(0), size: tiny, image: IMAGE },
    });
    assert(await connections() > before, "conformance reached the sshd");
    assert.equal((await sshd.accepted()).at(-1), login.fingerprint);

    // What the host really has, to set classes at, under and over it.
    await define("sizer", [{ name: "small", ...tiny }]);
    const [sized] = await run("sizer", "ensureMachine", {
      machine: identity(0),
      size: tiny,
      image: IMAGE,
    });
    const real = machine.parse(sized.attributes).resources!;
    assert(real.memoryMb > 2 && real.diskGb > 2, "the host is big enough");
    await run("sizer", "deleteMachine", { machine: identity(0) });

    const low = { ...real, memoryMb: real.memoryMb - 1 };
    const high = { ...real, cpus: real.cpus + 1 };
    await define("byo", [
      { name: "small", ...tiny },
      { name: "loose", ...tiny, diskGb: 2 },
      { name: "nobody", ...tiny, memoryMb: 2, hosts: "tag:nobody" },
      { name: "low", ...low },
      { name: "at", ...real },
      { name: "high", ...high },
    ]);
    const ensure = async (ordinal: number, size: MachineResources = tiny) => {
      const [made, claim] = await run("byo", "ensureMachine", {
        machine: identity(ordinal),
        size,
        image: IMAGE,
      });
      return {
        machine: machine.parse(made.attributes),
        claim: claim.attributes as unknown as Claim,
      };
    };
    const inspect = async (ordinal: number) =>
      machine.parse(
        (await run("byo", "inspectMachine", { machine: identity(ordinal) }))[0]
          .attributes,
      );
    /** A run that must be refused: one line, and no connection. */
    const refused = async (
      method: string,
      input: Record<string, unknown>,
      message: RegExp,
    ) => {
      const seen = await connections();
      const error = await repo.swamp([
        "behavior",
        "run",
        "byo",
        method,
        ...Object.entries(input).flatMap((
          [key, value],
        ) => ["--input", key + ":json=" + JSON.stringify(value)]),
      ]).then(() => null, (e: Error) => e.message);
      assert(error, method + " is refused");
      // What the CLI reports is the refusal's one line and nothing else.
      const reported = /^ {2}"error": (".*"),$/m.exec(error);
      assert(reported, "the run fails with one error line");
      assert.match(JSON.parse(reported[1]), message);
      assert.equal(await connections(), seen, "a refusal opens no connection");
    };

    const [offer] = await run("byo", "capabilities");
    assert.deepEqual(offer.attributes.features, []);
    assert.deepEqual(offer.attributes.networks, []);
    assert.deepEqual(offer.attributes.images, [IMAGE]);

    // 2. Claim, repeat, conflict.
    const first = await ensure(0);
    assert.equal(first.machine.state, "running");
    assert.equal(first.claim.host, "box-a");
    assert.deepEqual(
      first.machine.ssh,
      sshTarget.parse({
        address: sshd.address,
        port: sshd.port,
        user: sshd.user,
        hostKey: sshd.hostKey,
        hostKeyFingerprint: sshd.hostKeyFingerprint,
        key: KEY,
        fleet: FLEET,
        host: "box-a",
      }),
    );
    assert.deepEqual(first.machine.resources, real);
    assert.equal(first.claim.probe?.met, true);
    const again = await ensure(0);
    assert.deepEqual(again.machine, first.machine);
    assert.equal(again.claim.claimedAt, first.claim.claimedAt);
    assert.deepEqual(await inspect(0), first.machine);
    const second = await ensure(1);
    assert.equal(second.claim.host, "box-b");
    await refused(
      "ensureMachine",
      { machine: identity(2), size: tiny, image: IMAGE },
      /^refused \(no-free-host\): no free host for size class small: 2 matched "tag:small", 2 claimed, 0 without a pinned host key$/,
    );

    // The target is one a caller can use as it is.
    await repo.swamp(["behavior", "create", "@test/ssh-caller", "caller"]);
    const [said] = await run("caller", "exec", {
      target: first.machine.ssh,
      command: "echo reached",
    });
    assert.equal(said.attributes.stdout, "reached\n");

    // 5. Delete releases the claim and opens no connection.
    const quiet = await connections();
    const [gone] = await run("byo", "deleteMachine", { machine: identity(1) });
    assert.equal(gone.attributes.state, "absent");
    assert.equal((await inspect(1)).state, "absent");
    await run("byo", "deleteMachine", { machine: identity(1) });
    assert.equal(await connections(), quiet, "delete opened no connection");

    // Two ensures race for the one free host: one winner, one refusal.
    const race = await Promise.allSettled([2, 3].map((n) => ensure(n)));
    const won = race.filter((r) => r.status === "fulfilled");
    const lost = race.filter((r) => r.status === "rejected");
    assert.equal(won.length, 1, "one ensure wins the last host");
    assert.equal(won[0].value.claim.host, "box-b");
    assert.match(String(lost[0].reason), /refused \(no-free-host\): /);
    const claimed = await repo.swamp([
      "data",
      "query",
      'behavior("byo") && specName == "claim"',
    ]);
    assert.equal(
      JSON.stringify(claimed).match(/"claim-[a-z0-9-]+"/g)?.length,
      2,
    );

    // 3. Nothing matches, and a host whose key is not pinned.
    await refused(
      "ensureMachine",
      { machine: identity(4), size: { ...tiny, memoryMb: 2 }, image: IMAGE },
      /^refused \(no-free-host\): no free host for size class nobody: 0 matched "tag:nobody", 0 claimed, 0 without a pinned host key$/,
    );
    await refused(
      "ensureMachine",
      { machine: identity(4), size: { ...tiny, diskGb: 2 }, image: IMAGE },
      /^refused \(unpinned\): no free host for size class loose: 1 matched "tag:loose", 0 claimed, 1 without a pinned host key$/,
    );
    assert.equal((await inspect(4)).state, "absent");

    // 4. The same hardware, held to a class under, at and over it.
    const above = await ensure(10, low);
    assert.equal(above.claim.host, "box-low");
    assert.deepEqual(above.machine.resources, real);
    assert.equal(above.claim.probe?.met, true);
    const exact = await ensure(11, real);
    assert.equal(exact.claim.host, "box-at");
    assert.equal(exact.claim.probe?.met, true);
    const below = await ensure(12, high);
    assert.equal(below.claim.host, "box-high");
    assert.equal(below.machine.state, "running");
    assert.deepEqual(below.machine.resources, real);
    assert.equal(below.claim.probe?.met, false);
    assert.deepEqual(below.claim.probe?.short, ["cpus"]);

    // 5. No power control, and an operation is answered from the end state.
    for (const method of ["startMachine", "stopMachine"]) {
      await refused(
        method,
        { machine: identity(0) },
        /^refused \(unsupported\): this provider cannot (start|stop) a host/,
      );
    }
    assert.deepEqual(await inspect(0), first.machine);
    const [polled] = await run("byo", "inspectOperation", {
      operation: { id: "op-1", kind: "ensure", machine: identity(0) },
    });
    assert.equal((polled.attributes as Operation).status, "succeeded");

    // Release and claim again: the host goes to the next machine.
    const calm = await connections();
    await run("byo", "deleteMachine", { machine: identity(0) });
    assert.equal(await connections(), calm, "delete opened no connection");
    const next = await ensure(5);
    assert.equal(next.claim.host, "box-a");
    assert.equal((await inspect(0)).state, "absent");
    assert.equal(((await inspect(5)) as Machine).ssh?.host, "box-a");

    // 6. No private key anywhere but the sshd's own throwaway key files,
    // and the probe's recorded output is three numbers.
    const files = await repo.audit(base, [sshd.dir]);
    assert(files > 50);
    const probes = await repo.swamp([
      "data",
      "query",
      'behavior("' + FLEET + '") && name == "run-exec-box-a"',
      "--select",
      "content",
    ]);
    assert.match(
      JSON.stringify(probes),
      /cpus=\d+\\+nmemoryKb=\d+\\+ndiskKb=\d+\\+n"/,
    );
    console.log(
      "ok: conformance over a real fleet; claim, conflict, race, release " +
        "and re-claim; refusals and deletes opened no connection; " + files +
        " files hold no key",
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
