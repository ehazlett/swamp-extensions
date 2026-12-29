/**
 * The arguments, each checked before a method reads, makes or removes
 * anything. A refusal names the argument and the rule. Every program gets its
 * arguments as an array, so none is ever shell text.
 *
 * @module
 */
import { z } from "npm:zod@4";

/** A request this extension will not carry out, or a run that failed. */
export class Refused extends Error {}

/** Stop with a message for the person who asked. */
export function refuse(message: string): never {
  throw new Refused(message);
}

/** A string checked by `ok`, refused with its name, its value and the rule. */
function rule(name: string, ok: (v: string) => boolean, want: string) {
  return z.string().superRefine((v, ctx) => {
    if (!ok(v)) {
      ctx.addIssue({
        code: "custom",
        message: `${name} ${JSON.stringify(v)} ${want}`,
      });
    }
  });
}

/** An absolute path of plain characters, with no "..". */
export const isAbsPath = (v: string) =>
  /^\/[A-Za-z0-9._/-]+$/.test(v) && !v.includes("..");
const isRelPath = (v: string) =>
  v === "." ||
  (/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(v) && !v.includes("..") &&
    !v.endsWith("/"));
const REL =
  'must be a path inside the checkout of A-Z a-z 0-9 . _ / -, with no ".." and no leading or trailing "/"';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** Whether a name is a run's id. */
export const isRunId = (v: string) => UUID.test(v);

export const Project = rule(
  "project",
  (v) => /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/.test(v),
  "must be 1 to 40 of a-z 0-9 -, not starting or ending with -",
).describe("Names the project's own directory, caches and simulators");

export const RunId = rule("runId", isRunId, "must be a lowercase UUID")
  .describe("Names this run's directory and simulator (the workflow's run.id)");

const optional = (name: string, ok: (v: string) => boolean, want: string) =>
  rule(name, (v) => v === "" || ok(v), `${want} (or empty)`).default("");

export const Root = optional(
  "root",
  isAbsPath,
  'must be an absolute path of A-Z a-z 0-9 . _ / -, with no ".."',
).describe(
  "Where the projects' directories go (empty = ~/Library/Caches/dev.ehazlett.xcode)",
);

export const LockDir = optional(
  "lockDir",
  isAbsPath,
  'must be an absolute path of A-Z a-z 0-9 . _ / -, with no ".."',
).describe(
  "Where the machine's session locks are, the same for every user (empty = /Users/Shared/dev.ehazlett.xcode)",
);

export const DeveloperDir = optional(
  "developerDir",
  (v) => isAbsPath(v) && v.endsWith(".app/Contents/Developer"),
  "must be an Xcode's <name>.app/Contents/Developer, as an absolute path of A-Z a-z 0-9 . _ / -",
).describe(
  "The Xcode every tool runs with, as DEVELOPER_DIR (empty = the one xcode-select names)",
);

/** Most sessions a machine can be told to run at once. */
export const MAX_SESSIONS = 16;

/** One named test or group: Target, Target/Suite or Target/Suite/test. */
const TEST =
  /^[A-Za-z_][A-Za-z0-9_.-]*(\/[A-Za-z_][A-Za-z0-9_]*){0,5}(\([A-Za-z0-9_:]*\))?$/;
const TestName = (name: string) =>
  rule(
    name,
    (v) =>
      TEST.test(v) && v.length <= 256 && (v.includes("/") || !/\(/.test(v)),
    "must be Target, Target/Suite or Target/Suite/test",
  );
const TargetName = rule(
  "e2eTargets",
  (v) => /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(v),
  "must be a test target's name of A-Z a-z 0-9 . _ -",
);

const EnvName = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const Minutes = (max: number) => z.coerce.number().int().min(1).max(max);

/** What a build and test run takes. `check` and `run` take the same. */
export const RunArgsSchema = z.object({
  project: Project,
  runId: RunId,
  root: Root,
  lockDir: LockDir,
  sha: rule(
    "sha",
    (v) => /^[0-9a-f]{40}$/.test(v),
    "must be a full commit id: 40 lowercase hex characters",
  ).describe("The commit to test; the checkout is pinned to it"),
  developerDir: DeveloperDir,
  packages: z.array(rule("packages", isRelPath, REL)).max(32).default([])
    .describe(
      "Swift packages whose tests are unit tests: their directories in the checkout (. is the top)",
    ),
  xcodeproj: optional(
    "xcodeproj",
    (v) => isRelPath(v) && v.endsWith(".xcodeproj"),
    REL + ", ending .xcodeproj",
  ).describe("The Xcode project to build, or give workspace"),
  workspace: optional(
    "workspace",
    (v) => isRelPath(v) && v.endsWith(".xcworkspace"),
    REL + ", ending .xcworkspace",
  ).describe("The Xcode workspace to build, or give xcodeproj"),
  scheme: optional(
    "scheme",
    (v) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(v),
    "must be a scheme of A-Z a-z 0-9 . _ -",
  ).describe("The shared scheme to build and test"),
  platform: z.enum(["ios-simulator", "macos"]).default("ios-simulator")
    .describe("Where the scheme is built for and tested"),
  unitTests: z.array(TestName("unitTests")).max(64).default([]).describe(
    "The scheme's unit tests, which always run: usually its unit test targets",
  ),
  e2e: z.enum(["none", "targeted", "full"]).default("none").describe(
    "End-to-end tests: none, only those in e2eTests, or all of e2eTargets",
  ),
  e2eTargets: z.array(TargetName).max(16).default([]).describe(
    "The scheme's end-to-end (UI) test targets",
  ),
  e2eTests: z.array(TestName("e2eTests")).max(64).default([]).describe(
    "With e2e targeted, the tests to run: Target/Suite or Target/Suite/test",
  ),
  device: optional(
    "device",
    (v) => /^[A-Za-z0-9][A-Za-z0-9 ().-]{0,63}$/.test(v),
    "must be a simulator device type's name, such as iPhone 17",
  ).describe("The simulator's device type (empty = the newest iPhone)"),
  os: optional(
    "os",
    (v) => /^[0-9]+(\.[0-9]+){0,2}$/.test(v),
    "must be an iOS version, such as 26.5",
  ).describe("The simulator's iOS version (empty = the newest installed)"),
  testEnv: z.record(z.string(), z.string()).default({}).describe(
    "Environment variables for the scheme's tests. Not for secrets: they are recorded",
  ),
  minFreeGb: z.coerce.number().min(0).max(100_000).default(40).describe(
    "Refuse to start with less free disk than this, in GB",
  ),
  maxSessions: z.coerce.number().int().min(0).max(MAX_SESSIONS).default(1)
    .describe(
      "How many sessions may run on the machine at once, whoever runs them (0 = no limit)",
    ),
  sessionWaitMinutes: Minutes(1440).default(180).describe(
    "How long to wait for other sessions on the machine to end",
  ),
  timeoutMinutes: Minutes(480).default(60).describe(
    "How long any one tool may run before it is stopped",
  ),
});
export type RunArgs = z.infer<typeof RunArgsSchema>;

/** What `pictures` takes. */
export const PicturesArgsSchema = z.object({
  bundles: z.array(
    rule(
      "bundles",
      isAbsPath,
      'must be an absolute path of A-Z a-z 0-9 . _ / -, with no ".."',
    ),
  ).min(1).max(64).describe(
    "Result bundles (.xcresult), directories xcresulttool exported attachments to, or directories holding either",
  ),
  since: optional(
    "since",
    (v) =>
      /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(v) &&
      !Number.isNaN(Date.parse(v)),
    "must be a date and time with its zone, such as 2026-01-31T09:00:00Z",
  ).describe(
    "Skip what was finished before this, such as an earlier run's (empty = skip nothing)",
  ),
  developerDir: DeveloperDir,
  timeoutMinutes: Minutes(480).default(60).describe(
    "How long any one tool may run before it is stopped",
  ),
});

const part = (test: string) => test.split("/")[0];

/** Parse the arguments, refusing with every rule they break. */
export function parseArgs<T extends z.ZodType>(
  schema: T,
  args: unknown,
): z.infer<T> {
  const got = schema.safeParse(args);
  if (got.success) return got.data;
  refuse(
    got.error.issues.map((i) =>
      i.code === "custom" ? i.message : `${i.path.join(".")}: ${i.message}`
    ).join("; "),
  );
}

/** Whether the run builds a scheme, besides any packages. */
export const usesScheme = (a: RunArgs) => a.scheme !== "";

/**
 * The rules between arguments. Above all: unit tests can't be left out, and
 * targeted with no test named is refused, since xcodebuild takes an empty
 * filter for every test.
 */
export function checkRunArgs(args: unknown): RunArgs {
  const a = parseArgs(RunArgsSchema, args);
  const bad: string[] = [];
  if (a.packages.length + a.unitTests.length === 0) {
    bad.push("name the unit tests, in packages or unitTests: they always run");
  }
  if (a.xcodeproj && a.workspace) {
    bad.push("give xcodeproj or workspace, not both");
  }
  const container = a.xcodeproj || a.workspace;
  if (a.scheme && !container) bad.push("scheme needs xcodeproj or workspace");
  if (container && !a.scheme) {
    bad.push("xcodeproj and workspace need a scheme");
  }
  if (!a.scheme && a.unitTests.length > 0) bad.push("unitTests needs a scheme");
  if (!a.scheme && a.e2e !== "none") bad.push(`e2e ${a.e2e} needs a scheme`);
  if (a.e2e !== "none" && a.e2eTargets.length === 0) {
    bad.push(`e2e ${a.e2e} needs e2eTargets`);
  }
  if (a.e2e === "targeted" && a.e2eTests.length === 0) {
    bad.push("e2e targeted needs the tests to run, in e2eTests");
  }
  if (a.e2e !== "targeted" && a.e2eTests.length > 0) {
    bad.push(`e2eTests is only for e2e targeted, not ${a.e2e}`);
  }
  for (const t of a.e2eTests) {
    if (!t.includes("/")) {
      bad.push(`e2eTests ${t} is a whole target: name a suite or a test in it`);
    } else if (!a.e2eTargets.includes(part(t))) {
      bad.push(`e2eTests ${t} is in none of e2eTargets`);
    }
  }
  for (const t of a.unitTests) {
    if (a.e2eTargets.includes(part(t))) {
      bad.push(`unitTests ${t} is in e2eTargets too`);
    }
  }
  for (const name of Object.keys(a.testEnv)) {
    if (!EnvName.test(name)) {
      bad.push(`testEnv ${JSON.stringify(name)} is not a variable's name`);
    }
  }
  if (bad.length > 0) refuse(bad.join("; "));
  return a;
}

/** Shortest secret taken: a shorter one can't be redacted from a log. */
export const SECRET_MIN = 8;

/**
 * The secret test variables: a JSON object of strings, from a vault. No
 * refusal shows any of it but a variable's name.
 */
export function parseSecretEnv(text: string): Record<string, string> {
  if (text.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    refuse("secretEnv is not JSON (its value is not shown)");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    refuse("secretEnv is not a JSON object (its value is not shown)");
  }
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(v)) {
    if (!EnvName.test(name)) {
      refuse("secretEnv has a name no variable can have");
    }
    if (typeof value !== "string") refuse(`secretEnv ${name} is not a string`);
    if (value.length < SECRET_MIN) {
      refuse(
        `secretEnv ${name} is under ${SECRET_MIN} characters, too short to keep out of the logs`,
      );
    }
    env[name] = value;
  }
  return env;
}
