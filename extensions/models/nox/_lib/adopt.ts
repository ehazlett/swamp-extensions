/**
 * `adopt`: how a behavior moves to a renamed type. Swamp can't change a
 * definition's type, so the type-migrate workflow makes a behavior of the new
 * type and hands it the old one's latest resources (from `data.query`) to
 * write as its own. Sensitive fields arrive as the vault values CEL resolved;
 * writing them to the same sensitive fields puts them in the type's vault.
 * Don't mark `records` sensitive: swamp would then scrub every string in it.
 *
 * @module
 */
import { z } from "npm:zod@4";

/** One latest resource of the behavior being adopted. */
export const AdoptRecord = z.object({
  spec: z.string().describe("The resource spec it was written under"),
  name: z.string().describe("Its data name"),
  attributes: z.record(z.string(), z.unknown()).describe("Its content"),
});

/** `adopt`'s arguments. */
export const AdoptArgs = z.object({
  records: z.array(AdoptRecord).describe("The old behavior's latest resources"),
});

type Writer = {
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};

/** The `adopt` method every renamed type carries. */
export const adoptMethod = {
  description:
    "Type migration: write another behavior's latest resources as this one's (the type-migrate workflow calls it)",
  arguments: AdoptArgs,
  execute: async (args: z.infer<typeof AdoptArgs>, ctx: Writer) => {
    const dataHandles = [];
    for (const r of args.records) {
      dataHandles.push(await ctx.writeResource(r.spec, r.name, r.attributes));
    }
    return { dataHandles };
  },
};
