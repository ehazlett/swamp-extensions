/**
 * One member's credentials, replaced with the ones the Hub's vault has now:
 * its Swamp Club key and sign-in token, its TLS key, certificate and CA, and
 * the tokens of the serve's own principals (the probe's and the admin's),
 * which only the member ever has.
 *
 * - {@link compareMember} reads: which of them differ, and what the member's
 *   certificate is. The digests come over `ssh` itself, in no record.
 * - {@link checkCertificate} holds the vault's certificate to its key, its CA,
 *   its names and the clock, before the member is touched.
 * - {@link exchangeFiles} delivers the new files beside the old ones, with the
 *   serve running, and exchanges them with the serve stopped. A serve that
 *   does not come up gets its old files back.
 * - {@link exchangeBack} does the same later, when `bootstrap` or the smoke
 *   run failed with them.
 * - {@link exchangeDone}: the replaced tokens are refused, and what was kept
 *   goes.
 *
 * Every call names the rotation's own ID: the member keeps what it replaced
 * under it, so that each can be repeated after it stopped anywhere.
 */
import { createPrivateKey, X509Certificate } from "node:crypto";
import { z } from "npm:zod@4";
import { ask, BackupError, look, reach, stream } from "./backup.ts";
import { collect } from "../../provider/contract/ssh_session.ts";
import { deliverFiles, files, type Sources } from "./install.ts";
import type { Runtime } from "./runtime.ts";
import { certificateEnd } from "./repair.ts";
import { bytes, check, digest, hash, id } from "./state.ts";

/** Why an exchange did not happen: the helper's word, or ours. No secret. */
export class ExchangeError extends Error {
  constructor(readonly code: string) {
    super("member credentials: " + code);
  }
}
const named = (error: unknown) => {
  throw error instanceof BackupError ? new ExchangeError(error.code) : error;
};

export type SecretFile = typeof files[number];
export interface MemberCredentials {
  /** The secret files the vault has another value for. */
  differ: SecretFile[];
  /** When the certificate the serve runs with ends. */
  certificateEnd: string | null;
  /** The CA the serve runs with: public, and what its workers trust. */
  ca: string;
}

const digests = z.strictObject({
  club: hash,
  signin: hash,
  key: hash,
  cert: z.base64(),
  ca: z.base64(),
});
const pem = (b: string) => new TextDecoder().decode(Uint8Array.fromBase64(b));
/** One source's digest, as the member's file has it. */
async function vaultDigest(secret: Sources["secret"], name: SecretFile) {
  const value = (await secret(name)).slice();
  if (name !== "signin") {
    return await digest(value).finally(() => value.fill(0));
  }
  const line = bytes(
    "SWAMP_SIGNIN_TOKEN=" + new TextDecoder().decode(value) + "\n",
  );
  value.fill(0);
  return await digest(line).finally(() => line.fill(0));
}

/** What the vault has another value for than the member. Reads only. */
export function compareMember(
  input: unknown,
  r: Runtime,
): Promise<MemberCredentials> {
  return reach(input, r, async (c) => {
    const g = await look(c);
    if (!g.scope || !g.service) throw new ExchangeError("not-installed");
    const said = digests.parse(JSON.parse(
      await stream(
        c,
        r,
        ["digests"],
        "null",
        (child) => collect(child.stdout, 262144),
      ),
    ));
    const cert = pem(said.cert), ca = pem(said.ca);
    const there: Record<SecretFile, string> = {
      ...said,
      cert: await digest(bytes(cert)),
      ca: await digest(bytes(ca)),
    };
    const differ: SecretFile[] = [];
    for (const name of files) {
      if (await vaultDigest(r.sources.secret, name) !== there[name]) {
        differ.push(name);
      }
    }
    return { differ, certificateEnd: certificateEnd(cert), ca };
  }).catch(named);
}

const blocks = (text: string) =>
  (text.match(
    /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g,
  ) ?? []).map((b) => new X509Certificate(b));

/**
 * The vault's certificate, key and CA, held to each other before a serve is
 * stopped for them. Returns when the certificate ends.
 */
export async function checkCertificate(
  secret: Sources["secret"],
  listen: string | undefined,
  now = Date.now(),
): Promise<string> {
  const read = async (name: SecretFile) => {
    const value = (await secret(name)).slice();
    try {
      return new TextDecoder().decode(value);
    } finally {
      value.fill(0);
    }
  };
  const refuse = (code: string): never => {
    throw new ExchangeError(code);
  };
  let chain: X509Certificate[], roots: X509Certificate[];
  try {
    [chain, roots] = [blocks(await read("cert")), blocks(await read("ca"))];
  } catch {
    return refuse("certificate-unreadable");
  }
  const [cert] = chain;
  if (!cert || !roots.length) return refuse("certificate-unreadable");
  for (const x of [...chain, ...roots]) {
    if (Date.parse(x.validTo) <= now) refuse("certificate-expired");
    if (Date.parse(x.validFrom) > now) refuse("certificate-not-yet-valid");
  }
  let matches = false;
  try {
    matches = cert.checkPrivateKey(createPrivateKey(await read("key")));
  } catch { /* unreadable: no match */ }
  if (!matches) refuse("certificate-key");
  if (
    !cert.checkHost("localhost") || listen && !cert.checkIP(listen)
  ) refuse("certificate-names");
  // From the certificate over the ones sent with it to one of the CAs.
  let at = cert;
  for (let i = 0; i <= chain.length; i++) {
    if (roots.some((ca) => at.verify(ca.publicKey))) {
      return certificateEnd(await read("cert"))!;
    }
    const next = chain.find((x) => x !== at && at.verify(x.publicKey));
    if (!next) break;
    at = next;
  }
  return refuse("certificate-ca");
}

export interface Exchange {
  /** The rotation's own ID. */
  run: string;
  files: readonly SecretFile[];
  /** New tokens for the probe and the admin. */
  tokens: boolean;
}
const exchanged = z.strictObject({
  exchanged: z.boolean(),
  running: z.boolean(),
  seconds: z.int().min(0),
});
export type Exchanged = z.infer<typeof exchanged>;

/**
 * Deliver the vault's files and exchange them. `exchanged` is false when the
 * serve did not come up with them, and runs with its old ones again
 * (`running`). Any failure before that leaves the member as it is.
 */
export function exchangeFiles(
  input: unknown,
  r: Runtime,
  { run, files: names, tokens }: Exchange,
): Promise<Exchanged> {
  check(names.length || tokens);
  return reach(input, r, async (c) => {
    // Beside the old ones. The serve runs on.
    await deliverFiles(c, r.sources, names, ".next");
    return await ask(
      c,
      exchanged,
      "exchange",
      id.parse(run),
      ...names,
      ...tokens ? ["tokens"] : [],
    );
  }).catch(named);
}

/** The old files in place again, and the serve started with them. */
export function exchangeBack(input: unknown, r: Runtime, run: string) {
  return reach(
    input,
    r,
    (c) =>
      ask(
        c,
        z.strictObject({ running: z.boolean() }),
        "exchange-back",
        id.parse(run),
      ),
  ).catch(named);
}

/**
 * What the exchange kept goes, once the serve refuses the tokens it replaced:
 * `refused`, or `none` when there were none.
 */
export function exchangeDone(
  input: unknown,
  r: Runtime,
  run: string,
): Promise<"refused" | "none"> {
  return reach(input, r, async (c) => {
    const { tokens } = await ask(
      c,
      z.strictObject({
        tokens: z.enum(["none", "refused", "accepted", "unclear"]),
      }),
      "exchange-done",
      id.parse(run),
    );
    if (tokens === "accepted") throw new ExchangeError("old-token-accepted");
    if (tokens === "unclear") throw new ExchangeError("tokens-unclear");
    return tokens;
  }).catch(named);
}
