/**
 * How a behavior forgets one of its resources: the vault keys its stored
 * versions name, then the data itself. swamp's `deleteResource` removes only
 * the data, so on its own it would leave each private key behind in the vault.
 *
 * Only a method that runs where the vaults are (on the serve, not a worker)
 * can delete a key: a worker's vault service has no `delete`. A method that
 * may run on a worker checks {@link canDeleteKeys} first, and otherwise
 * leaves the resource for a step that runs on the serve.
 *
 * @module
 */

/** A stored sensitive field: swamp writes this text where the value was. */
const VAULT_REF =
  /^\$\{\{\s*vault\.get\(\s*'([^']+)'\s*,\s*'([^']+)'\s*\)\s*\}\}$/;

/**
 * The family's vaults before and after swamp-extens-14's rename.
 * `scripts/vault-rename.sh` copied each key to the new vault under the same
 * name while the record kept naming the old one, so a key can be in both.
 */
export const RENAMED_VAULTS: Readonly<Record<string, string>> = {
  "nox-gateway": "gateway",
  "gateway": "nox-gateway",
  "nox-vm-keys": "vm-keys",
  "vm-keys": "nox-vm-keys",
  "nox-providers": "providers",
  "providers": "nox-providers",
};

/** One vault key a stored record names. */
export interface VaultRef {
  vault: string;
  key: string;
}

/** Every vault reference in a stored value (the raw record, not resolved). */
export function vaultRefs(value: unknown, out: VaultRef[] = []): VaultRef[] {
  if (typeof value === "string") {
    const m = VAULT_REF.exec(value);
    if (
      m && !out.some((r) => r.vault === m[1] && r.key === m[2])
    ) out.push({ vault: m[1], key: m[2] });
  } else if (Array.isArray(value)) {
    for (const v of value) vaultRefs(v, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) vaultRefs(v, out);
  }
  return out;
}

/** The parts of swamp's vault service a delete uses. */
export interface Vaults {
  delete(vault: string, key: string): Promise<void>;
}

/** What `forget` needs of the method context. */
export interface ForgetCtx {
  definition: { name: string };
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  queryData: (predicate: string) => Promise<unknown[]>;
  deleteResource: (name: string) => Promise<void>;
  vaultService?: Partial<Vaults>;
}

/** This method can delete vault keys: it runs on the serve, not a worker. */
export const canDeleteKeys = (ctx: { vaultService?: Partial<Vaults> }) =>
  typeof ctx.vaultService?.delete === "function";

/**
 * The key isn't there (swamp's SecretNotFoundError). A vault that isn't
 * found is not this: a serve started before the vault was made says so too,
 * and the key would be left behind.
 */
const absent = (e: unknown) =>
  e instanceof Error &&
  (e.name === "SecretNotFoundError" ||
    /^Secret '.*' not found/.test(e.message));

const quoted = (s: string) => JSON.stringify(s);

/**
 * Delete the resource `name` of this behavior (type `type`): first each vault
 * key any of its versions names (and the renamed vault's copy of it), then
 * every version of the data. A key already gone is fine; any other vault error
 * stops before the data is touched, so the delete can be run again. A
 * resource with no data is left alone. Set field for a mixed record so
 * unrelated values cannot be mistaken for vault references. Returns the keys deleted, as
 * `vault/key`.
 */
export async function forget(
  ctx: ForgetCtx,
  type: string,
  name: string,
  field?: string,
): Promise<string[]> {
  const records = await ctx.queryData(
    `modelType == ${quoted(type)} && modelName == ${
      quoted(ctx.definition.name)
    } && name == ${quoted(name)} && version > 0`,
  ) as { attributes?: Record<string, unknown> }[];
  const refs: VaultRef[] = [];
  for (const r of records) {
    vaultRefs(field ? r.attributes?.[field] : r.attributes, refs);
  }
  if (!records.length) return [];
  if (refs.length && !canDeleteKeys(ctx)) {
    throw new Error(
      `${ctx.definition.name}: this method can't delete vault keys here (a worker's vault service has none), so ${name} and its keys stay; run it on the serve`,
    );
  }
  const vaults = ctx.vaultService as Vaults;
  const deleted: string[] = [];
  for (const { vault, key } of refs) {
    try {
      await vaults.delete(vault, key);
      deleted.push(`${vault}/${key}`);
    } catch (e) {
      if (!absent(e)) throw e;
    }
    // The renamed vault's copy: best effort, since that vault may not exist
    // here, or the run may not be allowed it.
    const twin = RENAMED_VAULTS[vault];
    if (twin) {
      try {
        await vaults.delete(twin, key);
        deleted.push(`${twin}/${key}`);
      } catch { /* not there */ }
    }
  }
  await ctx.deleteResource(name);
  ctx.logger.info("Deleted {name} of {behavior} and its vault keys ({keys})", {
    name,
    behavior: ctx.definition.name,
    keys: deleted.join(", ") || "none left",
  });
  return deleted;
}
