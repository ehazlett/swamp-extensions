// @ehazlett/swamp/federation against a real loopback Hub serve of the pinned
// swamp build, in a bubblewrap sandbox with no network, with the secret
// audit. See check_hub.ts. It needs what the harness needs: bubblewrap, the
// exact swamp build and a cached swamp sign-in. HUB_SERVE=0 skips it,
// HUB_SERVE=1 runs it in a fast run (SWAMP_TESTS=fast), which otherwise
// leaves it out; see ../test_plan.ts.
import assert from "node:assert/strict";
import { enabled, has, inSlot } from "../test_plan.ts";
import type { Step, Summary } from "./check_hub.ts";

const expected = [
  "hub repo: serve.yaml v2, federation.role hub, token auth",
  "mintToken puts the join token into the vault only",
  "listTokens records the unused token without plaintext",
  "a member serve joins the Hub with the vaulted token",
  "getMember and listMembers read the member's status",
  "getMember records an unknown member as null",
  "revokeToken revokes and deletes the vault key it minted",
  "revokeToken keeps a vault key rewritten since the mint",
  "mintToken into a missing vault mints nothing",
  "mintToken refuses a bad name and duration before minting",
  "removeMember removes the member; a repeat is a no-op",
  "secret audit: no token in anything stored or printed",
];

const on = enabled("HUB_SERVE") && has("federation hub");
let started: ReturnType<typeof inSlot> | undefined;
const run = () =>
  started ??= inSlot(new URL("./check_hub.ts", import.meta.url), []);
const lines = async () =>
  (await run()).stdout.split("\n").filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as Step | Summary);

for (const name of expected) {
  Deno.test({ name: "hub: " + name, ignore: !on }, async () => {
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

Deno.test({
  name:
    "hub: the audit looked for every token, offline, and found a planted one",
  ignore: !on,
}, async () => {
  const summary = (await lines()).find((l): l is Summary => "summary" in l);
  assert(summary, "no audit summary:\n" + (await run()).stderr.slice(-3000));
  assert.deepEqual(summary.interfaces, ["lo"]);
  assert.deepEqual(summary.hits, []);
  assert(summary.plantedFound);
  for (const secret of ["hub admin token", "join token m1", "join token m2"]) {
    assert(summary.secrets.includes(secret), secret);
  }
  assert(summary.files > 50 && summary.transcript > 100);
  assert.equal((await run()).code, 0);
});
