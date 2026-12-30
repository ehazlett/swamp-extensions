import assert from "node:assert/strict";
import {
  costs,
  deal,
  enabled,
  has,
  mine,
  mode,
  part,
  select,
  shard,
  units,
  wholeCost,
} from "./test_plan.ts";
import { allNames as controllerNames } from "./cluster/check_controller.ts";
import { allNames as acceptanceNames } from "./cluster/check_acceptance.ts";
import { liveNames } from "./cluster/check_live.ts";
import { allNames as serveNames } from "./serve/check_serve.ts";
import { rowNames as environmentNames } from "../aster/check_environment.ts";

/** Run fn with the given variables set (undefined: unset), then restore. */
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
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
    return fn();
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
  const five = { a: 10, b: 9, c: 5, d: 4, e: 1 };
  const names = ["nox: a", "nox: b", "nox: c", "nox: d", "nox: e"];
  const shards = shard(names, 2, five);
  assert.deepEqual(shards.flat().sort(), names);
  // Longest first, onto the lightest: a+d+e = 15, b+c = 14.
  assert.deepEqual(shards, [["nox: a", "nox: d", "nox: e"], [
    "nox: b",
    "nox: c",
  ]]);
  // No empty shard, and one shard is today's layout.
  assert.deepEqual(shard(["nox: a"], 3, five), [["nox: a"]]);
  assert.deepEqual(shard(names, 1, five), [names]);
  assert.deepEqual(shard([], 3, five), []);
});

const suites = {
  controller: controllerNames,
  acceptance: acceptanceNames,
  serve: serveNames,
  live: liveNames,
  environment: environmentNames,
};

Deno.test("test plan: every sandboxed scenario has a recorded cost, and no other has", () => {
  const bare = (name: string) => name.replace(/^\w+: /, "");
  for (const [suite, names] of Object.entries(suites)) {
    assert.deepEqual(
      Object.keys(costs[suite as keyof typeof suites]).sort(),
      // The environment rows have a cost per rig: not each is on both.
      [...new Set(suite === "environment" ? names : names.map(bare))].sort(),
      suite,
    );
  }
});

Deno.test("test plan: every check is in exactly one part of a run over hosts", () => {
  const run = () => [
    ...Object.entries(suites).flatMap(([suite, names]) =>
      mine(suite as keyof typeof suites, names, true).map((n) =>
        suite + "/" + n
      )
    ),
    ...(Object.keys(wholeCost) as (keyof typeof wholeCost)[])
      .filter((check) => has(check, true)),
  ];
  const all = withEnv({ SWAMP_TEST_PART: undefined }, run);
  for (const count of [1, 2, 3, 5]) {
    const parts = Array.from(
      { length: count },
      (_, i) => withEnv({ SWAMP_TEST_PART: i + 1 + "/" + count }, run),
    );
    assert.deepEqual(parts.flat().sort(), [...all].sort(), count + " parts");
    assert(parts.every((p) => p.length > 0), count + " parts");
  }
  // Even: no part has over a tenth more than its share.
  const cost = units();
  const total = Object.values(cost).reduce((a, b) => a + b);
  for (const names of deal(3)) {
    const sum = names.reduce((a, n) => a + cost[n], 0);
    assert(sum < total / 3 * 1.1, String(sum));
  }
  // A check nobody dealt would be in no part: refused instead.
  withEnv({ SWAMP_TEST_PART: "1/3" }, () => {
    assert.throws(() => mine("serve", ["new"], true), /no cost for serve\/new/);
  });
  for (const bad of ["0/3", "4/3", "2", "a/b"]) {
    withEnv(
      { SWAMP_TEST_PART: bad },
      () => assert.throws(() => part(), /<part>\/<parts>/),
    );
  }
});
