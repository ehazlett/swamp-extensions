// The offline acceptance suite: the eight first-milestone scenarios and the
// worker pool rows, each against both providers in simulation, through the
// swamp CLI and the shipped cluster-apply workflow, with the secret audit
// after every one. live_acceptance_test.ts runs them again over the
// cluster's live mode. From the repository root:
//
//     deno task acceptance
//
// The scenarios run in bubblewrap sandboxes, each provider's spread over
// SWAMP_TEST_SHARDS of them. See check_acceptance.ts, acceptance.ts,
// audit.ts, fixture.ts and rigs.ts. Set ACCEPTANCE_SCENARIOS to a
// comma-separated list of scenario names (with or without the "<rig>: "
// prefix) to run only those. A fast run (SWAMP_TESTS=fast) runs the fast set
// below; see ../test_plan.ts.
import assert from "node:assert/strict";
import { acceptance } from "./acceptance.ts";
import { Audit, encodedForms, generateTlsKey, WHOLE_KEY } from "./audit.ts";
import {
  allNames,
  caseName,
  kinds,
  type Line,
  runCases,
  type Summary,
} from "./check_acceptance.ts";
import { liveAcceptance } from "./live_acceptance.ts";
import { mine, select } from "../test_plan.ts";

/** The fast run's: the first row, on both providers. */
const fastSet = kinds.map((kind) =>
  caseName(kind, "plan on an empty environment")
);
const names = mine(
  "acceptance",
  select(allNames, "ACCEPTANCE_SCENARIOS", fastSet),
);
let started: ReturnType<typeof runCases> | undefined;
const sandboxed = () => started ??= runCases(names);

for (const kind of kinds) {
  for (const [scenario, { row }] of Object.entries(acceptance)) {
    const name = caseName(kind, scenario);
    Deno.test({
      name: name + " [" + row + "]",
      ignore: !names.includes(name),
      async fn() {
        const run = await sandboxed();
        const line = run.lines.find((l): l is Line =>
          "name" in l && l.name === name
        );
        assert(line, "the scenario did not run:\n" + run.stderr.slice(-3000));
        assert(line.ok, line.error);
        // The audit ran after it, and read what the runs left.
        assert(line.audit && line.audit.files > 100, "no audit after " + name);
      },
    });
  }
}

Deno.test({
  name: "the secret audit is clean, finds a planted secret, and nothing " +
    "left loopback",
  ignore: names.length === 0,
  async fn() {
    const run = await sandboxed();
    const summaries = run.lines.filter((l): l is Summary => "rig" in l);
    assert.equal(
      summaries.length,
      run.sandboxes,
      "an audit did not finish:\n" + run.stderr.slice(-3000),
    );
    for (const summary of summaries) {
      // The sandbox has its own loopback and no other interface.
      assert.deepEqual(summary.interfaces, ["lo"]);
      for (const secret of ["join", "club", "signin", "key", "fleet key"]) {
        assert(summary.secrets.includes(secret), secret);
      }
      if (
        summary.names.includes(caseName(summary.rig, "credential handling"))
      ) {
        assert(summary.planted > 20, "no planted secret was looked for");
      }
    }
  },
});

Deno.test("every row runs against both providers, and the live rows cover the first milestone and pools", () => {
  const milestone = [
    "plan on an empty environment",
    "first apply",
    "repeat apply",
    "lost create response",
    "interrupted bootstrap",
    "unowned machine with the same name",
    "Hub unavailable",
    "credential handling",
  ];
  assert.deepEqual(Object.keys(acceptance), [
    ...milestone,
    "plan with worker pools",
    "first apply with worker pools",
    "repeat apply reuses every worker",
    "step placed on the wrong pool",
    "two clusters in parallel over shared behaviors",
    "three clusters in parallel with calls longer than the lock wait",
    "a worker that cannot reach the serve",
    "scale through its workflow and cancelled midway",
    "drift report and repair through their workflows",
    "credential handling with worker tokens",
  ]);
  assert.deepEqual(kinds, ["nox", "ssh"]);
  // No row is left out for a provider.
  assert.equal(allNames.length, 36);
  // Live: the eight, the pool rows that need real workers, and what only a
  // real member can show of a backup, an upgrade and a rotation.
  assert.deepEqual(Object.keys(liveAcceptance), [
    ...milestone,
    "first apply with worker pools",
    "repeat apply reuses every worker",
    "backup and restore on the same machine",
    "restore onto a new machine",
    "restore with worker pools",
    "destroy with a final backup",
    "upgrade to another build",
    "an upgrade whose serve fails goes back",
    "an upgrade with a worker that does not come back",
    "an upgrade stopped at each step goes on",
    "an upgrade stopped at each step on its way back",
    "rotate every credential",
    "a rotation whose serve fails goes back",
    "a rotation with a worker that is offline",
    "a rotation stopped at each step goes on",
  ]);
});

Deno.test("the audit finds a secret raw, by line and encoded at any offset", async () => {
  const token = crypto.randomUUID() + crypto.randomUUID();
  const key = await generateTlsKey();
  const audit = new Audit();
  audit.add("token", token);
  audit.add("key", key);
  assert.equal(audit.find("nothing here"), null);
  assert.equal(audit.find(crypto.randomUUID()), null);
  assert.equal(audit.find("x" + token + "y")?.secret, "token");
  for (const before of ["", "a", "ab", "abc", "abcd"]) {
    for (const after of ["", "z", "zy", "zyx"]) {
      const block = btoa(before + token + after);
      assert.equal(audit.find(block)?.form, "base64", before + "|" + after);
      const url = block.replaceAll("+", "-").replaceAll("/", "_");
      assert.equal(audit.find(url)?.secret, "token");
    }
  }
  // The forms hold no character that depends on a neighbouring byte.
  for (const form of encodedForms(token)) {
    assert(/^[A-Za-z0-9+/_-]+$/.test(form) && form.length > 80);
  }
  // A key: whole, JSON-escaped, one line of it, re-wrapped, and encoded.
  assert.equal(audit.find(key)?.secret, "key");
  assert.equal(audit.find(JSON.stringify({ key }))?.secret, "key");
  assert.equal(audit.find(key.split("\n")[2])?.form, "one line");
  const body = key.split("\n").slice(1, -2).join("");
  const rewrapped = body.match(/.{1,48}/g)!;
  assert.equal(audit.find(rewrapped[0]), null);
  assert.equal(audit.find(rewrapped.join("\n"))?.form, "lines joined");
  assert.equal(audit.find(rewrapped.join("\\n"))?.form, "lines joined");
  assert.equal(audit.find(btoa("  " + key))?.form, "base64");
  // A failure names the secret and never holds it.
  assert.throws(() => audit.check("x" + token, "a file"), (e: Error) => {
    assert.match(e.message, /^secret audit: token \(raw\) is in a file$/);
    return audit.find(e.message) === null;
  });
  assert.throws(() => audit.add("short", "abc"), /too short/);
});

Deno.test("a whole private key is recognised, its name alone is not", async () => {
  const key = await generateTlsKey();
  assert(WHOLE_KEY.test(key));
  assert(WHOLE_KEY.test(JSON.stringify({ key })));
  assert(!WHOLE_KEY.test("-----BEGIN PRIVATE KEY-----"));
  assert(
    !WHOLE_KEY.test(
      "a file that says -----BEGIN OPENSSH PRIVATE KEY----- and goes on " +
        "in prose for more than a hundred and twenty characters, as a README " +
        "that explains what a private key looks like would",
    ),
  );
  // The public preamble of every OpenSSH key, as a sample in a test.
  assert(
    !WHOLE_KEY.test(
      '"b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtz",\n' +
        '"c2gtZWQyNTUxOQAAACB"',
    ),
  );
});
