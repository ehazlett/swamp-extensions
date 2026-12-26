import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { choose } from "./_lib/simulator.ts";
import { pictureName, swiftTestCounter, testMatches } from "./_lib/results.ts";
import { redactor, run, type Tools } from "./_lib/tools.ts";
import { holders, poll, takeSession } from "./_lib/session.ts";
import { RUN_A, RUN_B, withMac } from "./_lib/fake_testing.ts";

const log = { info() {}, warning() {} };
const tools = (over: Partial<Tools> = {}): Tools => ({
  env: {},
  timeoutMinutes: 1,
  log,
  redact: (s) => s,
  ...over,
});

Deno.test("redactor: hides a secret, cut short too, and a short run stays", () => {
  const r = redactor(["abcdefghijkl", 'quote"inside']);
  assertEquals(r("x abcdefghijkl y"), "x [redacted] y");
  assertEquals(r("Type 'abcdefghi...'"), "Type '[redacted]...'");
  assertEquals(r("abcdefg"), "abcdefg");
  assertEquals(r('quote\\"inside'), "[redacted]");
  assertEquals(r("abcdefghijklabcdefghijkl"), "[redacted][redacted]");
});

Deno.test("run: a failure gives the last lines, redacted", async () => {
  const e = await assertRejects(() =>
    run("tool", "/bin/sh", ["-c", "echo supersecret; exit 3"], {
      ...tools(),
      redact: redactor(["supersecret"]),
    })
  );
  assertEquals(
    (e as Error).message,
    "tool failed (exit 3); its last lines:\n[redacted]",
  );
});

Deno.test("run: cancelled, a tool that ignores SIGTERM is killed", async () => {
  await withMac(async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 200);
    const from = Date.now();
    await assertRejects(
      () =>
        run("tool", "/usr/bin/perl", [
          "-e",
          "$SIG{TERM}='IGNORE'; sleep 1 for 1..30",
        ], tools({ signal: stop.signal })),
      Error,
      "was cancelled",
    );
    assert(Date.now() - from < 10_000);
  });
});

Deno.test("swift test's totals: XCTest's last, plus Swift Testing's", () => {
  const c = swiftTestCounter();
  c.line("\t Executed 2 tests, with 0 failures (0 unexpected) in 0.1 seconds");
  c.line("\t Executed 5 tests, with 0 failures (0 unexpected) in 0.1 seconds");
  c.line("Test run with 3 tests in 1 suite passed after 0.001 seconds.");
  assertEquals(c.counts(), { ran: 8, skipped: 0 });
});

Deno.test("swift test's skipped tests are not among those that ran", () => {
  const c = swiftTestCounter();
  c.line("Test Case '-[Kit.A b]' skipped (0.1 seconds).");
  c.line(
    "\t Executed 5 tests, with 1 test skipped and 0 failures (0 unexpected)",
  );
  c.line(
    "\t Executed 6 tests, with 2 tests skipped and 0 failures (0 unexpected)",
  );
  c.line("➜ Test needsAServer() skipped.");
  c.line('➜ Test "needs a key" skipped: "there is none"');
  c.line('✔ Test "what is skipped." passed after 0.001 seconds.');
  c.line("✔ Test run with 4 tests in 1 suite passed after 0.001 seconds.");
  assertEquals(c.counts(), { ran: 6, skipped: 4 });
});

Deno.test("a filter names a target, a suite or a test, nested or not", () => {
  const t = { target: "T", suites: ["S", "In"], name: "a(_:)", result: "" };
  for (const f of ["T", "T/S", "T/S/In", "T/S/In/a", "T/S/In/a(_:)"]) {
    assert(testMatches(f, t), f);
  }
  for (const f of ["U", "T/In", "T/S/In/b", "T/S/In/a/x"]) {
    assert(!testMatches(f, t), f);
  }
});

Deno.test("a picture's name is safe, less what Xcode adds", () => {
  assertEquals(pictureName("Home Screen_0_0A1B2C3D-11.png"), "home-screen");
  assertEquals(pictureName("../../x.png"), "x");
});

Deno.test("simulator: the newest by default, or the one asked for", () => {
  const types = ["iPhone 9", "iPhone 17 Pro", "iPhone 17", "iPad Air"]
    .map((name) => ({ name, identifier: name }));
  const rt = (version: string, isAvailable = true) => ({
    identifier: version,
    version,
    platform: "iOS",
    isAvailable,
    supportedDeviceTypes: types,
  });
  const all = [rt("26.10"), rt("26.5"), rt("18.6"), rt("27.0", false)];
  const any = choose(all, { os: "", device: "" });
  assertEquals([any.os, any.device], ["26.10", "iPhone 17"]);
  const own = choose(all, { os: "18", device: "iPad Air" });
  assertEquals([own.os, own.device], ["18.6", "iPad Air"]);
  assertThrows(
    () => choose(all, { os: "17.0", device: "" }),
    Error,
    "this Mac has 18.6, 26.5, 26.10",
  );
  assertThrows(
    () => choose(all, { os: "", device: "iPhone 1" }),
    Error,
    "has no iPhone 1 simulator",
  );
});

const want = (dir: string, over = {}) => ({
  dir,
  max: 1,
  project: "one",
  runId: RUN_A,
  waitMinutes: 1,
  log,
  ...over,
});

Deno.test("sessions: one at a time, shown to all, up to maxSessions", async () => {
  await withMac(async ({ lockDir }) => {
    const first = await takeSession(want(lockDir));
    const [h] = await holders(lockDir);
    assertEquals([h.project, h.runId], ["one", RUN_A]);
    const said: string[] = [];
    let second = false;
    const waiting = takeSession(want(lockDir, {
      project: "two",
      runId: RUN_B,
      log: {
        ...log,
        info: (_: string, p?: { holders?: string }) =>
          void said.push(p?.holders ?? ""),
      },
    })).then((give) => (second = true, give));
    await new Promise((r) => setTimeout(r, poll.ms * 4));
    assert(!second, "two sessions at once");
    assert(said[0].startsWith(`one (run ${RUN_A}, since `), said[0]);
    const also = await takeSession(want(lockDir, { max: 2 }));
    assertEquals((await holders(lockDir)).length, 2);
    also();
    first();
    (await waiting)();
    assertEquals(await holders(lockDir), []);
  });
});

Deno.test("sessions: a holder that is killed gives its session back", async () => {
  await withMac(async ({ dir, lockDir }) => {
    await (await takeSession(want(lockDir)))();
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        "eval",
        `const f = await Deno.open(${
          JSON.stringify(`${lockDir}/session-0.lock`)
        }, { write: true });
         await f.lock(true); await Deno.writeTextFile(${
          JSON.stringify(`${dir}/held`)
        }, "");
         setTimeout(() => {}, 60000);`,
      ],
    }).spawn();
    while (!(await Deno.stat(`${dir}/held`).catch(() => null))) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assertEquals((await holders(lockDir)).length, 1);
    child.kill("SIGKILL");
    await child.status;
    (await takeSession(want(lockDir)))();
  });
});

Deno.test("sessions: a wait ends when time is up or the run is cancelled", async () => {
  await withMac(async ({ lockDir }) => {
    const give = await takeSession(want(lockDir));
    await assertRejects(
      () => takeSession(want(lockDir, { waitMinutes: 0.003 })),
      Error,
      "held by one (run",
    );
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    await assertRejects(
      () => takeSession(want(lockDir, { signal: stop.signal })),
      Error,
      "cancelled while waiting",
    );
    give();
  });
});

Deno.test("sessions: another user's link or lies are not followed", async () => {
  await withMac(async ({ dir, lockDir }) => {
    (await takeSession(want(lockDir)))();
    await Deno.writeTextFile(`${dir}/precious`, "keep");
    await Deno.remove(`${lockDir}/session-0.lock`);
    await Deno.symlink(`${dir}/precious`, `${lockDir}/session-0.lock`);
    await assertRejects(
      () => takeSession(want(lockDir)),
      Error,
      "not a plain file",
    );
    assertEquals(await Deno.readTextFile(`${dir}/precious`), "keep");
    await Deno.remove(`${lockDir}/session-0.lock`);
    const give = await takeSession(want(lockDir));
    await Deno.writeTextFile(
      `${lockDir}/session-0.lock`,
      JSON.stringify({ project: "x\u001b[2J", runId: RUN_A, since: "now" }),
    );
    assertEquals((await holders(lockDir))[0].project, "unknown");
    give();
  });
});

Deno.test("sessions: a lock file still being opened to all is waited for", async () => {
  await withMac(async ({ lockDir }) => {
    (await takeSession(want(lockDir)))();
    const file = `${lockDir}/session-0.lock`;
    await Deno.chmod(file, 0o000);
    setTimeout(() => Deno.chmodSync(file, 0o666), 250);
    (await takeSession(want(lockDir)))();
  });
});
