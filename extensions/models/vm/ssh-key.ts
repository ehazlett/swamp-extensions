/**
 * `@ehazlett/vm/ssh-key` — one SSH public key in the key library, owned by a
 * user and optionally shared. Only the public half is ever stored; keys made
 * by a UI are generated where they are downloaded and never sent here.
 *
 * Runs anywhere (no host access needed).
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod, AdoptRecord } from "../_lib/host/adopt.ts";
import { LABEL_RE, parsePublicKey } from "./_lib/authkeys.ts";

const KeySchema = z.object({
  id: z.string().describe("The behavior name"),
  name: z.string(),
  owner: z.string(),
  shared: z.boolean().describe("Others may pick it when launching VMs"),
  publicKey: z.string().describe("`type base64` (no comment)"),
  type: z.string(),
  fingerprint: z.string(),
  generated: z.boolean().describe(
    "Made by the UI (private half downloaded once, not kept)",
  ),
  createdAt: z.string(),
  createdBy: z.string(),
  updatedAt: z.string(),
});
type KeyData = z.infer<typeof KeySchema>;

const Owner = z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/);

const SaveArgs = z.object({
  name: z.string().regex(
    LABEL_RE,
    "name: letters, digits and . _ @ + - (max 64)",
  ),
  owner: Owner,
  shared: z.boolean().default(false),
  publicKey: z.string().describe("One OpenSSH public key line"),
  generated: z.boolean().default(false),
  by: Owner.describe("Who made the change"),
});
const ShareArgs = z.object({ shared: z.boolean(), by: Owner });

type Ctx = {
  definition: { name: string };
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  deleteResource: (name: string) => Promise<void>;
};

/** Build the record for a save; a key's material can't change once saved. Exported for tests. */
export async function savedKey(
  id: string,
  prev: KeyData | null,
  a: z.infer<typeof SaveArgs>,
  now: string,
): Promise<KeyData> {
  const k = await parsePublicKey(a.publicKey);
  if (prev && prev.fingerprint !== k.fingerprint) {
    throw new Error(
      `key ${id} already holds ${prev.fingerprint}; make a new key instead of replacing it`,
    );
  }
  return {
    id,
    name: a.name,
    owner: a.owner,
    shared: a.shared,
    publicKey: k.publicKey,
    type: k.publicKey.split(" ")[0],
    fingerprint: k.fingerprint,
    generated: prev?.generated ?? a.generated,
    createdAt: prev?.createdAt ?? now,
    createdBy: prev?.createdBy ?? a.by,
    updatedAt: now,
  };
}

/** SSH key behavior definition. */
export const behavior = {
  type: "@ehazlett/vm/ssh-key",
  version: "2026.12.13.1",
  // One entry per version bump; the last must equal `version`. Every
  // change so far only added arguments with defaults, so none migrates.
  upgrades: [
    {
      toVersion: "2026.11.04.1",
      description: "First version",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/nox/ssh-key; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.13.1",
      description:
        "List adopt in the registry with its arguments. Existing definitions are unchanged.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: z.object({}),
  resources: {
    key: {
      description: "Public key, owner, sharing and fingerprint",
      schema: KeySchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    adopt: {
      description:
        "Adopt the old behavior's latest resources during type migration",
      arguments: z.object({
        records: z.array(AdoptRecord).describe(
          "The old behavior's latest resources",
        ),
      }),
      execute: adoptMethod.execute,
    },
    save: {
      description:
        "Create the key, or rename/re-share it (the key material itself can't change)",
      arguments: SaveArgs,
      execute: async (args: z.infer<typeof SaveArgs>, ctx: Ctx) => {
        const prev = KeySchema.safeParse(await ctx.readResource("key"));
        const k = await savedKey(
          ctx.definition.name,
          prev.success ? prev.data : null,
          args,
          new Date().toISOString(),
        );
        ctx.logger.info("Saved key {name} ({fp}) for {owner}", {
          name: k.name,
          fp: k.fingerprint,
          owner: k.owner,
        });
        return { dataHandles: [await ctx.writeResource("key", "key", k)] };
      },
    },
    share: {
      description: "Share the key with everyone, or make it personal again",
      arguments: ShareArgs,
      execute: async (args: z.infer<typeof ShareArgs>, ctx: Ctx) => {
        const prev = KeySchema.safeParse(await ctx.readResource("key"));
        if (!prev.success) {
          throw new Error(`key ${ctx.definition.name} does not exist`);
        }
        const k = {
          ...prev.data,
          shared: args.shared,
          updatedAt: new Date().toISOString(),
        };
        return { dataHandles: [await ctx.writeResource("key", "key", k)] };
      },
    },
    delete: {
      description:
        "Remove the key from the library (VMs that have it keep it until it is removed from them)",
      arguments: z.object({ by: Owner }),
      execute: async (_args: { by: string }, ctx: Ctx) => {
        await ctx.deleteResource("key");
        ctx.logger.info("Deleted key {id}", { id: ctx.definition.name });
        return { dataHandles: [] };
      },
    },
  },
};
