// The environment acceptance (check_environment.ts): three clusters of three
// machines each through aster-environment-apply, stopped, failed, refused,
// raced and repeated, in the cluster package's sandboxes. Part of the swamp
// package suite, because its rows are of the same bench and take minutes:
//
//     deno task test:swamp        # the plan row
//     deno task test:swamp:full   # every row
//
// ENVIRONMENT_SCENARIOS (comma-separated row names, with or without the
// "<rig>: " prefix) runs only those. See ../swamp/test_plan.ts.
import assert from "node:assert/strict";
import { mine, select } from "../swamp/test_plan.ts";
import { rowNames, rowTitle, runRows } from "./check_environment.ts";

const names = mine(
  "environment",
  select(rowNames, "ENVIRONMENT_SCENARIOS", ["nox: nine machines planned"]),
);
let started: ReturnType<typeof runRows> | undefined;
const sandboxed = () => started ??= runRows(names);

for (const name of rowNames) {
  Deno.test({
    name: "environment: " + name + " [" + rowTitle(name) + "]",
    ignore: !names.includes(name),
    async fn() {
      const run = await sandboxed();
      const line = run.lines.find((l) => l?.name === name);
      assert(line, "the row did not run:\n" + run.stderr.slice(-4000));
      assert(line.ok, line.error);
      // The audit ran after it, over what the runs left and printed.
      assert(line.audit && line.audit.files > 100 && line.audit.printed > 1000);
    },
  });
}
