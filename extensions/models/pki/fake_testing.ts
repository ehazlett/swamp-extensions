/**
 * Test helpers for the pki behaviors: an in-memory method context and a way
 * to run a method with its arguments parsed.
 *
 * Like swamp, the fake keeps sensitive fields (`key`, `legoFiles`) in a vault
 * and stores a `vault.get` reference in their place; `readResource` resolves
 * them, `queryData` returns the stored (unresolved) records, and
 * `deleteResource` removes only the data, leaving the vault alone.
 *
 * @module
 */
import type { Runner } from "../_lib/host/exec.ts";

const SENSITIVE = ["key", "legoFiles"];
const TYPES: Record<string, string> = {
  ca: "@ehazlett/pki/ca",
  cert: "@ehazlett/pki/certificate",
  host: "@ehazlett/pki/acme",
};

/** One stored version, as `data.query` returns it. */
export interface StoredRecord {
  modelType: string;
  modelName: string;
  name: string;
  version: number;
  attributes: Record<string, unknown>;
}

/** What several fake contexts share: the datastore and the vaults. */
export interface World {
  records: StoredRecord[];
  /** `vault/key` → value. */
  vault: Map<string, string>;
}

/** An empty datastore and vaults. */
export const newWorld = (): World => ({ records: [], vault: new Map() });

/** A vault service over `world.vault`, throwing swamp's error for a missing key. */
export function fakeVaults(world: World, vaults = ["gateway", "nox-gateway"]) {
  return {
    delete: (v: string, k: string) => {
      if (!vaults.includes(v)) {
        return Promise.reject(new Error(`Vault '${v}' not found.`));
      }
      if (!world.vault.delete(`${v}/${k}`)) {
        const e = new Error(`Secret '${k}' not found in vault '${v}'`);
        e.name = "SecretNotFoundError";
        return Promise.reject(e);
      }
      return Promise.resolve();
    },
  };
}

/** Evaluate the few predicates the pki methods send (`==` terms joined by &&). */
function matches(r: StoredRecord, predicate: string): boolean {
  for (const [, field, value] of predicate.matchAll(/([\w.]+) == "([^"]*)"/g)) {
    const got = field.startsWith("attributes.")
      ? r.attributes[field.slice(11)]
      : (r as unknown as Record<string, unknown>)[field];
    if (got !== value) return false;
  }
  return true;
}

/** An in-memory method context: what a method wrote, by resource name. */
export function fakeCtx(name: string, runner?: Runner, world = newWorld()) {
  const modelType = TYPES[name.split("-")[0]] ?? "?";
  const mine = () => world.records.filter((r) => r.modelName === name);
  const data = {
    get: (n: string): Record<string, unknown> | undefined => {
      const vs = mine().filter((r) => r.name === n);
      if (!vs.length) return undefined;
      const a = { ...vs[vs.length - 1].attributes };
      for (const f of SENSITIVE) {
        const m = /vault\.get\('([^']+)', '([^']+)'\)/.exec(String(a[f] ?? ""));
        if (m) a[f] = world.vault.get(`${m[1]}/${m[2]}`);
      }
      return a;
    },
  };
  let writes = 0;
  return {
    world,
    data,
    writes: () => writes,
    ctx: {
      definition: { name },
      logger: { info: () => {} },
      writeResource: (
        _spec: string,
        n: string,
        d: Record<string, unknown>,
      ) => {
        writes++;
        const stored = { ...d };
        for (const f of SENSITIVE) {
          if (typeof stored[f] !== "string") continue;
          const key = `${name}-${n}-${f}`;
          world.vault.set(`gateway/${key}`, stored[f] as string);
          stored[f] = `\${{ vault.get('gateway', '${key}') }}`;
        }
        const version = mine().filter((r) => r.name === n).length + 1;
        world.records.push({
          modelType,
          modelName: name,
          name: n,
          version,
          attributes: stored,
        });
        return Promise.resolve({ name: n });
      },
      readResource: (n: string) => Promise.resolve(data.get(n) ?? null),
      deleteResource: (n: string) => {
        world.records = world.records.filter((r) =>
          !(r.modelName === name && r.name === n)
        );
        return Promise.resolve();
      },
      // swamp returns only the latest versions unless the predicate names version
      queryData: (predicate: string) => {
        const latest = !/\bversion\b/.test(predicate);
        return Promise.resolve(
          world.records.filter((r) =>
            matches(r, predicate) &&
            (!latest ||
              !world.records.some((o) =>
                o.modelName === r.modelName && o.name === r.name &&
                o.version > r.version
              ))
          ),
        );
      },
      vaultService: fakeVaults(world),
      _runner: runner,
    },
  };
}

// deno-lint-ignore no-explicit-any
export const run = (b: any, method: string, args: unknown, ctx: unknown) =>
  b.methods[method].execute(b.methods[method].arguments.parse(args), ctx);
