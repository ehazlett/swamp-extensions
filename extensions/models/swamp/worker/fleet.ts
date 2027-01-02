/**
 * `@ehazlett/swamp/worker/fleet`: bring the workers of one serve to a swamp
 * release, one at a time, in the order they are listed. The first failure
 * ends it: the workers after it are not touched.
 *
 * One run writes one `rollout` record, which names the worker that failed and
 * why, and the same as a probe sample, which `@ehazlett/alert/rules` reads.
 * Both are written before a failed run fails.
 *
 * It works through `update` of worker.ts, over `ssh` itself: swamp allows a
 * run 100 calls of another behavior, which `@swamp/ssh` would use up after a
 * few workers.
 */
import { z } from "npm:zod@4";
import {
  fingerprint,
  type SshTarget,
} from "../../provider/contract/contract.ts";
import {
  type Sample,
  SAMPLE_SCHEMA,
  SampleSchema,
  type Status,
} from "../../_lib/sample.ts";
import { capture, sshDeliverSecret, vaultValue } from "../serve/deliver.ts";
import type { Remote } from "../serve/remote.ts";
import { artifactStore, type ReleaseSource } from "./release.ts";
import {
  RecordedFailure,
  Run,
  update,
  updateArguments,
  wantedVersion,
  type WorkerContext,
  type WorkerRuntime,
  type WorkerSettings,
  workerSettings,
  WorkerStepError,
} from "./worker.ts";

const shape = workerSettings.shape;

/** One worker of the fleet: what differs from worker to worker. */
export const fleetWorker = z.strictObject({
  name: shape.name,
  target: shape.target,
  adopt: shape.adopt,
  layout: shape.layout,
  labels: shape.labels,
  concurrency: shape.concurrency,
  drainTimeoutSec: shape.drainTimeoutSec,
});

/** The global arguments: the serve, and its workers in rollout order. */
export const fleetSettings = z.strictObject({
  member: shape.member,
  /** The member's serve as the workers dial it. */
  url: shape.url,
  /** For workers that `@ehazlett/swamp/worker` installed. */
  ca: shape.ca,
  workers: z.array(fleetWorker).min(1).max(64).refine(
    (w) => new Set(w.map((x) => x.name)).size === w.length,
    { message: "a worker is listed twice" },
  ),
});
/** Fleet settings as written in a definition. */
export type FleetSettingsInput = z.input<typeof fleetSettings>;

/** What `rollout` can be asked. Not strict, as `update`'s. */
export const rolloutArguments = z.object({
  version: updateArguments.shape.version.describe(
    "The swamp release: 'member' (the default) for the one the serve has, " +
      "'stable', or an exact version. Never newer than the serve's",
  ),
  skipDisconnected: z.boolean().default(false).describe(
    "Leave a worker that is not connected as it is and go on. Otherwise it " +
      "fails the rollout",
  ),
  skipBusy: z.boolean().default(false).describe(
    "Leave a worker that is running a step as it is and go on. Otherwise it " +
      "finishes its steps first",
  ),
});
/** Arguments of `rollout`, as given. */
export type RolloutInput = z.input<typeof rolloutArguments>;

const workerResult = z.strictObject({
  worker: z.string(),
  host: z.string(),
  outcome: z.enum(["updated", "unchanged", "skipped", "failed", "not-reached"]),
  /** Why it was skipped or failed. */
  reason: z.string().optional(),
  /** The release it had, and the one it has. */
  from: z.string().optional(),
  to: z.string().optional(),
});
/** What one rollout did. Nothing here is secret. */
export const rolloutRecord = z.strictObject({
  ok: z.boolean(),
  /** The release asked for; null when it could not be settled. */
  version: z.string().nullable(),
  /** The worker that ended it. Null for a failure before the first one. */
  failed: z.strictObject({
    worker: z.string(),
    host: z.string(),
    reason: z.string(),
  }).nullable(),
  /** Why it did not start with any worker. */
  reason: z.string().optional(),
  workers: z.array(workerResult),
});
/** One `rollout` record. */
export type RolloutRecord = z.infer<typeof rolloutRecord>;

const why = (error: unknown) =>
  error instanceof RecordedFailure
    ? error.record.reason ?? "failed"
    : error instanceof WorkerStepError
    ? error.step + ": " + error.reason
    : "unexpected error";

/** Each release is looked up, and its archive read, once in a rollout. */
function once(source: ReleaseSource): ReleaseSource {
  const kept = new Map<string, Promise<unknown>>();
  const keep = <T>(key: string, get: () => Promise<T>) => {
    if (!kept.has(key)) kept.set(key, get());
    return kept.get(key) as Promise<T>;
  };
  return {
    find: (name, ms, platform) =>
      keep(
        "find " + name + " " + platform,
        () => source.find(name, ms, platform),
      ),
    pin: (found, ms) =>
      keep(
        "pin " + found.version + " " + found.platform,
        () => source.pin(found, ms),
      ),
  };
}

/**
 * Update the workers one after the other. The version is settled, and refused
 * when it is newer than the serve's, before any worker is looked at.
 */
export async function rollout(
  input: unknown,
  base: WorkerRuntime,
  asked: RolloutInput = {},
): Promise<RolloutRecord> {
  const parsed = fleetSettings.safeParse(input);
  if (!parsed.success) throw new WorkerStepError("settings", "invalid");
  const args = rolloutArguments.safeParse(asked);
  if (!args.success) throw new WorkerStepError("rollout", "arguments");
  const { workers, ...shared } = parsed.data;
  const rt = { ...base, releases: once(base.releases ?? artifactStore()) };
  const record: RolloutRecord = {
    ok: true,
    version: null,
    failed: null,
    workers: workers.map((w) => ({
      worker: w.name,
      host: w.target.host,
      outcome: "not-reached",
    })),
  };
  const all: WorkerSettings[] = workers.map((w) =>
    workerSettings.parse({ ...shared, ...w })
  );
  try {
    const run = new Run(all[0], rt);
    // `stable` is one version on every platform.
    record.version = await wantedVersion(
      run,
      args.data.version ?? "member",
      "linux-x86_64",
      await run.memberVersion(),
    );
  } catch (error) {
    return { ...record, ok: false, reason: why(error) };
  }
  for (const [i, s] of all.entries()) {
    const result = record.workers[i];
    try {
      const row = await new Run(s, rt).worker();
      const connected = row?.status === "idle" || row?.status === "busy" ||
        row?.status === "draining";
      if (!connected) {
        if (!args.data.skipDisconnected) {
          throw new WorkerStepError("connect", "not-connected");
        }
        Object.assign(result, { outcome: "skipped", reason: "not-connected" });
        continue;
      }
      if (
        args.data.skipBusy &&
        (row.status !== "idle" || (row.activeDispatchIds ?? []).length > 0)
      ) {
        Object.assign(result, { outcome: "skipped", reason: "busy" });
        continue;
      }
      const done = await update(s, rt, { version: record.version });
      Object.assign(result, {
        outcome: done.summary.start === "unchanged" ? "unchanged" : "updated",
        from: String(done.summary.previousVersion),
        to: done.release,
      });
    } catch (error) {
      const reason = why(error);
      Object.assign(result, { outcome: "failed", reason });
      record.ok = false;
      record.failed = { worker: s.name, host: s.target.host, reason };
      break;
    }
  }
  return rolloutRecord.parse(record);
}

const TYPE = "@ehazlett/swamp/worker/fleet";

/**
 * A rollout as a probe sample: a status per worker and one for the whole. A
 * worker that was skipped or not reached is `unknown`, which clears no alert.
 */
export function rolloutSample(
  record: RolloutRecord,
  fleet: string,
  now: Date = new Date(),
): Sample {
  const count = (outcome: string) =>
    record.workers.filter((w) => w.outcome === outcome).length;
  return {
    schema: SAMPLE_SCHEMA,
    probe: TYPE,
    target: fleet,
    collectedAt: now.toISOString(),
    metrics: ["updated", "unchanged", "skipped", "failed", "not-reached"]
      .map((outcome) => ({
        name: "swamp.worker.rollout.workers",
        value: count(outcome),
        unit: "1",
        labels: { outcome },
      })),
    status: [
      {
        name: "swamp.worker.rollout",
        state: record.ok ? "ok" : "crit",
        detail: record.ok
          ? "swamp " + record.version
          : record.failed
          ? record.failed.worker + " on " + record.failed.host + ": " +
            record.failed.reason
          : record.reason,
      },
      ...record.workers.map((w): Status => ({
        name: "swamp.worker.update",
        state: w.outcome === "failed"
          ? "crit"
          : w.outcome === "updated" || w.outcome === "unchanged"
          ? "ok"
          : "unknown",
        detail: w.reason ?? w.outcome,
        labels: { worker: w.worker, host: w.host },
      })),
    ],
  };
}

/**
 * A command as one-line arguments, which `capture` takes: a script goes
 * base64 encoded, in pieces.
 */
export function oneLine(argv: string[]): string[] {
  const at = argv.findIndex((a) => a.includes("\n"));
  if (at < 0) return argv;
  const [sh, c, script, name, ...args] = argv;
  if (at !== 2 || sh !== "/bin/sh" || c !== "-c") {
    throw new Error("not a script");
  }
  const pieces = new TextEncoder().encode(script).toBase64()
    .match(/.{1,4000}/g)!;
  return [
    sh,
    c,
    'n=$1 b=; shift; while [ "$n" -gt 0 ]; do b=$b$1; shift; n=$((n - 1)); done; ' +
    'eval "$(printf %s "$b" | base64 -d)"',
    name,
    String(pieces.length),
    ...pieces,
    ...args,
  ];
}

/** `ssh` itself, with each target's pinned host key and its key's vault. */
export function directRuntime(context: WorkerContext): WorkerRuntime {
  const key = (target: SshTarget) => vaultValue(context, target.key, "key");
  const deliver = sshDeliverSecret(key);
  const read = async (target: SshTarget, argv: string[], timeoutMs: number) =>
    await capture(
      { argv, target, key: await key(target) },
      AbortSignal.timeout(Math.min(timeoutMs, 900000)),
    );
  const remote: Remote = {
    async verify(target) {
      if (await fingerprint(target.hostKey) !== target.hostKeyFingerprint) {
        throw new Error("host key");
      }
    },
    async exec(target, argv, timeoutMs, options = {}) {
      const line = oneLine(argv);
      return new TextDecoder().decode(
        await read(
          target,
          options.sudo ? ["sudo", "-n", "--", ...line] : line,
          timeoutMs,
        ),
      );
    },
    copy: (target, file, data, timeoutMs) =>
      deliver(target, file, data, timeoutMs, { limit: 1024 * 1024 }),
  };
  return {
    remote,
    deliver,
    capture: read,
    secret: (ref) => vaultValue(context, ref, "source-failed"),
  };
}

type FleetContext = Omit<WorkerContext, "writeResource"> & {
  writeResource: (
    spec: string,
    name: string,
    data: RolloutRecord | Sample,
  ) => Promise<{ name: string }>;
};

/** `@ehazlett/swamp/worker/fleet`: one definition per serve. */
export function fleetModel(
  runtime: (context: WorkerContext) => WorkerRuntime = directRuntime,
) {
  return {
    type: TYPE,
    version: "2027.01.02.1",
    globalArguments: fleetSettings,
    resources: {
      rollout: {
        description:
          "What a rollout did with each worker, and which one ended it and why",
        schema: rolloutRecord,
        lifetime: "infinite",
        garbageCollection: 50,
      },
      sample: {
        description: "The rollout as a probe sample (ehazlett.probe.sample/v1)",
        schema: SampleSchema,
        lifetime: "infinite",
        garbageCollection: 50,
      },
    },
    methods: {
      rollout: {
        description:
          "Update the workers to a swamp release one at a time, stop at the " +
          "first failure, and record which worker it was and why",
        kind: "action" as const,
        arguments: rolloutArguments,
        execute: async (args: RolloutInput, context: FleetContext) => {
          const rt: WorkerRuntime = {
            log: (message, values) => context.logger?.info(message, values),
            ...runtime(context as unknown as WorkerContext),
          };
          const record = await rollout(context.globalArgs, rt, args);
          const handles = [
            await context.writeResource("rollout", "rollout", record),
            await context.writeResource(
              "sample",
              "sample",
              rolloutSample(record, context.definition.name),
            ),
          ];
          // Both are written first, so a failure is on record too.
          if (!record.ok) {
            throw new Error(
              record.failed
                ? "the rollout stopped at " + record.failed.worker + " on " +
                  record.failed.host + ": " + record.failed.reason
                : "the rollout did not start: " + record.reason,
            );
          }
          return { dataHandles: handles };
        },
      },
    },
  };
}

/** The published behavior. */
export const model = {
  ...fleetModel(),
  type: "@ehazlett/swamp/worker/fleet",
  version: "2027.01.02.1",
};
