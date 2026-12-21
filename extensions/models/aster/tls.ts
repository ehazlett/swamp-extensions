/**
 * A cluster member's TLS files, made by the cluster template: a CA of its
 * own (ECDSA P-256), and the member serve's certificate for `localhost`,
 * `127.0.0.1` and, once the provider has made the serve's machine, the
 * address workers reach it at. Keys are PKCS#8 PEM. The cluster README's
 * openssl steps make the same files by hand.
 */
import "npm:reflect-metadata@0.2.2";
import * as x509 from "npm:@peculiar/x509@2.2.0";

x509.cryptoProvider.set(crypto);

const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const DAY = 86_400_000;
/** As the README's openssl steps: 825 days. */
export const TLS_DAYS = 825;

function serial(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[0] &= 0x7f;
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function keyPem(k: CryptoKey): Promise<string> {
  return x509.PemConverter.encode(
    await crypto.subtle.exportKey("pkcs8", k),
    "PRIVATE KEY",
  ) + "\n";
}

async function importKey(pem: string): Promise<CryptoKey> {
  const der = x509.PemConverter.decode(pem)[0];
  if (!der) throw new Error("the CA key is not PEM");
  return await crypto.subtle.importKey("pkcs8", der, ALG, false, ["sign"]);
}

const keys = () =>
  crypto.subtle.generateKey(ALG, true, ["sign", "verify"]) as Promise<
    CryptoKeyPair
  >;

/** A CA that signs only server certificates (path length 0). */
export async function memberCa(cluster: string) {
  const pair = await keys();
  const now = Date.now();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial(),
    name: [{ CN: [cluster + "-member-ca"] }],
    notBefore: new Date(now - 5 * 60_000),
    notAfter: new Date(now + TLS_DAYS * DAY),
    keys: pair,
    signingAlgorithm: ALG,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(
        x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign,
        true,
      ),
      await x509.SubjectKeyIdentifierExtension.create(pair.publicKey),
    ],
  });
  return {
    certificate: cert.toString("pem") + "\n",
    key: await keyPem(pair.privateKey),
  };
}

/** The member serve's certificate: localhost, 127.0.0.1 and `addresses`. */
export async function memberCertificate(
  ca: { certificate: string; key: string },
  addresses: string[],
) {
  const caCert = new x509.X509Certificate(ca.certificate);
  const pair = await keys();
  const now = Date.now();
  const ips = [...new Set(["127.0.0.1", ...addresses])];
  const leaf = await x509.X509CertificateGenerator.create({
    serialNumber: serial(),
    subject: [{ CN: ["localhost"] }],
    issuer: caCert.subject,
    notBefore: new Date(now - 5 * 60_000),
    notAfter: new Date(
      Math.min(now + TLS_DAYS * DAY, caCert.notAfter.getTime()),
    ),
    signingAlgorithm: ALG,
    publicKey: pair.publicKey,
    signingKey: await importKey(ca.key),
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([
        x509.ExtendedKeyUsage.serverAuth,
        x509.ExtendedKeyUsage.clientAuth,
      ]),
      new x509.SubjectAlternativeNameExtension([
        { type: "dns" as const, value: "localhost" },
        ...ips.map((value) => ({ type: "ip" as const, value })),
      ]),
      await x509.AuthorityKeyIdentifierExtension.create(caCert),
      await x509.SubjectKeyIdentifierExtension.create(pair.publicKey),
    ],
  });
  if (!(await leaf.verify({ publicKey: caCert.publicKey }))) {
    throw new Error("the CA key does not match the CA certificate");
  }
  return {
    certificate: leaf.toString("pem") + "\n",
    key: await keyPem(pair.privateKey),
  };
}

/** The IP addresses a certificate names. */
export function certificateAddresses(pem: string): string[] {
  const c = new x509.X509Certificate(pem);
  const san = c.getExtension(x509.SubjectAlternativeNameExtension);
  return san
    ? san.names.items.filter((n) => n.type === "ip").map((n) => n.value)
    : [];
}

/** Whether the certificate was signed by the CA. */
export async function signedBy(pem: string, caPem: string) {
  const c = new x509.X509Certificate(pem);
  const ca = new x509.X509Certificate(caPem);
  return await c.verify({ publicKey: ca.publicKey, signatureOnly: true });
}
