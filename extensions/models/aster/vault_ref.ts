/**
 * `@ehazlett/aster/vault-ref`: which vault Aster uses for one purpose (SSH
 * keys, join tokens, serve secrets). It names a vault and never reads,
 * writes or records a value from it.
 */
import { z } from "npm:zod@4";
import { vaultPurpose, vaultRefSettings } from "./settings.ts";

interface Context {
  globalArgs: unknown;
  vaultService?: { getVaultNames?: () => string[] };
  writeResource(spec: string, name: string, data: unknown): Promise<unknown>;
}

const record = z.strictObject({
  purpose: vaultPurpose,
  vault: z.string(),
  /** Whether a vault of that name is configured here. Null when unknown. */
  exists: z.boolean().nullable(),
  checkedAt: z.iso.datetime(),
});

/** The vault names this swamp has, or null where the method cannot tell. */
export function vaultNames(context: Pick<Context, "vaultService">) {
  const list = context.vaultService?.getVaultNames;
  if (typeof list !== "function") return null;
  return new Set(list.call(context.vaultService));
}

export const model = {
  type: "@ehazlett/aster/vault-ref",
  version: "2026.12.18.1",
  globalArguments: vaultRefSettings,
  resources: {
    vaultRef: {
      description: "The vault named for a purpose, and whether it exists",
      schema: record,
      lifetime: "infinite" as const,
      garbageCollection: 5,
    },
  },
  methods: {
    check: {
      description: "Record the vault and whether it exists. Reads no secret",
      arguments: z.object({}),
      async execute(_args: unknown, context: Context) {
        const { purpose, vault } = vaultRefSettings.parse(context.globalArgs);
        const names = vaultNames(context);
        const value = record.parse({
          purpose,
          vault,
          exists: names ? names.has(vault) : null,
          checkedAt: new Date().toISOString(),
        });
        return {
          dataHandles: [
            await context.writeResource("vaultRef", "vaultRef", value),
          ],
        };
      },
    },
  },
};
