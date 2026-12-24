// The build is no part of a cluster's identity: what a cluster made before
// upgrades wrote still opens, and another build in the operator's profile
// changes nothing but the plan. The upgrade itself is in the live rows, with
// both real builds (live_acceptance.ts); its helper operations are in
// ../serve/backup_test.ts.
import assert from "node:assert/strict";
import {
  buildOf,
  builds,
  locked as serveLocked,
  pinOf,
  release,
  scopeOf,
  settings,
} from "../serve/state.ts";
import { current, reconfigure, releaseFile, resolvedRelease } from "./setup.ts";
import { load, runs, save, setBuild } from "./state.ts";
import { buildFound, upgradeOf } from "./controller.ts";
import { workerSettings } from "./workers.ts";

const newer = builds[1];
/** Written by the cluster and serve code from before upgrades. */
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
const file = async (root: string, name: string) =>
  JSON.parse(await Deno.readTextFile(root + "/" + name + ".json"));
/** The operator's change of the `stable` profile alone. */
async function profile(root: string, stable: string) {
  const payload = (name: string) => Deno.readFile(root + "/" + name);
  await reconfigure(root, {
    ...await file(root, "config"),
    desired: await file(root, "desired"),
    operator: { ...await file(root, "operator"), profiles: { stable } },
  }, {
    workflow: await payload("workflow"),
    behavior: await payload("behavior"),
    placedWorkflow: await payload("placed-workflow"),
  });
}

Deno.test("a cluster from before upgrades opens as it is, at the first build", async () => {
  await restored(async (root) => {
    const s = await load(root);
    const c = await current(root, s.scope);
    assert.equal(c.plan.digest, old.planDigest);
    assert.equal(c.plan.workersDigest, old.workersDigest);
    assert.equal(s.scope, old.scope);
    assert.equal(s.build, undefined);
    assert.equal(runs(s), release.version);
    assert.equal(upgradeOf(c, s), null);
    // The member's own journal, and its settings with a build or without.
    const config = settings.parse(old.settings);
    assert.equal(await scopeOf(config), old.serveScope);
    assert.equal(pinOf(config), release);
    const upgraded = settings.parse({ ...old.settings, build: newer });
    assert.equal(await scopeOf(upgraded), old.serveScope);
    assert.deepEqual(pinOf(upgraded), newer);
    await serveLocked(root + "/serve", upgraded, (j) => {
      assert.equal(j.state.phase, "confirmed");
      return Promise.resolve();
    });
    // Its workers' settings name no build: the worker package's own.
    const w = { name: "build-0", pool: "build", ordinal: 0 };
    const target = s.workers!["build-0"].target!;
    assert.equal("release" in workerSettings(c, s, w, target), false);
    setBuild(s.workers!["build-0"], newer.version);
    assert.equal(
      workerSettings(c, s, w, target).release?.binary,
      newer.binary,
    );
    // Saved and read again, the first build is no field.
    setBuild(s.workers!["build-0"], release.version);
    await save(root, s);
    assert.equal(
      await Deno.readTextFile(root + "/controller.json"),
      old.files["controller.json"],
    );
  });
});

Deno.test("a first apply's claim changes nothing in the reviewed plan", async () => {
  await restored(async (root) => {
    const first = await load(root);
    // The first build adds nothing: old plans keep their fingerprints.
    assert.deepEqual(buildFound(await current(root, first.scope), first), []);
    await profile(root, newer.version);
    const s = await load(root);
    const c = await current(root, s.scope);
    // A cluster that is made: from the build it runs.
    const { version } = newer;
    assert.deepEqual(buildFound(c, s), [
      { build: version, runs: release.version },
    ]);
    // One that is not: the claim writes the build down (setBuild).
    const fresh = { ...s, binding: null, initialization: "new" as const };
    const reviewed = buildFound(c, fresh);
    assert.deepEqual(reviewed, [{ build: version, runs: version }]);
    setBuild(fresh, c.plan.resolvedVersion);
    assert.deepEqual(buildFound(c, fresh), reviewed);
  });
});

Deno.test("another build in the profile changes the plan, not the cluster", async () => {
  await restored(async (root) => {
    await profile(root, newer.version);
    const s = await load(root);
    const c = await current(root, s.scope);
    assert.equal(s.scope, old.scope);
    assert.equal(c.plan.digest, old.planDigest);
    assert.equal(c.plan.resolvedVersion, newer.version);
    assert.equal(runs(s), release.version);
    assert.deepEqual(upgradeOf(c, s), {
      from: release.version,
      to: newer.version,
    });
    // Nothing is there yet: it is made with that build.
    assert.equal(
      upgradeOf(c, { ...s, binding: null, initialization: "new" }),
      null,
    );
    await assert.rejects(
      () => profile(root, "20270101.000000.0-sha.00000000"),
      /unsupported pinned version/,
    );
    s.upgrading = {
      run: crypto.randomUUID(),
      fingerprint: "a".repeat(64),
      from: release.version,
      to: newer.version,
      direction: "forward",
      backup: null,
      switched: false,
      started: false,
      checked: false,
      restored: false,
      replaced: null,
      reason: "",
      left: [],
    };
    await save(root, s);
    await assert.rejects(
      () => profile(root, release.version),
      /upgrade in progress/,
    );
  });
});

Deno.test("a live member runs a known build only, by all of its pins", async () => {
  const of = (build: unknown) =>
    settings.safeParse({ ...old.settings, build }).success;
  assert(of(newer));
  assert(of(release));
  for (
    const wrong of [
      { ...newer, binary: release.binary },
      { ...newer, archive: "0".repeat(64) },
      { ...newer, archiveSize: newer.archiveSize - 1 },
      { ...release, version: newer.version },
      { ...newer, version: "20270101.000000.0-sha.00000000" },
    ]
  ) assert(!of(wrong), JSON.stringify(wrong));
  assert.throws(() => buildOf("20270101.000000.0-sha.00000000"));
  assert.deepEqual(await resolvedRelease(true, newer.version), { ...newer });
  // Where main keeps the first one stays its place.
  assert.equal(releaseFile("/x"), "/x/release.tar.gz");
  assert.equal(
    releaseFile("/x", newer.version),
    "/x/release-" + newer.version + ".tar.gz",
  );
});
