/** Inspect, plan and ensure one simulated Nox VM. */
import { z } from "npm:zod@4";
import { ensure, inspect, plan } from "./reconcile.ts";
import { hash, id, ProviderError } from "./state.ts";

export { ensure, inspect, plan };
export { initializeSimulation } from "./state.ts";

const globals = z.strictObject({ stateDir: z.string().startsWith("/") });
const args = z.strictObject({ planDigest: hash });
const observation = z.strictObject({
  simulated: z.literal(true),
  planDigest: hash,
  vmName: z.string(),
  serve: z.strictObject({
    execution: z.literal("local"),
    cpus: z.int(),
    memoryMb: z.int(),
    diskGb: z.int(),
  }),
  status: z.enum(["absent", "intent", "submitted", "owned"]),
  action: z.enum(["create", "reuse", "resume"]).optional(),
  runId: id.optional(),
  machineId: id.optional(),
  providerBinding: hash.optional(),
  running: z.boolean().optional(),
  agentReady: z.boolean().optional(),
});

type Context = {
  globalArgs: z.infer<typeof globals>;
  writeResource: (
    spec: string,
    name: string,
    value: z.infer<typeof observation>,
  ) => Promise<unknown>;
};

function method(description: string, run: typeof inspect) {
  return {
    description,
    arguments: args,
    async execute(input: z.infer<typeof args>, context: Context) {
      try {
        const { stateDir } = globals.parse(context.globalArgs);
        const { planDigest } = args.parse(input);
        const result = observation.parse(await run(stateDir, planDigest));
        const handle = await context.writeResource(
          "machine",
          result.vmName,
          result,
        );
        return { dataHandles: [handle] };
      } catch (e) {
        if (e instanceof ProviderError) throw e;
        throw new ProviderError("Nox method failed");
      }
    },
  };
}

export const model = {
  type: "@ehazlett/provider/nox",
  version: "2026.12.16.1",
  globalArguments: globals,
  resources: {
    machine: {
      description: "A simulated VM observation for one standalone serve",
      schema: observation,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    inspect: method(
      "Read the current inventory and provider checkpoint",
      inspect,
    ),
    plan: method(
      "Propose one action without changing Nox or its checkpoint",
      plan,
    ),
    ensure: method(
      "Create, resume or reuse a verified simulated machine",
      ensure,
    ),
  },
};
