// The offline acceptance suite: the eight first-milestone scenarios and the
// worker pool rows, each against both providers in simulation, and again
// over the cluster's live mode (a real Hub serve running cluster-apply, the
// federation-to-vault join token route, a real member, real workers, the
// fake Nox API), through the swamp CLI and the shipped cluster-apply
// workflow, with the secret audit after every one.
// From the repository root:
//
//     deno task acceptance
//
// The scenarios run in bubblewrap sandboxes, one for each provider and one
// for the live rows. See check_acceptance.ts, acceptance.ts, audit.ts,
// fixture.ts and rigs.ts, and check_live.ts, live_acceptance.ts and
// live_fixture.ts. Set ACCEPTANCE_SCENARIOS to a comma-separated list of
// scenario names (with or without the "<rig>: " prefix, "live" for the live
// rows) to run only those. ACCEPTANCE_LIVE=0 leaves the live rows out.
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
import {
  type LiveLine,
  liveNames,
  type LiveSummary,
  runLive,
} from "./check_live.ts";
import { liveAcceptance } from "./live_acceptance.ts";

const only = Deno.env.get("ACCEPTANCE_SCENARIOS")?.split(",").filter(Boolean);
const names = allNames.filter((name) =>
  !only || only.includes(name) || only.includes(name.replace(/^\w+: /, ""))
);
let started: ReturnType<typeof runCases> | undefined;
const sandboxed = () => started ??= runCases(names);
const liveOn = Deno.env.get("ACCEPTANCE_LIVE") !== "0";
const live = liveNames.filter((name) =>
  liveOn &&
  (!only || only.includes(name) || only.includes(name.replace(/^live: /, "")))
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
    const summary = run.lines.find((l): l is LiveSummary => "rig" in l);
    assert(summary, "the audit did not finish:\n" + run.stderr.slice(-3000));
    assert.deepEqual(summary.interfaces, ["lo"]);
    for (
      const secret of [
        "club",
        "signin",
        "key",
        "hub admin token",
        "join token 1",
      ]
    ) assert(summary.secrets.includes(secret), secret);
    // Every key of the Hub's vaults is looked for.
    assert(summary.secrets.some((s) => s.startsWith("vault default/")));
    // Every worker's enrollment and server token, and the member serve's
    // admin token, once a pool row ran.
    if (live.some((n) => n.includes("worker pools"))) {
      for (const kind of [" token", " server-token"]) {
        assert(
          summary.secrets.filter((s) =>
            s.startsWith("worker ") && s.endsWith(kind)
          ).length >= 4,
          "worker" + kind + "s were not looked for",
        );
      }
      assert(summary.secrets.some((s) => s.endsWith(" admin")));
    }
    if (live.includes("live: credential handling")) {
      assert(summary.planted > 15, "no planted secret was looked for");
    }
  },
});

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
      if (names.includes(caseName(summary.rig, "credential handling"))) {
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
    "credential handling with worker tokens",
  ]);
  assert.deepEqual(kinds, ["nox", "ssh"]);
  // No row is left out for a provider.
  assert.equal(allNames.length, 26);
  // Live: the eight, and the pool rows that need real workers.
  assert.deepEqual(Object.keys(liveAcceptance), [
    ...milestone,
    "first apply with worker pools",
    "repeat apply reuses every worker",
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
