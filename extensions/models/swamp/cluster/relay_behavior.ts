/**
 * Test rig: the behavior the offline checks run inside the scratch swamp
 * repo. `relay` makes the calls a test asks for with its own swamp context
 * (see relay.ts). Vault values cross the sandbox's loopback only, to the test
 * process that put them in the vault.
 */
import { z } from "npm:zod@4";
import type { Context as Calls } from "./provider.ts";
import type { Call, Next, Reply } from "./relay.ts";

const result = z.strictObject({ calls: z.int() });
type Context = Calls & {
  writeResource: (
    spec: string,
    name: string,
    value: z.infer<typeof result>,
  ) => Promise<unknown>;
};

async function perform(context: Context, call: Call): Promise<Reply> {
  try {
    switch (call.op) {
      case "runModel": {
        const ran = await context.runModel!(call.options);
        // Handles and the error line only: never a stack.
        return {
          ok: true,
          value: ran.ok
            ? {
              ok: true,
              resources: ran.resources.map(({ name, version, tags }) => ({
                name,
                version,
                tags,
              })),
            }
            : { ok: false, error: { message: ran.error.message } },
        };
      }
      case "readModelData":
        return {
          ok: true,
          value: (await context.readModelData(call.behavior, call.spec)).map((
            { name, version, attributes },
          ) => ({ name, version, attributes })),
        };
      case "queryData":
        return { ok: true, value: await context.queryData!(call.predicate) };
      case "vault":
        return {
          ok: true,
          value: await context.vaultService!.get(call.vault, call.key),
        };
    }
  } catch (error) {
    return { ok: false, message: String((error as Error).message) };
  }
}

export const model = {
  type: "@test/cluster-relay",
  version: "2026.12.18.1",
  globalArguments: z.strictObject({}),
  resources: {
    result: {
      description: "What a relay run did",
      schema: result,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
  },
  methods: {
    relay: {
      description: "Make the swamp context calls a test asks for",
      arguments: z.object({ url: z.string().startsWith("http://127.0.0.1:") }),
      async execute(input: { url: string }, context: Context) {
        let reply: Reply | null = null;
        let calls = 0;
        for (;; calls++) {
          const response = await fetch(input.url, {
            method: "POST",
            body: JSON.stringify(reply),
          });
          const next: Next = await response.json();
          if ("stop" in next) break;
          reply = await perform(context, next.call);
        }
        const handle = await context.writeResource("result", "relay", {
          calls,
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
