/**
 * check-hosts runs every minute, so a run that a restart of serve interrupts
 * has nothing worth continuing: the next one checks everything again. serve
 * continues an interrupted run unless its workflow sets `autoContinue: false`
 * at the top level (it defaults to true), and skips the scheduled runs while
 * the continued one is in progress.
 */
import { assertStrictEquals } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";

type Workflow = {
  name: string;
  trigger?: { schedule?: string };
  autoContinue?: unknown;
};

Deno.test("check-hosts: serve doesn't continue an interrupted run; the next minute's run replaces it", async () => {
  const wf = parse(
    await Deno.readTextFile(
      new URL("./workflows/check-hosts.yaml", import.meta.url),
    ),
  ) as Workflow;
  assertStrictEquals(wf.name, "@ehazlett/nox/check-hosts");
  // The boolean: missing means true, and swamp's schema refuses a string.
  assertStrictEquals(wf.autoContinue, false);
  assertStrictEquals(wf.trigger?.schedule, "* * * * *");
});
