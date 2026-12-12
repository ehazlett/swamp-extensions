/**
 * `@ehazlett/pki/ca` (behavior `ca-<name>`, e.g. `ca-nox`, the name
 * `@ehazlett/gateway` uses by default):
 * a CA that signs the gateway's certificates for internal names. Its key is
 * made here and kept in the gateway vault; it never leaves swamp. Clients
 * trust its certificate. Pure data, so its methods run on serve.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod } from "../_lib/host/adopt.ts";
import { ResourceName } from "../_lib/host/paths.ts";
import { certInfo, createCA, GATEWAY_VAULT } from "./_lib/pki.ts";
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

const CASchema = z.object({
  name: z.string(),
  commonName: z.string(),
  certificate: z.string().describe(
    "PEM; clients trust this to trust the gateway's internal names",
  ),
  fingerprint: z.string(),
  notBefore: z.string(),
  notAfter: z.string(),
  createdAt: z.string(),
  key: z.string().meta({ sensitive: true }).describe(
    "PKCS#8 PEM; stored in the gateway vault",
  ),
});

const CreateCAArgs = z.object({
  commonName: z.string().min(1).max(64).default("gateway CA"),
  validityDays: z.number().int().min(30).max(7300).default(3650),
  replace: z.boolean().default(false).describe(
    "Make a new CA even though one exists (every certificate it signed must be re-issued)",
  ),
});

const DeleteArgs = z.object({
  force: z.boolean().default(false).describe(
    "Delete it even though certificates it issued still exist (they stay, and can't be renewed by it)",
  ),
});

const TYPE = "@ehazlett/pki/ca";

const nameOf = (def: string) => ResourceName.parse(def).replace(/^ca-/, "");

/** `@ehazlett/pki/ca`: a CA whose key is made in swamp and kept in the gateway vault. */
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
        "Renamed from @ehazlett/nox/certificate-authority; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.1",
      description:
        "delete added (the CA's key leaves the vault with its data); arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: z.object({}),
  resources: {
    ca: {
      description:
        "The CA certificate (public) and its key (in the gateway vault)",
      schema: CASchema,
      vaultName: GATEWAY_VAULT,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    adopt: adoptMethod,
    create: {
      description:
        "Make the CA (ECDSA P-256, path length 0). Refused when it exists, unless replace.",
      arguments: CreateCAArgs,
      execute: async (a: z.infer<typeof CreateCAArgs>, ctx: Ctx) => {
        const prev = await ctx.readResource("ca");
        if (prev && !a.replace) {
          ctx.logger.info(
            "The CA exists ({fp}); pass replace to make a new one",
            { fp: String(prev.fingerprint ?? "").slice(0, 16) },
          );
          return { dataHandles: [] };
        }
        const { certificate, key } = await createCA(
          a.commonName,
          a.validityDays,
        );
        const info = await certInfo(certificate);
        ctx.logger.info("CA {cn}: {fp}, valid until {to}", {
          cn: a.commonName,
          fp: info.fingerprint.slice(0, 16),
          to: info.notAfter,
        });
        return {
          dataHandles: [
            await ctx.writeResource(
              "ca",
              "ca",
              CASchema.parse({
                name: nameOf(ctx.definition.name),
                commonName: a.commonName,
                certificate,
                fingerprint: info.fingerprint,
                notBefore: info.notBefore,
                notAfter: info.notAfter,
                createdAt: new Date().toISOString(),
                key,
              }),
            ),
          ],
        };
      },
    },
    delete: {
      description:
        "Delete the CA: its key from the vault, then its data. Refused while certificates it issued exist, unless force.",
      arguments: DeleteArgs,
      execute: async (a: z.infer<typeof DeleteArgs>, ctx: Ctx) => {
        const issued = (await ctx.queryData(
          `modelType == "@ehazlett/pki/certificate" && name == "certificate" && attributes.issuer == ${
            JSON.stringify(ctx.definition.name)
          }`,
        )) as { modelName?: string }[];
        if (issued.length && !a.force) {
          throw new Error(
            `${ctx.definition.name} issued ${
              issued.map((c) => c.modelName ?? "?").join(", ")
            }; delete them first, or pass force`,
          );
        }
        await forget(ctx, TYPE, "ca");
        return { dataHandles: [] };
      },
    },
  },
};
