/** Self-contained member payload. The caller cannot select files or supply identity. */
import { z } from "npm:zod@4";

const challenge = z.string().regex(/^[a-zA-Z0-9_-]{16,128}$/);
const args = z.strictObject({ challenge });
const proof = z.strictObject({
  marker: challenge,
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});
type Context = {
  writeResource(
    spec: string,
    name: string,
    value: z.infer<typeof proof>,
  ): Promise<unknown>;
};

export const model = {
  type: "@ehazlett/swamp/measure",
  version: "2026.12.16.1",
  globalArguments: z.strictObject({}),
  resources: {
    proof: {
      description: "Marker and local execution digest",
      schema: proof,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    measure: {
      description: "Measure local Linux machine and boot identity",
      arguments: args,
      async execute(input: unknown, context: Context) {
        try {
          const marker = args.parse(input).challenge;
          const machine = (await Deno.readTextFile("/etc/machine-id")).trim();
          // Deno restricts direct procfs reads. Use a fixed argv with no shell.
          const result = await new Deno.Command("/usr/bin/cat", {
            args: ["/proc/sys/kernel/random/boot_id"],
            clearEnv: true,
            stdin: "null",
            stderr: "null",
          }).output();
          if (!result.success) throw new Error();
          const boot = new TextDecoder().decode(result.stdout).trim();
          if (
            !/^[a-f0-9]{32}$/.test(machine) || /^0+$/.test(machine) ||
            !z.uuidv4().safeParse(boot).success
          ) throw new Error();
          const data = new TextEncoder().encode(machine + "\n" + boot);
          const digest = new Uint8Array(
            await crypto.subtle.digest("SHA-256", data),
          ).toHex();
          const handle = await context.writeResource("proof", "measurement", {
            marker,
            digest,
          });
          return { dataHandles: [handle] };
        } catch {
          throw new Error("member measurement failed");
        }
      },
    },
  },
};
