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
import { enabled, has, linux, memberHost } from "../test_plan.ts";

// They run the pinned release as a member does.
const on = memberHost && enabled("SERVE_MEMBER");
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
  // 2026.12.19.1; 2026.12.20.1 to 2026.12.21.2; 2026.12.22.1 and .2;
  // 2026.12.23.2; 2026.12.23.3 and .4; 2026.12.23.5; .6 and .7; 2026.12.24.1; 2026.12.30.1;
  // 2027.01.01.1.
  assertEquals(digests, [
    "b4f883154065fe46487aeffcddbedfbad6fda281ae8949c5b9f7fdeffa51ef65",
    "38e6288bd404068e0217786473b0e6ff66862c11557afdfefba82316639855fd",
    "31ab8f7f35fe3065a8a7620a7514664b070615b84f7ab04e2622d258cef15238",
    "684cf9754cddf38eeca65eda56e5e3e8140fd91b69c83d37d7765278d4789799",
    "16f2c07101d1dc01b1320f35e059c5ed4d168af10335e4e59e7e0be8242006c1",
    "428d5f54270be59a8cfe2cbeee33634c5ca7087aef6480ab9f19f2fe094e5f61",
    "0cd30593828e49794b34d8f9ae6cb79001452b1cb094c8f5dc53fbb4672dd461",
    "d263e40a49c5399f1c14800307a155d5889b08018b843eb59463828c71979b0c",
    "e56d954986f08d1c1a11646ce4cdd5604cad31e666d1053821ff62495c0d936a",
    "74140678c929dbfcde09d05f9c9e02ea12b5def7a018235b765f20ff1c507ce9",
  ]);
  // A changed helper needs the one it replaces added there, or no member
  // that runs it can be reached again.
  assert(!digests.includes((await helperPayload(layout)).sha256));
});

Deno.test(
  "inspect holds the serve's own files to account, and counts its users'",
  { ignore: !linux },
  async () => {
    const { memberHelper } = await import("./member_helper.ts");
    const { digest } = await import("./state.ts");
    const dir = await Deno.makeTempDir();
    try {
      const me = new TextDecoder().decode(
        (await new Deno.Command("id", { args: ["-un"] }).output()).stdout,
      ).trim();
      const root = dir + "/root", repo = root + "/repo";
      const scope = "a".repeat(64);
      const read = (name: string) =>
        Deno.readTextFile(new URL(name, import.meta.url));
      const write = async (name: string, text: string) => {
        const path = repo + "/" + name;
        await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), {
          recursive: true,
        });
        await Deno.writeTextFile(path, text);
      };
      await Deno.mkdir(repo + "/.swamp", { recursive: true });
      await Deno.chmod(root, 0o700);
      await Deno.writeTextFile(root + "/.scope", scope);
      const helper = dir + "/helper";
      await Deno.writeTextFile(
        helper,
        memberHelper({ root, owner: me, helper }),
        { mode: 0o700 },
      );
      const inspect = async () => {
        const out = await new Deno.Command("sh", {
          args: [helper, scope, "inspect"],
        }).output();
        assert(out.success);
        const g = JSON.parse(new TextDecoder().decode(out.stdout));
        return {
          workflow: g.workflow,
          behavior: g.behavior,
          shadow: g.shadow,
          userContent: g.userContent,
        };
      };

      const smokeId = "a8268400-ba69-4cb8-9b6f-985f8a536561";
      const own = {
        ["workflows/workflow-" + smokeId + ".yaml"]: await read(
          "workflows/serve-smoke.yaml",
        ),
        "extensions/models/serve/measure.ts": await read("measure.ts"),
        // As the pinned swamp's `behavior create` writes it.
        "models/@ehazlett/swamp/measure/serve-measure.yaml":
          "type: '@ehazlett/swamp/measure'\ntypeVersion: 2026.12.16.1\n" +
          "id: 11111111-1111-4111-8111-111111111111\nname: serve-measure\n" +
          "version: 1\ntags: {}\nglobalArguments: {}\nmethods: {}\n",
      };
      const [workflowFile, behaviorFile, definitionFile] = Object.keys(own);
      const none = { workflows: 0, definitions: 0 };
      assertEquals(await inspect(), {
        workflow: null,
        behavior: null,
        shadow: null,
        userContent: none,
      });
      for (const [name, text] of Object.entries(own)) await write(name, text);
      const sha = (text: string) => digest(new TextEncoder().encode(text));
      const whole = {
        workflow: await sha(own[workflowFile]),
        behavior: await sha(own[behaviorFile]),
        shadow: null,
        userContent: none,
      };
      assertEquals(await inspect(), whole);

      // A user's own workflow, which runs the smoke's behavior and the smoke
      // itself, a definition and an extension.
      const mine = "id: 22222222-2222-4222-8222-222222222222\nname: drain\n" +
        "jobs:\n  - name: main\n    steps:\n      - name: serve-measure\n" +
        "        task:\n          type: workflow\n" +
        '          workflow: "@ehazlett/swamp/serve-smoke"\nversion: 1\n';
      await write("workflows/workflow-drain.yaml", mine);
      await write("workflows/notes.yaml", "name: serve-measure\n");
      await write(
        "models/command/shell/drain.yaml",
        "type: command/shell\nid: 33333333-3333-4333-8333-333333333333\n" +
          "name: drain\nversion: 1\ntags:\n  name: serve-measure\n",
      );
      await write(
        "extensions/models/mine.ts",
        'export const model = { type: "@mine/measure" };\n',
      );
      const users = { ...whole, userContent: { workflows: 1, definitions: 1 } };
      assertEquals(await inspect(), users);

      // One of the serve's own changed, a link, or gone: not whole, whatever
      // else is there.
      for (const [name, text] of Object.entries(own)) {
        const field = name === workflowFile ? "workflow" : "behavior";
        const path = repo + "/" + name;
        await Deno.writeTextFile(path, text + "# changed\n");
        const changed = (await inspect())[field];
        assert(changed !== whole[field], "changed: " + name);
        await Deno.remove(path);
        assertEquals(await inspect(), { ...users, [field]: null }, name);
        await Deno.writeTextFile(dir + "/elsewhere", text);
        await Deno.symlink(dir + "/elsewhere", path);
        assertEquals((await inspect())[field], null, "a link: " + name);
        await Deno.remove(path);
        await Deno.writeTextFile(path, text);
      }
      await write(
        definitionFile,
        own[definitionFile].replace("methods: {}", "methods:\n  measure: {}"),
      );
      assertEquals((await inspect()).behavior, null);
      await write(definitionFile, own[definitionFile]);
      assertEquals(await inspect(), users);

      // A user's file that swamp would take for one of the serve's own.
      for (
        const [name, text] of [
          [
            "workflows/workflow-0.yaml",
            mine.replace("name: drain", 'name: "@ehazlett/swamp/serve-smoke"'),
          ],
          [
            "workflows/workflow-0.yaml",
            mine.replace(/^id: .*/, "id: '" + smokeId + "' # copied"),
          ],
          [
            "models/@ehazlett/swamp/measure/aaa.yaml",
            own[definitionFile].replace("11111111", "44444444"),
          ],
          [
            "models/0/x.yaml",
            '"name" : serve-measure\r\ntype: command/shell\n',
          ],
          ["extensions/models/aaa.ts", own[behaviorFile]],
        ]
      ) {
        await write(name, text);
        assertEquals((await inspect()).shadow, name);
        await Deno.remove(repo + "/" + name);
      }
      // Its name is kept to plain characters: the reply stays one JSON value.
      await write('models/0/a"\\ b.yaml', "name: serve-measure\n");
      assertEquals((await inspect()).shadow, "models/0/a???b.yaml");
      await Deno.remove(repo + "/models/0", { recursive: true });
      assertEquals(await inspect(), users);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
);

Deno.test("the helper leaves the login directory before it runs anything", {
  ignore: !linux,
}, async () => {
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
        "a user's own workflow and definition run on the worker",
        "an unplaced step is refused under remote-only",
        "smoke: placed on the worker by its label, read back by run ID",
        "a second in-place bootstrap changes nothing",
      ]
    ) assert(steps.some((s) => s.step === name), name);
  },
});

Deno.test("schedules and activity: off is the unit there was, and each is a change in place", async () => {
  const { service, units } = await import("./install.ts");
  const { digest, bytes } = await import("./state.ts");
  const layout = {
    root: "/var/lib/swamp-serve",
    owner: "swamp",
    helper: "/usr/local/libexec/swamp-serve-helper",
  };
  const plain = service(layout);
  assert(/ --no-schedule\n/.test(plain) && !plain.includes("# Activity"));
  assertEquals(service(layout, { schedules: false, activity: false }), plain);
  const on = service(layout, { schedules: true, activity: true });
  assertEquals(
    on.replace("# Activity: recorded\n", "")
      .replace("/ca\nNoNew", "/ca --no-schedule\nNoNew"),
    plain,
  );
  const known = await units({ layout } as never, null);
  for (const text of [plain, on]) {
    assert(known.includes(await digest(bytes(text))));
  }
});

Deno.test("the helper writes what the unit says into serve.yaml, and no more", async () => {
  const { memberHelper } = await import("./member_helper.ts");
  const { service } = await import("./install.ts");
  const dir = await Deno.makeTempDir();
  try {
    const layout = {
      root: dir + "/root",
      owner: "swamp",
      helper: dir + "/helper",
      units: dir,
    };
    const yaml = layout.root + "/repo/.swamp/serve.yaml";
    await Deno.mkdir(layout.root + "/repo/.swamp", { recursive: true });
    const made = /^configured\(\) \{\n[\s\S]*?^\}\n/m.exec(
      memberHelper(layout),
    )![0];
    const run = async (
      before: string,
      e: { schedules?: boolean; activity?: boolean },
    ) => {
      await Deno.writeTextFile(yaml, before);
      await Deno.writeTextFile(
        dir + "/swamp-serve.service",
        service(layout, e),
      );
      const { success } = await new Deno.Command("/bin/sh", {
        args: [
          "-c",
          `ROOT=$1 UNITS=$2 UNIT=swamp-serve.service\nas() { "$@"; }\n${made}configured`,
          "sh",
          layout.root,
          dir,
        ],
      }).output();
      assert(success);
      return await Deno.readTextFile(yaml);
    };
    const first = "version: 2\nschedule: false\ndispatch-env-allow: []\n";
    const joined = first +
      'federation:\n  role: member\n  hub: "https://hub.example.com"\n';
    const log = "audit:\n  stores:\n    - target: repo\n" +
      "      retention:\n        days: 30\n";
    const both = { schedules: true, activity: true };
    const on = (s: string) => s.replace("schedule: false", "schedule: true");
    for (const text of [first, joined]) {
      assertEquals(await run(text, {}), text);
      assertEquals(await run(text, both), on(text) + log);
      assertEquals(await run(on(text) + log, both), on(text) + log);
      assertEquals(await run(on(text) + log, {}), text);
      assertEquals(await run(text, { activity: true }), text + log);
    }
    // One that stands in the middle, as swamp writes the file again.
    assertEquals(await run(log + joined, {}), joined);
    // The users' own stays, on or off.
    const own = "audit:\n  stores:\n    - target: repo\n  fail-open: false\n";
    assertEquals(await run(joined + own, {}), joined + own);
    assertEquals(await run(joined + own, { activity: true }), joined + own);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
