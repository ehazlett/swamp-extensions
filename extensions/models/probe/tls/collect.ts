/**
 * Collect one TLS endpoint into the probe sample contract: connect with SNI
 * through the local `openssl`, read the leaf certificate's expiry, names and
 * issuer, and classify whether the chain verifies and the name matches.
 *
 * Only `openssl s_client` and `openssl x509` are run, without a shell; nothing
 * is written anywhere. Deno exposes no API for a peer certificate's details,
 * which is why the probe uses `openssl` at all.
 *
 * @module
 */
import {
  commandLocale,
  type CommandResult,
  runCommand,
} from "../../_lib/command.ts";
import {
  type Metric,
  type Sample,
  SAMPLE_SCHEMA,
  type Status,
} from "../../_lib/sample.ts";

export type { CommandResult };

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

/** Runs one external command; replaced in tests. */
export type Runner = (
  cmd: string,
  args: string[],
  opts: { timeoutMs: number; stdin?: string },
) => Promise<CommandResult>;

/** The live runner: the shared bounded, shell-free command helper. */
export const liveRunner: Runner = (cmd, args, opts) =>
  runCommand(cmd, args, opts.timeoutMs, commandLocale(), {
    stdin: opts.stdin ?? "",
  });

/** The name a target's sample is stored under. */
export function targetName(t: Target): string {
  if (t.name) return t.name;
  const sni = t.servername ?? t.host;
  return t.port === 443 ? sni : `${sni}:${t.port}`;
}

/** `s_client`'s `-connect` value: an IPv6 address goes in brackets. */
export function connectArg(t: Target): string {
  const addr = t.connect ?? t.host;
  return addr.includes(":") ? `[${addr}]:${t.port}` : `${addr}:${t.port}`;
}

/** The first certificate in `s_client` output: the leaf the server presented. */
export function leafPem(out: string): string | undefined {
  const m = out.match(
    /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/,
  );
  return m ? m[0] + "\n" : undefined;
}

/** `s_client`'s chain verdict, e.g. `{ code: 10, text: "certificate has expired" }`. */
export function verifyResult(
  out: string,
): { code: number; text: string } | undefined {
  const m = out.match(/Verify return code: (\d+) \(([^)]*)\)/);
  return m ? { code: Number(m[1]), text: m[2] } : undefined;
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

/**
 * The `notAfter` time from `openssl x509 -enddate` output, which both OpenSSL
 * and LibreSSL print as `notAfter=Mar 21 18:17:22 2027 GMT`.
 */
export function notAfter(out: string): Date | undefined {
  const m = out.match(
    /notAfter=([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4}) GMT/,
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

/** DNS names from the certificate's Subject Alternative Name, from `x509 -text`. */
export function dnsNames(text: string): string[] {
  const m = text.match(/X509v3 Subject Alternative Name:[^\n]*\n\s*([^\n]+)/);
  if (!m) return [];
  return m[1].split(",").map((s) => s.trim()).filter((s) =>
    s.startsWith("DNS:")
  )
    .map((s) => s.slice(4).toLowerCase());
}

/** The issuer's common name, or the whole issuer line when it has none. */
export function issuerName(out: string): string | undefined {
  const line = out.match(/^issuer=\s*(.+)$/m)?.[1];
  if (!line) return undefined;
  return line.match(/CN\s*=\s*([^,/]+)/)?.[1].trim() ?? line.trim();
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
  /** Bound on each `openssl` invocation. */
  timeoutMs: number;
  /** The time days are counted from. */
  now: Date;
};

/** Probe one endpoint. Never throws: failures become statuses and errors. */
export async function collectTarget(
  t: Target,
  run: Runner,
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

  let hello: CommandResult;
  try {
    hello = await run("openssl", [
      "s_client",
      "-connect",
      connectArg(t),
      "-servername",
      sni,
    ], { timeoutMs: opts.timeoutMs, stdin: "" });
  } catch (e) {
    return failed(`openssl s_client: ${(e as Error).message}`);
  }
  const pem = leafPem(hello.stdout);
  if (!pem) {
    const why = (hello.stderr.trim().split("\n").pop() ?? "").slice(0, 300) ||
      `openssl s_client exited ${hello.code}`;
    return failed(
      `no certificate from ${connectArg(t)}: ${why}`,
    );
  }

  let info: CommandResult;
  try {
    info = await run("openssl", [
      "x509",
      "-noout",
      "-enddate",
      "-issuer",
      "-text",
    ], { timeoutMs: opts.timeoutMs, stdin: pem });
  } catch (e) {
    return failed(`openssl x509: ${(e as Error).message}`);
  }
  const end = info.code === 0 ? notAfter(info.stdout) : undefined;
  if (!end) {
    return failed(
      `could not read the certificate's expiry (openssl x509 exited ${info.code})`,
    );
  }

  const names = dnsNames(info.stdout);
  const verify = verifyResult(hello.stdout);
  const matches = nameMatches(sni, names);
  const daysLeft = Math.round(
    ((end.getTime() - opts.now.getTime()) / 86_400_000) * 100,
  ) / 100;
  const issuer = issuerName(info.stdout);

  const metrics: Metric[] = [{
    name: "tls.cert.days_left",
    value: daysLeft,
    unit: "d",
    labels,
  }];
  let verifyStatus: Status;
  if (!verify) {
    verifyStatus = {
      name: "tls.cert.verify",
      state: "unknown",
      detail: "openssl reported no verification result",
      labels,
    };
  } else if (verify.code !== 0) {
    verifyStatus = {
      name: "tls.cert.verify",
      state: "crit",
      detail: `chain does not verify: ${verify.text}`,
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
