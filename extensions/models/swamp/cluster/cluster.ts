import { z } from "npm:zod@4";
import { hash, id } from "../serve/state.ts";
import {
  type Args,
  type Context as Calls,
  inspect,
  inspection,
  type Operation,
  plan,
  proposal,
  reason,
  scalePlan,
  transition,
} from "./controller.ts";
import {
  backupList,
  backupRecord,
  destroyPlanRecord,
  destroyRecord,
  observation,
  publicRecord,
  Refusal,
  restoreRecord,
  retention,
  rotationKinds,
  rotationPlan,
  rotationRecord,
  scalePlanRecord,
  upgradeRecord,
} from "./state.ts";
import {
  backup,
  listBackups,
  restoreFinish,
  restoreStart,
  restoreState,
} from "./backup.ts";
import { driftLook, driftReport } from "./drift.ts";
import { driftRecord, driftStep } from "./finding.ts";
import {
  upgradeBack,
  upgradeCheck,
  upgradeFinish,
  upgradeServe,
  upgradeStart,
} from "./upgrade.ts";
import {
  rotateBack,
  rotateCheck,
  rotateFinish,
  rotateKey,
  rotatePlan,
  rotateServe,
  rotateStart,
  rotateTrust,
} from "./rotate.ts";
import {
  publicApprove,
  publicClose,
  publicFinish,
  publicInput,
  publicOpen,
  publicServe,
} from "./public.ts";
import { initializeFrom, revise, simulatedAt } from "./setup.ts";
import {
  destroy,
  destroyBackup,
  destroyFinish,
  destroyPlan,
  destroyWorker,
  MAX_DESTROYED,
} from "./destroy.ts";
import { requireDestroyed } from "./destroyed.ts";
import type { OwnRecords } from "./provider.ts";
/** What `revise` staged, or why it refused. */
const revision = z.strictObject({
  status: z.enum(["staged", "refused"]),
  reason: z.string().max(160),
  /** SHA-256 of the spec as staged, after the cluster's spelling. */
  desiredDigest: hash.nullable(),
  /** The plan's serve identity and worker digests. */
  digest: hash.nullable(),
  workersDigest: hash.nullable(),
  simulated: z.boolean(),
  revisedAt: z.string(),
});
/** What `initialize` did. */
const initialization = z.strictObject({
  status: z.enum(["created", "exists", "refused"]),
  reason: z.string().max(160),
  stateDir: z.string(),
  simulated: z.boolean(),
  initializedAt: z.string(),
});
/** Why a plan method failed, for the run that asked. */
const failure = z.strictObject({
  method: z.enum(["plan", "scalePlan", "rotatePlan"]),
  /** The workflow run whose step it was. */
  run: z.string(),
  /** The method's own error. */
  reason: z.string().max(160),
  failedAt: z.string(),
});
const globals = z.strictObject({ stateDir: z.string().startsWith("/") });
// runModel and the vault service exist only where a method runs on the
// orchestrator. Keep every step of the apply workflow without a placement.
type Context = Calls & {
  globalArgs: unknown;
  writeResource(spec: string, name: string, data: unknown): Promise<unknown>;
};
// Swamp includes global arguments in method validation. Read stateDir only from ctx.globalArgs.
const run = z.object({ run: id });
/** A plan's: the workflow run it is a step of, kept with why it failed. */
const planning = z.object({ run: z.string().max(128).default("") });
const claimed = run.extend({ generation: id.or(z.literal("")) });
// The apply workflow's slots: one replica, or one pool, each.
const slotted = claimed.extend({ slot: z.int().min(0).max(7) });
/** What a person may choose to keep. Null, or left out: the default. */
const choices = z.object({
  finalBackup: retention.shape.finalBackup.nullish(),
  backups: retention.shape.backups.nullish(),
});
/** A destroy's: the workers one takes, those that left the plan too. */
const departing = run.extend({
  slot: z.int().min(0).max(MAX_DESTROYED - 1),
});
/** A scale's: its changes, a worker replaced being two (scale.ts). */
const CHANGES = 24;
/** A drift report's parts: the serve's, and eight workers. */
const looking = run.extend({ slot: z.int().min(0).max(8) });
const reporting = run.extend({
  expiresWithinDays: z.int().min(0).max(3650).optional(),
});
/**
 * Fail a plan with its reason, on record first: a workflow's later step can
 * read the record, not the failed step's error.
 */
async function planFailed(
  ctx: Context,
  method: z.infer<typeof failure>["method"],
  run: string,
  error: unknown,
): Promise<never> {
  const why = reason(error);
  // The method fails with its reason whether or not the record is written.
  await ctx.writeResource("failure", method + "-failure", {
    method,
    run,
    reason: why,
    failedAt: new Date().toISOString(),
  }).catch(() => undefined);
  throw new Error(why);
}
function method(op: Operation, args: z.ZodType<Args>) {
  return {
    description: "Apply phase " + op,
    arguments: args,
    async execute(input: unknown, ctx: Context) {
      const { stateDir } = globals.parse(ctx.globalArgs);
      const value = observation.parse(
        await transition(stateDir, op, args.parse(input), ctx),
      );
      const { slot } = input as { slot?: unknown };
      const handle = await ctx.writeResource(
        "apply",
        op + (typeof slot === "number" ? "-" + slot : "") + "-" +
          value.applyRunId,
        value,
      );
      return { dataHandles: [handle] };
    },
  };
}
/**
 * They all write the record `public`: how the address stands now. A refused
 * step changed nothing, so it writes `refused` beside it.
 */
function publicStep<T extends { run: string }>(
  step: (
    root: string,
    input: T,
    ctx: Calls,
  ) => ReturnType<typeof publicClose>,
  args: z.ZodType<T>,
  description: string,
) {
  return {
    description,
    arguments: args,
    async execute(input: unknown, ctx: Context) {
      const { stateDir } = globals.parse(ctx.globalArgs);
      const record = await step(stateDir, args.parse(input), ctx);
      return {
        dataHandles: [
          await ctx.writeResource(
            "public",
            record.status === "refused" ? "refused" : "public",
            record,
          ),
        ],
      };
    },
  };
}
const restoreInput = run.extend({
  backup: id,
  newMachine: z.boolean().default(false),
});
function restoreStep(step: typeof restoreState, description: string) {
  return {
    description,
    arguments: run.extend({ generation: id }),
    async execute(input: unknown, ctx: Context) {
      const args = run.extend({ generation: id }).parse(input);
      const { stateDir } = globals.parse(ctx.globalArgs);
      try {
        const record = await step(stateDir, args, ctx);
        return {
          dataHandles: [
            await ctx.writeResource("restore", "restore-" + args.run, record),
          ],
        };
      } catch (error) {
        throw new Error(reason(error));
      }
    },
  };
}
const upgradeInput = run.extend({
  fingerprint: hash,
  back: z.boolean().default(false),
});
function upgradeStep(step: typeof upgradeServe, description: string) {
  return {
    description,
    arguments: run.extend({ generation: id }),
    async execute(input: unknown, ctx: Context) {
      const args = run.extend({ generation: id }).parse(input);
      const { stateDir } = globals.parse(ctx.globalArgs);
      try {
        const record = await step(stateDir, args, ctx);
        return {
          dataHandles: [
            await ctx.writeResource("upgrade", "upgrade-" + args.run, record),
          ],
        };
      } catch (error) {
        throw new Error(reason(error));
      }
    },
  };
}
const kinds = z.array(z.enum(rotationKinds)).max(rotationKinds.length)
  .default([]);
/** None chosen is every kind. */
const chosen = (list: z.infer<typeof kinds>) =>
  list.length ? list : rotationKinds;
const rotateInput = run.extend({ fingerprint: hash, kinds });
type RotateArgs = Parameters<typeof rotateKey>[1];
function rotateStep(
  step: (
    root: string,
    input: RotateArgs,
    context: Calls,
  ) => ReturnType<typeof rotateKey>,
  description: string,
  slots = 0,
) {
  const args = run.extend({
    generation: id,
    ...slots ? { slot: z.int().min(0).max(slots - 1) } : {},
  });
  return {
    description,
    arguments: args,
    async execute(input: unknown, ctx: Context) {
      const value = args.parse(input) as RotateArgs;
      const { stateDir } = globals.parse(ctx.globalArgs);
      try {
        const record = await step(stateDir, value, ctx);
        return {
          dataHandles: [
            await ctx.writeResource(
              "rotation",
              "rotation-" + value.run,
              record,
            ),
          ],
        };
      } catch (error) {
        throw new Error(reason(error));
      }
    },
  };
}
/** The type's versions: the global arguments are unchanged by each. */
const upgrades = [
  "2026.12.16.1",
  "2026.12.16.2",
  "2026.12.17.1",
  "2026.12.17.2",
  "2026.12.18.1",
  "2026.12.18.2",
  "2026.12.18.3",
  "2026.12.18.4",
  "2026.12.18.5",
  "2026.12.18.6",
  "2026.12.20.1",
  "2026.12.20.2",
  "2026.12.20.3",
  "2026.12.21.1",
  "2026.12.21.2",
  "2026.12.22.1",
  "2026.12.23.1",
  "2026.12.23.2",
  "2026.12.23.3",
  "2026.12.23.4",
  "2026.12.23.5",
  "2026.12.23.6",
  "2026.12.23.7",
  "2026.12.23.8",
  "2026.12.23.9",
  "2026.12.24.1",
  "2026.12.24.2",
  "2026.12.24.3",
  "2026.12.28.1",
  "2026.12.29.1",
  "2026.12.29.2",
  "2026.12.30.1",
  "2026.12.30.2",
  "2026.12.30.3",
  "2026.12.31.1",
  "2027.01.01.1",
].map((toVersion) => ({
  toVersion,
  description: "Global arguments unchanged (stateDir)",
  upgradeAttributes: (old: Record<string, unknown>) => old,
}));
export const model = {
  type: "@ehazlett/swamp/cluster",
  version: "2027.01.01.1",
  // Every version so far: the global arguments have always been `stateDir`
  // alone, so each step keeps them. A definition made by any earlier version
  // (demo-lab on a Hub, made by 2026.12.18.6) is then
  // upgradable, not stranded.
  upgrades: upgrades,
  globalArguments: globals,
  resources: {
    plan: {
      description: "Read-only VM proposal",
      schema: proposal,
      lifetime: "infinite",
      garbageCollection: 25,
    },
    failure: {
      description:
        "Why the last plan, scalePlan or rotatePlan failed, and for which run",
      schema: failure,
      lifetime: "infinite",
      garbageCollection: 25,
    },
    apply: {
      description: "Run-scoped simulated apply evidence",
      schema: observation,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    inspect: {
      description: "The serve's and every worker's machine and health, now",
      schema: inspection,
      lifetime: "infinite",
      garbageCollection: 25,
    },
    revision: {
      description:
        "The last desired spec handed to `revise`: staged or refused",
      schema: revision,
      lifetime: "infinite",
      garbageCollection: 25,
    },
    initialization: {
      description: "What `initialize` did: created, exists or refused",
      schema: initialization,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    scalePlan: {
      description:
        "What a scale would do with every worker (keep, add, replace, " +
        "remove), the pools it leaves without one, and its fingerprint",
      schema: scalePlanRecord,
      lifetime: "infinite",
      garbageCollection: 25,
    },
    drift: {
      description:
        "What differs between the cluster and its plan, why, what a repair " +
        "would do, credentials with an end, and the report's fingerprint",
      schema: driftRecord,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    driftStep: {
      description: "One step of a drift report: done, or why not",
      schema: driftStep,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    destroyPlan: {
      description:
        "What a destroy would remove (the machines this cluster owns, its " +
        "member, its tokens) and keep, with the plan's fingerprint",
      schema: destroyPlanRecord,
      lifetime: "infinite",
      garbageCollection: 25,
    },
    destroy: {
      description: "One destroy, phase by phase: what it removed or left",
      schema: destroyRecord,
      lifetime: "infinite",
      garbageCollection: 25,
    },
    backup: {
      description:
        "One backup of the member serve: what it holds, and what is kept",
      schema: backupRecord,
      lifetime: "infinite",
      garbageCollection: 25,
    },
    public: {
      description:
        "The cluster's address on the internet: who gets in, and what a " +
        "person has to approve",
      schema: publicRecord,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    backups: {
      description: "The cluster's backups on the Hub's disk, newest first",
      schema: backupList,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    restore: {
      description: "One restore, phase by phase: what the member runs now",
      schema: restoreRecord,
      lifetime: "infinite",
      garbageCollection: 25,
    },
    upgrade: {
      description:
        "One upgrade, phase by phase: the builds the serve and the workers " +
        "run now",
      schema: upgradeRecord,
      lifetime: "infinite",
      garbageCollection: 25,
    },
    rotatePlan: {
      description:
        "What a rotation would replace, what it cannot and why, what " +
        "restarts and for how long, and its fingerprint",
      schema: rotationPlan,
      lifetime: "infinite",
      garbageCollection: 25,
    },
    rotation: {
      description:
        "One rotation, phase by phase: each credential's result, never a value",
      schema: rotationRecord,
      lifetime: "infinite",
      garbageCollection: 25,
    },
  },
  methods: {
    plan: {
      description: "Inspect one logical serve through its provider. Reads only",
      arguments: planning,
      async execute(input: unknown, ctx: Context) {
        const { run } = planning.parse(input ?? {});
        try {
          const result = await plan(
            globals.parse(ctx.globalArgs).stateDir,
            ctx,
          );
          return {
            dataHandles: [await ctx.writeResource("plan", "proposal", result)],
          };
        } catch (error) {
          return await planFailed(ctx, "plan", run, error);
        }
      },
    },
    inspect: {
      description:
        "Read the serve's and every worker's machine through the provider, " +
        "and each ready worker's health. Changes nothing",
      arguments: z.object({}),
      async execute(_: unknown, ctx: Context) {
        try {
          const result = await inspect(
            globals.parse(ctx.globalArgs).stateDir,
            ctx,
          );
          return {
            dataHandles: [
              await ctx.writeResource("inspect", "cluster", result),
            ],
          };
        } catch (error) {
          throw new Error(reason(error));
        }
      },
    },
    revise: {
      description:
        "Stage a desired spec (Aster's revision) as the cluster's own, as " +
        "reconfigure does with the cluster's settings, and with build the " +
        "swamp build an upgrade goes to. Records a refusal; changes nothing " +
        "outside the state directory",
      arguments: z.object({
        desired: z.record(z.string(), z.unknown()),
        // Empty: the build the cluster's operator has already. One this
        // package cannot make is refused in the record.
        build: z.string().max(64).default(""),
      }),
      async execute(input: unknown, ctx: Context) {
        const { stateDir } = globals.parse(ctx.globalArgs);
        const { desired, build } = z.object({
          desired: z.record(z.string(), z.unknown()),
          build: z.string().default(""),
        }).parse(input);
        const simulated = await simulatedAt(stateDir);
        let record: z.infer<typeof revision>;
        try {
          record = {
            status: "staged",
            reason: "",
            ...await revise(stateDir, desired, build || undefined),
            simulated,
            revisedAt: new Date().toISOString(),
          };
        } catch (error) {
          record = {
            status: "refused",
            reason: error instanceof Refusal
              ? error.message.slice(0, 160)
              : reason(error),
            desiredDigest: null,
            digest: null,
            workersDigest: null,
            simulated,
            revisedAt: new Date().toISOString(),
          };
        }
        return {
          dataHandles: [
            await ctx.writeResource("revision", "revision", record),
          ],
        };
      },
    },
    initialize: {
      description:
        "Create the cluster's state directory from settings, a desired " +
        "spec and an operator configuration, with the payloads this " +
        "package carries. A cluster that is there is left as it is, also " +
        "with a changed spec (revise stages it); another cluster at the " +
        "state directory is refused (a record)",
      arguments: z.object({
        settings: z.record(z.string(), z.unknown()),
        desired: z.record(z.string(), z.unknown()),
        operator: z.record(z.string(), z.unknown()),
      }),
      async execute(input: unknown, ctx: Context) {
        const { stateDir } = globals.parse(ctx.globalArgs);
        const args = z.object({
          settings: z.record(z.string(), z.unknown()),
          desired: z.record(z.string(), z.unknown()),
          operator: z.record(z.string(), z.unknown()),
        }).parse(input);
        let status: "created" | "exists" | "refused";
        let why = "";
        try {
          status = await initializeFrom(stateDir, args);
        } catch (error) {
          status = "refused";
          why = error instanceof Refusal
            ? error.message.slice(0, 160)
            : reason(error);
        }
        return {
          dataHandles: [
            await ctx.writeResource("initialization", "initialization", {
              status,
              reason: why,
              stateDir,
              simulated: args.settings.live !== true,
              initializedAt: new Date().toISOString(),
            }),
          ],
        };
      },
    },
    scalePlan: {
      description:
        "Plan a change of the workers' number, size or labels: every " +
        "worker to keep, add, replace and remove. Reads only",
      arguments: planning,
      async execute(input: unknown, ctx: Context) {
        const { run } = planning.parse(input ?? {});
        try {
          const plan = await scalePlan(
            globals.parse(ctx.globalArgs).stateDir,
            ctx,
          );
          return {
            dataHandles: [
              await ctx.writeResource("scalePlan", "scale-plan", plan),
            ],
          };
        } catch (error) {
          return await planFailed(ctx, "scalePlan", run, error);
        }
      },
    },
    driftLook: {
      description:
        "One part of a drift report: slot 0 the serve, the Hub and the " +
        "network, then one worker each. Reads only; a refusal is a record",
      arguments: looking,
      async execute(input: unknown, ctx: Context) {
        const step = await driftLook(
          globals.parse(ctx.globalArgs).stateDir,
          looking.parse(input),
          ctx,
        );
        return {
          dataHandles: [
            await ctx.writeResource(
              "driftStep",
              "drift-step-" + step.slot,
              driftStep.parse(step),
            ),
          ],
        };
      },
    },
    driftReport: {
      description:
        "The drift report of a run's parts, with its fingerprint. Reads " +
        "only; a refusal is a record",
      arguments: reporting,
      async execute(input: unknown, ctx: Context) {
        const report = await driftReport(
          globals.parse(ctx.globalArgs).stateDir,
          reporting.parse(input),
        );
        return {
          dataHandles: [
            await ctx.writeResource(
              "drift",
              "drift",
              driftRecord.parse(report),
            ),
          ],
        };
      },
    },
    destroyPlan: {
      description:
        "Plan the narrow destroy: the machines this cluster owns, its Hub " +
        "member, tokens, network paths and backups, and what is kept. " +
        "Unless told otherwise a final backup is taken and the backups are " +
        "kept. Reads only",
      // Not strict: swamp validates them with the global arguments.
      arguments: choices,
      async execute(input: unknown, ctx: Context) {
        const { finalBackup, backups } = choices.parse(input);
        const choice = {
          finalBackup: finalBackup ?? undefined,
          backups: backups ?? undefined,
        };
        try {
          const plan = await destroyPlan(
            globals.parse(ctx.globalArgs).stateDir,
            ctx,
            choice,
          );
          return {
            dataHandles: [
              await ctx.writeResource("destroyPlan", "destroy-plan", plan),
            ],
          };
        } catch (error) {
          throw new Error(reason(error));
        }
      },
    },
    forget: {
      description:
        "Delete every record of a destroyed cluster, for good. Refused unless " +
        "its journal says destroyed. The behavior stays, empty, for the next " +
        "cluster of its name; its state directory stays as it is",
      arguments: z.object({}),
      async execute(_: unknown, ctx: Context & OwnRecords) {
        try {
          await requireDestroyed(globals.parse(ctx.globalArgs).stateDir);
        } catch (error) {
          throw new Error(
            "not forgotten: " +
              (error instanceof Error ? error.message : "no state to read"),
          );
        }
        const { dataRepository: data, modelType, modelId } = ctx;
        if (!data) throw new Error("records cannot be deleted here");
        const all = await data.findAllForModel(modelType, modelId);
        for (const name of new Set(all.map((d) => d.name))) {
          await data.delete(modelType, modelId, name);
        }
        return { dataHandles: [] };
      },
    },
    // Not `destroy`: swamp reads a method of that name as a delete and marks
    // every record of the cluster deleted. The narrow destroy keeps them.
    destroyStart: {
      description:
        "Start the narrow destroy from a reviewed plan: refused (a record) " +
        "when the plan is stale or an apply holds the claim",
      arguments: run.extend({ fingerprint: hash }),
      async execute(input: unknown, ctx: Context) {
        const args = run.extend({ fingerprint: hash }).parse(input);
        const record = await destroy(
          globals.parse(ctx.globalArgs).stateDir,
          args,
          ctx,
        );
        return {
          dataHandles: [
            await ctx.writeResource("destroy", "destroy-" + args.run, record),
          ],
        };
      },
    },
    destroyBackup: {
      description:
        "The first step of a destroy: the final backup, when its plan has " +
        "one. Without it nothing is removed",
      arguments: run,
      async execute(input: unknown, ctx: Context) {
        const args = run.parse(input);
        try {
          const record = await destroyBackup(
            globals.parse(ctx.globalArgs).stateDir,
            args,
            ctx,
          );
          return {
            dataHandles: [
              await ctx.writeResource("destroy", "destroy-" + args.run, record),
            ],
          };
        } catch (error) {
          throw new Error(reason(error));
        }
      },
    },
    destroyWorker: {
      description:
        "One worker of a destroy: revoke its tokens on the member, delete " +
        "its machine. One workflow slot",
      arguments: departing,
      async execute(input: unknown, ctx: Context) {
        const args = departing.parse(input);
        try {
          const record = await destroyWorker(
            globals.parse(ctx.globalArgs).stateDir,
            args,
            ctx,
          );
          return {
            dataHandles: [
              await ctx.writeResource("destroy", "destroy-" + args.run, record),
            ],
          };
        } catch (error) {
          throw new Error(reason(error));
        }
      },
    },
    destroyFinish: {
      description:
        "The end of a destroy: revoke the member's join token, remove the " +
        "member, delete the serve's machine, then the backups that are to go",
      arguments: run,
      async execute(input: unknown, ctx: Context) {
        const args = run.parse(input);
        try {
          const record = await destroyFinish(
            globals.parse(ctx.globalArgs).stateDir,
            args,
            ctx,
          );
          return {
            dataHandles: [
              await ctx.writeResource("destroy", "destroy-" + args.run, record),
            ],
          };
        } catch (error) {
          throw new Error(reason(error));
        }
      },
    },
    backup: {
      description:
        "Back up the member serve to the Hub's disk, encrypted: the serve " +
        "stops for the copy on its own disk and starts again. Keeps the " +
        "newest three. A refusal or a failure is a record",
      arguments: run,
      async execute(input: unknown, ctx: Context) {
        const args = run.parse(input);
        const record = await backup(
          globals.parse(ctx.globalArgs).stateDir,
          args,
          ctx,
        );
        return {
          dataHandles: [
            await ctx.writeResource("backup", "backup-" + args.run, record),
          ],
        };
      },
    },
    listBackups: {
      description: "List the cluster's backups on the Hub's disk. Reads only",
      arguments: z.object({}),
      async execute(_: unknown, ctx: Context) {
        const { stateDir } = globals.parse(ctx.globalArgs);
        return {
          dataHandles: [
            await ctx.writeResource(
              "backups",
              "backups",
              await listBackups(stateDir),
            ),
          ],
        };
      },
    },
    restoreStart: {
      description:
        "Start a restore: check the backup, then claim the cluster. " +
        "Refused (a record) for a damaged or foreign backup, before the " +
        "member is touched",
      arguments: restoreInput,
      async execute(input: unknown, ctx: Context) {
        const args = restoreInput.parse(input);
        const record = await restoreStart(
          globals.parse(ctx.globalArgs).stateDir,
          args,
          ctx,
        );
        return {
          dataHandles: [
            await ctx.writeResource("restore", "restore-" + args.run, record),
          ],
        };
      },
    },
    restoreState: restoreStep(
      restoreState,
      "Put the backup's state in place of the member's, which is kept " +
        "beside it. The serve is left stopped: bootstrap starts it",
    ),
    restoreFinish: restoreStep(
      restoreFinish,
      "The end of a restore: a verified one is accepted, any other is put " +
        "back",
    ),
    // Not `upgrade`: that word is swamp's own, for a definition's type.
    upgradeStart: {
      description:
        "Start an upgrade to the build a reviewed plan names, or go on with " +
        "an open one (back: true goes back). Refused (a record) when the " +
        "plan is stale",
      arguments: upgradeInput,
      async execute(input: unknown, ctx: Context) {
        const args = upgradeInput.parse(input);
        const record = await upgradeStart(
          globals.parse(ctx.globalArgs).stateDir,
          args,
          ctx,
        );
        return {
          dataHandles: [
            await ctx.writeResource("upgrade", "upgrade-" + args.run, record),
          ],
        };
      },
    },
    upgradeServe: upgradeStep(
      upgradeServe,
      "Copy the new binary beside the old one, back up the member, then " +
        "exchange them. The serve is left stopped: bootstrap starts it",
    ),
    upgradeCheck: upgradeStep(
      upgradeCheck,
      "The smoke run on the new serve, before a worker is changed",
    ),
    upgradeBack: upgradeStep(
      upgradeBack,
      "The old binary in place again, and the backup's state once the new " +
        "build was started",
    ),
    upgradeFinish: upgradeStep(
      upgradeFinish,
      "The end of an upgrade: closed when verified or gone back, open " +
        "otherwise",
    ),
    rotatePlan: {
      description:
        "Plan a rotation of the cluster's credentials, all or the chosen " +
        "kinds: what is replaced, what restarts and for how long. Reads only",
      arguments: planning.extend({ kinds }),
      async execute(input: unknown, ctx: Context) {
        const args = planning.extend({ kinds }).parse(input);
        try {
          const plan = await rotatePlan(
            globals.parse(ctx.globalArgs).stateDir,
            chosen(args.kinds),
            ctx,
          );
          return {
            dataHandles: [
              await ctx.writeResource("rotatePlan", "rotate-plan", plan),
            ],
          };
        } catch (error) {
          return await planFailed(ctx, "rotatePlan", args.run, error);
        }
      },
    },
    rotateStart: {
      description:
        "Start a rotation from a reviewed plan, or go on with an open one. " +
        "Refused (a record) when the plan is stale",
      arguments: rotateInput,
      async execute(input: unknown, ctx: Context) {
        const args = rotateInput.parse(input);
        const record = await rotateStart(
          globals.parse(ctx.globalArgs).stateDir,
          { ...args, kinds: chosen(args.kinds) },
          ctx,
        );
        return {
          dataHandles: [
            await ctx.writeResource("rotation", "rotation-" + args.run, record),
          ],
        };
      },
    },
    rotateKey: rotateStep(
      rotateKey,
      "A new SSH key for one machine, through its provider: slot 0 the " +
        "serve's, then one worker's each",
      9,
    ),
    rotateTrust: rotateStep(
      rotateTrust,
      "One worker trusts the serve's old and new CA, when they differ",
      8,
    ),
    rotateServe: rotateStep(
      rotateServe,
      "Exchange the member's files and its own tokens in one restart; a " +
        "serve that does not come up gets its old files back",
    ),
    rotateCheck: rotateStep(
      rotateCheck,
      "The smoke run on the serve with its new credentials",
    ),
    rotateBack: rotateStep(
      rotateBack,
      "The member's old files in place again, when the serve failed with the " +
        "new ones",
    ),
    rotateFinish: rotateStep(
      rotateFinish,
      "The end of a rotation: the old tokens are shown to be refused, and " +
        "what was kept goes. Open when it stopped",
    ),
    publicOpen: publicStep(
      publicOpen,
      publicInput,
      "Get the cluster an address on the internet from its provider, for " +
        "these Swamp Club users (every right on the serve) and collectives " +
        "(may read). The serve is not touched yet",
    ),
    publicServe: publicStep(
      publicServe,
      run,
      "Put the serve behind its address, with Swamp Club sign-in. It " +
        "restarts, and may wait for one approval: the record has the link " +
        "and the code",
    ),
    publicApprove: publicStep(
      publicApprove,
      run,
      "Wait about ten minutes for a person to approve the serve",
    ),
    publicFinish: publicStep(
      publicFinish,
      run,
      "Ask the address itself. When it does not work, the cluster gets back " +
        "what it had",
    ),
    publicClose: publicStep(
      publicClose,
      run,
      "Take the cluster off the internet: the serve as it was, no address",
    ),
    validate: method("validate", run),
    claim: method("claim", run),
    propose: method(
      "propose",
      claimed.extend({ fingerprint: hash.or(z.literal("")) }),
    ),
    scale: method("scale", claimed.extend({ fingerprint: hash })),
    review: method(
      "review",
      claimed.extend({ slot: z.int().min(0).max(8) }),
    ),
    repair: method("repair", claimed.extend({ fingerprint: hash })),
    ensure: method("ensure", claimed),
    mend: method("mend", claimed.extend({ slot: z.int().min(0).max(2) })),
    bootstrap: method("bootstrap", claimed),
    worker: method("worker", slotted),
    change: method(
      "change",
      claimed.extend({ slot: z.int().min(0).max(CHANGES - 1) }),
    ),
    workers: method("workers", claimed),
    place: method("place", slotted),
    smoke: method("smoke", claimed),
    finalize: method("finalize", claimed),
  },
};
