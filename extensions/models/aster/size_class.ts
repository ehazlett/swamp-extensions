/**
 * `@ehazlett/aster/size-class`: one size class of this cluster manager, the
 * CPU, memory and disk a cluster spec means by its name. Providers keep their
 * own classes; setup checks each against every provider's limits.
 */
import { z } from "npm:zod@4";
import { sizeClass } from "./settings.ts";

interface Context {
  globalArgs: unknown;
  writeResource(spec: string, name: string, data: unknown): Promise<unknown>;
}

export const model = {
  type: "@ehazlett/aster/size-class",
  version: "2026.12.18.1",
  globalArguments: sizeClass,
  resources: {
    sizeClass: {
      description: "The size class as recorded",
      schema: sizeClass,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
  },
  methods: {
    record: {
      description: "Record the size class from its settings",
      arguments: z.object({}),
      async execute(_args: unknown, context: Context) {
        const value = sizeClass.parse(context.globalArgs);
        return {
          dataHandles: [
            await context.writeResource("sizeClass", "sizeClass", value),
          ],
        };
      },
    },
  },
};
