// What a rotation plans, and what is refused while one is open. The rotation
// itself is in the live rows, with real workers (live_acceptance.ts).
import assert from "node:assert/strict";
import { dropsCa, partsOf, rotatePlan, rotateStart } from "./rotate.ts";
import { reconfigure } from "./setup.ts";
import { load, rotationKinds, save, type State } from "./state.ts";

const old = JSON.parse(
  await Deno.readTextFile(
    new URL("testdata/state_before_upgrades.json", import.meta.url),
  ),
);
async function restored(use: (root: string) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  const root = dir + "/controller";
  try {
    await Deno.mkdir(root + "/serve", { recursive: true });
    for (const d of [root, root + "/serve"]) await Deno.chmod(d, 0o700);
    for (const [name, text] of Object.entries(old.files)) {
      await Deno.writeTextFile(root + "/" + name, text as string, {
        mode: 0o600,
      });
    }
    await use(root);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
const short = (parts: ReturnType<typeof partsOf>) =>
  parts.map((p) => [p.kind, p.of, p.result].join(" "));

Deno.test("a rotation plans each kind of each machine, or says why not", () => {
  const all = partsOf(rotationKinds, ["build-0", "build-1"], ["rotate-key"], [
    "club",
    "key",
    "cert",
  ]);
  assert.deepEqual(short(all), [
    "ssh-keys serve planned",
    "ssh-keys build-0 planned",
    "ssh-keys build-1 planned",
    "swamp-club serve planned",
    "certificate serve planned",
    "member-tokens serve planned",
    "worker-tokens build-0 planned",
    "worker-tokens build-1 planned",
  ]);
  assert(all.every((p) => p.reason === ""));
  // Hosts and keys of the operator's own, and a vault with nothing new.
  const none = partsOf(rotationKinds, [], ["stop"], []);
  assert.deepEqual(short(none), [
    "ssh-keys serve skipped",
    "swamp-club serve skipped",
    "certificate serve skipped",
    "member-tokens serve planned",
  ]);
  assert.match(none[0].reason, /^not supported: .*operator/);
  assert.match(none[2].reason, /put a new one there first/);
  // A new sign-in token alone is no new certificate, nor the other way round.
  assert.deepEqual(
    short(partsOf(["swamp-club", "certificate"], [], [], ["signin"])),
    ["swamp-club serve planned", "certificate serve skipped"],
  );
  assert.deepEqual(
    short(partsOf(["swamp-club", "certificate"], [], [], ["ca"])),
    ["swamp-club serve skipped", "certificate serve planned"],
  );
});

Deno.test("a new CA file that leaves out one of the old is told", () => {
  const ca = (body: string) =>
    "-----BEGIN CERTIFICATE-----\n" + body + "\n-----END CERTIFICATE-----\n";
  assert(dropsCa(ca("AAAA"), ca("BBBB")));
  assert(!dropsCa(ca("AA\nAA"), ca("BBBB") + ca("AAAA")));
});

Deno.test("nothing else goes on over an open rotation, nor it over anything", async () => {
  // None of these gets as far as a provider or a machine.
  const context = {} as Parameters<typeof rotatePlan>[2];
  await restored(async (root) => {
    const start = (fingerprint = "a".repeat(64)) =>
      rotateStart(root, {
        run: crypto.randomUUID(),
        fingerprint,
        kinds: rotationKinds,
      }, context);
    const set = async (fields: Partial<State>) => {
      const s = await load(root);
      Object.assign(s, fields);
      await save(root, s);
    };
    const busy = { run: crypto.randomUUID(), generation: crypto.randomUUID() };
    await set({ owner: busy });
    const refused = await start();
    assert.equal(refused.status, "refused");
    assert.equal(refused.reason, "controller busy");
    await set({ owner: null });

    // A repair that stopped comes first; one that ended is not in the way.
    const { scope } = await load(root);
    const repairing = { fingerprint: "a".repeat(64), scope, findings: [] };
    await set({ repairing });
    await assert.rejects(
      () => rotatePlan(root, rotationKinds, context),
      /a repair is not finished/,
    );
    await set({ repairing: { ...repairing, done: true } });
    await assert.rejects(
      () => rotatePlan(root, rotationKinds, context),
      (e: Error) => !/repair/.test(e.message),
    );

    await set({
      rotating: {
        run: crypto.randomUUID(),
        id: crypto.randomUUID(),
        fingerprint: "a".repeat(64),
        parts: partsOf(["member-tokens"], [], [], []),
        files: [],
        newCa: false,
        trusting: [],
        serve: "switched",
        reason: "",
        pool: null,
        settled: [],
        away: [],
        touched: true,
        downSeconds: null,
        certificateEnd: null,
      },
    });
    await assert.rejects(
      () => rotatePlan(root, rotationKinds, context),
      /a rotation is open/,
    );
    assert.match(
      (await start("b".repeat(64))).reason,
      /another rotation is open/,
    );
    const read = async (name: string) =>
      JSON.parse(await Deno.readTextFile(root + "/" + name + ".json"));
    const payload = (name: string) => Deno.readFile(root + "/" + name);
    const config = {
      ...await read("config"),
      desired: await read("desired"),
      operator: await read("operator"),
    };
    const payloads = {
      workflow: await payload("workflow"),
      behavior: await payload("behavior"),
      placedWorkflow: await payload("placed-workflow"),
    };
    await assert.rejects(
      () => reconfigure(root, config, payloads),
      /rotation in progress/,
    );
    // The same one goes on, under a claim of its own.
    const on = await start();
    assert.equal(on.status, "progress", on.reason);
    assert(on.resumed);
    assert.equal((await load(root)).owner?.generation, on.generation);
  });
});
