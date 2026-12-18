// The fresh-swamp acceptance of @ehazlett/aster/aster-setup, with the pinned
// swamp build in a bubblewrap sandbox with no network, and the secret audit.
// See check_setup.ts. It needs what the harness needs (bubblewrap, the exact
// swamp build, a cached swamp sign-in, the pulled @swamp/ssh) and the built
// app: `deno task acceptance:aster` builds it first.
import assert from "node:assert/strict";
import { sandbox } from "../provider/contract/ssh_harness.ts";
import type { Step, Summary } from "./check_setup.ts";

const expected = [
  "a fresh swamp gets @ehazlett/aster and two providers from a local source",
  "aster-setup checks, creates by type, and prints the role change as manual",
  "the person sets federation.role hub and restarts the serve",
  "swamp app approve @ehazlett/aster, and the cluster list is empty",
  "a repeat aster-setup changes nothing",
  "secret audit: no token or vault value in anything stored or printed",
];

let started: ReturnType<typeof sandbox> | undefined;
const run = () =>
  started ??= sandbox(new URL("./check_setup.ts", import.meta.url));
const lines = async () =>
  (await run()).stdout.split("\n").filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as Step | Summary);

for (const name of expected) {
  Deno.test("aster-setup: " + name, async () => {
    const result = await run();
    const step = (await lines()).find((l): l is Step =>
      "step" in l && l.step === name
    );
    assert(
      step,
      "the step did not run:\n" + result.stdout.slice(-3000) +
        result.stderr.slice(-3000),
    );
    assert(step.ok, step.error);
  });
}

Deno.test("aster-setup: the audit looked for every secret, offline, and found a planted one", async () => {
  const summary = (await lines()).find((l): l is Summary => "summary" in l);
  assert(summary, "no audit summary:\n" + (await run()).stderr.slice(-3000));
  assert.deepEqual(summary.interfaces, ["lo"]);
  assert.deepEqual(summary.hits, []);
  assert(summary.plantedFound);
  assert.deepEqual(summary.secrets.sort(), ["admin token", "vault value"]);
  assert(summary.files > 50 && summary.transcript > 100);
  assert.equal((await run()).code, 0);
});
