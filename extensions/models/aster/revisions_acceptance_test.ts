// The revisions acceptance (check_revisions.ts): a standalone and a
// distributed spec through aster-revisions and the shipped Aster workflows,
// on each simulated provider rig and in the cluster's live mode, in the
// cluster package's sandboxes; and two clusters through the environment
// workflows ("nox: environment"). From the repository root:
//
//     deno task acceptance:aster
//
// ASTER_SCENARIOS (comma-separated row names, such as "nox: standalone" or
// "live: distributed") runs only those.
import assert from "node:assert/strict";
import { filter, linux, memberHost } from "../swamp/test_plan.ts";
import {
  type RowLine,
  rowNames,
  rowTitle,
  runRows,
} from "./check_revisions.ts";

const only = filter("ASTER_SCENARIOS");
const names = only ? rowNames.filter((n) => only.includes(n)) : rowNames;
let started: ReturnType<typeof runRows> | undefined;
const sandboxed = () => started ??= runRows(names);

for (const name of rowNames) {
  Deno.test({
    name: "revisions: " + name + " [" + rowTitle(name) + "]",
    // A live row runs the pinned release as a member does.
    ignore: !(name.startsWith("live: ") ? memberHost : linux) ||
      !names.includes(name),
    async fn() {
      const run = await sandboxed();
      const line = run.lines.find((l): l is RowLine =>
        typeof l === "object" && l !== null && "name" in l && l.name === name
      );
      assert(line, "the row did not run:\n" + run.stderr.slice(-4000));
      assert(line.ok, line.error);
      assert(line.audited && line.audited > 10, "no audit after " + name);
      // Every apply it recorded says which mode it ran in.
      const live = name.startsWith("live: ");
      assert(line.runs && line.runs.length > 0);
      for (const r of line.runs) {
        if (r.status !== "refused") assert.equal(r.simulated, !live);
      }
    },
  });
}
