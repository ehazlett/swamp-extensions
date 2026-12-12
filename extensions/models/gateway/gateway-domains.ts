/**
 * `@ehazlett/gateway/domains` (behavior `gateway-domains`): the managed
 * domains public routes are named under (e.g. a UI's domain settings), and the
 * generated names released recently. Each domain has one wildcard certificate:
 * from ACME through a DNS provider (`acme-<slug>`, `@zts/lego-certificate`) or
 * from the gateway's CA (`cert-wild-<slug>`). Provider credentials live in the
 * gateway vault, never here. Pure data, so its methods run on serve.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod } from "../_lib/host/adopt.ts";
import {
  domainCertificate,
  DOMAINS_RESOURCE,
  DomainSchema,
  domainSlug,
  RELEASE_DAYS,
} from "./_lib/domains.ts";

/** How custom hostnames (names outside the managed domains) get certificates: ACME HTTP-01, answered by lego on serve. */
export const CustomSchema = z.object({
  email: z.string().email().describe("The ACME account contact"),
  acmeServer: z.string().url().describe("The ACME directory URL"),
  http01: z.string().regex(/^[A-Za-z0-9.-]+:\d{1,5}$/).describe(
    "Where edges forward HTTP-01 challenges: serve's host and the port lego answers on (host:port)",
  ),
});

const DomainsSchema = z.object({
  domains: z.array(DomainSchema),
  custom: CustomSchema.nullish().describe(
    "Custom hostnames' certificates (null: not set up)",
  ),
  released: z.array(z.object({ name: z.string(), at: z.string() })).describe(
    `Generated names released in the last ${RELEASE_DAYS} days`,
  ),
  updatedAt: z.string(),
  history: z.array(z.object({ at: z.string(), change: z.string() })).describe(
    "The last 50 changes",
  ),
});
type Domains = z.infer<typeof DomainsSchema>;
/** One custom domain, as stored. */
type Domain = z.infer<typeof DomainSchema>;

type Ctx = {
  logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
};

/** Add or replace a domain; one default at most (the newest default wins, else the first). Exported for tests. */
export function setDomain(list: Domain[], d: Domain): Domain[] {
  for (const o of list) {
    if (o.name === d.name) continue;
    if (o.name.endsWith(`.${d.name}`) || d.name.endsWith(`.${o.name}`)) {
      throw new Error(
        `${d.name} overlaps ${o.name}: a wildcard covers one label, so nest domains as separate ones only if you mean to`,
      );
    }
  }
  let next = [...list.filter((o) => o.name !== d.name), d];
  if (d.default) {
    next = next.map((o) => (o.name === d.name ? o : { ...o, default: false }));
  }
  return withDefault(next);
}

/** Sorted, with exactly one default when there are domains (the first with generated names, if none is). */
export function withDefault(list: Domain[]): Domain[] {
  let next = [...list].sort((a, b) => a.name.localeCompare(b.name));
  if (next.length && !next.some((o) => o.default)) {
    const first = next.find((o) => o.generatedNames) ?? next[0];
    next = next.map((
      o,
    ) => (o.name === first.name ? { ...o, default: true } : o));
  }
  return next;
}

/** Released names, dropping ones older than RELEASE_DAYS. Exported for tests. */
export function release(
  prev: { name: string; at: string }[],
  names: string[],
  now = Date.now(),
): { name: string; at: string }[] {
  const at = new Date(now).toISOString();
  const keep = prev.filter((r) =>
    now - Date.parse(r.at) < RELEASE_DAYS * 86_400_000 &&
    !names.includes(r.name)
  );
  return [...keep, ...names.map((name) => ({ name, at }))].sort((a, b) =>
    a.name.localeCompare(b.name)
  );
}

async function load(ctx: Ctx): Promise<Domains | null> {
  const r = DomainsSchema.safeParse(await ctx.readResource(DOMAINS_RESOURCE));
  return r.success ? r.data : null;
}

async function save(
  ctx: Ctx,
  prev: Domains | null,
  next: Partial<Domains>,
  change: string,
) {
  const at = new Date().toISOString();
  const data = DomainsSchema.parse({
    domains: next.domains ?? prev?.domains ?? [],
    custom: next.custom !== undefined ? next.custom : prev?.custom ?? null,
    released: next.released ?? prev?.released ?? [],
    updatedAt: at,
    history: [...(prev?.history ?? []), { at, change }].slice(-50),
  });
  ctx.logger.info("{change}; {n} domains", { change, n: data.domains.length });
  return {
    dataHandles: [
      await ctx.writeResource(DOMAINS_RESOURCE, DOMAINS_RESOURCE, data),
    ],
  };
}

const SetArgs = z.object({ domain: DomainSchema });
const RemoveArgs = z.object({
  name: z.string().min(1),
  routes: z.array(z.object({ name: z.string(), hosts: z.array(z.string()) }))
    .default([]).describe(
      "The route table, to refuse removing a domain in use",
    ),
});
const CustomArgs = z.object({ custom: CustomSchema });
const ReleaseArgs = z.object({
  hosts: z.array(z.string()).describe(
    "A removed route's hosts; those under a managed domain are released",
  ),
});

/** The `@ehazlett/gateway/domains` behavior: custom domains for routes, and their certificates. */
export const behavior = {
  type: "@ehazlett/gateway/domains",
  version: "2026.11.12.1",
  upgrades: [
    {
      toVersion: "2026.11.05.1",
      description: "First version",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.06.1",
      description: "Adds setCustom (custom hostnames' ACME settings)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/nox/gateway-domains; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: z.object({}),
  resources: {
    [DOMAINS_RESOURCE]: {
      description:
        "Managed domains for public routes, and recently released generated names",
      schema: DomainsSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    adopt: adoptMethod,
    set: {
      description:
        "Add a managed domain or change one (its certificate source, provider settings, generated names, default)",
      arguments: SetArgs,
      execute: async (a: z.infer<typeof SetArgs>, ctx: Ctx) => {
        const prev = await load(ctx);
        const old = prev?.domains.find((d) => d.name === a.domain.name);
        const d = {
          ...a.domain,
          addedAt: old?.addedAt ?? a.domain.addedAt ?? new Date().toISOString(),
          slug: domainSlug(a.domain.name),
          certificate: domainCertificate(a.domain),
        };
        if (old && old.certificates !== d.certificates) {
          ctx.logger.info("{name} now uses {c} certificates ({cert})", {
            name: d.name,
            c: d.certificates,
            cert: domainCertificate(d),
          });
        }
        const domains = setDomain(prev?.domains ?? [], d);
        if (old && JSON.stringify(domains) === JSON.stringify(prev?.domains)) {
          ctx.logger.info("{name} is unchanged", { name: d.name });
          return { dataHandles: [] };
        }
        return await save(
          ctx,
          prev,
          { domains },
          `${old ? "changed" : "added"} ${d.name} (${d.certificates}${
            d.provider ? ` via ${d.provider}` : ""
          })`,
        );
      },
    },
    remove: {
      description:
        "Remove a managed domain; refused while a route has a host under it",
      arguments: RemoveArgs,
      execute: async (a: z.infer<typeof RemoveArgs>, ctx: Ctx) => {
        const prev = await load(ctx);
        if (!prev?.domains.some((d) => d.name === a.name)) {
          ctx.logger.info("No domain {name}", { name: a.name });
          return { dataHandles: [] };
        }
        const used = a.routes.filter((r) =>
          r.hosts.some((h) => h.endsWith(`.${a.name}`))
        );
        if (used.length) {
          throw new Error(
            `${a.name} is used by ${
              used.map((r) => r.name).join(", ")
            }; remove or rename those routes first`,
          );
        }
        return await save(ctx, prev, {
          domains: withDefault(prev.domains.filter((d) => d.name !== a.name)),
        }, `removed ${a.name}`);
      },
    },
    setCustom: {
      description:
        "Set up custom hostnames' certificates: the ACME contact, server, and where edges forward HTTP-01 challenges",
      arguments: CustomArgs,
      execute: async (a: z.infer<typeof CustomArgs>, ctx: Ctx) => {
        const prev = await load(ctx);
        if (JSON.stringify(prev?.custom) === JSON.stringify(a.custom)) {
          ctx.logger.info("Custom hostnames' settings are unchanged");
          return { dataHandles: [] };
        }
        return await save(
          ctx,
          prev,
          { custom: a.custom },
          `custom hostnames: ${
            a.custom.acmeServer.includes("staging") ? "staging" : "production"
          } ACME, challenges to ${a.custom.http01}`,
        );
      },
    },
    release: {
      description:
        `Note a removed route's names under managed domains, so they aren't handed out again for ${RELEASE_DAYS} days`,
      arguments: ReleaseArgs,
      execute: async (a: z.infer<typeof ReleaseArgs>, ctx: Ctx) => {
        const prev = await load(ctx);
        const managed = (prev?.domains ?? []).map((d) => d.name);
        const names = a.hosts.filter((h) =>
          managed.some((m) => h.endsWith(`.${m}`))
        );
        if (!prev || !names.length) return { dataHandles: [] };
        return await save(ctx, prev, {
          released: release(prev.released, names),
        }, `released ${names.join(", ")}`);
      },
    },
  },
};
