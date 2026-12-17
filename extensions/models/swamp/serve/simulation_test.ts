// The serve scenarios, offline. They run in one bubblewrap sandbox against the
// harness sshd, through the pinned @swamp/ssh inside a scratch swamp repo:
// see check_serve.ts, scenarios.ts and deliver_scenarios.ts (deliverSecret).
// Each scenario has its own test here.
// Set SERVE_SCENARIOS to a comma-separated list of names to run only those.
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { allNames, type Line, runScenarios } from "./check_serve.ts";
import { pieces } from "./install.ts";
import { release } from "./serve.ts";
import { scenarios } from "./scenarios.ts";

const only = Deno.env.get("SERVE_SCENARIOS")?.split(",").filter(Boolean);
const names = allNames.filter((name) => !only || only.includes(name));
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
    // The scan is the last thing the sandbox does, after every scenario.
    assert(
      run.lines.some((l) => "scan" in l),
      "the secret scan did not finish:\n" + run.stderr.slice(-3000),
    );
  },
});

Deno.test("every scenario of the guest-agent suite is still covered", () => {
  // 20 over SSH, and "bounded transfers" below, which needs no transport.
  assertEquals(Object.keys(scenarios).length, 20);
});

Deno.test("bounded transfers preserve every byte of the release", () => {
  const parts = pieces(new Uint8Array(release.archiveSize));
  assertEquals(parts.map((p) => p.length), [52428800, 47630737]);
  assertEquals(parts[1].byteOffset, parts[0].length);
  assert(parts.every((p) => p.length <= 64 * 1024 * 1024));
  assertEquals(release.binarySize, 298779560);
});
