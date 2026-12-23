// The opt-in schedule of the drift report: off by default, Aster's own file
// only, and nothing but a refresh in it.
import assert from "node:assert/strict";
import { parse } from "jsr:@std/yaml@1.0.10";
import {
  installSchedule,
  isCron,
  SCHEDULE_FILE,
  scheduled,
} from "./schedule.ts";
import { missing } from "./settings.ts";

async function repo(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
const there = (path: string) => Deno.lstat(path).then(() => true, () => false);

Deno.test("isCron: five numeric fields in range", () => {
  for (
    const good of ["0 6 * * *", "*/15 0-6,22 1 1-12/2 7", "59 23 31 12 0"]
  ) assert(isCron(good), good);
  for (
    const bad of [
      "",
      "off",
      "@daily",
      "0 6 * *",
      "0 6 * * * *",
      "60 6 * * *",
      "0 6-3 * * *",
      "0 6 0 * *",
      "*/0 * * * *",
      '0 6 * * *"',
      "0 6 * * MON",
    ]
  ) assert(!isCron(bad), bad);
});

Deno.test("the scheduled workflow only refreshes", async () => {
  const w = parse(await scheduled("0 6 * * *")) as {
    trigger: { schedule: string };
    jobs: { steps: { task: Record<string, unknown> }[] }[];
  };
  assert.equal(w.trigger.schedule, "0 6 * * *");
  assert.deepEqual(w.jobs.flatMap((j) => j.steps.map((s) => s.task)), [{
    type: "workflow",
    workflowIdOrName: "@ehazlett/aster/aster-fleet-refresh",
    inputs: {},
  }]);
});

Deno.test("installSchedule: none by default, then as asked, and off", async () => {
  await repo(async (dir) => {
    const file = dir + "/" + SCHEDULE_FILE;
    assert.equal((await installSchedule(dir, "")).action, "none");
    assert(!await there(dir + "/workflows"));
    assert.equal((await installSchedule(dir, "off")).action, "none");
    const bad = await installSchedule(dir, "every day");
    assert.equal(bad.action, "refused");
    assert(!await there(file));
    assert.equal((await installSchedule(dir, "0 6 * * *")).action, "installed");
    assert.equal((await installSchedule(dir, "0 6 * * *")).action, "current");
    // A later setup that says nothing leaves it.
    const left = await installSchedule(dir, "");
    assert.deepEqual([left.action, left.schedule], ["current", "0 6 * * *"]);
    const changed = await installSchedule(dir, "0 7 * * *");
    assert.deepEqual([changed.action, changed.schedule], [
      "updated",
      "0 7 * * *",
    ]);
    assert.deepEqual(
      [...Deno.readDirSync(dir + "/workflows")].map((e) => e.name),
      ["workflow-aster-scheduled-refresh.yaml"],
    );
    assert.equal((await installSchedule(dir, "off")).action, "removed");
    assert(!await there(file));
  });
});

Deno.test("installSchedule: a file someone else wrote, edited or linked stays", async () => {
  await repo(async (dir) => {
    const file = dir + "/" + SCHEDULE_FILE;
    await installSchedule(dir, "0 6 * * *");
    const edited = (await Deno.readTextFile(file)).replace("0 6", "0 5");
    await Deno.writeTextFile(file, edited);
    for (const asked of ["0 6 * * *", "off"]) {
      const r = await installSchedule(dir, asked);
      assert.deepEqual([r.action, r.schedule], ["kept", "0 5 * * *"]);
      assert.equal(await Deno.readTextFile(file), edited);
    }
    await Deno.remove(file);
    await Deno.writeTextFile(dir + "/mine.yaml", "mine");
    await Deno.symlink(dir + "/mine.yaml", file);
    assert.equal((await installSchedule(dir, "off")).action, "kept");
    assert.equal((await Deno.lstat(file)).isSymlink, true);
    assert.equal(await Deno.readTextFile(dir + "/mine.yaml"), "mine");
  });
});

Deno.test("missing: a schedule is a note, one that was not written is missing", async () => {
  await repo(async (dir) => {
    const say = async (asked: string) =>
      missing(null, null, undefined, await installSchedule(dir, asked));
    assert.deepEqual((await say("")).manualSteps, []);
    assert(
      (await say("nope")).items.some((i) =>
        /Scheduled drift report: refused/.test(i.what)
      ),
    );
    const on = await say("0 6 * * *");
    assert.match(on.manualSteps[0], /only on a serve that takes schedules/);
    assert(!on.items.some((i) => /Scheduled/.test(i.what)));
  });
});
