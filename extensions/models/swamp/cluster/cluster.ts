import { z } from "npm:zod@4";
import { hash, id } from "../serve/state.ts";
import {
  type Args,
  type Context as Calls,
  type Operation,
  plan,
  proposal,
  reason,
  transition,
} from "./controller.ts";
import { observation } from "./state.ts";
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
function method(op: Operation, args: z.ZodType<Args>) {
  return {
    description: "Apply phase " + op,
    arguments: args,
    async execute(input: unknown, ctx: Context) {
      const { stateDir } = globals.parse(ctx.globalArgs);
      const value = observation.parse(
        await transition(stateDir, op, args.parse(input), ctx),
      );
      const handle = await ctx.writeResource(
        "apply",
        op + "-" + value.applyRunId,
        value,
      );
      return { dataHandles: [handle] };
    },
  };
}
export const model = {
  type: "@ehazlett/swamp/cluster",
  version: "2026.12.18.2",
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
    validate: method("validate", run),
    claim: method("claim", run),
    propose: method(
      "propose",
      claimed.extend({ fingerprint: hash.or(z.literal("")) }),
    ),
    ensure: method("ensure", claimed),
    bootstrap: method("bootstrap", claimed),
    smoke: method("smoke", claimed),
    finalize: method("finalize", claimed),
  },
};
