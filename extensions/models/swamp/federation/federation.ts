/**
 * `@ehazlett/swamp/federation`: the Hub side of swamp serve federation. Mint,
 * list and revoke member join tokens, remove members and read their status,
 * with swamp's own `swamp serve member …` commands run here, on the Hub.
 *
 * A minted join token goes straight from the command's output into the vault
 * key the caller names. Its records hold the member name, the expiry, the
 * vault reference and the SHA-256 digest of the token, never the token.
 */
import { z } from "npm:zod@4";
import {
  duration,
  HubCli,
  HubError,
  type HubSettings,
  hubSettings,
  member,
  memberGet,
  memberList,
  memberName,
  minted,
  revoked,
  type Runner,
  tokenList,
  tokenView,
} from "./hub_cli.ts";

export const version = "2026.12.18.2";

const vaultRef = z.strictObject({
  vault: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/),
});
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

/** One member's join token: its state, and where a minted one went. */
// swamp-quality-ignore credentials-sensitive-field: a vault reference and a digest; never the token
export const tokenRecord = z.strictObject({
  ...tokenView.shape,
  /** The vault key a mint wrote the token to. Null for a token not minted here. */
  vault: vaultRef.nullable(),
  /** SHA-256 of the token as minted, hex. */
  sha256: sha256.nullable(),
  /** Whether a revoke deleted the vault key. */
  vaultKeyDeleted: z.boolean(),
});
export type TokenRecord = z.infer<typeof tokenRecord>;

const memberRecordSchema = z.strictObject({
  memberId: z.string(),
  name: z.string(),
  role: z.enum(["hub", "member"]),
  status: z.string(),
  joinedAt: z.string().nullable(),
  removedAt: z.string().nullable(),
  lastSeenAt: z.string().nullable(),
  fingerprint: z.record(z.string(), z.unknown()).nullable(),
  instances: z.array(z.strictObject({
    instanceId: z.string(),
    lastSeenAt: z.string(),
    startedAt: z.string().nullable(),
    ready: z.boolean().nullable(),
  })),
});

/** One member as the Hub sees it, or null when the Hub has no such member. */
export const memberRecord = z.strictObject({
  name: memberName,
  observedAt: z.string(),
  member: memberRecordSchema.nullable(),
});
export const membersRecord = z.strictObject({
  observedAt: z.string(),
  members: z.array(memberRecordSchema),
});
// swamp-quality-ignore credentials-sensitive-field: token state and times; never a token
export const tokensRecord = z.strictObject({
  observedAt: z.string(),
  tokens: z.array(tokenView),
});

interface Vaults {
  getVaultNames?(): string[];
  get(vault: string, key: string): Promise<string>;
  put(vault: string, key: string, value: string): Promise<void>;
  delete?(vault: string, key: string): Promise<void>;
  supportsDelete?(vault: string): boolean;
}
export interface Context {
  repoDir: string;
  globalArgs?: unknown;
  vaultService?: Vaults;
  logger?: { info(message: string, ...args: unknown[]): void };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
  readResource?: (name: string) => Promise<Record<string, unknown> | null>;
}

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0"))
    .join("");
export async function digest(value: string) {
  return hex(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
}

// swamp validates a method's arguments together with the definition's global
// arguments, so method arguments are not strict at the top level.
const mintArgs = z.object({
  member: memberName,
  duration: duration.default("1h"),
  vault: vaultRef.shape.vault,
  key: vaultRef.shape.key,
});
const memberArgs = z.object({ member: memberName });
const revokeArgs = z.object({
  member: memberName,
  /** Leave the vault key a mint wrote in place. */
  keepVaultKey: z.boolean().default(false),
});

function settings(context: Context): HubSettings {
  const parsed = hubSettings.safeParse(context.globalArgs ?? {});
  if (!parsed.success) {
    throw new Error(
      "invalid federation settings: " +
        parsed.error.issues.map((i) => i.path.join(".") + " " + i.message)
          .join("; "),
    );
  }
  return parsed.data;
}

// A refused argument is not echoed: it may be a secret put in the wrong place.
function args<T extends z.ZodType>(shape: T, input: unknown): z.infer<T> {
  const parsed = shape.safeParse(input);
  if (!parsed.success) {
    throw new Error(
      "invalid arguments: " +
        [...new Set(parsed.error.issues.map((i) => i.path.join(".")))]
          .join(", "),
    );
  }
  return parsed.data;
}

function vaults(context: Context) {
  if (!context.vaultService) {
    throw new Error(
      "no vault service: run this method on the Hub, locally or on its serve",
    );
  }
  return context.vaultService;
}

// swamp keys a behavior's data by name alone, whatever the spec, so each
// spec's names carry its own prefix.
/** The name of one member's `token` record. */
export const tokenName = (member: string) => "token-" + member;
/** The name of one member's `member` record. */
export const memberDataName = (member: string) => "member-" + member;

async function write(
  context: Context,
  spec: string,
  name: string,
  data: Record<string, unknown>,
) {
  return await context.writeResource(spec, name, data);
}

/** Mint a join token for one member and put it into a vault key. */
export async function mintToken(
  input: unknown,
  context: Context,
  runner?: Runner,
) {
  const a = args(mintArgs, input);
  const vault = vaults(context);
  // Refuse before minting when the vault does not exist here.
  const names = vault.getVaultNames?.();
  if (names && !names.includes(a.vault)) {
    throw new Error("no vault named " + a.vault + " on this Hub");
  }
  const cli = new HubCli(settings(context), context.repoDir, runner);
  // Error text is kept out: the output of this command holds the token.
  const out = await cli.call(
    ["token", "create", a.member, "--duration", a.duration],
    minted,
    true,
  );
  if (out.token.memberName !== a.member) {
    throw new HubError("unexpected-output");
  }
  const sha = await digest(out.joinToken);
  try {
    await vault.put(a.vault, a.key, out.joinToken);
  } catch {
    // An unused token nobody holds is revoked, so it cannot be used.
    let state = "revoked";
    try {
      await cli.call(["token", "revoke", a.member], revoked);
    } catch {
      state = "not revoked";
    }
    throw new Error(
      "cannot write the join token for " + a.member + " to vault " + a.vault +
        "; the token is " + state,
    );
  }
  const record: TokenRecord = tokenRecord.parse({
    ...out.token,
    vault: { vault: a.vault, key: a.key },
    sha256: sha,
    vaultKeyDeleted: false,
  });
  context.logger?.info(
    "Minted a join token for {member}, expiring {expiresAt}, into {vault}/{key}",
    {
      member: a.member,
      expiresAt: record.expiresAt,
      vault: a.vault,
      key: a.key,
    },
  );
  return {
    dataHandles: [await write(context, "token", tokenName(a.member), record)],
  };
}

/** List the Hub's join tokens. */
export async function listTokens(
  _input: unknown,
  context: Context,
  runner?: Runner,
) {
  const cli = new HubCli(settings(context), context.repoDir, runner);
  const out = await cli.call(["token", "list"], tokenList);
  const data = tokensRecord.parse({
    observedAt: new Date().toISOString(),
    tokens: out.tokens,
  });
  return { dataHandles: [await write(context, "tokens", "tokens", data)] };
}

/**
 * Revoke one member's unused join token, and delete the vault key a mint
 * here wrote it to, when the key still holds that token.
 */
export async function revokeToken(
  input: unknown,
  context: Context,
  runner?: Runner,
) {
  const a = args(revokeArgs, input);
  const cli = new HubCli(settings(context), context.repoDir, runner);
  const out = await cli.call(["token", "revoke", a.member], revoked);
  const prior = tokenRecord.safeParse(
    context.readResource
      ? await context.readResource(tokenName(a.member)).catch(() => null)
      : null,
  );
  const minted = prior.success && prior.data.vault && prior.data.sha256 &&
      prior.data.createdAt === out.token.createdAt
    ? prior.data
    : null;
  let deleted = false;
  if (minted && !a.keepVaultKey) {
    const vault = vaults(context);
    const ref = minted.vault!;
    if (vault.delete && vault.supportsDelete?.(ref.vault) !== false) {
      let held: string | null = null;
      try {
        held = await vault.get(ref.vault, ref.key);
      } catch { /* already gone */ }
      // Only the token this record minted is deleted, nothing written since.
      if (held !== null && await digest(held) === minted.sha256) {
        await vault.delete(ref.vault, ref.key);
        deleted = true;
      }
    }
  }
  const record = tokenRecord.parse({
    ...out.token,
    vault: minted?.vault ?? null,
    sha256: minted?.sha256 ?? null,
    vaultKeyDeleted: deleted,
  });
  return {
    dataHandles: [await write(context, "token", tokenName(a.member), record)],
  };
}

/**
 * Delete the vault key a mint here wrote, once swamp's token is no longer
 * unused: used by the join, revoked or expired. An unused token is refused
 * (revoke it instead). Repeating it is a no-op.
 */
export async function forgetToken(
  input: unknown,
  context: Context,
  runner?: Runner,
) {
  const a = args(memberArgs, input);
  const prior = tokenRecord.safeParse(
    context.readResource
      ? await context.readResource(tokenName(a.member)).catch(() => null)
      : null,
  );
  if (!prior.success || !prior.data.vault || !prior.data.sha256) {
    throw new Error("no token minted here for " + a.member);
  }
  const minted = prior.data;
  const cli = new HubCli(settings(context), context.repoDir, runner);
  const out = await cli.call(["token", "list"], tokenList);
  const current = out.tokens.find((t) =>
    t.memberName === a.member && t.createdAt === minted.createdAt
  );
  if (current?.state === "unused") throw new HubError("token_unused");
  let deleted = minted.vaultKeyDeleted;
  const vault = vaults(context);
  const ref = minted.vault!;
  if (vault.delete && vault.supportsDelete?.(ref.vault) !== false) {
    let held: string | null = null;
    try {
      held = await vault.get(ref.vault, ref.key);
    } catch { /* already gone */ }
    // Only the token this record minted is deleted, nothing written since.
    if (held !== null && await digest(held) === minted.sha256) {
      await vault.delete(ref.vault, ref.key);
      deleted = true;
    }
  }
  const record = tokenRecord.parse({
    ...(current ?? minted),
    vault: minted.vault,
    sha256: minted.sha256,
    vaultKeyDeleted: deleted,
  });
  return {
    dataHandles: [await write(context, "token", tokenName(a.member), record)],
  };
}

function observed(
  name: string,
  m: z.infer<typeof member> | null,
  /** The Hub's own time of the reading, when swamp gives it. */
  now?: string,
) {
  return memberRecord.parse({
    name,
    observedAt: now ?? new Date().toISOString(),
    member: m,
  });
}

/** Remove one member: its credential stops checking in. */
export async function removeMember(
  input: unknown,
  context: Context,
  runner?: Runner,
) {
  const a = args(memberArgs, input);
  const cli = new HubCli(settings(context), context.repoDir, runner);
  const out = await cli.call(["remove", a.member], memberGet);
  if (out.member.name !== a.member || out.member.role !== "member") {
    throw new HubError("unexpected-output");
  }
  const data = observed(a.member, out.member);
  return {
    dataHandles: [
      await write(context, "member", memberDataName(a.member), data),
    ],
  };
}

const behaviorOut = z.object({
  id: z.uuid(),
  name: z.string(),
  type: z.string(),
});
const deletedOut = z.object({
  deleted: z.object({ id: z.uuid(), name: z.string() }),
});

/**
 * Delete what the Hub keeps of a removed member, so it is listed no more and
 * its name is free. swamp has no command for it: the record is the data of a
 * behavior of the member's name, which is deleted by its id. Its credential
 * went when it was removed, and is refused after this too. A member that is not
 * removed is refused; one the Hub does not know is gone already.
 */
export async function forgetMember(
  input: unknown,
  context: Context,
  runner?: Runner,
) {
  const a = args(memberArgs, input);
  const cli = new HubCli(settings(context), context.repoDir, runner);
  const gone = async () => ({
    dataHandles: [
      await write(
        context,
        "member",
        memberDataName(a.member),
        observed(a.member, null),
      ),
    ],
  });
  let found;
  try {
    found = (await cli.call(["get", a.member], memberGet)).member;
  } catch (error) {
    if (error instanceof HubError && error.code === "not_found") return gone();
    throw error;
  }
  if (found.name !== a.member || found.role !== "member") {
    throw new HubError("unexpected-output");
  }
  if (found.status !== "removed") throw new HubError("member_not_removed");
  const behavior = await cli.call(["get", a.member], behaviorOut, false, [
    "behavior",
  ]);
  // Another behavior may have the name: only the member's own record goes.
  if (behavior.name !== a.member || behavior.type !== "swamp/serve-member") {
    throw new HubError("unexpected-output");
  }
  const out = await cli.call(
    ["delete", behavior.id, "--force"],
    deletedOut,
    false,
    ["behavior"],
  );
  if (out.deleted.id !== behavior.id) throw new HubError("unexpected-output");
  return gone();
}

/** Read one member's status. A member the Hub does not know is recorded as null. */
export async function getMember(
  input: unknown,
  context: Context,
  runner?: Runner,
) {
  const a = args(memberArgs, input);
  const cli = new HubCli(settings(context), context.repoDir, runner);
  let found = null;
  let now: string | undefined;
  try {
    const out = await cli.call(["get", a.member], memberGet);
    if (out.member.name !== a.member) throw new HubError("unexpected-output");
    found = out.member;
    now = out.now;
  } catch (error) {
    if (!(error instanceof HubError) || error.code !== "not_found") throw error;
  }
  const data = observed(a.member, found, now);
  return {
    dataHandles: [
      await write(context, "member", memberDataName(a.member), data),
    ],
  };
}

/** Read every member's status, the Hub's own included. */
export async function listMembers(
  _input: unknown,
  context: Context,
  runner?: Runner,
) {
  const cli = new HubCli(settings(context), context.repoDir, runner);
  const out = await cli.call(["list"], memberList);
  const data = membersRecord.parse({
    observedAt: out.now,
    members: out.members,
  });
  return { dataHandles: [await write(context, "members", "members", data)] };
}

const resource = (description: string, schema: z.ZodType) => ({
  description,
  schema,
  lifetime: "infinite" as const,
  garbageCollection: 25,
});

export function federationModel(runner?: Runner) {
  const method = (
    description: string,
    arguments_: z.ZodType,
    fn: (input: unknown, context: Context, runner?: Runner) => Promise<
      { dataHandles: unknown[] }
    >,
  ) => ({
    description,
    arguments: arguments_,
    execute: (input: unknown, context: Context) => fn(input, context, runner),
  });
  return {
    type: "@ehazlett/swamp/federation",
    version,
    globalArguments: hubSettings,
    resources: {
      token: resource(
        "One member's join token: state, expiry, vault reference and SHA-256 " +
          "digest. Never the token.",
        tokenRecord,
      ),
      tokens: resource(
        "The Hub's join tokens as swamp lists them",
        tokensRecord,
      ),
      member: resource(
        "One member's status as the Hub sees it, or null when unknown",
        memberRecord,
      ),
      members: resource(
        "Every member's status, the Hub's own included",
        membersRecord,
      ),
    },
    methods: {
      mintToken: method(
        "Mint a single-use join token for a member into a vault key " +
          "(swamp serve member token create)",
        mintArgs,
        mintToken,
      ),
      listTokens: method(
        "List the Hub's join tokens (swamp serve member token list)",
        z.object({}),
        listTokens,
      ),
      revokeToken: method(
        "Revoke a member's unused join token and delete the vault key a " +
          "mint wrote it to (swamp serve member token revoke)",
        revokeArgs,
        revokeToken,
      ),
      forgetToken: method(
        "Delete the vault key a mint wrote, once its token is used, " +
          "revoked or expired",
        memberArgs,
        forgetToken,
      ),
      removeMember: method(
        "Remove a member: its credential stops checking in " +
          "(swamp serve member remove)",
        memberArgs,
        removeMember,
      ),
      forgetMember: method(
        "Delete the Hub's record of a removed member, so it is listed no more",
        memberArgs,
        forgetMember,
      ),
      getMember: method(
        "Read one member's status (swamp serve member get)",
        memberArgs,
        getMember,
      ),
      listMembers: method(
        "Read every member's status (swamp serve member list)",
        z.object({}),
        listMembers,
      ),
    },
  };
}

const definition = federationModel();
export const model = {
  ...definition,
  type: "@ehazlett/swamp/federation",
  version: "2026.12.18.2",
};
