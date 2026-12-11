/**
 * A small X.509 toolkit for the gateway's internal certificates: a CA (ECDSA
 * P-256) and server certificates it signs. Keys are PKCS#8 PEM.
 *
 * @module
 */
import "npm:reflect-metadata@0.2.2";
import * as x509 from "npm:@peculiar/x509@2.2.0";

x509.cryptoProvider.set(crypto);

/**
 * The vault pki's behaviors keep private keys in (CAs, certificates). The
 * gateway family keeps its own secrets there too, so it is named for the
 * gateway.
 */
export const GATEWAY_VAULT = "nox-gateway";

const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const DAY = 86_400_000;

/** One certificate's facts, as recorded in swamp data. */
export interface CertInfo {
  subject: string;
  dnsNames: string[];
  serial: string;
  notBefore: string;
  notAfter: string;
  /** SHA-256 of the DER, hex. */
  fingerprint: string;
}

/** A DNS name a certificate may carry: lowercase labels, optionally `*.` first. */
export const DNS_NAME =
  /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

function serial(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[0] &= 0x7f; // positive
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function keyPem(k: CryptoKey): Promise<string> {
  return x509.PemConverter.encode(
    await crypto.subtle.exportKey("pkcs8", k),
    "PRIVATE KEY",
  );
}

async function importKey(pem: string): Promise<CryptoKey> {
  const der = x509.PemConverter.decode(pem)[0];
  if (!der) throw new Error("the CA key isn't PEM");
  return await crypto.subtle.importKey("pkcs8", der, ALG, false, ["sign"]);
}

async function fingerprint(c: x509.X509Certificate): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", c.rawData));
  return [...h].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Facts about a PEM certificate (the first in a chain). */
export async function certInfo(pem: string): Promise<CertInfo> {
  const c = new x509.X509Certificate(pem);
  const san = c.getExtension(x509.SubjectAlternativeNameExtension);
  return {
    subject: c.subject,
    dnsNames: san
      ? san.names.items.filter((n) => n.type === "dns").map((n) => n.value)
      : [],
    serial: c.serialNumber,
    notBefore: c.notBefore.toISOString(),
    notAfter: c.notAfter.toISOString(),
    fingerprint: await fingerprint(c),
  };
}

/** A new self-signed CA that may sign server certificates only (path length 0). */
export async function createCA(
  commonName: string,
  days: number,
): Promise<{ certificate: string; key: string }> {
  const keys = await crypto.subtle.generateKey(ALG, true, [
    "sign",
    "verify",
  ]) as CryptoKeyPair;
  const now = Date.now();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial(),
    name: [{ CN: [commonName] }],
    notBefore: new Date(now - 5 * 60_000),
    notAfter: new Date(now + days * DAY),
    keys,
    signingAlgorithm: ALG,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(
        x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign,
        true,
      ),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  });
  return {
    certificate: cert.toString("pem") + "\n",
    key: await keyPem(keys.privateKey) + "\n",
  };
}

/** A server certificate for names, signed by the CA; its chain is the leaf then the CA. */
export async function issue(
  ca: { certificate: string; key: string },
  names: string[],
  days: number,
): Promise<{ chain: string; key: string }> {
  if (names.length === 0) {
    throw new Error("a certificate needs at least one name");
  }
  for (const n of names) {
    if (!DNS_NAME.test(n)) throw new Error(`bad DNS name ${n}`);
  }
  const caCert = new x509.X509Certificate(ca.certificate);
  const signingKey = await importKey(ca.key);
  const keys = await crypto.subtle.generateKey(ALG, true, [
    "sign",
    "verify",
  ]) as CryptoKeyPair;
  const now = Date.now();
  const notAfter = new Date(
    Math.min(now + days * DAY, caCert.notAfter.getTime()),
  );
  const leaf = await x509.X509CertificateGenerator.create({
    serialNumber: serial(),
    subject: [{ CN: [names[0]] }],
    issuer: caCert.subject,
    notBefore: new Date(now - 5 * 60_000),
    notAfter,
    signingAlgorithm: ALG,
    publicKey: keys.publicKey,
    signingKey,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
      new x509.SubjectAlternativeNameExtension(
        names.map((value) => ({ type: "dns" as const, value })),
      ),
      await x509.AuthorityKeyIdentifierExtension.create(caCert),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  });
  if (!(await leaf.verify({ publicKey: caCert.publicKey }))) {
    throw new Error("the CA key doesn't match the CA certificate");
  }
  return {
    chain: leaf.toString("pem") + "\n" + caCert.toString("pem") + "\n",
    key: await keyPem(keys.privateKey) + "\n",
  };
}

/**
 * Whether a certificate should be replaced: different names, a different
 * issuer, or less than a third of its lifetime left.
 */
export function needsRenewal(
  cur: {
    dnsNames: string[];
    notBefore: string;
    notAfter: string;
    issuerFingerprint: string;
  } | null,
  names: string[],
  issuerFingerprint: string,
  now = Date.now(),
): string | null {
  if (!cur) return "new";
  const a = [...cur.dnsNames].sort().join(","), b = [...names].sort().join(",");
  if (a !== b) return `names changed (${a} → ${b})`;
  if (cur.issuerFingerprint !== issuerFingerprint) return "the CA changed";
  const start = Date.parse(cur.notBefore), end = Date.parse(cur.notAfter);
  if (now >= end - (end - start) / 3) return `due (expires ${cur.notAfter})`;
  return null;
}
