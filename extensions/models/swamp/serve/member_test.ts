// The real member helper against a real swamp, offline: check_member.ts in
// one bubblewrap sandbox. The pinned release archive is downloaded once from
// swamp's artifact store into ~/.cache/swamp-serve (checked by digest) when
// it is not there yet; everything else runs with no network.
// Set SERVE_MEMBER=0 to skip it.
import { assert } from "jsr:@std/assert@1.0.19";
import {
  type Evidence,
  pinnedArchive,
  runMemberCheck,
  type Step,
} from "./check_member.ts";
import { release } from "./state.ts";

Deno.test({
  name:
    "a real member: helper, pinned release, TLS, token auth, Hub join, smoke",
  ignore: Deno.env.get("SERVE_MEMBER") === "0",
  async fn() {
    const run = await runMemberCheck(await pinnedArchive());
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
    "a real member through sudo: helper install, files and commands as root",
  ignore: Deno.env.get("SERVE_MEMBER") === "0",
  async fn() {
    const run = await runMemberCheck(await pinnedArchive(), true);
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
