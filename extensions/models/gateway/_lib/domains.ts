/**
 * Managed gateway domains: the schema kept by `gateway-domains`, and the names
 * of each domain's wildcard certificate.
 *
 * @module
 */
import { z } from "npm:zod@4";

export const DOMAINS_RESOURCE = "domains";
/** A released generated name isn't handed out again for this long. */
export const RELEASE_DAYS = 30;

export const ACME_SERVERS = {
  production: "https://acme-v02.api.letsencrypt.org/directory",
  staging: "https://acme-staging-v02.api.letsencrypt.org/directory",
} as const;

/** DNS providers (lego codes) and the environment variables each reads. Secret ones come from the gateway vault. */
export const DNS_PROVIDERS = {
  route53: {
    env: ["AWS_REGION", "AWS_HOSTED_ZONE_ID"],
    secretEnv: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
  },
  /** Dev and tests only (a local ACME server): lego runs EXEC_PATH to set the TXT record. Not offered in the UI. */
  exec: { env: ["EXEC_PATH"], secretEnv: [] },
} as const;
export type DnsProvider = keyof typeof DNS_PROVIDERS;

/** A domain name with at least two labels and no wildcard. */
export const DOMAIN =
  /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export const DomainSchema = z.object({
  name: z.string().regex(DOMAIN, "a lowercase domain name, e.g. a.example.com")
    .max(58, "58 characters at most (it names the certificate)"),
  certificates: z.enum(["acme", "nox-ca"]).describe(
    "acme: a public wildcard through DNS-01; nox-ca: an internal wildcard from the gateway's CA (ca-<name>)",
  ),
  provider: z.enum(
    Object.keys(DNS_PROVIDERS) as [DnsProvider, ...DnsProvider[]],
  ).nullable().default(null).describe("acme: the DNS provider (lego code)"),
  providerEnv: z.record(z.string().regex(/^[A-Z][A-Z0-9_]*$/), z.string())
    .default({}).describe("acme: the provider's non-secret settings"),
  acmeServer: z.string().url().nullable().default(null).describe(
    "acme: the ACME directory URL",
  ),
  email: z.string().email().nullable().default(null).describe(
    "acme: the ACME account contact",
  ),
  ca: z.string().regex(/^[a-z0-9-]+$/).default("nox").describe(
    "nox-ca: the CA (ca-<name>)",
  ),
  generatedNames: z.boolean().default(true).describe(
    "New routes may be given generated names under it",
  ),
  default: z.boolean().default(false).describe(
    "The domain new routes use unless another is picked",
  ),
  addedAt: z.string().optional(),
  slug: z.string().optional().describe(
    "Set by set: the name with dots as dashes",
  ),
  certificate: z.string().optional().describe(
    "Set by set: the certificate routes under it serve (acme-<slug> or wild-<slug>)",
  ),
}).superRefine((d, ctx) => {
  if (d.certificates === "acme") {
    if (!d.provider) {
      ctx.addIssue({
        code: "custom",
        message: "an acme domain needs a DNS provider",
        path: ["provider"],
      });
    }
    if (!d.acmeServer) {
      ctx.addIssue({
        code: "custom",
        message: "an acme domain needs an ACME server",
        path: ["acmeServer"],
      });
    }
    const want = d.provider ? DNS_PROVIDERS[d.provider].env : [];
    for (const k of Object.keys(d.providerEnv)) {
      if (!(want as readonly string[]).includes(k)) {
        ctx.addIssue({
          code: "custom",
          message: `${d.provider} takes no setting ${k}`,
          path: ["providerEnv", k],
        });
      }
    }
  }
});
export type Domain = z.infer<typeof DomainSchema>;

/** a.outlands.dev → a-outlands-dev */
export function domainSlug(name: string): string {
  return name.replace(/\./g, "-");
}

/** The certificate name routes under the domain use (what gateway-apply hands the edges). */
export function domainCertificate(
  d: Pick<Domain, "name" | "certificates">,
): string {
  return `${d.certificates === "acme" ? "acme" : "wild"}-${domainSlug(d.name)}`;
}

/** The vault key holding a domain's provider secret. */
export function dnsSecretKey(domain: string, env: string): string {
  return `dns-${domainSlug(domain)}-${env.toLowerCase().replace(/_/g, "-")}`;
}
