// Unit tests of aster-setup's decisions and methods, with the swamp CLI and
// the method context replaced. check_setup.ts runs the real thing.
import assert from "node:assert/strict";
import type { Runner } from "./cli.ts";
import {
  canonical,
  type ChecksRecord,
  clusterKeyName,
  compareBuild,
  ensureArgs,
  type EnsureRecord,
  isProvider,
  keyPolicySettings,
  missing,
  ownBehaviors,
  platformAtLeast,
  providerEntry,
  TESTED_BUILD,
} from "./settings.ts";
import { type Context, io, model, runChecks, runEnsure } from "./setup.ts";
import { release } from "../swamp/serve/state.ts";

const CONTRACT = [
  "capabilities",
  "ensureMachine",
  "inspectMachine",
  "inspectOperation",
  "startMachine",
  "stopMachine",
  "deleteMachine",
  "setNetworkPaths",
];

Deno.test("the tested build is the one serve pins", () => {
  assert.equal(TESTED_BUILD, release.version);
});

Deno.test("compareBuild orders builds by date, time and counter", () => {
  assert.equal(compareBuild(TESTED_BUILD), "tested");
  assert.equal(compareBuild("20261214.000000.0-sha.00000000"), "newer");
  assert.equal(compareBuild("20261213.225510.1-sha.00000000"), "newer");
  assert.equal(compareBuild("20261101.120000.0-sha.abcdef01"), "older");
  assert.equal(compareBuild("dev"), "unknown");
});

Deno.test("platformAtLeast compares minors as numbers", () => {
  assert(platformAtLeast("1.11"));
  assert(platformAtLeast("1.12"));
  assert(!platformAtLeast("1.10"));
  assert(platformAtLeast("2"));
  assert(!platformAtLeast("1.9"));
  assert(!platformAtLeast("1.2"));
  assert(!platformAtLeast("x"));
});

Deno.test("a provider is a type with every contract method", () => {
  assert(isProvider([...CONTRACT, "extra"]));
  assert(!isProvider(CONTRACT.slice(1)));
});

Deno.test("canonical ignores key order and undefined", () => {
  assert.equal(
    canonical({ b: 1, a: [{ y: 2, x: undefined, w: 1 }] }),
    canonical({ a: [{ w: 1, y: 2 }], b: 1 }),
  );
  assert.notEqual(canonical([1, 2]), canonical([2, 1]));
});

Deno.test("ensure arguments default to three classes and the aster vault", () => {
  const args = ensureArgs.parse({});
  const own = ownBehaviors(args);
  assert.deepEqual(own.map((o) => o.name), [
    "aster-size-small",
    "aster-size-medium",
    "aster-size-large",
    "aster-vault-ssh-keys",
    "aster-vault-join-tokens",
    "aster-vault-serve-secrets",
    "aster-ssh-key-policy",
    "aster-revisions",
    "aster-providers",
  ]);
  assert(
    own.filter((o) => o.kind === "vault-ref").every((o) =>
      o.globalArguments.vault === "aster"
    ),
  );
  // With template settings, the cluster template too, with them as given.
  const template = { stateRoot: "/var/lib/aster/clusters", tlsVault: "aster" };
  const withTemplate = ownBehaviors(ensureArgs.parse({ template }));
  assert.deepEqual(withTemplate.at(-1), {
    kind: "cluster-template",
    name: "aster-cluster-template",
    type: "@ehazlett/aster/cluster-template",
    method: "check",
    globalArguments: template,
  });
  const policy = own.find((o) => o.kind === "ssh-key-policy")!
    .globalArguments;
  assert.equal(policy.vaultRef, "aster-vault-ssh-keys");
  assert.equal(
    clusterKeyName(keyPolicySettings.parse(policy), "prod", "c1"),
    "ssh-prod-c1",
  );
});

Deno.test("ensure arguments refuse repeats and bad names", () => {
  const p = { name: "p", type: "@a/b" };
  assert.throws(() => ensureArgs.parse({ providers: [p, p] }));
  assert.throws(() =>
    ensureArgs.parse({
      sizeClasses: [
        { name: "s", cpus: 1, memoryMb: 1, diskGb: 1 },
        { name: "s", cpus: 2, memoryMb: 1, diskGb: 1 },
      ],
    })
  );
  assert.throws(() => providerEntry.parse({ name: "aster-x", type: "@a/b" }));
  assert.throws(() => providerEntry.parse({ name: "p", type: "a/b" }));
  assert.throws(() => ensureArgs.parse({ keyPattern: "ssh-{env}" }));
  assert.throws(() => ensureArgs.parse({ keyPattern: "ssh-{cluster}-{x}" }));
  assert.throws(() => ensureArgs.parse({ vaults: { other: "v" } }));
});

const okChecks: ChecksRecord = {
  build: { found: TESTED_BUILD, tested: TESTED_BUILD, status: "tested" },
  platform: { found: "1.12", required: "1.11", ok: true },
  federation: { role: "hub", ok: true },
  checkedAt: new Date().toISOString(),
};
const okEnsure: EnsureRecord = {
  items: [
    { kind: "provider", name: "p", type: "@a/p", action: "exists" },
    {
      kind: "cluster-template",
      name: "aster-cluster-template",
      type: "@ehazlett/aster/cluster-template",
      action: "exists",
    },
  ],
  providerTypes: [{ type: "@a/p", behaviors: ["p"], requiredArguments: [] }],
  sizeFits: [{ sizeClass: "small", providers: ["p"] }],
  vaults: [{ purpose: "ssh-keys", vault: "aster", exists: true }],
  ensuredAt: new Date().toISOString(),
};

Deno.test("missing: nothing when every check and item is fine", () => {
  assert.deepEqual(missing(okChecks, okEnsure), {
    items: [],
    manualSteps: [],
  });
});

Deno.test("missing: public addresses are a hint, never something missing", () => {
  const of = (...offered: boolean[]) =>
    missing(okChecks, {
      ...okEnsure,
      publicAddresses: offered.map((o, i) => ({
        provider: "p" + i,
        offered: o,
      })),
    });
  for (const out of [of(), of(false, true)]) {
    assert.deepEqual(out, { items: [], manualSteps: [] });
  }
  const none = of(false, false);
  assert.deepEqual(none.items, []);
  assert.match(none.manualSteps.join(), /^Optional.*none of p0, p1 offers/);
});

Deno.test("missing: no cluster template says the app cannot create clusters", () => {
  const out = missing(okChecks, {
    ...okEnsure,
    items: okEnsure.items.filter((i) => i.kind !== "cluster-template"),
  });
  assert.equal(out.items.length, 1);
  assert.match(out.items[0].what, /No cluster template/);
  assert.match(out.items[0].how, /template input/);
});

Deno.test("missing: the role is a manual step, never taken", () => {
  const out = missing(
    { ...okChecks, federation: { role: "none", ok: false } },
    okEnsure,
  );
  assert.equal(out.items.length, 1);
  assert.match(out.items[0].what, /role is none/);
  assert.match(out.manualSteps.join("\n"), /federation\.role: hub/);
  assert.match(out.manualSteps.join("\n"), /Restart the serve/);
});

Deno.test("missing: build, platform, items, providers, sizes and vaults", () => {
  const out = missing(
    {
      ...okChecks,
      build: { ...okChecks.build, found: "old", status: "older" },
      platform: { found: "1.9", required: "1.11", ok: false },
    },
    {
      ...okEnsure,
      items: [
        {
          kind: "size-class",
          name: "aster-size-x",
          type: "t",
          action: "differs",
        },
        { kind: "provider", name: "q", type: "@a/q", action: "skipped" },
        { kind: "provider", name: "r", type: "@a/p", action: "incomplete" },
      ],
      providerTypes: [
        { type: "@a/p", behaviors: ["p"], requiredArguments: [] },
        { type: "@b/p", behaviors: [], requiredArguments: ["fleet", "key"] },
      ],
      sizeFits: [{ sizeClass: "huge", providers: [] }],
      vaults: [
        { purpose: "ssh-keys", vault: "v", exists: false },
        { purpose: "join-tokens", vault: "v", exists: false },
      ],
    },
  );
  const whats = out.items.map((i) => i.what).join("\n");
  for (
    const re of [
      /swamp build old/,
      /platform 1\.9/,
      /aster-size-x: differs/,
      /q: skipped/,
      /r: incomplete/,
      /@b\/p has no behavior/,
      /size class huge/,
      /Vault v does not exist \(ssh-keys, join-tokens\)/,
    ]
  ) assert.match(whats, re);
  // One vault, one line.
  assert.equal(out.items.filter((i) => /Vault v/.test(i.what)).length, 1);
});

Deno.test("missing: without a provider, it says where the way to connect one is", () => {
  const items = okEnsure.items.filter((i) => i.kind === "cluster-template");
  const out = missing(okChecks, {
    ...okEnsure,
    items,
    providerTypes: [{ type: "@a/p", behaviors: [], requiredArguments: [] }],
  });
  assert.equal(out.items.length, 1);
  assert.match(out.items[0].how, /providers record of aster-providers/);
  const none = missing(okChecks, { ...okEnsure, items, providerTypes: [] });
  assert.deepEqual(none.items, out.items);
});

// ---- Methods, against a fake swamp ----

interface Fake {
  types: Record<string, string[]>;
  behaviors: Record<string, { type: string; globalArguments: unknown }>;
  platform?: string;
  role?: string;
  calls: string[];
}

function fakeRunner(fake: Fake): Runner {
  return (args) => {
    const a = args.filter((x) => x !== "--json");
    fake.calls.push(a.join(" "));
    const out = (value: unknown, code = 0) =>
      Promise.resolve({
        code,
        stdout: new TextEncoder().encode(JSON.stringify(value)),
      });
    const cmd = a.slice(0, 3).join(" ");
    if (cmd === "behavior type search") {
      return out({
        results: Object.keys(fake.types).map((t) => ({ normalized: t })),
      });
    }
    if (cmd === "behavior type describe") {
      const methods = fake.types[a[3]];
      return out({
        methods: methods.map((name) => ({ name })),
        globalArguments: { required: ["fleet"] },
      });
    }
    if (a[0] === "behavior" && a[1] === "list") {
      return out({
        results: Object.entries(fake.behaviors).map(([name, b]) => ({
          name,
          type: b.type,
        })),
      });
    }
    if (a[0] === "behavior" && a[1] === "get") {
      const b = fake.behaviors[a[2]];
      return b ? out(b) : out({}, 1);
    }
    if (cmd === "serve fingerprint") {
      return out({
        fingerprint: {
          swampVersion: TESTED_BUILD,
          federationRole: fake.role ?? "none",
        },
      });
    }
    if (a[0] === "repo" && a[1] === "init") return out({});
    if (a[0] === "app" && a[1] === "init") {
      return fake.platform ? out({ platform: fake.platform }) : out({}, 1);
    }
    return out({}, 2);
  };
}

function fakeContext(fake: Fake, fail: Set<string> = new Set()) {
  const written: { spec: string; name: string; data: unknown }[] = [];
  const runs: string[] = [];
  const context: Context = {
    repoDir: "/repo",
    definition: { name: "aster-setup" },
    logger: { info() {} },
    vaultService: { getVaultNames: () => ["aster"] },
    writeResource(spec, name, data) {
      written.push({ spec, name, data });
      return Promise.resolve({ name });
    },
    readModelData(behavior, spec) {
      if (spec === "capabilities" && behavior === "p1") {
        return Promise.resolve([{
          name: "capabilities",
          attributes: { limits: { cpus: 4, memoryMb: 8192, diskGb: 80 } },
        }]);
      }
      return Promise.resolve([]);
    },
    runModel(options) {
      runs.push(options.name);
      // Like swamp: the definition is saved, then the method runs.
      fake.behaviors[options.name] = {
        type: options.modelType,
        globalArguments: options.arguments ?? {},
      };
      return Promise.resolve(
        fail.has(options.name)
          ? { ok: false as const, error: { message: "boom\nstack" } }
          : { ok: true as const, resources: [] },
      );
    },
  };
  return { context, written, runs };
}

const PROVIDERS = {
  "@a/ssh": CONTRACT,
  "@b/vms": CONTRACT,
  "@a/notprovider": ["capabilities"],
  "@ehazlett/aster/setup": CONTRACT,
  "command/shell": CONTRACT,
};

Deno.test("checks read the fingerprint and the platform probe", async () => {
  const fake: Fake = { types: {}, behaviors: {}, platform: "1.12", calls: [] };
  io.runner = fakeRunner(fake);
  const checks = await runChecks(fakeContext(fake).context);
  assert.equal(checks.build.status, "tested");
  assert.deepEqual(checks.platform, {
    found: "1.12",
    required: "1.11",
    ok: true,
  });
  assert.deepEqual(checks.federation, { role: "none", ok: false });
  fake.platform = undefined;
  fake.role = "hub";
  const again = await runChecks(fakeContext(fake).context);
  assert.deepEqual(again.platform, {
    found: null,
    required: "1.11",
    ok: false,
  });
  assert.deepEqual(again.federation, { role: "hub", ok: true });
});

/** A swamp with these types and nothing else, for the runner too. */
function fakeOf(types: Fake["types"]): Fake {
  const fake: Fake = { types, behaviors: {}, calls: [] };
  io.runner = fakeRunner(fake);
  return fake;
}

Deno.test("ensure finds providers by type and creates each behavior once", async () => {
  const fake: Fake = { types: PROVIDERS, behaviors: {}, calls: [] };
  io.runner = fakeRunner(fake);
  const args = ensureArgs.parse({
    providers: [
      { name: "p1", type: "@a/ssh", globalArguments: { fleet: "f" } },
      { name: "p2", type: "@c/missing" },
    ],
  });
  const { context, runs } = fakeContext(fake);
  const first = await runEnsure(args, context);
  assert.deepEqual(first.providerTypes.map((t) => t.type), [
    "@a/ssh",
    "@b/vms",
  ]);
  const by = Object.fromEntries(first.items.map((i) => [i.name, i.action]));
  assert.equal(by.p1, "created");
  assert.equal(by.p2, "skipped");
  assert.equal(by["aster-ssh-key-policy"], "created");
  // aster-revisions too, with no settings, through its read-only summary.
  assert.equal(by["aster-revisions"], "created");
  assert.equal(runs.length, 10);
  assert.deepEqual(first.sizeFits, [
    { sizeClass: "small", providers: ["p1"] },
    { sizeClass: "medium", providers: ["p1"] },
    { sizeClass: "large", providers: [] },
  ]);
  assert(first.vaults.every((v) => v.exists));
  assert.deepEqual(first.providerTypes[0].behaviors, ["p1"]);

  // A provider named under Aster is one; Aster's own types are not looked at.
  const under = "@ehazlett/aster/provider/ssh";
  const own = "@ehazlett/aster/providers";
  const named = await runEnsure(
    ensureArgs.parse({ providers: [{ name: "p1", type: under }] }),
    fakeContext(
      fakeOf({ [under]: PROVIDERS["@a/ssh"], [own]: PROVIDERS["@a/ssh"] }),
    ).context,
  );
  assert.deepEqual(named.providerTypes.map((t) => t.type), [under]);
  assert.equal(named.items[0].action, "created");
  io.runner = fakeRunner(fake);

  // A repeat creates nothing.
  const again = fakeContext(fake);
  const second = await runEnsure(args, again.context);
  assert.deepEqual(again.runs, []);
  assert(
    second.items.filter((i) => i.name !== "p2").every((i) =>
      i.action === "exists"
    ),
  );
});

Deno.test("ensure leaves a changed or foreign behavior as it is", async () => {
  const fake: Fake = {
    types: PROVIDERS,
    behaviors: {
      p1: { type: "@a/ssh", globalArguments: { fleet: "other" } },
      "aster-size-small": { type: "command/shell", globalArguments: {} },
    },
    calls: [],
  };
  io.runner = fakeRunner(fake);
  const { context, runs } = fakeContext(fake);
  const out = await runEnsure(
    ensureArgs.parse({
      providers: [{
        name: "p1",
        type: "@a/ssh",
        globalArguments: { fleet: "f" },
      }],
    }),
    context,
  );
  const by = Object.fromEntries(out.items.map((i) => [i.name, i]));
  assert.equal(by.p1.action, "differs");
  assert.equal(by["aster-size-small"].action, "conflict");
  assert(!runs.includes("p1") && !runs.includes("aster-size-small"));
  assert.deepEqual(fake.behaviors.p1.globalArguments, { fleet: "other" });
});

Deno.test("ensure reports a first method that failed, in one line", async () => {
  const fake: Fake = { types: PROVIDERS, behaviors: {}, calls: [] };
  io.runner = fakeRunner(fake);
  const { context } = fakeContext(fake, new Set(["p1"]));
  const out = await runEnsure(
    ensureArgs.parse({
      providers: [{ name: "p1", type: "@b/vms", globalArguments: {} }],
    }),
    context,
  );
  const p1 = out.items.find((i) => i.name === "p1")!;
  assert.equal(p1.action, "incomplete");
  assert.equal(p1.detail, "capabilities: boom");
});

Deno.test("the setup type names its report and its methods", () => {
  assert.deepEqual(model.reports, ["@ehazlett/aster/setup-report"]);
  assert.deepEqual(Object.keys(model.methods), [
    "check",
    "ensure",
    "themes",
    "schedule",
    "report",
  ]);
});

Deno.test("an aster-setup made by the first version is upgradable", () => {
  assert.equal(model.upgrades.at(-1)!.toVersion, model.version);
  assert.deepEqual(model.upgrades[0].upgradeAttributes({}), {});
});
