/**
 * `@ehazlett/xcode` — builds and tests one commit of a Swift package or an
 * Xcode project, for the iOS simulator or macOS, on the Mac it runs on.
 *
 * `run` is one method, not one per tool, on purpose. A worker does one step at
 * a time, so while `run` runs no other run's step gets in between; and a
 * cancelled workflow skips the steps it has left, so only the method itself
 * can always clean up. What even it can't (a killed worker, a power cut), the
 * next `check` does.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  checkRunArgs,
  LockDir,
  parseArgs,
  parseSecretEnv,
  PicturesArgsSchema,
  Project,
  refuse,
  Root,
  type RunArgs,
  RunArgsSchema,
  RunId,
  usesScheme,
} from "./_lib/args.ts";
import {
  claimRun,
  exists,
  freeGb,
  largest,
  liveRuns,
  type Places,
  places,
  removeRun,
  type RunPlaces,
  runPlaces,
  type Simulator,
  simulatorName,
  sweep,
} from "./_lib/files.ts";
import {
  exportAttachments,
  findSources,
  keepPictures,
  keepSource,
  type Kept,
} from "./_lib/pictures.ts";
import {
  count,
  type Counts,
  swiftTestCounter,
  testMatches,
  type TestRow,
  testRows,
} from "./_lib/results.ts";
import { holders, LOCK_DIR, takeSession } from "./_lib/session.ts";
import { pickSimulator } from "./_lib/simulator.ts";
import {
  bin,
  forCleanup,
  type Logger,
  redactor,
  run,
  runJson,
  type Tools,
} from "./_lib/tools.ts";

/** Most of the log kept as data; the start of a longer one is dropped. */
const LOG_MAX = 20_000_000;

type Handle = { name: string };
type Context = {
  logger: Logger;
  signal?: AbortSignal;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<Handle>;
  createFileWriter: (
    spec: string,
    name: string,
  ) => { writeAll(content: Uint8Array): Promise<Handle> };
};

const RunSecretsSchema = RunArgsSchema.extend({
  secretEnv: z.string().default("").meta({ sensitive: true }).describe(
    "Secret environment variables for the scheme's tests, from a vault: a JSON object of strings, each at least 8 characters",
  ),
});

const WhereSchema = z.object({
  project: Project,
  root: Root,
  lockDir: LockDir,
});
const CleanSchema = WhereSchema.extend({
  runId: z.union([z.literal(""), RunId]).default("").describe(
    "Only this run, even one that never started (empty = every run that is over)",
  ),
  caches: z.boolean().default(false).describe(
    "Also remove the project's downloaded packages (refused while it has a live run)",
  ),
});

const HolderSchema = z.object({
  slot: z.number(),
  project: z.string(),
  runId: z.string(),
  since: z.string(),
});
const StatusSchema = z.object({
  project: z.string(),
  freeGb: z.number(),
  largest: z.array(z.object({ path: z.string(), gb: z.number() })),
  sessions: z.array(HolderSchema),
  removed: z.array(z.string()),
  live: z.array(z.string()),
  problems: z.array(z.string()),
  checkout: z.string(),
});

const CountsSchema = z.object({
  passed: z.number(),
  failed: z.number(),
  skipped: z.number(),
});
const PhaseSchema = z.object({
  name: z.string(),
  result: z.enum(["passed", "failed", "skipped"]),
  seconds: z.number(),
  /** Tests that ran; those skipped are counted apart. */
  tests: z.number(),
  skipped: z.number(),
  detail: z.string(),
});
const ResultSchema = z.object({
  project: z.string(),
  runId: z.string(),
  sha: z.string(),
  version: z.string(),
  xcode: z.string(),
  platform: z.string(),
  passed: z.boolean(),
  error: z.string(),
  e2e: z.string(),
  e2eTests: z.array(z.string()),
  waitedSeconds: z.number(),
  phases: z.array(PhaseSchema),
  counts: CountsSchema,
  tests: z.array(z.object({
    target: z.string(),
    suites: z.array(z.string()),
    name: z.string(),
    result: z.string(),
  })),
  failures: z.array(z.object({ name: z.string(), message: z.string() })),
  simulator: z.object({ device: z.string(), os: z.string() }).nullable(),
  pictures: z.array(z.string()),
  /** Pictures over the most a run keeps. */
  picturesLeftOut: z.number(),
  /** Whether the log lost its start, being too long. */
  logCut: z.boolean(),
  notRemoved: z.array(z.string()),
});
const PicturesSchema = z.object({
  pictures: z.array(z.object({
    name: z.string(),
    /** The bundle or directory it came from. */
    from: z.string(),
  })),
  /** Pictures over the most one call keeps. */
  picturesLeftOut: z.number(),
  sources: z.array(z.object({
    path: z.string(),
    made: z.string(),
    /** Older than `since`, so not read. */
    skipped: z.boolean(),
    pictures: z.number(),
  })),
});
type Result = z.infer<typeof ResultSchema>;

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

async function toolsFor(
  ctx: Context,
  a: { developerDir?: string; timeoutMinutes?: number },
  extra: Partial<Tools> = {},
): Promise<Tools> {
  const t: Tools = {
    env: {},
    timeoutMinutes: a.timeoutMinutes ?? 5,
    signal: ctx.signal,
    log: ctx.logger,
    redact: (s) => s,
    ...extra,
  };
  const dir = a.developerDir ||
    (await run("xcode-select", bin.xcodeSelect, ["-p"], t, { capture: true }))
      .trim();
  t.env = { DEVELOPER_DIR: dir };
  return t;
}

/** The nearest directory there is, to ask about its volume. */
async function nearest(dir: string): Promise<string> {
  while (dir !== "" && !(await exists(dir))) {
    dir = dir.slice(0, dir.lastIndexOf("/"));
  }
  return dir || "/";
}

async function status(
  a: { project: string; lockDir: string },
  p: Places,
  t: Tools,
) {
  return {
    project: a.project,
    freeGb: await freeGb(await nearest(p.base), t),
    largest: await largest(p, t),
    sessions: await holders(a.lockDir || LOCK_DIR),
    removed: [] as string[],
    live: [] as string[],
    problems: [] as string[],
    checkout: "",
  };
}

function refuseLowDisk(
  free: number,
  a: RunArgs,
  dirs: { path: string; gb: number }[],
): void {
  if (free >= a.minFreeGb) return;
  const mine = dirs.map((d) => `${d.path} ${d.gb} GB`).join(", ");
  refuse(
    `only ${free} GB of disk is free, under minFreeGb ${a.minFreeGb}; this project's largest directories: ${
      mine || "none"
    }`,
  );
}

const git = (dir: string, args: string[], t: Tools) =>
  run(`git ${args[0]}`, bin.git, ["-C", dir, ...args], t, { capture: true });

/** Put the checkout at exactly `sha`: a branch may have moved on since. */
async function pinCheckout(a: RunArgs, dir: string, t: Tools): Promise<void> {
  if (!(await exists(dir))) refuse(`there is no checkout at ${dir}`);
  if ((await git(dir, ["rev-parse", "HEAD"], t)).trim() !== a.sha) {
    try {
      await git(dir, ["merge-base", "--is-ancestor", a.sha, "HEAD"], t);
    } catch (e) {
      if (t.signal?.aborted) throw e;
      refuse(`the branch checked out does not contain ${a.sha}: push it first`);
    }
    await git(dir, ["checkout", "--quiet", "--detach", a.sha], t);
  }
  const changes = (await git(dir, ["status", "--porcelain"], t)).trimEnd();
  if (changes) refuse(`the checkout is not clean before the run:\n${changes}`);
}

/** Refuse a run that changed what it tested. New files are only mentioned. */
async function checkUnchanged(
  a: RunArgs,
  dir: string,
  t: Tools,
): Promise<void> {
  const head = (await git(dir, ["rev-parse", "HEAD"], t)).trim();
  if (head !== a.sha) refuse(`the run moved the checkout to ${head}`);
  const all = (await git(dir, ["status", "--porcelain"], t)).trimEnd();
  const changes = all.split("\n").filter((l) => l && !l.startsWith("??"));
  if (changes.length > 0) {
    refuse(`the run changed files of the commit:\n${changes.join("\n")}`);
  }
  if (all) {
    t.log.warning("the run left new files that git does not ignore: {files}", {
      files: all,
    });
  }
}

type Phase = { tests?: number; skipped?: number; detail?: string };

/** One run, from its turn to the last test. */
class Session {
  readonly handles: Handle[] = [];
  simulator: (Simulator & { device: string; os: string }) | null = null;

  constructor(
    readonly a: RunArgs,
    readonly at: RunPlaces,
    readonly cache: string,
    readonly ctx: Context,
    readonly t: Tools,
    readonly secrets: Record<string, string>,
    readonly result: Result,
  ) {}

  /** Do one part, and record how it went. A failed part doesn't stop here. */
  async phase(name: string, f: () => Promise<Phase>): Promise<boolean> {
    const from = Date.now();
    const done = (result: "passed" | "failed", p: Phase) => {
      this.result.phases.push({
        name,
        result,
        seconds: Math.round((Date.now() - from) / 1000),
        tests: p.tests ?? 0,
        skipped: p.skipped ?? 0,
        detail: p.detail ?? "",
      });
      this.ctx.logger.info("{name}: {result}{tests}", {
        name,
        result,
        tests: p.tests === undefined
          ? ""
          : `, ${p.tests} tests run, ${p.skipped ?? 0} skipped`,
      });
      return result === "passed";
    };
    try {
      return done("passed", await f());
    } catch (e) {
      done("failed", { detail: this.t.redact(message(e)) });
      if (this.t.signal?.aborted) throw e;
      return false;
    }
  }

  skip(name: string, detail: string): void {
    this.result.phases.push({
      name,
      result: "skipped",
      seconds: 0,
      tests: 0,
      skipped: 0,
      detail,
    });
  }

  async package(dir: string, i: number): Promise<Phase> {
    const counter = swiftTestCounter();
    const t = {
      ...this.t,
      onLine: (line: string) => {
        counter.line(line);
        this.t.onLine?.(line);
      },
    };
    await run("swift test", bin.swift, [
      "test",
      "--package-path",
      dir === "." ? this.at.checkout : `${this.at.checkout}/${dir}`,
      "--scratch-path",
      `${this.at.work}/package-${i}`,
      "--cache-path",
      `${this.cache}/swiftpm`,
    ], t);
    const { ran, skipped } = counter.counts();
    if (ran + skipped === 0) refuse(`the package ${dir} ran no tests`);
    return { tests: ran, skipped };
  }

  async makeSimulator(): Promise<Phase> {
    const pick = await pickSimulator(this.a, this.t);
    const name = simulatorName(this.a.project, this.a.runId);
    const udid = (await run(
      "simctl create",
      bin.xcrun,
      [
        "simctl",
        "create",
        name,
        pick.deviceType,
        pick.runtime,
      ],
      this.t,
      { capture: true },
    )).trim();
    if (!/^[0-9A-Fa-f-]{36}$/.test(udid)) {
      refuse("simctl create did not print a simulator's id");
    }
    this.simulator = { name, udid, device: pick.device, os: pick.os };
    this.result.simulator = { device: pick.device, os: pick.os };
    return { detail: `${pick.device}, iOS ${pick.os}` };
  }

  private xcodebuild(action: string[], tests: boolean): string[] {
    const { a } = this;
    const arch = Deno.build.arch === "aarch64" ? "arm64" : "x86_64";
    return [
      ...action,
      ...(a.workspace
        ? ["-workspace", `${this.at.checkout}/${a.workspace}`]
        : ["-project", `${this.at.checkout}/${a.xcodeproj}`]),
      "-scheme",
      a.scheme,
      "-destination",
      a.platform === "macos"
        ? `platform=macOS,arch=${arch}`
        : this.simulator
        ? `id=${this.simulator.udid}`
        : "generic/platform=iOS Simulator",
      // Any simulator would be built for every processor.
      ...(a.platform === "macos" || this.simulator ? [] : [`ARCHS=${arch}`]),
      "-derivedDataPath",
      `${this.at.work}/derived-data`,
      "-clonedSourcePackagesDirPath",
      `${this.cache}/xcode-packages`,
      // Nobody is there to answer Xcode's question about trusting these.
      "-skipPackagePluginValidation",
      "-skipMacroValidation",
      // Signed to run locally: entitlements work and no account is needed.
      ...(tests || a.platform === "macos"
        ? [
          "CODE_SIGN_IDENTITY=-",
          "CODE_SIGN_STYLE=Manual",
          "DEVELOPMENT_TEAM=",
          "PROVISIONING_PROFILE_SPECIFIER=",
        ]
        : ["CODE_SIGNING_ALLOWED=NO"]),
    ];
  }

  async build(tests: boolean): Promise<Phase> {
    await run(
      "xcodebuild",
      bin.xcodebuild,
      this.xcodebuild([tests ? "build-for-testing" : "build"], tests),
      this.t,
    );
    return {};
  }

  /** Run the tests the filters name; each must name at least one. */
  async test(name: string, filters: string[]): Promise<Phase> {
    const bundle = `${this.at.work}/${name}.xcresult`;
    const env: Record<string, string> = {};
    // xcodebuild hands TEST_RUNNER_<name> to the tests as <name>.
    for (
      const [k, v] of Object.entries({ ...this.a.testEnv, ...this.secrets })
    ) {
      env[`TEST_RUNNER_${k}`] = v;
    }
    let failed: unknown = null;
    try {
      await run(
        "xcodebuild",
        bin.xcodebuild,
        [
          ...this.xcodebuild(["test-without-building"], true),
          // In parallel, Xcode clones the simulator and leaves the clones.
          "-parallel-testing-enabled",
          "NO",
          "-resultBundlePath",
          bundle,
          ...filters.map((f) => `-only-testing:${f}`),
        ],
        this.t,
        { env },
      );
    } catch (e) {
      failed = e;
    }
    let rows: TestRow[] = [];
    try {
      rows = await this.read(bundle, name);
    } catch (e) {
      if (!failed) throw e;
      this.ctx.logger.warning("{name}: no results to read: {why}", {
        name,
        why: this.t.redact(message(e)),
      });
    }
    const none = filters.filter((f) => !rows.some((r) => testMatches(f, r)));
    const { failed: bad, skipped } = count(rows);
    if (bad > 0) refuse(`${bad} of ${rows.length} tests failed`);
    if (failed) throw failed;
    if (none.length > 0) refuse(`no test ran for ${none.join(", ")}`);
    return { tests: rows.length - skipped, skipped };
  }

  /** Copy a result bundle's tests, failures and pictures into the result. */
  private async read(bundle: string, name: string): Promise<TestRow[]> {
    const get = <T>(what: string) =>
      runJson<T>("xcresulttool", bin.xcrun, [
        "xcresulttool",
        "get",
        "test-results",
        what,
        "--path",
        bundle,
      ], this.t);
    const rows = testRows(await get("tests"));
    for (const r of rows) r.name = this.t.redact(r.name);
    this.result.tests.push(...rows);
    const c = count(rows);
    for (const k of Object.keys(c) as (keyof Counts)[]) {
      this.result.counts[k] += c[k];
    }
    const summary = await get<
      { testFailures?: Record<string, unknown>[] }
    >("summary");
    for (const f of summary.testFailures ?? []) {
      this.result.failures.push({
        name: this.t.redact(String(f.testIdentifierString ?? f.testName ?? "")),
        message: this.t.redact(String(f.failureText ?? "")),
      });
    }
    await this.keepPictures(bundle, `${this.at.work}/${name}-attachments`);
    return rows;
  }

  private async keepPictures(bundle: string, dir: string): Promise<void> {
    await exportAttachments(bundle, dir, this.t);
    const kept = {
      names: this.result.pictures,
      leftOut: this.result.picturesLeftOut,
    };
    try {
      await keepPictures(dir, kept, this.t.redact, async (name, bytes) => {
        this.handles.push(
          await this.ctx.createFileWriter("picture", name).writeAll(bytes),
        );
      });
    } finally {
      this.result.picturesLeftOut = kept.leftOut;
    }
  }

  /** Everything, in order. True when all of it passed. */
  async all(): Promise<boolean> {
    const { a, t } = this;
    this.result.xcode = (await run(
      "xcodebuild -version",
      bin.xcodebuild,
      ["-version"],
      t,
      { capture: true },
    )).trim().split("\n").join(", ");
    await pinCheckout(a, this.at.checkout, t);
    await Deno.mkdir(this.at.work, { recursive: true });
    await Deno.mkdir(this.cache, { recursive: true });
    let ok = true;
    for (const [i, dir] of a.packages.entries()) {
      ok = await this.phase(`package ${dir}`, () => this.package(dir, i)) && ok;
    }
    if (usesScheme(a)) {
      const tests = a.unitTests.length > 0 || a.e2e !== "none";
      let built = !tests || a.platform === "macos" ||
        await this.phase("simulator", () => this.makeSimulator());
      built = built && await this.phase("build", () => this.build(tests));
      ok = built && ok;
      if (a.unitTests.length > 0) {
        if (built) {
          ok = await this.phase(
            "unit tests",
            () => this.test("unit", a.unitTests),
          ) && ok;
        } else this.skip("unit tests", "nothing was built");
      }
      if (a.e2e !== "none") {
        // They hold the machine longest: not for a commit that failed already.
        if (ok) {
          ok = await this.phase(
            `e2e ${a.e2e}`,
            () =>
              this.test("e2e", a.e2e === "full" ? a.e2eTargets : a.e2eTests),
          );
        } else this.skip(`e2e ${a.e2e}`, "an earlier part failed");
      }
    }
    return await this.phase("checkout unchanged", async () => {
      await checkUnchanged(a, this.at.checkout, t);
      return {};
    }) && ok;
  }
}

async function runAll(
  a: RunArgs,
  secrets: Record<string, string>,
  ctx: Context,
): Promise<{ dataHandles: Handle[] }> {
  const redact = redactor(Object.values(secrets));
  const result: Result = {
    project: a.project,
    runId: a.runId,
    sha: a.sha,
    version: model.version,
    xcode: "",
    platform: a.platform,
    passed: false,
    error: "",
    e2e: a.e2e,
    e2eTests: a.e2eTests,
    waitedSeconds: 0,
    phases: [],
    counts: { passed: 0, failed: 0, skipped: 0 },
    tests: [],
    failures: [],
    simulator: null,
    pictures: [],
    picturesLeftOut: 0,
    logCut: false,
    notRemoved: [],
  };
  let kept: string[] = [], size = 0;
  const t = await toolsFor(ctx, a, {
    redact,
    onLine: (line) => {
      kept.push(line);
      size += line.length + 1;
      if (size > LOG_MAX * 2) {
        const text = kept.join("\n").slice(-LOG_MAX);
        kept = [text];
        result.logCut = true;
        size = text.length;
      }
    },
  });
  const p = places(a.root, a.project);
  const at = runPlaces(p, a.runId);
  if (!(await exists(at.dir))) {
    refuse(`${at.dir} is not there: check makes it, then the checkout goes in`);
  }
  const claim = await claimRun(at);
  const s = new Session(a, at, p.cache, ctx, t, secrets, result);
  let giveBack = () => {};
  try {
    const from = Date.now();
    giveBack = await takeSession({
      dir: a.lockDir || LOCK_DIR,
      max: a.maxSessions,
      project: a.project,
      runId: a.runId,
      waitMinutes: a.sessionWaitMinutes,
      signal: ctx.signal,
      log: ctx.logger,
    });
    result.waitedSeconds = Math.round((Date.now() - from) / 1000);
    // Again: the run before this one may have filled the disk.
    refuseLowDisk(await freeGb(p.base, t), a, await largest(p, t));
    result.passed = await s.all();
    if (!result.passed) {
      const failed = result.phases.filter((x) => x.result === "failed");
      result.error = failed.map((x) => `${x.name}: ${x.detail}`).join("\n");
    }
  } catch (e) {
    result.passed = false;
    result.error = redact(message(e));
  } finally {
    // The session is kept until all is removed, so the next run starts clean.
    try {
      const sims = s.simulator ? [s.simulator] : [];
      result.notRemoved = await removeRun(a.project, a.runId, at, sims, t);
    } finally {
      giveBack();
      claim.close();
    }
  }
  const all = kept.join("\n");
  const text = all.slice(-LOG_MAX);
  if (text.length < all.length) result.logCut = true;
  s.handles.push(
    await ctx.createFileWriter("log", "log").writeAll(
      new TextEncoder().encode(text + "\n"),
    ),
    await ctx.writeResource("result", "result", result),
  );
  if (!result.passed) refuse(result.error);
  return { dataHandles: s.handles };
}

/** Save the pictures of result bundles that are already on the Mac. */
async function savePictures(
  a: z.infer<typeof PicturesArgsSchema>,
  ctx: Context,
): Promise<{ dataHandles: Handle[] }> {
  const t = await toolsFor(ctx, a);
  const since = a.since ? Date.parse(a.since) : -Infinity;
  const handles: Handle[] = [];
  const kept: Kept = { names: [], leftOut: 0 };
  const pictures: { name: string; from: string }[] = [];
  const sources: z.infer<typeof PicturesSchema>["sources"] = [];
  for (const s of await findSources(a.bundles, t)) {
    const before = pictures.length;
    const skipped = s.made.getTime() < since;
    if (!skipped) {
      await keepSource(s, kept, t, async (name, bytes) => {
        handles.push(
          await ctx.createFileWriter("picture", name).writeAll(bytes),
        );
        pictures.push({ name, from: s.path });
      });
    }
    const n = pictures.length - before;
    sources.push({
      path: s.path,
      made: s.made.toISOString(),
      skipped,
      pictures: n,
    });
    ctx.logger.info("{path}: {what}", {
      path: s.path,
      what: skipped ? `skipped, older than ${a.since}` : `${n} pictures saved`,
    });
  }
  if (pictures.length === 0) ctx.logger.info("there were no pictures to save");
  if (kept.leftOut > 0) {
    ctx.logger.warning("{n} pictures were left out, over the most kept", {
      n: kept.leftOut,
    });
  }
  handles.push(
    await ctx.writeResource("pictures", "pictures", {
      pictures,
      picturesLeftOut: kept.leftOut,
      sources,
    }),
  );
  return { dataHandles: handles };
}

const month = { lifetime: "30d" as const, garbageCollection: 10 };

/** The `@ehazlett/xcode` behavior. */
export const model = {
  type: "@ehazlett/xcode",
  version: "2026.12.29.1",
  description:
    "Builds and tests one commit of a Swift package or an Xcode project, for the iOS simulator or macOS: unit tests always, end-to-end tests by name or all, one session at a time on the machine, and nothing left behind",
  globalArguments: z.object({}),
  upgrades: [{
    toVersion: "2026.12.26.1",
    description: "No global arguments",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }, {
    toVersion: "2026.12.29.1",
    description:
      "Adds the pictures method; arguments and data otherwise unchanged",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }],
  resources: {
    status: {
      description:
        "Free disk, the project's largest directories, the machine's sessions, and what was removed",
      schema: StatusSchema,
      ...month,
    },
    result: {
      description:
        "What a run did: each part, every test, the failures, and anything it could not remove",
      schema: ResultSchema,
      ...month,
    },
    pictures: {
      description:
        "What pictures saved: each picture with where it came from, and what was skipped or left out",
      schema: PicturesSchema,
      ...month,
    },
  },
  files: {
    log: {
      description: "The tools' output, secrets hidden",
      contentType: "text/plain",
      ...month,
    },
    picture: {
      description: "A screenshot the tests attached",
      contentType: "image/png",
      ...month,
    },
  },
  methods: {
    check: {
      description:
        "Before the checkout: check the arguments, remove what the project's crashed runs left, refuse when there is too little free disk, and make the run's directory",
      arguments: RunArgsSchema,
      execute: async (args: z.infer<typeof RunArgsSchema>, ctx: Context) => {
        const a = checkRunArgs(args);
        const t = await toolsFor(ctx, a);
        await run("xcodebuild -version", bin.xcodebuild, ["-version"], t);
        const p = places(a.root, a.project);
        const swept = await sweep(a.project, p, t);
        const at = runPlaces(p, a.runId);
        const now = { ...await status(a, p, t), ...swept };
        refuseLowDisk(now.freeGb, a, now.largest);
        await Deno.mkdir(at.dir, { recursive: true, mode: 0o700 });
        ctx.logger.info("{freeGb} GB of disk is free", { freeGb: now.freeGb });
        return {
          dataHandles: [
            await ctx.writeResource("status", "status", {
              ...now,
              checkout: at.checkout,
            }),
          ],
        };
      },
    },
    run: {
      description:
        "Wait for a session on the machine, then test the packages, build the scheme, run its unit tests and the end-to-end tests asked for, and remove everything the run made, whatever happened",
      arguments: RunSecretsSchema,
      execute: async (args: z.infer<typeof RunSecretsSchema>, ctx: Context) => {
        const { secretEnv, ...rest } = args;
        const a = checkRunArgs(rest);
        const secrets = parseSecretEnv(secretEnv ?? "");
        const both = Object.keys(secrets).filter((k) => k in a.testEnv);
        if (both.length > 0) {
          refuse(`in both testEnv and secretEnv: ${both.join(", ")}`);
        }
        return await runAll(a, secrets, ctx);
      },
    },
    pictures: {
      description:
        "Save the screenshots in result bundles already on the Mac, or in directories of exported attachments, changing nothing of them; needs no session",
      arguments: PicturesArgsSchema,
      execute: async (
        args: z.infer<typeof PicturesArgsSchema>,
        ctx: Context,
      ) => await savePictures(parseArgs(PicturesArgsSchema, args), ctx),
    },
    clean: {
      description:
        "Remove what the project's runs that are over left behind, or one run's; never a live run's, nor anything of another project",
      arguments: CleanSchema,
      execute: async (args: z.infer<typeof CleanSchema>, ctx: Context) => {
        const a = parseArgs(CleanSchema, args);
        const t = forCleanup(await toolsFor(ctx, {}));
        const p = places(a.root, a.project);
        const swept = await sweep(a.project, p, t, a.runId || undefined);
        if (a.caches) {
          if ((await liveRuns(p)).length > 0) {
            refuse("the project has a live run using its packages: try later");
          }
          await Deno.remove(p.cache, { recursive: true }).catch((e) => {
            if (!(e instanceof Deno.errors.NotFound)) throw e;
          });
        }
        const handle = await ctx.writeResource("status", "status", {
          ...await status(a, p, t),
          ...swept,
        });
        if (swept.problems.length > 0) {
          refuse(`not all was removed: ${swept.problems.join("; ")}`);
        }
        return { dataHandles: [handle] };
      },
    },
    status: {
      description:
        "Record free disk, the project's largest directories and who has the machine's sessions; changes nothing",
      arguments: WhereSchema,
      execute: async (args: z.infer<typeof WhereSchema>, ctx: Context) => {
        const a = parseArgs(WhereSchema, args);
        const t = await toolsFor(ctx, {});
        const now = await status(a, places(a.root, a.project), t);
        return {
          dataHandles: [await ctx.writeResource("status", "status", now)],
        };
      },
    },
  },
};
