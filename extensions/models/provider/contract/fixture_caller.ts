/**
 * Test fixture: a behavior that is given an SSH target and runs a command on
 * it through `@swamp/ssh`, as serve and worker do. It knows no provider.
 */
import { z } from "npm:zod@4";
import { sshRun, sshTarget } from "./contract.ts";

const args = z.object({ target: sshTarget, command: z.string().min(1) });
const result = z.strictObject({
  host: z.string(),
  exitCode: z.string(),
  stdout: z.string(),
});

interface Context {
  writeResource: (
    spec: string,
    name: string,
    value: z.infer<typeof result>,
  ) => Promise<unknown>;
  readModelData: (
    behavior: string,
    spec?: string,
  ) => Promise<{ name: string; attributes: Record<string, unknown> }[]>;
  runModel?: Parameters<typeof sshRun>[0]["runModel"];
}

export const model = {
  type: "@test/ssh-caller",
  version: "2026.12.17.1",
  globalArguments: z.strictObject({}),
  resources: {
    result: {
      description: "What one command printed on one target",
      schema: result,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
  },
  methods: {
    exec: {
      description: "Run a command on an SSH target through its fleet",
      arguments: args,
      async execute(input: z.infer<typeof args>, context: Context) {
        const { target, command } = args.parse(input);
        const [ran] = await sshRun(context, target, "exec", { command });
        const record = (await context.readModelData(target.fleet, "runResult"))
          .find((r) => r.name === ran.name);
        const handle = await context.writeResource("result", target.host, {
          host: target.host,
          exitCode: ran.tags?.exitCode ?? "",
          stdout: String(record?.attributes.stdout ?? ""),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
