/**
 * `@ehazlett/aster/ssh-key-policy`: one Ed25519 SSH key per cluster, kept in
 * the vault an `@ehazlett/aster/vault-ref` behavior names, under a key name
 * made from a pattern. The policy holds names only, never a key.
 */
import { z } from "npm:zod@4";
import { keyPolicySettings } from "./settings.ts";

interface Context {
  globalArgs: unknown;
  writeResource(spec: string, name: string, data: unknown): Promise<unknown>;
}

export const model = {
  type: "@ehazlett/aster/ssh-key-policy",
  version: "2026.12.18.1",
  globalArguments: keyPolicySettings,
  resources: {
    policy: {
      description: "The per-cluster SSH key policy as recorded",
      schema: keyPolicySettings,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
  },
  methods: {
    record: {
      description: "Record the policy from its settings",
      arguments: z.object({}),
      async execute(_args: unknown, context: Context) {
        const value = keyPolicySettings.parse(context.globalArgs);
        return {
          dataHandles: [await context.writeResource("policy", "policy", value)],
        };
      },
    },
  },
};
