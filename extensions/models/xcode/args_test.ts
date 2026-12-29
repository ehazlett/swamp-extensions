import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import {
  checkRunArgs,
  parseArgs,
  parseSecretEnv,
  PicturesArgsSchema,
  Refused,
} from "./_lib/args.ts";
import { RUN_A } from "./_lib/fake_testing.ts";

const app = {
  project: "sample",
  runId: RUN_A,
  sha: "a".repeat(40),
  xcodeproj: "App.xcodeproj",
  scheme: "App",
  unitTests: ["AppTests"],
  e2eTargets: ["AppUITests"],
};
const refused = (over: Record<string, unknown>, want: string) => {
  const e = assertThrows(() => checkRunArgs({ ...app, ...over }), Refused);
  assert(e.message.includes(want), `${e.message}\nlacks: ${want}`);
};

Deno.test("args: a plain request passes, with e2e off and one session", () => {
  const a = checkRunArgs(app);
  assertEquals([a.e2e, a.maxSessions, a.minFreeGb], ["none", 1, 40]);
});

Deno.test("args: unit tests can't be left out, whatever the e2e level", () => {
  for (const e2e of ["none", "full"]) {
    refused({ unitTests: [], e2e }, "they always run");
  }
  checkRunArgs({ ...app, unitTests: [], packages: ["Kit"] });
});

Deno.test("args: targeted needs tests named, none of them a whole target", () => {
  refused({ e2e: "targeted" }, "needs the tests to run");
  refused({ e2e: "targeted", e2eTests: ["AppUITests"] }, "is a whole target");
  refused(
    { e2e: "targeted", e2eTests: ["AppTests/Suite"] },
    "in none of e2eTargets",
  );
  checkRunArgs({ ...app, e2e: "targeted", e2eTests: ["AppUITests/S/testA"] });
});

Deno.test("args: tests named for another level are refused, not ignored", () => {
  for (const e2e of ["none", "full"]) {
    refused({ e2e, e2eTests: ["AppUITests/S"] }, "only for e2e targeted");
  }
  refused({ e2e: "full", e2eTargets: [] }, "needs e2eTargets");
  refused({ unitTests: ["AppUITests/S"] }, "is in e2eTargets too");
});

Deno.test("args: a scheme and its project go together", () => {
  refused({ workspace: "App.xcworkspace" }, "not both");
  refused({ xcodeproj: "" }, "scheme needs xcodeproj or workspace");
  refused({ scheme: "" }, "need a scheme");
});

Deno.test("args: nothing that could be an option, or leave the checkout", () => {
  refused({ project: "../x" }, "project");
  refused({ project: "a.b" }, "project");
  refused({ sha: "abc" }, "full commit id");
  refused({ runId: "x" }, "lowercase UUID");
  refused({ packages: ["../Kit"] }, "inside the checkout");
  refused({ packages: ["-x"] }, "inside the checkout");
  refused({ packages: ["/etc"] }, "inside the checkout");
  refused({ xcodeproj: "a/../b.xcodeproj" }, "inside the checkout");
  refused({ scheme: "-quiet" }, "scheme");
  refused({ unitTests: ["-foo"] }, "unitTests");
  refused({ unitTests: ["A B"] }, "unitTests");
  refused({ root: "relative" }, "absolute path");
  refused({ developerDir: "/usr/bin" }, "Contents/Developer");
  refused({ testEnv: { "A B": "x" } }, "not a variable's name");
});

Deno.test("args: every broken rule is named at once", () => {
  refused({ sha: "x", project: "X" }, "project");
  refused({ sha: "x", project: "X" }, "sha");
});

Deno.test("args: the secret variables never show in a refusal", () => {
  assertEquals(parseSecretEnv(""), {});
  assertEquals(parseSecretEnv('{"A":"longenough"}'), { A: "longenough" });
  for (
    const bad of [
      "hunter2",
      '["hunter2"]',
      '{"A":"hunter2"}',
      '{"A":{"b":"hunter2"}}',
      '{"hunter2 x":"longenough"}',
    ]
  ) {
    const e = assertThrows(() => parseSecretEnv(bad), Refused);
    assert(!e.message.includes("hunter2"), e.message);
  }
});

Deno.test("args: pictures takes absolute paths and a time with its zone", () => {
  const bad = (over: Record<string, unknown>, want: string) => {
    const e = assertThrows(
      () =>
        parseArgs(PicturesArgsSchema, { bundles: ["/a.xcresult"], ...over }),
      Refused,
    );
    assert(e.message.includes(want), e.message);
  };
  bad({ bundles: [] }, "bundles");
  bad({ bundles: ["a.xcresult"] }, "absolute path");
  bad({ bundles: ["/a/../b.xcresult"] }, "absolute path");
  bad({ since: "yesterday" }, "with its zone");
  bad({ since: "2026-01-31T09:00:00" }, "with its zone");
  bad({ since: "2026-13-31T09:00:00Z" }, "with its zone");
  parseArgs(PicturesArgsSchema, {
    bundles: ["/a.xcresult"],
    since: "2026-01-31T09:00:00.123+01:00",
  });
});
