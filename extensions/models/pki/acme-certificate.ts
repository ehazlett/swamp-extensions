/**
 * `@ehazlett/pki/acme` (behavior `host-<slug>`): a certificate for
 * one custom hostname, from an ACME server (Let's Encrypt) with the HTTP-01
 * challenge. lego answers the challenge on serve (`--http.address`), and every
 * edge forwards `/.well-known/acme-challenge/` to it (gateway apply's
 * acmeHttp01), so the request can land on any edge.
 *
 * Swamp keeps all of lego's state (the ACME account and the certificate, keys
 * in the gateway vault): each run restores it into a fresh temporary
 * directory, runs lego (which issues, or renews only when due), saves what
 * changed and deletes the directory. Managed domains' wildcards use DNS-01
 * through @zts/lego-certificate instead; it has no HTTP-01.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { adoptMethod } from "../_lib/host/adopt.ts";
import { denoRunner, type Runner } from "../_lib/host/exec.ts";
import { certInfo, GATEWAY_VAULT } from "./_lib/pki.ts";
import { forget, type Vaults } from "../_lib/host/forget.ts";

const HOST =
  /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

const CertSchema = z.object({
  name: z.string().describe(
    "The certificate's name (what routes and edges call it)",
  ),
  dnsNames: z.array(z.string()),
  issuer: z.string(),
  notBefore: z.string(),
  notAfter: z.string(),
  serial: z.string(),
  server: z.string(),
  email: z.string(),
  http01: z.string(),
  chain: z.string().describe("PEM: the certificate, then its issuers"),
  key: z.string().meta({ sensitive: true }).describe(
    "The certificate's key; stored in the gateway vault",
  ),
  legoFiles: z.string().meta({ sensitive: true }).describe(
    "lego's account and certificate files (JSON, path → content); stored in the vault",
  ),
  issuedAt: z.string(),
});
type Cert = z.infer<typeof CertSchema>;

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
  _runner?: Runner;
};

const RunArgs = z.object({
  names: z.array(z.string().regex(HOST)).min(1).max(10),
  email: z.string().email(),
  server: z.string().url(),
  http01: z.string().regex(/^[A-Za-z0-9.-]*:\d{1,5}$/).describe(
    "Where edges forward challenges (host:port); lego listens on its port",
  ),
  force: z.boolean().default(false).describe("Renew now even when not due"),
  timeoutSeconds: z.number().int().min(30).max(900).default(300),
});

/** Every file under dir, by path relative to it. Exported for tests. */
export async function readTree(
  dir: string,
  rel = "",
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for await (const e of Deno.readDir(`${dir}/${rel}`)) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory) Object.assign(out, await readTree(dir, p));
    else if (e.isFile) out[p] = await Deno.readTextFile(`${dir}/${p}`);
  }
  return out;
}

/** Write files (relative paths) under dir, refusing any that would escape it. Exported for tests. */
export async function writeTree(
  dir: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [p, content] of Object.entries(files)) {
    if (p.startsWith("/") || p.split("/").includes("..")) {
      throw new Error(`refusing lego file ${p}`);
    }
    const full = `${dir}/${p}`;
    await Deno.mkdir(full.replace(/\/[^/]+$/, ""), {
      recursive: true,
      mode: 0o700,
    });
    await Deno.writeTextFile(full, content, { mode: 0o600 });
  }
}

/** lego's argv for one run. Exported for tests. */
export function legoArgs(
  path: string,
  a: z.infer<typeof RunArgs>,
  certName: string,
): string[] {
  const port = a.http01.replace(/^.*:/, "");
  const args = [
    "run",
    "--path",
    path,
    "--server",
    a.server,
    "--accept-tos",
    "--account-id",
    a.email,
    "--email",
    a.email,
    "--key-type",
    "ec256",
    "--cert.name",
    certName,
    ...a.names.flatMap((n) => ["-d", n]),
    "--http",
    "--http.address",
    `:${port}`,
    "--force-cert-domains",
    "--no-random-sleep",
    "--log.format",
    "text",
  ];
  if (a.force) args.push("--renew-force");
  return args;
}

/** `@ehazlett/pki/acme`: a certificate from an ACME server through HTTP-01, with lego's state kept in swamp. */
export const behavior = {
  type: "@ehazlett/pki/acme",
  version: "2026.12.12.1",
  upgrades: [
    {
      toVersion: "2026.11.06.1",
      description: "First version",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.12.1",
      description:
        "Renamed from @ehazlett/nox/acme-certificate; adopt (type migration) added; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.1",
      description:
        "delete also removes the key and lego's files from the vault; arguments and data unchanged",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: z.object({}),
  resources: {
    certificate: {
      description:
        "A custom hostname's certificate from ACME (HTTP-01); its key and lego's files are in the gateway vault",
      schema: CertSchema,
      vaultName: GATEWAY_VAULT,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    adopt: adoptMethod,
    run: {
      description:
        "Issue the certificate, or renew it when it's due (lego decides: a third of its lifetime left), answering HTTP-01 on serve; the edges must forward challenges here (gateway apply's acmeHttp01)",
      arguments: RunArgs,
      execute: async (a: z.infer<typeof RunArgs>, ctx: Ctx) => {
        const runner = ctx._runner ?? denoRunner;
        const name = ctx.definition.name;
        const prev = CertSchema.safeParse(
          await ctx.readResource("certificate"),
        );
        const dir = await Deno.makeTempDir({ prefix: "pki-acme-" });
        try {
          await Deno.chmod(dir, 0o700);
          if (prev.success) {
            await writeTree(dir, JSON.parse(prev.data.legoFiles));
          }
          // Only what lego needs from our environment (a dev CA bundle for a test ACME server included).
          const env: Record<string, string> = {};
          for (
            const k of [
              "PATH",
              "HOME",
              "TMPDIR",
              "TZ",
              "SSL_CERT_FILE",
              "SSL_CERT_DIR",
              "LEGO_CA_CERTIFICATES",
              "LEGO_CA_SERVER_NAME",
              "HTTP_PROXY",
              "HTTPS_PROXY",
              "NO_PROXY",
            ]
          ) {
            const v = Deno.env.get(k);
            if (v) env[k] = v;
          }
          const r = await runner.run("lego", legoArgs(dir, a, name), {
            allowFailure: true,
            env,
            signal: AbortSignal.timeout(a.timeoutSeconds * 1000),
          });
          if (r.code !== 0) {
            throw new Error(
              `lego: ${
                (r.stderr || r.stdout).trim().split("\n").slice(-6).join("\n")
              }`,
            );
          }
          const files = await readTree(dir);
          const chain = files[`certificates/${name}.crt`];
          const key = files[`certificates/${name}.key`];
          if (!chain || !key) {
            throw new Error(
              `lego left no certificate ${name} (files: ${
                Object.keys(files).join(", ")
              })`,
            );
          }
          const info = await certInfo(chain);
          if (prev.success && prev.data.serial === info.serial) {
            ctx.logger.info("{names}: current until {to}; not due", {
              names: a.names.join(", "),
              to: info.notAfter,
            });
            // lego may still have updated its account file; keep its state current.
            if (JSON.stringify(files) === prev.data.legoFiles) {
              return { dataHandles: [] };
            }
          }
          const issuer = /issuer\s*[:=]?\s*(.+)/i.exec(
            (await runner.run("openssl", ["x509", "-noout", "-issuer"], {
              stdin: chain,
              allowFailure: true,
            })).stdout,
          )?.[1]?.trim() ?? "";
          if (!(prev.success && prev.data.serial === info.serial)) {
            ctx.logger.info("{names}: issued by {issuer}, valid until {to}", {
              names: a.names.join(", "),
              issuer: issuer.replace(/^.*CN\s*=\s*/, ""),
              to: info.notAfter,
            });
          }
          const cert: Cert = CertSchema.parse({
            name,
            dnsNames: info.dnsNames,
            issuer: issuer.replace(/^.*CN\s*=\s*/, ""),
            notBefore: info.notBefore,
            notAfter: info.notAfter,
            serial: info.serial,
            server: a.server,
            email: a.email,
            http01: a.http01,
            chain,
            key,
            legoFiles: JSON.stringify(files),
            issuedAt: prev.success && prev.data.serial === info.serial
              ? prev.data.issuedAt
              : new Date().toISOString(),
          });
          return {
            dataHandles: [
              await ctx.writeResource("certificate", "certificate", cert),
            ],
          };
        } finally {
          await Deno.remove(dir, { recursive: true }).catch(() => {});
        }
      },
    },
    delete: {
      description:
        "Forget the certificate and lego's account for it: their vault keys, then the data",
      arguments: z.object({}),
      execute: async (_a: Record<string, never>, ctx: Ctx) => {
        await forget(ctx, "@ehazlett/pki/acme", "certificate");
        return { dataHandles: [] };
      },
    },
  },
};
