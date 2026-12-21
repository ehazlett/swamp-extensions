import assert from "node:assert/strict";
import { cost, enabled, liveCost, mode, select, shard } from "./test_plan.ts";
import { allNames as controllerNames } from "./cluster/check_controller.ts";
import { allNames as acceptanceNames } from "./cluster/check_acceptance.ts";
import { liveNames } from "./cluster/check_live.ts";
import { allNames as serveNames } from "./serve/check_serve.ts";

/** Run fn with the given variables set (undefined: unset), then restore. */
function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const before = Object.fromEntries(
    Object.keys(vars).map((k) => [k, Deno.env.get(k)]),
  );
  const set = (values: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
  };
  set(vars);
  try {
    fn();
  } finally {
    set(before);
  }
}

Deno.test("test plan: a fast run runs the fast set, a filter wins, full runs all", () => {
  const all = ["nox: a", "nox: b", "ssh: a", "ssh: b"];
  withEnv({ SWAMP_TESTS: "fast", F: undefined }, () => {
    assert.equal(mode(), "fast");
    assert.deepEqual(select(all, "F", ["nox: a", "ssh: a"]), [
      "nox: a",
      "ssh: a",
    ]);
    assert.throws(() => select(all, "F", ["nox: c"]), /not a scenario/);
  });
  withEnv({ SWAMP_TESTS: "fast", F: "b, ssh: a" }, () => {
    assert.deepEqual(select(all, "F", []), ["nox: b", "ssh: a", "ssh: b"]);
  });
  withEnv({ SWAMP_TESTS: undefined, F: undefined }, () => {
    assert.equal(mode(), "full");
    assert.deepEqual(select(all, "F", ["nox: a"]), all);
  });
  withEnv({ SWAMP_TESTS: "quick" }, () => {
    assert.throws(() => mode(), /fast or full/);
  });
});

Deno.test("test plan: a switch is on in a full run, off in a fast one, unless set", () => {
  withEnv({ SWAMP_TESTS: "fast", S: undefined }, () => {
    assert.equal(enabled("S"), false);
  });
  withEnv(
    { SWAMP_TESTS: "fast", S: "1" },
    () => assert.equal(enabled("S"), true),
  );
  withEnv({ SWAMP_TESTS: "full", S: undefined }, () => {
    assert.equal(enabled("S"), true);
  });
  withEnv({ SWAMP_TESTS: "full", S: "0" }, () => {
    assert.equal(enabled("S"), false);
  });
  withEnv({ S: "yes" }, () => assert.throws(() => enabled("S"), /0 or 1/));
});

Deno.test("test plan: shards hold every name once, balanced by cost, in order", () => {
  const costs = { a: 10, b: 9, c: 5, d: 4, e: 1 };
  const names = ["nox: a", "nox: b", "nox: c", "nox: d", "nox: e"];
  const shards = shard(names, 2, costs);
  assert.deepEqual(shards.flat().sort(), names);
  // Longest first, onto the lightest: a+d+e = 15, b+c = 14.
  assert.deepEqual(shards, [["nox: a", "nox: d", "nox: e"], [
    "nox: b",
    "nox: c",
  ]]);
  // No empty shard, and one shard is today's layout.
  assert.deepEqual(shard(["nox: a"], 3, costs), [["nox: a"]]);
  assert.deepEqual(shard(names, 1, costs), [names]);
  assert.deepEqual(shard([], 3, costs), []);
});

Deno.test("test plan: every sandboxed scenario has a recorded cost", () => {
  const bare = (name: string) => name.replace(/^\w+: /, "");
  for (const name of [...controllerNames, ...acceptanceNames, ...serveNames]) {
    assert(bare(name) in cost, "no cost for " + name);
  }
  for (const name of liveNames) {
    assert(bare(name) in liveCost, "no live cost for " + name);
  }
});
