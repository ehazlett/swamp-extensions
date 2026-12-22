/**
 * Collect one TLS endpoint into the probe sample contract: connect with SNI,
 * read the leaf certificate's expiry, names and issuer, and classify whether
 * the chain verifies and the name matches.
 *
 * Everything happens in process over one connection per endpoint; no command
 * is run and nothing is written anywhere.
 *
 * @module
 */
import {
  type Metric,
  type Sample,
  SAMPLE_SCHEMA,
  type Status,
} from "../../_lib/sample.ts";
import type { Connector, PeerCertificate } from "./connect.ts";

/** The probe type written into every sample. */
export const PROBE = "@ehazlett/probe/tls";

/** One endpoint to check. */
export type Target = {
  /** DNS name of the endpoint; also the SNI and the name the certificate must carry. */
  host: string;
  /** TCP port. */
  port: number;
  /** SNI and expected certificate name, when they differ from `host`. */
  servername?: string;
  /** Address to connect to instead of resolving `host`, e.g. one backend behind a VIP. */
  connect?: string;
  /** The sample's target name; defaults to the server name, plus `:port` off 443. */
  name?: string;
};

/** The name a target's sample is stored under. */
export function targetName(t: Target): string {
  if (t.name) return t.name;
  const sni = t.servername ?? t.host;
  return t.port === 443 ? sni : `${sni}:${t.port}`;
}

/** The endpoint as shown in messages: an IPv6 address goes in brackets. */
export function endpoint(t: Target): string {
  const addr = t.connect ?? t.host;
  return addr.includes(":") ? `[${addr}]:${t.port}` : `${addr}:${t.port}`;
}

const MONTHS: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

/** A certificate time such as `Mar 21 18:17:22 2027 GMT`; undefined for anything else. */
export function certTime(value: string | undefined): Date | undefined {
  const m = value?.match(
    /^([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4}) GMT$/,
  );
  if (!m || !(m[1] in MONTHS)) return undefined;
  return new Date(
    Date.UTC(
      Number(m[6]),
      MONTHS[m[1]],
      Number(m[2]),
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
    ),
  );
}

/** DNS names from a Subject Alternative Name string, lowercased. */
export function dnsNames(subjectAltName: string | undefined): string[] {
  return (subjectAltName ?? "").split(",").map((s) => s.trim())
    .filter((s) => s.startsWith("DNS:"))
    .map((s) => s.slice(4).toLowerCase());
}

/** The issuer's common name, or all its attributes when it has none. */
export function issuerName(
  issuer: PeerCertificate["issuer"],
): string | undefined {
  const cn = [issuer?.CN].flat()[0];
  if (cn) return cn;
  const all = Object.entries(issuer ?? {}).flatMap(([k, v]) =>
    [v].flat().filter((x) => x !== undefined).map((x) => `${k} = ${x}`)
  );
  return all.join(", ") || undefined;
}

const NAME_MISMATCH = "ERR_TLS_CERT_ALTNAME_INVALID";

/** Readable text for the verification codes an endpoint commonly produces. */
const VERIFY_TEXT: Record<string, string> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: "self-signed certificate",
  SELF_SIGNED_CERT_IN_CHAIN: "self-signed certificate in certificate chain",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "unable to get local issuer certificate",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "unable to verify the first certificate",
};

/**
 * Why the chain does not verify, or undefined when it does. The validity dates
 * are checked here because the TLS stack reports an expired certificate only as
 * an unverifiable signature. A name mismatch is not a chain failure.
 */
export function chainError(
  cert: PeerCertificate,
  now: Date,
): string | undefined {
  const end = certTime(cert.validTo);
  const start = certTime(cert.validFrom);
  if (end && end <= now) return "certificate has expired";
  if (start && start > now) return "certificate is not yet valid";
  if (cert.authorized || cert.authorizationError === NAME_MISMATCH) {
    return undefined;
  }
  const code = cert.authorizationError;
  if (!code) return "no reason given";
  return VERIFY_TEXT[code] ?? code;
}

/** Whether a certificate name covers `host`: exact, or a wildcard for one label. */
export function nameMatches(host: string, names: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return names.some((n) => {
    if (n === h) return true;
    if (!n.startsWith("*.")) return false;
    const dot = h.indexOf(".");
    return dot > 0 && h.slice(dot + 1) === n.slice(2);
  });
}

/** How {@link collectTarget} runs. */
export type CollectOptions = {
  /** Bound on the lookup, connect and handshake together. */
  timeoutMs: number;
  /** The time days are counted from. */
  now: Date;
};

/** Probe one endpoint. Never throws: failures become statuses and errors. */
export async function collectTarget(
  t: Target,
  connect: Connector,
  opts: CollectOptions,
): Promise<Sample> {
  const sni = t.servername ?? t.host;
  const labels = { servername: sni, port: String(t.port) };
  const base = {
    schema: SAMPLE_SCHEMA,
    probe: PROBE,
    target: targetName(t),
  };
  const failed = (why: string): Sample => ({
    ...base,
    collectedAt: new Date().toISOString(),
    metrics: [],
    status: [
      { name: "tls.handshake", state: "crit", detail: why, labels },
      {
        name: "tls.cert.verify",
        state: "unknown",
        detail: "no certificate was received",
        labels,
      },
    ],
    errors: [why],
  });

  let cert: PeerCertificate;
  try {
    cert = await connect({
      address: t.connect ?? t.host,
      port: t.port,
      servername: sni,
      timeoutMs: opts.timeoutMs,
    });
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    return failed(`no certificate from ${endpoint(t)}: ${why}`);
  }
  const end = certTime(cert.validTo);
  if (!end) {
    return failed(
      `could not read the certificate's expiry (${
        cert.validTo ? `got "${cert.validTo.slice(0, 100)}"` : "none given"
      })`,
    );
  }

  const names = dnsNames(cert.subjectAltName);
  const chain = chainError(cert, opts.now);
  const matches = cert.authorizationError !== NAME_MISMATCH &&
    nameMatches(sni, names);
  const daysLeft = Math.round(
    ((end.getTime() - opts.now.getTime()) / 86_400_000) * 100,
  ) / 100;
  const issuer = issuerName(cert.issuer);

  const metrics: Metric[] = [{
    name: "tls.cert.days_left",
    value: daysLeft,
    unit: "d",
    labels,
  }];
  let verifyStatus: Status;
  if (chain) {
    verifyStatus = {
      name: "tls.cert.verify",
      state: "crit",
      detail: `chain does not verify: ${chain}`,
      labels,
    };
  } else if (!matches) {
    verifyStatus = {
      name: "tls.cert.verify",
      state: "crit",
      detail: `${sni} is not among the certificate's names (${
        names.join(", ") || "none"
      })`,
      labels,
    };
  } else {
    verifyStatus = {
      name: "tls.cert.verify",
      state: "ok",
      detail: `expires ${end.toISOString()}${
        issuer ? `, issuer ${issuer}` : ""
      }`,
      labels,
    };
  }
  return {
    ...base,
    collectedAt: new Date().toISOString(),
    metrics,
    status: [
      { name: "tls.handshake", state: "ok", labels },
      verifyStatus,
    ],
  };
}

/** Run `fn` over `items` with at most `limit` in flight, keeping input order. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return out;
}
