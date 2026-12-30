// The live acceptance suite: the eight first-milestone rows and the worker
// pool rows over the cluster's live mode (a real Hub serve running
// cluster-apply, the federation-to-vault join token route, a real member,
// real workers, the fake Nox API), through the swamp CLI and the shipped
// cluster-apply workflow, with the secret audit after every one.
// From the repository root:
//
//     deno task acceptance
//
// The rows run in bubblewrap sandboxes, spread over SWAMP_TEST_SHARDS of
// them, each with a Hub of its own. See check_live.ts, live_acceptance.ts and
// live_fixture.ts. ACCEPTANCE_SCENARIOS (a comma-separated list of row names,
// with or without the "live: " prefix) runs only those. ACCEPTANCE_LIVE=0
// leaves the live rows out and ACCEPTANCE_LIVE=1 runs them in a fast run
// (SWAMP_TESTS=fast), which otherwise has none; see ../test_plan.ts.
import assert from "node:assert/strict";
import {
  type LiveLine,
  liveNames,
  type LiveSummary,
  runLive,
} from "./check_live.ts";
import { liveAcceptance } from "./live_acceptance.ts";
import { enabled, filter, memberHost, mine } from "../test_plan.ts";

/** The one row that applies nothing, so has no join token. */
const planRow = "plan on an empty environment";
const only = filter("ACCEPTANCE_SCENARIOS");
const live = mine(
  "live",
  Deno.env.get("ACCEPTANCE_LIVE") === "0"
    ? []
    : liveNames.filter((name) =>
      only
        ? only.includes(name) || only.includes(name.replace(/^live: /, ""))
        : enabled("ACCEPTANCE_LIVE")
    ),
  // They run the pinned release as a member does.
  memberHost,
);
let liveStarted: ReturnType<typeof runLive> | undefined;
const liveRun = () => liveStarted ??= runLive(live);

for (const [scenario, { row }] of Object.entries(liveAcceptance)) {
  const name = "live: " + scenario;
  Deno.test({
    name: name + " [" + row + "]",
    ignore: !live.includes(name),
    async fn() {
      const run = await liveRun();
      const line = run.lines.find((l): l is LiveLine =>
        "name" in l && l.name === name
      );
      assert(line, "the row did not run:\n" + run.stderr.slice(-3000));
      assert(line.ok, line.error);
      assert(line.audit && line.audit.files > 100, "no audit after " + name);
      // Every apply it made says live, with the pinned release.
      for (const e of line.evidence ?? []) {
        if ("workflow" in e) continue;
        assert.equal(e.simulated, false);
        assert.equal(e.synthetic, false);
      }
    },
  });
}

Deno.test({
  name: "live: the secret audit is clean, with the Hub's vault, and finds " +
    "a planted secret",
  ignore: live.length === 0,
  async fn() {
    const run = await liveRun();
    const summaries = run.lines.filter((l): l is LiveSummary => "rig" in l);
    assert.equal(
      summaries.length,
      run.sandboxes,
      "an audit did not finish:\n" + run.stderr.slice(-3000),
    );
    for (const summary of summaries) {
      assert.deepEqual(summary.interfaces, ["lo"]);
      for (
        const secret of [
          "club",
          "signin",
          "key",
          "hub admin token",
          // Every row but the plan's joins a member.
          ...summary.names.some((n) => n !== "live: " + planRow)
            ? ["join token 1"]
            : [],
        ]
      ) assert(summary.secrets.includes(secret), secret);
      // Every key of the Hub's vaults is looked for.
      assert(summary.secrets.some((s) => s.startsWith("vault default/")));
      // Every worker's enrollment and server token, and the member serve's
      // admin token, once a pool row ran.
      if (summary.names.some((n) => n.includes("worker pools"))) {
        for (const kind of [" token", " server-token"]) {
          assert(
            summary.secrets.filter((s) =>
              s.startsWith("worker ") && s.endsWith(kind)
            ).length >=
              // The restore's row has two workers, the others four.
              (summary.names.some((n) =>
                  n.includes("worker pools") && !n.includes("restore")
                )
                ? 4
                : 2),
            "worker" + kind + "s were not looked for",
          );
        }
        assert(summary.secrets.some((s) => s.endsWith(" admin")));
      }
      if (summary.names.includes("live: credential handling")) {
        assert(summary.planted > 15, "no planted secret was looked for");
      }
    }
  },
});
