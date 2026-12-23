/**
 * The opt-in schedule of the drift report: `aster-setup` writes one workflow
 * file into the repo, which runs aster-fleet-refresh and nothing else. A
 * package has no schedule of its own, and a repair or a rotation is never
 * scheduled. The file is sealed like Aster's themes (theme_seal.ts): one that
 * someone else wrote or edited is kept, never overwritten and never removed.
 */
import { z } from "npm:zod@4";
import { isSealed, seal } from "./theme_seal.ts";

export const SCHEDULE_FILE = "workflows/workflow-aster-scheduled-refresh.yaml";

const FIELDS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
/** Five numeric fields, each a list of `*`, `n` or `n-m`, with a `/step`. */
export function isCron(text: string) {
  const fields = text.split(" ");
  return fields.length === FIELDS.length && fields.every((field, i) => {
    const [low, high] = FIELDS[i];
    return field.split(",").every((part) => {
      const m = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
      if (!m) return false;
      const from = m[1] === undefined ? low : Number(m[1]);
      const to = m[2] === undefined ? from : Number(m[2]);
      return from >= low && to <= high && from <= to && m[3] !== "0" &&
        m[3] !== "00";
    });
  });
}

export const scheduleArgs = z.object({
  /** Empty: leave it as it is. `off`: remove it. Else a cron expression. */
  refreshSchedule: z.string().max(100).default(""),
});

export const scheduleRecord = z.strictObject({
  file: z.string(),
  /** The cron expression the repo's file has now, or null. */
  schedule: z.string().nullable(),
  /**
   * `none`: there is none, and none was asked for. `current`: it was as asked
   * already, or nothing was asked. `kept`: the file is not Aster's (or was
   * edited), and is as it was. `refused`: no such schedule.
   */
  action: z.enum([
    "none",
    "current",
    "installed",
    "updated",
    "removed",
    "kept",
    "refused",
  ]),
  detail: z.string().max(200),
  scheduledAt: z.string(),
});
export type ScheduleRecord = z.infer<typeof scheduleRecord>;

export const scheduled = (cron: string) =>
  seal(
    `# @ehazlett/aster: written by aster-setup (refreshSchedule), and removed by
# aster-setup with refreshSchedule=off. Edit it and it is yours: Aster then
# leaves it alone.
id: 9a7d3c51-6e02-4f8b-b1c4-58e0f2d7a310
name: aster-scheduled-refresh
description: >-
  Observe every present Aster cluster and report its drift, on a schedule.
  Reads only.
trigger:
  schedule: "${cron}"
jobs:
  - name: main
    steps:
      - name: refresh
        task:
          type: workflow
          workflowIdOrName: "@ehazlett/aster/aster-fleet-refresh"
          inputs: {}
version: 1
`,
  );

async function read(path: string) {
  try {
    const info = await Deno.lstat(path);
    // Someone else's link or folder: there, and not Aster's.
    return info.isFile ? await Deno.readTextFile(path) : "";
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  }
}

/** Write, change or remove the schedule's file as asked. */
export async function installSchedule(
  repoDir: string,
  asked: string,
): Promise<ScheduleRecord> {
  const path = repoDir + "/" + SCHEDULE_FILE;
  const text = await read(path);
  const has = text === null
    ? null
    : /^ {2}schedule: "([^"\n]*)"$/m.exec(text)?.[1] ?? null;
  const done = (
    action: ScheduleRecord["action"],
    schedule: string | null,
    detail = "",
  ) =>
    scheduleRecord.parse({
      file: SCHEDULE_FILE,
      schedule,
      action,
      detail,
      scheduledAt: new Date().toISOString(),
    });
  if (asked === "") return done(text === null ? "none" : "current", has);
  if (asked !== "off" && !isCron(asked)) {
    return done(
      "refused",
      has,
      "refreshSchedule must be five numeric cron fields, or off",
    );
  }
  if (text !== null && !await isSealed(text)) {
    return done(
      "kept",
      has,
      SCHEDULE_FILE + " was written or edited by someone else",
    );
  }
  if (asked === "off") {
    if (text === null) return done("none", null);
    await Deno.remove(path);
    return done("removed", null);
  }
  const wanted = await scheduled(asked);
  if (text === wanted) return done("current", asked);
  await Deno.mkdir(repoDir + "/workflows", { recursive: true });
  // Renamed into place, so swamp never reads half of it. Not a workflow name.
  const tmp = repoDir + "/workflows/.aster-schedule.tmp";
  await Deno.writeTextFile(tmp, wanted);
  await Deno.rename(tmp, path);
  return done(text === null ? "installed" : "updated", asked);
}
