// Connecting a provider on a fresh swamp that has none, with the tested swamp
// build and a fake Nox on loopback. See check_providers.ts. It needs that
// `swamp` in PATH, signed in, the pulled @swamp/ssh and the built app:
// `deno task acceptance:aster` builds it first.
import assert from "node:assert/strict";
import type { Step } from "./check_providers.ts";

const expected = [
  "a fresh swamp has no provider, and says how to get one",
  "the guide's own commands connect a provider",
  "the app's way connects one too, and a wrong token does not",
  "a credential is replaced only by one that works",
  "no token is in anything stored, logged or printed",
];

let started: Promise<{ steps: Step[]; stderr: string }> | undefined;
const run = () =>
  started ??= new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-read",
      "--allow-write",
      "--allow-env",
      "--allow-run",
      "--allow-net=127.0.0.1",
      new URL("check_providers.ts", import.meta.url).pathname,
    ],
    stdin: "null",
  }).output().then(({ stdout, stderr }) => ({
    steps: new TextDecoder().decode(stdout).split("\n")
      .filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Step),
    stderr: new TextDecoder().decode(stderr).slice(-3000),
  }));

for (const name of expected) {
  Deno.test("aster-providers: " + name, async () => {
    const { steps, stderr } = await run();
    const step = steps.find((s) => s.step === name);
    assert(step, "the step did not run:\n" + stderr);
    assert(step.ok, step.error);
  });
}
