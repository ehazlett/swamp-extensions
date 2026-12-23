import assert from "node:assert/strict";
import {
  assertNoKeyMaterial,
  callShared,
  fingerprint,
  fleetHosts,
  LOCK_TRIES,
  machine,
  machineName,
  methodArguments,
  sshTarget,
  vaultReference,
  writtenRecords,
} from "./contract.ts";
import { checkProvider, type ProviderModel } from "./conformance.ts";
import { model as fixture } from "./fixture_provider.ts";

const HOST_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH8O35/96VOnX6u8ZWRdFzrDKZ3mTru9wSTKnXJsbXGI";
const identity = {
  environment: "lab",
  cluster: "alpha",
  role: "serve" as const,
  pool: "serve",
  ordinal: 0,
};
const request = {
  machine: identity,
  size: { cpus: 1, memoryMb: 512, diskGb: 4 },
  image: "loopback",
};
const target = {
  address: "127.0.0.1",
  port: 22,
  user: "admin",
  hostKey: HOST_KEY,
  hostKeyFingerprint: "SHA256:" + "A".repeat(43),
  key: { vault: "keys", key: "machine-a" },
  fleet: "provider-ssh",
  host: "lab-alpha-serve-0123456789abcdef",
};

async function withFixture(
  run: (globalArgs: Record<string, unknown>, dir: string) => Promise<void>,
) {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(dir + "/authorized_keys", "");
    await run({
      stateDir: dir,
      fleet: "provider-ssh",
      address: "127.0.0.1",
      port: 2222,
      user: "admin",
      hostKey: HOST_KEY,
      authorizedKeys: dir + "/authorized_keys",
    }, dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("an SSH target names a vault key and a fleet, and holds no key", () => {
  assert.deepEqual(sshTarget.parse(target), target);
  for (
    const bad of [
      { ...target, privateKey: "x" },
      { ...target, key: "machine-a" },
      { ...target, key: { vault: "keys", key: "a b" } },
      { ...target, hostKey: HOST_KEY + " root@host" },
      { ...target, hostKeyFingerprint: "MD5:00" },
      { ...target, port: 0 },
      { ...target, user: "Root user" },
      { ...target, fleet: undefined },
    ]
  ) assert(!sshTarget.safeParse(bad).success);
});

Deno.test("a fingerprint is the one ssh-keygen prints", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(dir + "/key.pub", HOST_KEY + "\n");
    const printed = await new Deno.Command("ssh-keygen", {
      args: ["-l", "-E", "sha256", "-f", dir + "/key.pub"],
    }).output();
    const expected = new TextDecoder().decode(printed.stdout).split(" ")[1];
    assert.equal(await fingerprint(HOST_KEY), expected);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
  await assert.rejects(() => fingerprint("ssh-ed25519 not a key"));
});

Deno.test("a machine name is stable, readable and unique per identity", async () => {
  const name = await machineName(identity);
  assert.equal(name, await machineName({ ...identity }));
  assert.match(name, /^lab-alpha-serve-[0-9a-f]{16}$/);
  const others = [
    { ...identity, ordinal: 1 },
    { ...identity, pool: "build" },
    { ...identity, role: "worker" as const },
    { ...identity, cluster: "beta" },
    { ...identity, environment: "prod" },
  ];
  const names = new Set([name]);
  for (const other of others) names.add(await machineName(other));
  assert.equal(names.size, others.length + 1);
  const long = await machineName({
    ...identity,
    environment: "e".repeat(41),
    cluster: "c".repeat(41),
  });
  assert(long.length <= 41 && machine.shape.name.safeParse(long).success);
  await assert.rejects(() =>
    machineName({ ...identity, cluster: "Not Valid" })
  );
});

Deno.test("method arguments carry only the contract's fields", () => {
  // swamp passes the definition's global arguments along; they are dropped.
  assert.deepEqual(
    methodArguments.ensureMachine.parse({ ...request, stateDir: "/x" }),
    request,
  );
  for (
    const bad of [
      { ...request, machine: { ...identity, planDigest: "0".repeat(64) } },
      { ...request, size: { cpus: 0, memoryMb: 512, diskGb: 4 } },
      { ...request, machine: { ...identity, role: "database" } },
      { ...request, machine: { ...identity, ordinal: -1 } },
    ]
  ) assert(!methodArguments.ensureMachine.safeParse(bad).success);
  assert(!methodArguments.inspectMachine.safeParse({}).success);
  assert.deepEqual(methodArguments.capabilities.parse({ stateDir: "/x" }), {});
});

Deno.test("only the reference swamp writes is read as a vault reference", () => {
  assert.deepEqual(
    vaultReference("${{ vault.get('default', 'a-b.c-1') }}"),
    { vault: "default", key: "a-b.c-1" },
  );
  assert.deepEqual(vaultReference('${{ vault.get("v", k) }}'), {
    vault: "v",
    key: "k",
  });
  for (
    const not of [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "${{ vault.get('default', inputs.key) + 'x' }}",
      "x ${{ vault.get('default', 'k') }}",
      "${{ data.latest('a', 'b') }}",
      42,
      null,
    ]
  ) assert.equal(vaultReference(not), null);
});

Deno.test("key material is found at any depth and in any encoding", () => {
  assertNoKeyMaterial({ ssh: target, note: "a PRIVATE KEY is never stored" });
  const body = btoa("openssh-key-v1\0none");
  for (
    const leak of [
      { a: [{ b: "-----BEGIN OPENSSH PRIVATE KEY-----\n" + body }] },
      { stdout: body },
      "-----BEGIN RSA PRIVATE KEY-----",
      "-----BEGIN PRIVATE KEY-----",
    ]
  ) assert.throws(() => assertNoKeyMaterial(leak), /key material/);
});

Deno.test("the fleet expression reads one provider's host records", () => {
  assert.equal(
    fleetHosts("lab-provider"),
    '${{ data.findBySpec("lab-provider", "sshHost").map(r, r.attributes) }}',
  );
  assert.throws(() => fleetHosts('x") + vault.get("a","b'));
});

Deno.test("the fixture provider conforms to the contract", async () => {
  await withFixture(async (globalArgs, dir) => {
    const recorder = await checkProvider(fixture, { globalArgs, request });
    assert.equal(recorder.secrets.size, 1);
    assert.equal(await Deno.readTextFile(dir + "/authorized_keys"), "");
    for await (const file of Deno.readDir(dir)) {
      assert(!file.name.startsWith("key-"), "a key file was left behind");
    }
    assertNoKeyMaterial(await Deno.readTextFile(dir + "/machines.json"));
  });
});

Deno.test("conformance refuses providers that break the contract", async () => {
  const broken = (change: (methods: ProviderModel["methods"]) => void) => {
    const methods = { ...fixture.methods } as ProviderModel["methods"];
    change(methods);
    return { ...fixture, methods };
  };
  const cases: [string, RegExp, ProviderModel][] = [
    [
      "a missing method",
      /missing method stopMachine/,
      broken((m) => delete m.stopMachine),
    ],
    [
      "its own arguments",
      /takes the contract's arguments/,
      broken((m) =>
        m.ensureMachine = {
          ...m.ensureMachine,
          arguments: methodArguments.ensureMachine.extend({}),
        }
      ),
    ],
    [
      "a key in a machine record",
      /Unrecognized key|key material/,
      broken((m) => {
        const inspect = m.inspectMachine.execute;
        m.inspectMachine = {
          ...m.inspectMachine,
          execute: (args, context) =>
            inspect(args, {
              ...context,
              writeResource: (
                spec: string,
                name: string,
                value: Record<string, unknown>,
              ) =>
                context.writeResource(spec, name, {
                  ...value,
                  privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----",
                }),
            }),
        };
      }),
    ],
    [
      "a key in a diagnostic",
      /key material/,
      broken((m) =>
        m.inspectOperation = {
          ...m.inspectOperation,
          execute: async (args, context) => {
            const handle = await context.writeResource(
              "operation",
              "operation-" + args.operation.id,
              {
                operation: args.operation,
                status: "failed",
                diagnostic: "-----BEGIN OPENSSH PRIVATE KEY-----",
              },
            );
            return { dataHandles: [handle] };
          },
        }
      ),
    ],
    [
      "an ensure that makes a second machine",
      /ensure reuses the machine|did not finish|state after ensure/,
      broken((m) => {
        const ensure = m.ensureMachine.execute;
        let calls = 0;
        m.ensureMachine = {
          ...m.ensureMachine,
          execute: async (args, context) => {
            if (calls++ === 1) {
              await m.deleteMachine.execute({ machine: args.machine }, {
                ...context,
                writeResource: () => Promise.resolve({ name: "" }),
              });
            }
            return ensure(args, context);
          },
        };
      }),
    ],
    [
      "a delete that leaves the host entry",
      /delete removes the fleet host entry/,
      broken((m) => {
        const remove = m.deleteMachine.execute;
        m.deleteMachine = {
          ...m.deleteMachine,
          execute: (args, context) =>
            remove(args, { ...context, deleteResource: undefined }),
        };
      }),
    ],
  ];
  for (const [what, expected, model] of cases) {
    await withFixture(async (globalArgs) => {
      await assert.rejects(
        () => checkProvider(model, { globalArgs, request }),
        expected,
        what,
      );
    });
  }
});

Deno.test("a call waits again for a busy behavior, and only for that", async () => {
  const busy = {
    ok: false as const,
    error: {
      message:
        'Lock "/repo/.swamp/commits/data/@x/y/id/.lock" held by a@b (pid 1) — timed out after 60000ms',
    },
  };
  const answers = (list: unknown[]) => {
    let calls = 0;
    return {
      run: () =>
        Promise.resolve(
          list[Math.min(calls++, list.length - 1)] as typeof busy,
        ),
      calls: () => calls,
    };
  };
  const done = answers([busy, busy, { ok: true }]);
  assert.deepEqual(await callShared(done.run, {}), { ok: true });
  assert.equal(done.calls(), 3);
  // A bound, and the error it ended with.
  const never = answers([busy]);
  assert.equal(await callShared(never.run, {}), busy);
  assert.equal(never.calls(), LOCK_TRIES);
  // A method that ran and failed is never run again, whatever it waited for.
  const failed = answers([{
    ok: false,
    error: { message: "ssh exec failed: " + busy.error.message },
  }]);
  await callShared(failed.run, {});
  assert.equal(failed.calls(), 1);
});

Deno.test("a call's records are the versions it wrote", async () => {
  const record = (version: number, who: string) => ({
    name: "same",
    version,
    attributes: { who },
  });
  const asked: string[] = [];
  const context = (history: unknown[]) => ({
    readModelData: () => Promise.resolve([record(2, "other")]),
    queryData: (predicate: string) => {
      asked.push(predicate);
      return Promise.resolve(history);
    },
  });
  const read = (version: number, history: unknown[]) =>
    writtenRecords(context(history), "b", "s", [{ name: "same", version }]);
  assert.equal((await read(2, []))[0].attributes.who, "other");
  assert.deepEqual(asked, []);
  assert.equal((await read(1, [record(1, "me")]))[0].attributes.who, "me");
  assert.deepEqual(asked, [
    'modelName == "b" && name == "same" && version == 1',
  ]);
  await assert.rejects(read(1, []), /was replaced before it was read/);
});
