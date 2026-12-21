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
  transition,
} from "./controller.ts";
import { observation, Refusal } from "./state.ts";
import { revise, simulatedAt } from "./setup.ts";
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
const globals = z.strictObject({ stateDir: z.string().startsWith("/") });
// runModel and the vault service exist only where a method runs on the
// orchestrator. Keep every step of the apply workflow without a placement.
type Context = Calls & {
  globalArgs: unknown;
  writeResource(spec: string, name: string, data: unknown): Promise<unknown>;
};
// Swamp includes global arguments in method validation. Read stateDir only from ctx.globalArgs.
const run = z.object({ run: id });
const claimed = run.extend({ generation: id.or(z.literal("")) });
// The apply workflow's slots: one replica, or one pool, each.
const slotted = claimed.extend({ slot: z.int().min(0).max(7) });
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
].map((toVersion) => ({
  toVersion,
  description: "Global arguments unchanged (stateDir)",
  upgradeAttributes: (old: Record<string, unknown>) => old,
}));
export const model = {
  type: "@ehazlett/swamp/cluster",
  version: "2026.12.21.1",
  // Every version so far: the global arguments have always been `stateDir`
  // alone, so each step keeps them. A definition made by any earlier version
  // (demo-lab on the hub-01 Hub, made by 2026.12.18.6) is then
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
  },
  methods: {
    plan: {
      description: "Inspect one logical serve through its provider. Reads only",
      arguments: z.object({}),
      async execute(_: unknown, ctx: Context) {
        try {
          const result = await plan(
            globals.parse(ctx.globalArgs).stateDir,
            ctx,
          );
          return {
            dataHandles: [await ctx.writeResource("plan", "proposal", result)],
          };
        } catch (error) {
          throw new Error(reason(error));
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
        "reconfigure does with the cluster's settings. Records a refusal; " +
        "changes nothing outside the state directory",
      arguments: z.object({ desired: z.record(z.string(), z.unknown()) }),
      async execute(input: unknown, ctx: Context) {
        const { stateDir } = globals.parse(ctx.globalArgs);
        const { desired } = z.object({
          desired: z.record(z.string(), z.unknown()),
        }).parse(input);
        const simulated = await simulatedAt(stateDir);
        let record: z.infer<typeof revision>;
        try {
          record = {
            status: "staged",
            reason: "",
            ...await revise(stateDir, desired),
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
    validate: method("validate", run),
    claim: method("claim", run),
    propose: method(
      "propose",
      claimed.extend({ fingerprint: hash.or(z.literal("")) }),
    ),
    ensure: method("ensure", claimed),
    bootstrap: method("bootstrap", claimed),
    worker: method("worker", slotted),
    workers: method("workers", claimed),
    place: method("place", slotted),
    smoke: method("smoke", claimed),
    finalize: method("finalize", claimed),
  },
};
