import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import {
  bundle,
  type FakeMac,
  RUN_A,
  RUN_B,
  withMac,
} from "./_lib/fake_testing.ts";
import { exists, simulatorName } from "./_lib/files.ts";
import { tryLock } from "./_lib/session.ts";
import { model } from "./xcode.ts";

const SECRET = "tops3cret-value";

function context(signal?: AbortSignal) {
  const files: Record<string, string> = {};
  // deno-lint-ignore no-explicit-any
  const data: Record<string, any> = {};
  const lines: string[] = [];
  const say = (m: string, p: Record<string, unknown> = {}) =>
    void lines.push(m.replace(/\{(\w+)\}/g, (_, k) => String(p[k])));
  return {
    files,
    data,
    lines,
    ctx: {
      signal,
      logger: { info: say, warning: say },
      writeResource: (
        spec: "status" | "result" | "pictures",
        name: string,
        d: Record<string, unknown>,
      ) => {
        data[name] = model.resources[spec].schema.parse(d);
        return Promise.resolve({ name });
      },
      createFileWriter: (_: string, name: string) => ({
        writeAll: (b: Uint8Array) => {
          files[name] = new TextDecoder().decode(b);
          return Promise.resolve({ name });
        },
      }),
    },
  };
}

const request = (mac: FakeMac, over: Record<string, unknown> = {}) => ({
  project: "sample",
  runId: RUN_A,
  root: mac.root,
  lockDir: mac.lockDir,
  sha: mac.sha,
  packages: ["Kit"],
  xcodeproj: "App.xcodeproj",
  scheme: "App",
  unitTests: ["UnitTests"],
  e2eTargets: ["UITests"],
  minFreeGb: 0,
  ...over,
});
type Method = keyof typeof model.methods;
function call(
  method: Method,
  args: Record<string, unknown>,
  c = context(),
) {
  const m = model.methods[method];
  // deno-lint-ignore no-explicit-any
  return (m.execute as any)(m.arguments.parse(args), c.ctx);
}
const testing = (calls: string[]) =>
  calls.filter((l) => l.startsWith("xcodebuild test-without"));
const runDir = (mac: FakeMac, id = RUN_A) => `${mac.root}/sample/runs/${id}`;

Deno.test("version: the manifest's is the behavior's", async () => {
  const text = await Deno.readTextFile(
    new URL("./manifest.yaml", import.meta.url),
  );
  assertEquals(
    (parse(text) as { version: string }).version,
    model.version,
  );
});

Deno.test("run: e2e none runs the unit tests only, and leaves nothing", async () => {
  await withMac(async (mac) => {
    const c = context();
    await call("check", request(mac), c);
    assertEquals(c.data.status.checkout, `${runDir(mac)}/src`);
    await mac.checkout("sample", RUN_A);
    await call("run", request(mac), c);
    const r = c.data.result;
    assertEquals([r.passed, r.error, r.notRemoved], [true, "", []]);
    assertEquals(
      r.phases.map((p: { name: string }) => p.name),
      ["package Kit", "simulator", "build", "unit tests", "checkout unchanged"],
    );
    const [unit, ...more] = testing(await mac.calls());
    assertEquals(more, []);
    assert(unit.endsWith("-only-testing:UnitTests"), unit);
    assertEquals(await mac.simulators(), []);
    assertEquals(await exists(runDir(mac)), false);
  });
});

Deno.test("run: targeted runs only the tests named; full all of the targets", async () => {
  await withMac(async (mac) => {
    for (
      const [e2e, e2eTests, want] of [
        [
          "targeted",
          ["UITests/HomeUITests/testMenu"],
          "UITests/HomeUITests/testMenu",
        ],
        ["full", [], "UITests"],
      ] as const
    ) {
      await mac.checkout("sample", RUN_A);
      const c = context();
      await call("run", request(mac, { e2e, e2eTests }), c);
      const [unit, e2eCall] = testing(await mac.calls()).slice(-2);
      assert(unit.endsWith("-only-testing:UnitTests"), unit);
      assert(e2eCall.endsWith(` -only-testing:${want}`), e2eCall);
      assertEquals(c.data.result.e2e, e2e);
    }
  });
});

Deno.test("run: a test name that matches nothing fails, as do no tests at all", async () => {
  await withMac(async (mac) => {
    await mac.checkout("sample", RUN_A);
    await assertRejects(
      () =>
        call(
          "run",
          request(mac, {
            e2e: "targeted",
            e2eTests: ["UITests/HomeUITests/testGone"],
          }),
        ),
      Error,
      "no test ran for UITests/HomeUITests/testGone",
    );
    await mac.checkout("sample", RUN_A);
    await mac.onSwift("true");
    await assertRejects(
      () => call("run", request(mac)),
      Error,
      "the package Kit ran no tests",
    );
  });
});

Deno.test("run: a failed unit test skips e2e, is reported, and is cleaned up", async () => {
  await withMac(async (mac) => {
    await mac.checkout("sample", RUN_A);
    await mac.setTests({
      testNodes: [bundle("UnitTests", "S", ["testA()"], "Failed")],
    });
    await mac.onXcodebuild(
      '[ "$action" = test-without-building ] && exit 65; true',
    );
    const c = context();
    await assertRejects(
      () => call("run", request(mac, { e2e: "full" }), c),
      Error,
      "unit tests: 1 of 1 tests failed",
    );
    const last = c.data.result.phases.at(-2);
    assertEquals([last.name, last.result], ["e2e full", "skipped"]);
    assertEquals(c.data.result.counts, { passed: 0, failed: 1, skipped: 0 });
    assertEquals(await mac.simulators(), []);
    assertEquals(await exists(runDir(mac)), false);
  });
});

Deno.test("run: cancelled mid-test, it still removes everything", async () => {
  await withMac(async (mac) => {
    await mac.checkout("sample", RUN_A);
    await mac.onXcodebuild(
      `if [ "$action" = test-without-building ]; then touch "$D/testing"; exec sleep 60; fi`,
    );
    const stop = new AbortController();
    const c = context(stop.signal);
    const done = assertRejects(
      () => call("run", request(mac), c),
      Error,
      "was cancelled",
    );
    while (!(await exists(`${mac.dir}/testing`))) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assertEquals((await mac.simulators()).length, 1);
    stop.abort();
    await done;
    assertEquals(await mac.simulators(), []);
    assertEquals(await exists(runDir(mac)), false);
    assertEquals(c.data.result.passed, false);
  });
});

Deno.test("run: secrets reach the tests and nothing that is kept", async () => {
  await withMac(async (mac) => {
    await mac.checkout("sample", RUN_A);
    await mac.onXcodebuild(
      'echo "typed ${TEST_RUNNER_TOKEN} as $TEST_RUNNER_WHO"; echo "Type \'tops3cret-...\'"',
    );
    await Deno.writeTextFile(
      `${mac.dir}/summary.json`,
      JSON.stringify({
        testFailures: [{ testName: "t", failureText: `saw ${SECRET}` }],
      }),
    );
    const c = context();
    await call(
      "run",
      request(mac, {
        testEnv: { WHO: "me" },
        secretEnv: JSON.stringify({ TOKEN: SECRET }),
      }),
      c,
    );
    assert(c.files.log.includes("typed [redacted] as me"), c.files.log);
    const kept = JSON.stringify([c.files, c.data, c.lines]);
    assert(!kept.includes(SECRET.slice(0, 8)), "a secret was kept");
    assertEquals(c.data.result.failures[0].message, "saw [redacted]");
    assert(!(await mac.calls()).join().includes(SECRET), "a secret in argv");
  });
});

Deno.test("run: the pictures tests attach are kept", async () => {
  await withMac(async (mac) => {
    await mac.checkout("sample", RUN_A);
    await Deno.mkdir(`${mac.dir}/attachments`);
    await Deno.writeTextFile(`${mac.dir}/attachments/1.png`, "picture");
    await Deno.writeTextFile(
      `${mac.dir}/attachments/manifest.json`,
      JSON.stringify([{
        attachments: [
          { exportedFileName: "1.png", suggestedHumanReadableName: "Home.png" },
          { exportedFileName: "../x.png", suggestedHumanReadableName: "x" },
          { exportedFileName: "a.txt", suggestedHumanReadableName: "a" },
        ],
      }]),
    );
    const c = context();
    await call("run", request(mac), c);
    assertEquals(c.data.result.pictures, ["picture-home"]);
    assertEquals(c.files["picture-home"], "picture");
  });
});

Deno.test("run: tests the commit asked for after the branch moved on", async () => {
  await withMac(async (mac) => {
    const src = await mac.checkout("sample", RUN_A);
    await mac.git(src, "commit", "-q", "--allow-empty", "-m", "two");
    await mac.onSwift(
      `/usr/bin/git -C "$(dirname "$3")" rev-parse HEAD > "$D/head"; echo "Test run with 1 test in 1 suite"`,
    );
    await call("run", request(mac));
    assertEquals(
      (await Deno.readTextFile(`${mac.dir}/head`)).trim(),
      mac.sha,
    );
    await mac.checkout("sample", RUN_A);
    await assertRejects(
      () => call("run", request(mac, { sha: "b".repeat(40) })),
      Error,
      "does not contain",
    );
  });
});

Deno.test("run: a dirty checkout, or a build that changes the commit, fails", async () => {
  await withMac(async (mac) => {
    const src = await mac.checkout("sample", RUN_A);
    await Deno.writeTextFile(`${src}/new.txt`, "");
    await assertRejects(() => call("run", request(mac)), Error, "not clean");
    await mac.checkout("sample", RUN_A);
    await mac.onXcodebuild(`echo b >> '${src}/a.txt'`);
    await assertRejects(
      () => call("run", request(mac)),
      Error,
      "changed files of the commit",
    );
  });
});

Deno.test("run: macOS needs no simulator; a package needs no scheme", async () => {
  await withMac(async (mac) => {
    await mac.checkout("sample", RUN_A);
    await call("run", request(mac, { platform: "macos" }));
    await mac.checkout("sample", RUN_A);
    await call(
      "run",
      request(mac, {
        xcodeproj: "",
        scheme: "",
        unitTests: [],
        e2eTargets: [],
      }),
    );
    const calls = (await mac.calls()).join("\n");
    assert(calls.includes("-destination platform=macOS,arch="));
    assert(!calls.includes("simctl create"));
  });
});

Deno.test("check: too little disk stops it before there is a checkout", async () => {
  await withMac(async (mac) => {
    await assertRejects(
      () => call("check", request(mac, { minFreeGb: 99_999 })),
      Error,
      "under minFreeGb 99999",
    );
    assertEquals(await exists(runDir(mac)), false);
  });
});

Deno.test("check: removes what a crashed run left, not a live or waiting one's", async () => {
  await withMac(async (mac) => {
    const dead = "33333333-3333-4333-8333-333333333333";
    const waiting = "44444444-4444-4444-8444-444444444444";
    for (const id of [dead, RUN_B, waiting]) {
      await mac.checkout("sample", id);
      await mac.addSimulator(simulatorName("sample", id));
    }
    for (const id of [dead, RUN_B]) {
      await Deno.writeTextFile(`${runDir(mac, id)}/started`, "");
      await Deno.writeTextFile(`${runDir(mac, id)}/run.lock`, "");
    }
    const live = (await tryLock(`${runDir(mac, RUN_B)}/run.lock`, false))!;
    await mac.addSimulator("My iPhone");
    await mac.addSimulator(simulatorName("sample-two", dead));
    // A tool the crashed run left running, known by its directory.
    const orphan = new Deno.Command("/usr/bin/perl", {
      args: ["-e", "sleep 60", `${runDir(mac, dead)}/work`],
    }).spawn();
    const c = context();
    await call("check", request(mac), c);
    assertEquals(c.data.status.removed, [dead]);
    assertEquals(c.data.status.live, [RUN_B]);
    assertEquals((await orphan.status).signal, "SIGKILL");
    assertEquals(await exists(runDir(mac, dead)), false);
    assertEquals(await exists(runDir(mac, RUN_B)), true);
    assertEquals(await exists(runDir(mac, waiting)), true);
    assertEquals(
      (await mac.simulators()).sort(),
      [
        "My",
        simulatorName("sample", RUN_B),
        simulatorName("sample", waiting),
        simulatorName("sample-two", dead),
      ].sort(),
    );
    live.close();
  });
});

Deno.test("clean: one run's unused checkout; the caches only with no live run", async () => {
  await withMac(async (mac) => {
    const where = { project: "sample", root: mac.root, lockDir: mac.lockDir };
    await mac.checkout("sample", RUN_A);
    await mac.checkout("sample", RUN_B);
    await call("clean", { ...where, runId: RUN_A });
    assertEquals(await exists(runDir(mac, RUN_A)), false);
    assertEquals(await exists(runDir(mac, RUN_B)), true);
    const cache = `${mac.root}/sample/cache`;
    await Deno.mkdir(cache);
    const live = (await tryLock(`${runDir(mac, RUN_B)}/run.lock`, true))!;
    await assertRejects(
      () => call("clean", { ...where, caches: true }),
      Error,
      "live run",
    );
    assertEquals(await exists(cache), true);
    live.close();
    await call("clean", { ...where, caches: true });
    assertEquals(await exists(cache), false);
  });
});

Deno.test("status: says who has the machine, and changes nothing", async () => {
  await withMac(async (mac) => {
    await mac.checkout("sample", RUN_A);
    const c = context();
    await call(
      "status",
      { project: "sample", root: mac.root, lockDir: mac.lockDir },
      c,
    );
    assertEquals(c.data.status.sessions, []);
    assertEquals(c.data.status.largest[0].path, runDir(mac));
    assertEquals(await exists(runDir(mac)), true);
  });
});

Deno.test("run: says how many pictures it left out", async () => {
  await withMac(async (mac) => {
    await mac.checkout("sample", RUN_A);
    await Deno.mkdir(`${mac.dir}/attachments`);
    await Deno.writeTextFile(`${mac.dir}/attachments/1.png`, "picture");
    await Deno.writeTextFile(
      `${mac.dir}/attachments/manifest.json`,
      JSON.stringify([{
        attachments: Array.from(
          { length: 203 },
          () => ({
            exportedFileName: "1.png",
            suggestedHumanReadableName: "a",
          }),
        ),
      }]),
    );
    const c = context();
    await call("run", request(mac), c);
    const { pictures, picturesLeftOut, logCut } = c.data.result;
    assertEquals([pictures.length, picturesLeftOut, logCut], [200, 3, false]);
  });
});

Deno.test("run: skipped tests are counted apart, in a package and in a scheme", async () => {
  await withMac(async (mac) => {
    await mac.checkout("sample", RUN_A);
    await mac.onSwift(
      'echo "➜ Test a() skipped."; echo "✔ Test run with 3 tests in 1 suite passed after 0.1 seconds."',
    );
    await mac.setTests({
      testNodes: [
        bundle("UnitTests", "S", ["a()", "b()"]),
        bundle("UnitTests", "S", ["c()"], "Skipped"),
      ],
    });
    const c = context();
    await call("run", request(mac), c);
    const got = c.data.result.phases
      .filter((p: { tests: number }) => p.tests > 0)
      .map((p: { tests: number; skipped: number }) => [p.tests, p.skipped]);
    assertEquals(got, [[2, 1], [2, 1]]);
    assert(c.lines.includes("package Kit: passed, 2 tests run, 1 skipped"));
  });
});

Deno.test("run: a build without tests is for this Mac's processor only", async () => {
  await withMac(async (mac) => {
    await mac.checkout("sample", RUN_A);
    await call("run", request(mac, { unitTests: [], e2eTargets: [] }));
    const arch = Deno.build.arch === "aarch64" ? "arm64" : "x86_64";
    const built = (await mac.calls()).filter((l) =>
      l.startsWith("xcodebuild build ")
    );
    assertEquals(built.length, 1);
    assert(built[0].includes(` ARCHS=${arch} `), built[0]);
  });
});

/** Make a bundle, or a directory of exports, with pictures of these names. */
async function source(path: string, names: string[], made?: Date) {
  const bundle = path.endsWith(".xcresult");
  const dir = bundle ? `${path}/attachments` : path;
  await Deno.mkdir(dir, { recursive: true });
  for (const [i, name] of names.entries()) {
    await Deno.writeTextFile(`${dir}/${i}.png`, `${name} of ${path}`);
  }
  await Deno.writeTextFile(
    `${dir}/manifest.json`,
    JSON.stringify([{
      attachments: names.map((n, i) => ({
        exportedFileName: `${i}.png`,
        suggestedHumanReadableName: `${n}_0_0A1B2C3D-11.png`,
      })),
    }]),
  );
  const last = bundle ? `${path}/Info.plist` : `${path}/manifest.json`;
  if (bundle) await Deno.writeTextFile(last, "");
  if (made) await Deno.utime(last, made, made);
}

/** Check that each directory something was exported to is gone. */
async function noExportsLeft(mac: FakeMac, exports: number) {
  const dirs = (await mac.calls()).flatMap((l) =>
    / --output-path (.+)\/attachments$/.exec(l)?.[1] ?? []
  );
  assertEquals(dirs.length, exports);
  for (const d of dirs) assertEquals(await exists(d), false, d);
}

Deno.test("pictures: saves those of bundles and exports, names never clashing", async () => {
  await withMac(async (mac) => {
    const one = `${mac.dir}/one.xcresult`, each = `${mac.dir}/each`;
    await source(one, ["Home", "Home", "Menu"]);
    await source(`${each}/testHome-iPhone 17`, ["Home"]);
    await source(`${each}/two.xcresult`, ["Menu"]);
    await Deno.mkdir(`${each}/unfinished.xcresult`);
    const c = context();
    // A path given twice is read once.
    await call("pictures", { bundles: [one, `${one}/`, each] }, c);
    await noExportsLeft(mac, 2);
    const from = c.data.pictures.pictures.map((
      p: { name: string; from: string },
    ) => [p.name, p.from]);
    assertEquals(from, [
      ["picture-home", one],
      ["picture-home-2", one],
      ["picture-menu", one],
      ["picture-home-3", `${each}/testHome-iPhone 17`],
      ["picture-menu-2", `${each}/two.xcresult`],
    ]);
    assertEquals(
      Object.keys(c.files).sort(),
      from.map(([n]: string[]) => n).sort(),
    );
    assertEquals(
      c.files["picture-home-3"],
      `Home of ${each}/testHome-iPhone 17`,
    );
    assert(c.lines.some((l) => l.includes("unfinished.xcresult is not")));
    // Read only: xcresulttool wrote its database into a copy.
    assertEquals(await exists(`${one}/database.sqlite3`), false);
    assertEquals(await exists(`${mac.lockDir}`), false);
  });
});

Deno.test("pictures: since skips what an earlier run finished", async () => {
  await withMac(async (mac) => {
    const old = `${mac.dir}/old.xcresult`, now = `${mac.dir}/now.xcresult`;
    const oldExport = `${mac.dir}/old`;
    await source(old, ["Old"], new Date("2026-01-01T08:59:59Z"));
    await source(oldExport, ["Old"], new Date("2026-01-01T08:59:59Z"));
    await source(now, ["Now"], new Date("2026-01-01T09:00:00Z"));
    const c = context();
    await call("pictures", {
      bundles: [old, oldExport, now],
      since: "2026-01-01T10:00:00+01:00",
    }, c);
    assertEquals(Object.keys(c.files), ["picture-now"]);
    assertEquals(
      c.data.pictures.sources.map((
        s: { skipped: boolean; pictures: number },
      ) => [s.skipped, s.pictures]),
      [[true, 0], [true, 0], [false, 1]],
    );
  });
});

Deno.test("pictures: a missing or unfinished bundle is refused, and nothing saved", async () => {
  await withMac(async (mac) => {
    const good = `${mac.dir}/good.xcresult`;
    await source(good, ["Home"]);
    await Deno.mkdir(`${mac.dir}/part.xcresult`);
    await Deno.mkdir(`${mac.dir}/empty`);
    for (
      const [name, want] of [
        ["gone.xcresult", "there is nothing at"],
        ["part.xcresult", "not a complete result bundle"],
        ["empty", "holds none"],
      ]
    ) {
      const c = context();
      await assertRejects(
        () => call("pictures", { bundles: [good, `${mac.dir}/${name}`] }, c),
        Error,
        want,
      );
      assertEquals([c.files, c.data], [{}, {}]);
    }
  });
});

Deno.test("pictures: a bundle without any succeeds and says so", async () => {
  await withMac(async (mac) => {
    await source(`${mac.dir}/none.xcresult`, []);
    const c = context();
    await call("pictures", { bundles: [`${mac.dir}/none.xcresult`] }, c);
    assertEquals(c.data.pictures.pictures, []);
    assertEquals(c.data.pictures.sources[0].pictures, 0);
    assert(c.lines.includes("there were no pictures to save"));
  });
});

Deno.test("pictures: keeps 200 across all bundles, and counts the rest", async () => {
  await withMac(async (mac) => {
    const names = Array.from({ length: 102 }, () => "a");
    await source(`${mac.dir}/one.xcresult`, names);
    await source(`${mac.dir}/two`, names);
    const c = context();
    await call("pictures", {
      bundles: [`${mac.dir}/one.xcresult`, `${mac.dir}/two`],
    }, c);
    const { pictures, picturesLeftOut } = c.data.pictures;
    assertEquals([pictures.length, picturesLeftOut], [200, 4]);
    assertEquals(Object.keys(c.files).length, 200);
  });
});

Deno.test("pictures: failed or cancelled, it removes its own files only", async () => {
  await withMac(async (mac) => {
    const one = `${mac.dir}/one.xcresult`;
    await source(one, ["Home"]);
    await mac.onExport("echo broken >&2; exit 1");
    await assertRejects(
      () => call("pictures", { bundles: [one] }),
      Error,
      "broken",
    );
    await mac.onExport('touch "$D/exporting"; exec sleep 60');
    const stop = new AbortController();
    const done = assertRejects(
      () => call("pictures", { bundles: [one] }, context(stop.signal)),
      Error,
      "was cancelled",
    );
    while (!(await exists(`${mac.dir}/exporting`))) {
      await new Promise((r) => setTimeout(r, 50));
    }
    stop.abort();
    await done;
    await noExportsLeft(mac, 2);
    assertEquals(await exists(`${one}/attachments/0.png`), true);
    assertEquals(await exists(`${one}/database.sqlite3`), false);
  });
});

Deno.test("pictures: a read-only bundle is read, and its copy removed", async () => {
  await withMac(async (mac) => {
    const one = `${mac.dir}/one.xcresult`;
    await source(one, ["Home"]);
    const dirs = [`${one}/attachments`, one];
    for (const d of dirs) await Deno.chmod(d, 0o555);
    try {
      const c = context();
      await call("pictures", { bundles: [one] }, c);
      assertEquals(Object.keys(c.files), ["picture-home"]);
      await noExportsLeft(mac, 1);
    } finally {
      for (const d of dirs) await Deno.chmod(d, 0o755);
    }
  });
});
