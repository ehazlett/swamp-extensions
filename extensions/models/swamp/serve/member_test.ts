// The real member helper against a real swamp, offline: check_member.ts in
// one bubblewrap sandbox. The pinned release archive is downloaded once from
// swamp's artifact store into ~/.cache/swamp-serve (checked by digest) when
// it is not there yet; everything else runs with no network.
// The three real members run side by side, each in a sandbox of its own.
// SERVE_MEMBER=0 skips them, SERVE_MEMBER=1 runs them in a fast run
// (SWAMP_TESTS=fast), which otherwise has none; see ../test_plan.ts.
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import {
  type Evidence,
  pinnedArchive,
  runMemberCheck,
  type Step,
} from "./check_member.ts";
import { release } from "./state.ts";
import { enabled, has } from "../test_plan.ts";

const on = enabled("SERVE_MEMBER");
/** Each member's options, and whether this part of the run has it. */
const checks = {
  plain: { on: on && has("member"), options: {} },
  sudo: {
    on: on && has("member through sudo"),
    options: { sudo: true, renew: true },
  },
  remote: {
    on: on && has("member switched to remote-only"),
    options: { sudo: true, remote: true },
  },
};
type Run = ReturnType<typeof runMemberCheck>;
let runs: Partial<Record<keyof typeof checks, Run>> | undefined;
/** This part's members, started together the first time one is asked for. */
function member(name: keyof typeof checks): Run {
  if (!runs) {
    runs = {};
    const archive = pinnedArchive();
    for (const [key, check] of Object.entries(checks)) {
      if (!check.on) continue;
      const run = archive.then((a) => runMemberCheck(a, check.options));
      // Each test awaits its own; none goes unhandled meanwhile.
      run.catch(() => {});
      runs[key as keyof typeof checks] = run;
    }
  }
  return runs[name]!;
}

Deno.test({
  name:
    "a real member: helper, pinned release, TLS, token auth, Hub join, smoke",
  ignore: !checks.plain.on,
  async fn() {
    const run = await member("plain");
    const steps = run.lines.filter((l): l is Step => "step" in l);
    for (const s of steps) assert(s.ok, s.step + ": " + s.error);
    const evidence = run.lines.find((l): l is Evidence => "evidence" in l);
    assert(
      evidence,
      "the check did not finish:\n" + run.stdout.slice(-3000) +
        run.stderr.slice(-3000),
    );
    assert(!evidence.simulated && evidence.version === release.version);
    assert(evidence.memberId && evidence.instanceId && evidence.runId);
    // One execution may make 100 @swamp/ssh calls.
    assert(evidence.sshCalls.first < 80, JSON.stringify(evidence.sshCalls));
    assert(steps.length >= 8);
  },
});

Deno.test({
  name:
    "a real member through sudo, and a join token renewed after a Hub outage",
  ignore: !checks.sudo.on,
  async fn() {
    const run = await member("sudo");
    const steps = run.lines.filter((l): l is Step => "step" in l);
    for (const s of steps) assert(s.ok, s.step + ": " + s.error);
    const evidence = run.lines.find((l): l is Evidence => "evidence" in l);
    assert(
      evidence,
      "the check did not finish:\n" + run.stdout.slice(-3000) +
        run.stderr.slice(-3000),
    );
    assert(evidence.memberId && evidence.instanceId && evidence.runId);
    assert(steps.length >= 8);
    // The renewed token was audited too.
    assert(evidence.secrets.includes("join token 2"), evidence.secrets.join());
  },
});

Deno.test("the helper is valid sh, with the layout written in, quoted", async () => {
  const { memberHelper } = await import("./member_helper.ts");
  const script = memberHelper({
    root: "/var/lib/swamp-serve",
    owner: "swamp",
    helper: "/usr/local/libexec/swamp-serve-helper",
  });
  assert(script.includes("ROOT='/var/lib/swamp-serve'"));
  assert(script.includes("UNITS='/etc/systemd/system'"));
  assert(!script.includes("@ROOT@") && !script.includes("\\${"));
  const checked = await new Deno.Command("sh", {
    args: ["-n", "-c", script],
  }).output();
  assert(checked.success, new TextDecoder().decode(checked.stderr));
  let refused = false;
  try {
    memberHelper({ root: "/x'; rm -rf /", owner: "swamp", helper: "/h" });
  } catch {
    refused = true;
  }
  assert(refused, "a layout with quotes is refused");
});

Deno.test("the helpers earlier releases shipped are frozen, and none is the current one", async () => {
  const { helperPayload } = await import("./member_helper.ts");
  const { previousHelperDigests } = await import(
    "./member_helper_previous.ts"
  );
  const layout = {
    root: "/var/lib/swamp-serve",
    owner: "swamp",
    helper: "/usr/local/libexec/swamp-serve-helper",
  };
  const digests = await previousHelperDigests(layout);
  // 2026.12.19.1; 2026.12.20.1 to 2026.12.21.2; 2026.12.22.1 and .2.
  assertEquals(digests, [
    "b4f883154065fe46487aeffcddbedfbad6fda281ae8949c5b9f7fdeffa51ef65",
    "38e6288bd404068e0217786473b0e6ff66862c11557afdfefba82316639855fd",
    "31ab8f7f35fe3065a8a7620a7514664b070615b84f7ab04e2622d258cef15238",
  ]);
  // A changed helper needs the one it replaces added there, or no member
  // that runs it can be reached again.
  assert(!digests.includes((await helperPayload(layout)).sha256));
});

Deno.test("the helper leaves the login directory before it runs anything", async () => {
  // Under sudo (or a root login) the working directory is the login user's,
  // 0700: the service account's swamp cannot read it.
  const { memberHelper } = await import("./member_helper.ts");
  const dir = await Deno.makeTempDir();
  try {
    const me = new TextDecoder().decode(
      (await new Deno.Command("id", { args: ["-un"] }).output()).stdout,
    ).trim();
    const root = dir + "/root";
    const scope = "a".repeat(64);
    await Deno.mkdir(root, { mode: 0o700 });
    await Deno.chmod(root, 0o700);
    await Deno.writeTextFile(root + "/.scope", scope, { mode: 0o600 });
    // A swamp that answers only when started in /.
    await Deno.writeTextFile(
      root + "/swamp.new",
      '#!/bin/sh\n[ "$(pwd) $*" = "/ version --json" ] &&\n' +
        'printf \'{\\n  "version": "1.2.3"\\n}\\n\'\n',
      { mode: 0o755 },
    );
    const helper = dir + "/helper";
    await Deno.writeTextFile(
      helper,
      memberHelper({ root, owner: me, helper }),
      { mode: 0o700 },
    );
    await Deno.mkdir(dir + "/login");
    const out = await new Deno.Command("sh", {
      args: [
        helper,
        scope,
        "version",
        root + "/swamp.new",
        "--version",
      ],
      cwd: dir + "/login",
    }).output();
    assert(out.success, new TextDecoder().decode(out.stdout));
    assert(new TextDecoder().decode(out.stdout).trim() === '"swamp 1.2.3"');
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name:
    "a 2026.12.19.1 member switched in place to remote-only: listener, worker, placed smoke",
  ignore: !checks.remote.on,
  async fn() {
    // Through sudo, as demo-lab-01 is reached: the old helper is replaced
    // by the root shell, after it checked the old one's digest.
    const run = await member("remote");
    const steps = run.lines.filter((l): l is Step => "step" in l);
    for (const s of steps) assert(s.ok, s.step + ": " + s.error);
    const evidence = run.lines.find((l): l is Evidence => "evidence" in l);
    assert(
      evidence,
      "the check did not finish:\n" + run.stdout.slice(-3000) +
        run.stderr.slice(-3000),
    );
    assert(evidence.secrets.includes("worker token"), evidence.secrets.join());
    for (
      const name of [
        "an unplaced step is refused under remote-only",
        "smoke: placed on the worker by its label, read back by run ID",
        "a second in-place bootstrap changes nothing",
      ]
    ) assert(steps.some((s) => s.step === name), name);
  },
});
