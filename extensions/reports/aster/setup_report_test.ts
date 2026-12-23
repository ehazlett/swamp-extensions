import assert from "node:assert/strict";
import { render, report } from "./setup_report.ts";

const at = new Date().toISOString();

Deno.test("render lists what is missing and the role step", () => {
  const md = render({
    complete: false,
    items: [{ what: "a | b", how: "c" }],
    manualSteps: ["one", "Set `federation.role: hub`"],
    reportedAt: at,
  });
  assert.match(md, /a \\\| b/);
  assert.match(md, /1\. one\n2\. Set/);
  assert.match(md, /federation:\n {2}role: hub/);
  // Another step alone does not show the role's settings.
  const other = render({
    complete: true,
    items: [],
    manualSteps: ["one"],
    reportedAt: at,
  });
  assert.doesNotMatch(other, /role: hub/);
});

Deno.test("render says when nothing is missing", () => {
  const md = render({
    complete: true,
    items: [],
    manualSteps: [],
    reportedAt: at,
  });
  assert.match(md, /Nothing is missing/);
  assert.doesNotMatch(md, /role: hub/);
});

function context(methodName: string, content: unknown) {
  return {
    modelType: "@ehazlett/aster/setup",
    modelId: "id",
    methodName,
    executionStatus: "succeeded" as const,
    dataHandles: [{ name: "missing", specName: "missing", version: 1 }],
    dataRepository: {
      getContent: () =>
        Promise.resolve(
          content === null
            ? null
            : new TextEncoder().encode(JSON.stringify(content)),
        ),
    },
  };
}

Deno.test("the report reads the missing record after report", async () => {
  const value = { complete: true, items: [], manualSteps: [], reportedAt: at };
  const out = await report.execute(context("report", value));
  assert.match(out.markdown, /Nothing is missing/);
  assert.deepEqual(out.json, value);
});

Deno.test("the report notes other methods and an unreadable record", async () => {
  const other = await report.execute(context("check", null));
  assert.match(other.markdown, /aster-setup check: succeeded/);
  const bad = await report.execute(context("report", { complete: "x" }));
  assert.match(bad.markdown, /could not be read/);
});
