/**
 * The live TLS connector: one handshake with `node:tls`, returning the leaf
 * certificate the server presented and the TLS stack's verdict on it.
 *
 * `node:tls` is used rather than `Deno.connectTls` because the latter exposes
 * nothing about the peer certificate.
 *
 * @module
 */
import { isIP } from "node:net";
import tls from "node:tls";

/** What to connect to. */
export type ConnectRequest = {
  /** Name or address to open the connection to; IPv6 without brackets. */
  address: string;
  /** TCP port. */
  port: number;
  /** Server name to ask for (SNI) and to check the certificate against. */
  servername: string;
  /** Bound on the whole attempt: name lookup, TCP connect and handshake. */
  timeoutMs: number;
};

/** What the server presented, and whether it verified. */
export type PeerCertificate = {
  /** Whether the chain and the name both verified. */
  authorized: boolean;
  /** Why not, as an OpenSSL-style code, e.g. `DEPTH_ZERO_SELF_SIGNED_CERT`. */
  authorizationError?: string;
  /** `notBefore`, e.g. `Dec 21 18:17:23 2026 GMT`. */
  validFrom?: string;
  /** `notAfter`, in the same format. */
  validTo?: string;
  /** Subject Alternative Name, e.g. `DNS:example.com, DNS:*.example.com`. */
  subjectAltName?: string;
  /** Issuer attributes by short name (`CN`, `O`, `C`, …). */
  issuer?: Record<string, string | string[] | undefined>;
};

/** Performs one handshake; rejects when no certificate arrives. Replaced in tests. */
export type Connector = (req: ConnectRequest) => Promise<PeerCertificate>;

/** `authorizationError` is a code string in practice, but typed as an Error. */
function errorCode(e: unknown): string | undefined {
  if (!e) return undefined;
  if (typeof e === "string") return e;
  const { code, message } = e as { code?: string; message?: string };
  return code ?? message ?? String(e);
}

/**
 * The live connector. An unverifiable certificate is still returned, so that
 * its expiry can be reported; nothing is ever sent over the connection.
 */
export const liveConnector: Connector = (req) =>
  new Promise((resolve, reject) => {
    // An IP address is not a legal SNI value, and tls.connect throws on one.
    const servername = isIP(req.servername) ? undefined : req.servername;
    const socket = tls.connect({
      host: req.address,
      port: req.port,
      servername,
      rejectUnauthorized: false,
    });
    const timer = setTimeout(
      () => fail(new Error(`timed out after ${req.timeoutMs}ms`)),
      req.timeoutMs,
    );
    const fail = (e: Error) => {
      clearTimeout(timer);
      reject(e);
      socket.destroy();
    };
    // Stays attached after settling: a destroyed socket can still emit an
    // error, which would be uncaught without a listener.
    socket.on("error", fail);
    socket.on(
      "close",
      () => fail(new Error("connection closed before the TLS handshake")),
    );
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      if (!cert || Object.keys(cert).length === 0) {
        return fail(new Error("the server presented no certificate"));
      }
      clearTimeout(timer);
      resolve({
        authorized: socket.authorized,
        authorizationError: errorCode(socket.authorizationError),
        validFrom: cert.valid_from,
        validTo: cert.valid_to,
        subjectAltName: cert.subjectaltname,
        issuer: { ...cert.issuer },
      });
      socket.destroy();
    });
  });
