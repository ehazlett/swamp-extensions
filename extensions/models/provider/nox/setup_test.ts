// The setup of a Nox provider against the fake Nox: what it asks for, what it
// says is wrong, and settings the provider itself takes.
import assert from "node:assert/strict";
import { SETUP_METHODS } from "../contract/setup.ts";
import { Fake, TOKEN } from "./nox_fixture.ts";
import { model as provider } from "./nox.ts";
import { check, form, model, patience, settings } from "./setup.ts";

const secrets = { token: { vault: "aster", key: "lab-token" } };
const answers = {
  project: "aster-test",
  network: "demo-lab",
  worker: "node-1",
  image: "debian-13",
};
const vaults = (token = TOKEN) => ({
  vaultService: { get: () => Promise.resolve(token) },
});
const about = (r: { problems: { field: string | null; message: string }[] }) =>
  r.problems.map((p) => p.field);

async function withFake(run: (fake: Fake, url: string) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  const fake = new Fake(dir + "/m", "m");
  try {
    await run(fake, await fake.open());
  } finally {
    await fake.close();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("the setup type is the provider's, with every setup method", () => {
  assert.equal(model.type, provider.type + "/setup");
  assert.equal(form.provider, provider.type);
  assert.deepEqual(Object.keys(model.methods), [...SETUP_METHODS]);
  assert.deepEqual(
    form.fields.filter((f) => f.kind === "secret").map((f) => f.name),
    ["token"],
  );
});

Deno.test("a URL and a token list what there is to choose from", async () => {
  await withFake(async (fake, url) => {
    const r = await check({ answers: { url: url + "/" }, secrets }, vaults());
    assert.equal(r.ok, false);
    assert.deepEqual(about(r), ["project", "network"]);
    assert.deepEqual(r.choices, {
      project: [{ value: "aster-test", label: "aster-test" }],
      network: [{ value: "demo-lab", label: "demo-lab" }],
      worker: [
        { value: "any", label: "Any: Nox chooses" },
        { value: "node-1", label: "node-1 (4 CPUs)" },
      ],
      image: [{ value: "debian-13", label: "debian-13" }],
    });
    assert(fake.requests.every((q) => q.startsWith("GET ")));
  });
});

Deno.test("answers that work make settings the provider takes", async () => {
  await withFake(async (_, url) => {
    const given = { url, ...answers };
    const r = await check({ answers: given, secrets }, vaults());
    assert.deepEqual([r.ok, r.problems], [true, []]);
    const made = settings({
      answers: given,
      secrets,
      stateDir: "/var/lib/aster/providers/lab",
      fleet: "lab-ssh",
      keyVault: "aster",
    });
    const g = provider.globalArguments.parse(made.globalArguments);
    assert.equal(g.target.credentialRef, "vault:aster/lab-token");
    assert.deepEqual(g.target.limits, { cpus: 4, memoryMb: 8192, diskGb: 64 });
    assert.equal(g.policy.worker, "node-1");
    assert.equal(g.jump, "auto");
    assert.deepEqual(made.entry, made.globalArguments.target);
    assert(!JSON.stringify([r, made]).includes(TOKEN));
  });
});

Deno.test("no host is needed, and how the Hub gets there is told", async () => {
  await withFake(async (fake, url) => {
    const { worker: _, ...rest } = answers;
    const given = { url, ...rest };
    const r = await check({ answers: given, secrets }, vaults());
    assert.deepEqual([r.ok, r.problems], [true, []]);
    assert.match(r.notes[0], /through this Nox's jump host/);
    const made = settings({
      answers: given,
      secrets,
      stateDir: "/var/lib/aster/providers/lab",
      fleet: "lab-ssh",
      keyVault: "aster",
    });
    const g = provider.globalArguments.parse(made.globalArguments);
    assert.deepEqual(g.policy, { deadlineMs: 60000 });
    fake.ssh.enabled = false;
    const without = await check({ answers: given, secrets }, vaults());
    assert.equal(without.ok, true);
    assert.match(without.notes[0], /no jump host/);
    const big = await check(
      { answers: { ...given, maxCpus: 64 }, secrets },
      vaults(),
    );
    assert.deepEqual(about(big), ["maxCpus"]);
  });
});

Deno.test("each thing that is wrong is said of its field", async () => {
  await withFake(async (fake, url) => {
    const say = async (
      more: Record<string, string | number>,
      token?: string,
    ) =>
      about(
        await check(
          { answers: { url, ...answers, ...more }, secrets },
          vaults(token),
        ),
      );
    assert.deepEqual(await say({}, "wrong-token-000"), ["token"]);
    assert.deepEqual(await say({}, "has space"), ["token"]);
    assert.deepEqual(await say({ project: "other" }), ["project"]);
    assert.deepEqual(await say({ image: "none" }), ["image"]);
    assert.deepEqual(await say({ maxCpus: 64 }), ["maxCpus"]);
    assert.deepEqual(await say({ maxDiskGb: 0 }), ["maxDiskGb"]);
    assert.deepEqual(await say({ url: "http://nox.example.com" }), ["url"]);
    assert.deepEqual(await say({ url: "https://nox.example.com/x" }), ["url"]);
    // The token among the settings: refused, and not repeated.
    const leaked = await check(
      { answers: { url, ...answers, token: TOKEN }, secrets },
      vaults(),
    );
    assert.deepEqual(about(leaked), ["token"]);
    assert(!JSON.stringify(leaked).includes(TOKEN));
    fake.host.online = false;
    assert.deepEqual(await say({}), ["worker"]);
    fake.host.online = true;
    fake.ssh.allowed = false;
    assert.deepEqual(await say({}), ["token"]);
  });
});

Deno.test("an address that nothing answers at ends in time", async () => {
  const before = patience.ms;
  patience.ms = 300;
  try {
    const r = await check(
      { answers: { url: "http://127.0.0.1:9", ...answers }, secrets },
      vaults(),
    );
    assert.deepEqual(about(r), ["url"]);
    assert.match(r.problems[0].message, /^No answer from there/);
  } finally {
    patience.ms = before;
  }
});
