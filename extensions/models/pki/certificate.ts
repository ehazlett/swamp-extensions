/**
 * `@ehazlett/pki/certificate` (behavior `cert-<name>`): one gateway server
 * certificate. `issue` signs it with a CA (`@ehazlett/pki/ca`),
 * and re-running it renews only when it's due (a third of its lifetime left),
 * its names changed or the CA changed. The key is kept in the gateway
 * vault; edges get it on apply. Pure data, so its methods run on serve.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod } from "../_lib/host/adopt.ts";
import { ResourceName } from "../_lib/host/paths.ts";
import {
  certInfo,
  DNS_NAME,
  GATEWAY_VAULT,
  issue,
  needsRenewal,
} from "./_lib/pki.ts";
import { forget, type Vaults } from "../_lib/host/forget.ts";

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
  queryData: (predicate: string) => Promise<unknown[]>;
  vaultService?: Vaults;
};

const CertificateSchema = z.object({
  name: z.string(),
  dnsNames: z.array(z.string()),
  issuer: z.string().describe("The CA behavior that signed it"),
  issuerFingerprint: z.string(),
  chain: z.string().describe("PEM: the certificate, then the CA"),
  serial: z.string(),
  fingerprint: z.string(),
  notBefore: z.string(),
  notAfter: z.string(),
  issuedAt: z.string(),
  key: z.string().meta({ sensitive: true }).describe(
    "PKCS#8 PEM; stored in the gateway vault",
  ),
});

const IssueArgs = z.object({
  names: z.array(
    z.string().regex(DNS_NAME, "a lowercase DNS name, optionally *. first"),
  ).min(1).max(50),
  issuer: z.string().regex(/^ca-[a-z0-9-]+$/).describe(
    "The CA behavior (ca-<name>)",
  ),
  caCertificate: z.string().min(1).describe("The CA's certificate (its data)"),
  caKey: z.string().min(1).meta({ sensitive: true }).describe(
    "The CA's key (its data, from the vault)",
  ),
  validityDays: z.number().int().min(1).max(825).default(90),
  force: z.boolean().default(false).describe("Re-issue even when it isn't due"),
});

const TYPE = "@ehazlett/pki/certificate";

const nameOf = (def: string, prefix: string) =>
  ResourceName.parse(def).replace(new RegExp(`^${prefix}-`), "");

/** `@ehazlett/pki/certificate`: a server certificate signed by a `@ehazlett/pki/ca`, renewed when due. */
export const behavior = {
  type: TYPE,
  version: "2026.12.12.1",
  upgrades: [
    {
      toVersion: "2026.11.05.1",
      description: "First version",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/nox/certificate; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.1",
      description:
        "delete added (the key leaves the vault with its data); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: z.object({}),
  resources: {
    certificate: {
      description:
        "A server certificate for the gateway; the key is in the gateway vault",
      schema: CertificateSchema,
      vaultName: GATEWAY_VAULT,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    adopt: adoptMethod,
    issue: {
      description:
        "Sign the certificate with the CA when it's new, due (a third of its lifetime left), its names changed or the CA changed; otherwise leave it",
      arguments: IssueArgs,
      execute: async (a: z.infer<typeof IssueArgs>, ctx: Ctx) => {
        const ca = await certInfo(a.caCertificate);
        const prev = CertificateSchema.safeParse(
          await ctx.readResource("certificate"),
        );
        const why = a.force ? "forced" : needsRenewal(
          prev.success ? prev.data : null,
          a.names,
          ca.fingerprint,
        );
        if (!why) {
          ctx.logger.info("Certificate for {names} is current (expires {to})", {
            names: a.names.join(", "),
            to: prev.success ? prev.data.notAfter : "",
          });
          return { dataHandles: [] };
        }
        const { chain, key } = await issue(
          { certificate: a.caCertificate, key: a.caKey },
          a.names,
          a.validityDays,
        );
        const info = await certInfo(chain);
        ctx.logger.info("Issued {names} ({why}): valid until {to}", {
          names: a.names.join(", "),
          why,
          to: info.notAfter,
        });
        return {
          dataHandles: [
            await ctx.writeResource(
              "certificate",
              "certificate",
              CertificateSchema.parse({
                name: nameOf(ctx.definition.name, "cert"),
                dnsNames: info.dnsNames,
                issuer: a.issuer,
                issuerFingerprint: ca.fingerprint,
                chain,
                serial: info.serial,
                fingerprint: info.fingerprint,
                notBefore: info.notBefore,
                notAfter: info.notAfter,
                issuedAt: new Date().toISOString(),
                key,
              }),
            ),
          ],
        };
      },
    },
    delete: {
      description:
        "Delete the certificate: its key from the vault, then its data. A route or domain that uses it should go first.",
      arguments: z.object({}),
      execute: async (_a: Record<string, never>, ctx: Ctx) => {
        await forget(ctx, TYPE, "certificate");
        return { dataHandles: [] };
      },
    },
  },
};
