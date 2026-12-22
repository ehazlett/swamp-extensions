// The serve scenarios, offline. They run in one bubblewrap sandbox against the
// harness sshd, through the pinned @swamp/ssh inside a scratch swamp repo:
// see check_serve.ts, scenarios.ts and deliver_scenarios.ts (deliverSecret).
// Each scenario has its own test here. They are spread over SWAMP_TEST_SHARDS
// sandboxes. Set SERVE_SCENARIOS to a comma-separated list of names to run
// only those. A fast run (SWAMP_TESTS=fast) runs the fast set below; see
// ../test_plan.ts.
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { allNames, type Line, runScenarios } from "./check_serve.ts";
import { pieces } from "./install.ts";
import { release } from "./serve.ts";
import { scenarios } from "./scenarios.ts";
import { mine, select } from "../test_plan.ts";

/** The fast run's: a bootstrap scenario and a delivery, both cheap. */
const fastSet = [
  "claim lost between writes, checkpoint binding and input validation",
  "replace a file atomically and leave nothing beside it",
];
const names = mine("serve", select(allNames, "SERVE_SCENARIOS", fastSet));
let started: ReturnType<typeof runScenarios> | undefined;
const sandboxed = () => started ??= runScenarios(names);

for (const name of allNames) {
  Deno.test({
    name,
    ignore: !names.includes(name),
    async fn() {
      const run = await sandboxed();
      const line = run.lines.find((l): l is Line =>
        "name" in l && l.name === name
      );
      assert(line, "the scenario did not run:\n" + run.stderr.slice(-3000));
      assert(line.ok, line.error);
    },
  });
}

Deno.test({
  name: "no secret is in swamp's data, logs or output after the scenarios",
  ignore: names.length === 0,
  async fn() {
    const run = await sandboxed();
    // The scan is the last thing each sandbox does, after every scenario.
    const scans = run.lines.filter((l) => "scan" in l);
    assertEquals(
      scans.length,
      run.sandboxes,
      "a secret scan did not finish:\n" + run.stderr.slice(-3000),
    );
    assert(scans.some((s) => s.logins > 0), "nothing logged in over SSH");
  },
});

Deno.test("every scenario of the guest-agent suite is still covered", () => {
  // 21 over SSH, and "bounded transfers" below, which needs no transport.
  assertEquals(Object.keys(scenarios).length, 21);
});

Deno.test("bounded transfers preserve every byte of the release", () => {
  const parts = pieces(new Uint8Array(release.archiveSize));
  assertEquals(parts.map((p) => p.length), [52428800, 47630737]);
  assertEquals(parts[1].byteOffset, parts[0].length);
  assert(parts.every((p) => p.length <= 64 * 1024 * 1024));
  assertEquals(release.binarySize, 298779560);
});
