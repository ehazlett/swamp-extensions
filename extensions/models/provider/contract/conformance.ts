/**
 * Contract conformance: run any provider behavior through the contract's
 * methods against a recording context and fail on the first deviation. Give
 * it the provider's `model`, its global arguments and a machine it may make.
 */
import assert from "node:assert/strict";
import {
  assertNoKeyMaterial,
  capabilities,
  type EnsureMachine,
  fingerprint,
  KEY_MATERIAL,
  type Machine,
  machine,
  machineName,
  methodArguments,
  type MethodName,
  methodRecords,
  type NetworkPaths,
  networkPaths,
  networkPathsRecord,
  type Operation,
  operation,
  type PublicAddress,
  publicAddress,
  publicAddressRecord,
  resources,
  sshHost,
  sshHostRecord,
  vaultReference,
} from "./contract.ts";

interface Method {
  arguments: unknown;
  // deno-lint-ignore no-explicit-any
  execute: (args: any, context: any) => Promise<{ dataHandles?: unknown[] }>;
}
export interface ProviderModel {
  type: string;
  resources: Record<string, { schema: unknown }>;
  methods: Record<string, Method>;
}

export interface ConformanceOptions {
  /** The provider definition's global arguments. */
  globalArgs: unknown;
  /** A machine the provider can make, and may delete. */
  request: EnsureMachine;
  /** The provider definition's name. */
  definition?: string;
  /** Context fields the provider needs beyond the ones swamp documents. */
  context?: Record<string, unknown>;
  /** Called between polls, for a backend that needs time or a nudge. */
  settle?: () => Promise<void>;
  /** How many `inspectOperation` calls one operation may take. */
  maxPolls?: number;
}

const schemas = {
  capabilities,
  machine,
  operation,
  networkPaths,
  publicAddress,
  sshHost,
};
const VAULT = "conformance";

interface Vaults {
  get(vault: string, key: string): Promise<string>;
  put(vault: string, key: string, value: string): Promise<void>;
  delete?(vault: string, key: string): Promise<void>;
}

/** A stand-in for swamp's method context that records what a method writes. */
export class Recorder {
  readonly records = new Map<
    string,
    { spec: string; attributes: Record<string, unknown> }
  >();
  readonly secrets = new Map<string, string>();
  readonly deleted: string[] = [];
  readonly context: Record<string, unknown>;

  constructor(
    readonly model: ProviderModel,
    options: ConformanceOptions,
  ) {
    const definition = options.definition ?? "provider";
    this.context = {
      globalArgs: options.globalArgs,
      definition: {
        id: "conformance",
        name: definition,
        version: "1",
        tags: {},
      },
      modelType: model.type,
      signal: new AbortController().signal,
      logger: Object.fromEntries(
        ["trace", "debug", "info", "warning", "error", "fatal"].map((
          level,
        ) => [
          level,
          (...message: unknown[]) => assertNoKeyMaterial(message, "log"),
        ]),
      ),
      writeResource: (spec: string, name: string, value: unknown) =>
        Promise.resolve(this.#write(spec, name, value)),
      readResource: (name: string) =>
        Promise.resolve(this.#resolved(name) ?? null),
      deleteResource: (name: string) => {
        this.records.delete(name);
        this.deleted.push(name);
        return Promise.resolve();
      },
      readModelData: (behavior: string, spec?: string) =>
        Promise.resolve(
          behavior !== definition
            ? []
            : [...this.records].filter(([, r]) => !spec || r.spec === spec).map(
              ([name, r]) => ({
                name,
                specName: r.spec,
                attributes: structuredClone(r.attributes),
              }),
            ),
        ),
      ...options.context,
      ...options.context?.vaultService
        ? { vaultService: this.#vault(options.context.vaultService as Vaults) }
        : {},
    };
  }

  /** The caller's vaults, and the one that holds the records' secrets. */
  #vault(given: Vaults): Vaults {
    const { secrets } = this;
    return {
      get: (vault, key) => {
        if (vault !== VAULT) return given.get(vault, key);
        const value = secrets.get(key);
        return value === undefined
          ? Promise.reject(new Error("Secret '" + key + "' not found"))
          : Promise.resolve(value);
      },
      put: (vault, key, value) => {
        if (vault !== VAULT) return given.put(vault, key, value);
        secrets.set(key, value);
        return Promise.resolve();
      },
      get delete() {
        return given.delete;
      },
    };
  }

  /** Validate and store a record as swamp does: secrets go to the vault. */
  #write(spec: string, name: string, value: unknown) {
    assert(spec in this.model.resources, "undeclared resource spec " + spec);
    const schema = schemas[spec as keyof typeof schemas];
    const attributes = structuredClone(
      schema ? schema.parse(value) : value,
    ) as Record<string, unknown>;
    if (spec === "sshHost") {
      const transport = attributes.transport as Record<string, string>;
      assert.equal(name, sshHostRecord(String(attributes.name)));
      assert.match(transport.identityContent, KEY_MATERIAL);
      const key = "host." + name;
      this.secrets.set(key, transport.identityContent);
      transport.identityContent = "${{ vault.get('" + VAULT + "', '" + key +
        "') }}";
    }
    assertNoKeyMaterial(attributes, spec + " " + name);
    this.records.set(name, { spec, attributes });
    return { name, specName: spec };
  }

  #resolved(name: string) {
    const record = this.records.get(name);
    if (!record) return undefined;
    const copy = structuredClone(record.attributes);
    const transport = copy.transport as Record<string, string> | undefined;
    const ref = vaultReference(transport?.identityContent);
    if (transport && ref) {
      transport.identityContent = this.secrets.get(ref.key)!;
    }
    return copy;
  }

  /** Run a method and return the one contract record it wrote. */
  async run<T>(method: MethodName, args: unknown): Promise<T> {
    const before = new Map(this.records);
    const result = await this.model.methods[method].execute(
      methodArguments[method].parse(args),
      this.context,
    );
    assertNoKeyMaterial(result, method + " result");
    const spec = methodRecords[method];
    const wrote = [...this.records].filter(([name, r]) =>
      r.spec === spec && before.get(name) !== r
    );
    assert.equal(wrote.length, 1, method + " writes one " + spec + " record");
    assert(
      (result.dataHandles ?? []).some((h) =>
        (h as { name?: string }).name === wrote[0][0]
      ),
      method + " returns the handle of its " + spec + " record",
    );
    return wrote[0][1].attributes as T;
  }
}

/**
 * Take one machine through its whole life and check every answer. Throws on
 * the first deviation. Returns the recorder, for provider-specific checks.
 */
export async function checkProvider(
  model: ProviderModel,
  options: ConformanceOptions,
): Promise<Recorder> {
  for (const method of Object.keys(methodArguments) as MethodName[]) {
    assert(model.methods[method], "missing method " + method);
    assert.equal(
      model.methods[method].arguments,
      methodArguments[method],
      method + " takes the contract's arguments",
    );
  }
  for (
    const spec of [
      "capabilities",
      "machine",
      "operation",
      "networkPaths",
    ] as const
  ) {
    assert.equal(
      model.resources[spec]?.schema,
      resources[spec].schema,
      "resource " + spec + " uses the contract's schema",
    );
  }
  const recorder = new Recorder(model, options);
  const { request } = options;
  const identity = request.machine;
  const name = await machineName(identity);
  const mine = (m: Machine) => {
    assert.deepEqual(m.identity, identity);
    assert.equal(m.name, name);
    return m;
  };
  const finish = async (m: Machine, kind: string, end: Machine["state"]) => {
    mine(m);
    if (m.operation) {
      assert.equal(m.operation.kind, kind);
      assert.deepEqual(m.operation.machine, identity);
      let status: Operation["status"] = "pending";
      for (let i = 0; status === "pending"; i++) {
        assert(i < (options.maxPolls ?? 20), kind + " did not finish");
        await options.settle?.();
        const polled: Operation = await recorder.run<Operation>(
          "inspectOperation",
          {
            operation: m.operation,
          },
        );
        assert.deepEqual(polled.operation, m.operation);
        status = polled.status;
        if (status === "failed") {
          assert(polled.diagnostic, "failed with a reason");
        }
      }
      assert.equal(status, "succeeded", kind + " succeeded");
    }
    const seen = mine(
      await recorder.run<Machine>("inspectMachine", { machine: identity }),
    );
    assert.equal(seen.state, end, "state after " + kind);
    assert.equal(seen.operation, undefined, "no operation left after " + kind);
    return seen;
  };

  const offer = await recorder.run<typeof capabilities._output>(
    "capabilities",
    {},
  );
  assert(
    offer.images.includes(request.image),
    "the request's image is offered",
  );
  for (const dimension of ["cpus", "memoryMb", "diskGb"] as const) {
    assert(
      request.size[dimension] <= offer.limits[dimension],
      "size in limits",
    );
  }

  const before = mine(
    await recorder.run<Machine>("inspectMachine", { machine: identity }),
  );
  assert.equal(before.state, "absent", "the machine does not exist yet");
  assert.equal(before.ssh, undefined);

  const made = await finish(
    await recorder.run<Machine>("ensureMachine", request),
    "ensure",
    "running",
  );
  assert(made.providerId, "a running machine has a provider id");
  assert(made.addresses.length > 0, "a running machine has an address");
  assert(made.resources, "a running machine reports observed resources");
  for (const dimension of ["cpus", "memoryMb", "diskGb"] as const) {
    assert(made.resources[dimension] >= request.size[dimension], dimension);
  }
  const ssh = made.ssh;
  assert(ssh, "a running machine has an SSH target");
  assert.equal(ssh.hostKeyFingerprint, await fingerprint(ssh.hostKey));
  // A provider that makes the machine also writes its fleet host entry.
  const host = recorder.records.get(sshHostRecord(ssh.host));
  if (host) {
    assert.equal(model.resources.sshHost?.schema, resources.sshHost.schema);
    const entry = sshHost.parse(host.attributes);
    assert.equal(entry.address, ssh.address);
    assert.equal(entry.transport.port, ssh.port);
    assert.equal(entry.transport.user, ssh.user);
    assert(entry.transport.hostKeys.includes(ssh.hostKey));
    assert.deepEqual(vaultReference(entry.transport.identityContent), ssh.key);
  }

  const again = await finish(
    await recorder.run<Machine>("ensureMachine", request),
    "ensure",
    "running",
  );
  assert.equal(again.providerId, made.providerId, "ensure reuses the machine");
  assert.deepEqual(again.ssh, ssh, "ensure keeps the SSH target");

  const other = { ...identity, ordinal: identity.ordinal + 1 };
  const unmade = await recorder.run<Machine>("inspectMachine", {
    machine: other,
  });
  assert.equal(unmade.state, "absent", "another ordinal is another machine");
  assert.notEqual(unmade.name, name);

  // The cluster's network paths: set, set again without a change, refused for
  // another cluster's machine, and taken away. A provider that manages no
  // network says so each time.
  const { environment, cluster } = identity;
  const own = { environment, cluster };
  const paths = [{ from: other, to: identity, port: 9443 }];
  const declare = async (
    wanted: typeof paths,
    method: MethodName = "setNetworkPaths",
  ) => {
    const result = await recorder.run<NetworkPaths>(method, {
      cluster: own,
      ...request.network === undefined ? {} : { network: request.network },
      paths: wanted,
    });
    assert.deepEqual(result.cluster, own);
    assert.deepEqual(result.paths, wanted);
    assert(recorder.records.has(await networkPathsRecord(own)));
    return result.status;
  };
  // The read says whether they are there, and changes nothing.
  const look = (wanted: typeof paths) => declare(wanted, "inspectNetworkPaths");
  const answers = [];
  const seen = [await look(paths)];
  for (const wanted of [paths, paths, [], []]) {
    answers.push(await declare(wanted));
    seen.push(await look(wanted), await look(wanted.length ? [] : paths));
  }
  assert.deepEqual(
    seen,
    answers[0] === "unmanaged"
      ? Array(9).fill("unmanaged")
      : ["differs", ...Array(4).fill(["unchanged", "differs"]).flat()],
    "the read of the network paths says what is there",
  );
  assert.deepEqual(
    answers,
    answers[0] === "unmanaged"
      ? Array(4).fill("unmanaged")
      : ["set", "unchanged", "set", "unchanged"],
    "network paths are set once and removed once",
  );
  await assert.rejects(
    () => declare([{ ...paths[0], to: { ...identity, cluster: "stranger" } }]),
    /network path of another cluster/,
    "a path to another cluster's machine is refused",
  );
  await assert.rejects(
    () => look([{ ...paths[0], to: { ...identity, cluster: "stranger" } }]),
    /network path of another cluster/,
    "nor is one looked at",
  );

  // The cluster's address: one, with a name that stays, and none after the
  // delete. A provider without it refuses.
  const at = {
    cluster: own,
    ...request.network === undefined ? {} : { network: request.network },
    to: identity,
    port: 9080,
  };
  if (offer.features.includes("public-address")) {
    const reach = async (
      state: PublicAddress["state"],
      method: "ensurePublicAddress" | "deletePublicAddress",
    ) => {
      for (let polls = 0;; polls++) {
        assert(polls <= (options.maxPolls ?? 50), method + " ends");
        const now = await recorder.run<PublicAddress>(
          method,
          method === "ensurePublicAddress" ? at : { cluster: own },
        );
        assert.deepEqual(now.cluster, own);
        assert(recorder.records.has(await publicAddressRecord(own)));
        if (now.state === state) return now;
        assert.equal(now.state, "pending", method);
        await options.settle?.();
      }
    };
    const inspect = () =>
      recorder.run<PublicAddress>("inspectPublicAddress", { cluster: own });
    assert.equal((await inspect()).state, "absent");
    const up = await reach("running", "ensurePublicAddress");
    assert(up.hostname && up.source, "an address has a name and a source");
    assert.deepEqual(await reach("running", "ensurePublicAddress"), up);
    assert.deepEqual(await inspect(), up);
    for (const _again of [false, true]) {
      const none = await reach("absent", "deletePublicAddress");
      assert.equal(none.hostname, undefined, "an absent address has no name");
    }
    assert.equal((await inspect()).state, "absent");
  } else {
    await assert.rejects(
      () => recorder.run<PublicAddress>("ensurePublicAddress", at),
      "a provider without public-address refuses it",
    );
  }

  if (offer.features.includes("stop")) {
    const stopped = await finish(
      await recorder.run<Machine>("stopMachine", { machine: identity }),
      "stop",
      "stopped",
    );
    assert.equal(stopped.providerId, made.providerId);
    const started = await finish(
      await recorder.run<Machine>("startMachine", { machine: identity }),
      "start",
      "running",
    );
    assert.equal(started.providerId, made.providerId);
    assert(started.ssh, "a restarted machine has an SSH target");
  }

  // A new key under the same reference. A provider without it refuses.
  const rotate = { machine: identity, rotation: "conformance-rotation" };
  if (offer.features.includes("rotate-key")) {
    for (const again of [false, true]) {
      const rotated = await recorder.run<Machine>("rotateKey", rotate);
      if (again) assert.equal(rotated.operation, undefined, "it is done");
      const after = await finish(rotated, "rotate-key", "running");
      assert.equal(after.providerId, made.providerId);
      assert.deepEqual(after.ssh, ssh, "a new key keeps the SSH target");
    }
  } else {
    await assert.rejects(
      () => recorder.run<Machine>("rotateKey", rotate),
      "a provider without rotate-key refuses it",
    );
  }

  const gone = await finish(
    await recorder.run<Machine>("deleteMachine", { machine: identity }),
    "delete",
    "absent",
  );
  assert.equal(gone.ssh, undefined, "an absent machine has no SSH target");
  if (host) {
    assert(
      !recorder.records.has(sshHostRecord(ssh.host)),
      "delete removes the fleet host entry",
    );
  }
  await finish(
    await recorder.run<Machine>("deleteMachine", { machine: identity }),
    "delete",
    "absent",
  );

  const unknown = await recorder.run<Operation>("inspectOperation", {
    operation: { id: "conformance-unknown", kind: "ensure", machine: other },
  });
  assert.equal(unknown.status, "failed", "an unknown operation has failed");
  assert(unknown.diagnostic);
  return recorder;
}
