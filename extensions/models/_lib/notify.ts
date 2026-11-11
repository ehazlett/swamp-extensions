/**
 * Shared machinery for `@ehazlett/notify/*` extensions: find the transitions
 * routed to a notifier, remember what was delivered so a re-run sends only
 * what is still owed, and make HTTP requests with a timeout and bounded,
 * backed-off retries that never leak a secret URL into errors or logs.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  type Transition,
  TRANSITIONS_INSTANCE,
  TRANSITIONS_SPEC,
  TransitionsSchema,
} from "./alert.ts";

// --- configuration shared by every notifier -----------------------------------

/** Global arguments every notifier takes, merged into its own schema. */
export const notifierArgs = {
  notifier: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).optional()
    .describe(
      "Notifier name the alert routes use; defaults to this model's name",
    ),
  source: z.string().min(1).default("alerts").describe(
    "The @ehazlett/alert/rules model whose transitions to deliver",
  ),
  timeoutMs: z.number().int().min(1000).max(60_000).default(10_000).describe(
    "Upper bound on each HTTP request",
  ),
  retries: z.number().int().min(0).max(5).default(2).describe(
    "Retries after a failed request (network error, timeout, 5xx)",
  ),
};

// --- the delivery ledger ------------------------------------------------------

/** Schema identifier of a notifier's delivery ledger. */
export const DELIVERY_SCHEMA = "ehazlett.notify.delivery/v1" as const;
/** Data instance of the ledger. */
export const DELIVERY_INSTANCE = "last";

/** Outcome of delivering one transition. */
export const DeliveryResultSchema = z.object({
  key: z.string(),
  kind: z.string(),
  ok: z.boolean(),
  attempts: z.number().int().min(0),
  status: z.number().int().optional().describe("Final HTTP status, if any"),
  error: z.string().optional().describe("Why delivery failed; never secrets"),
});

/** A delivery outcome. */
export type DeliveryResult = z.infer<typeof DeliveryResultSchema>;

/** What a notifier delivered for one evaluation of its source. */
export const DeliverySchema = z.object({
  schema: z.literal(DELIVERY_SCHEMA),
  notifier: z.string(),
  source: z.string(),
  evaluatedAt: z.string().describe("The source evaluation these results cover"),
  attemptedAt: z.string(),
  results: z.array(DeliveryResultSchema),
});

/** A delivery ledger. */
export type Delivery = z.infer<typeof DeliverySchema>;

/** Resource spec for the ledger, for a notifier model's `resources`. */
export const deliveryResource = {
  description:
    "What this notifier delivered for its source's latest evaluation (ehazlett.notify.delivery/v1)",
  schema: DeliverySchema,
  lifetime: "infinite",
  garbageCollection: 200,
} as const;

/** The context a notifier needs; a subset of swamp's method context. */
export type NotifierContext = {
  definition?: { name: string };
  signal?: AbortSignal;
  logger: {
    info(msg: string, props?: Record<string, unknown>): void;
    warning(msg: string, props?: Record<string, unknown>): void;
  };
  readModelData?: (
    model: string,
    spec?: string,
  ) => Promise<{ name?: string; attributes?: unknown }[]>;
  readResource?: (name: string) => Promise<Record<string, unknown> | null>;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
};

/** Transitions owed to a notifier, and the ledger they extend. */
export type Work = {
  notifier: string;
  source: string;
  evaluatedAt: string;
  /** Routed here and not yet delivered for this evaluation. */
  todo: Transition[];
  /** Routed here and already delivered by an earlier run. */
  alreadyDelivered: number;
  /** Results from an earlier run for the same evaluation, kept on write. */
  earlier: DeliveryResult[];
};

/** The notifier's name: its `notifier` argument, else the model's name. */
export function notifierName(
  configured: string | undefined,
  ctx: NotifierContext,
): string {
  const name = configured ?? ctx.definition?.name;
  if (!name) throw new Error("set the notifier argument");
  return name;
}

/**
 * Read the source's latest transitions and return those routed to
 * `notifier` that no earlier run has delivered. Throws when the source has
 * never evaluated or wrote something that is not v1 transitions.
 */
export async function findWork(
  ctx: NotifierContext,
  notifier: string,
  source: string,
): Promise<Work> {
  if (!ctx.readModelData) {
    throw new Error("this swamp does not provide readModelData");
  }
  const records = await ctx.readModelData(source, TRANSITIONS_SPEC);
  const record = records.find((r) => r.name === TRANSITIONS_INSTANCE);
  if (!record) {
    throw new Error(
      `model ${source} has no ${TRANSITIONS_INSTANCE} transitions; is it an @ehazlett/alert/rules model, and has evaluate run?`,
    );
  }
  const parsed = TransitionsSchema.safeParse(record.attributes);
  if (!parsed.success) {
    throw new Error(
      `model ${source} wrote transitions this notifier cannot read (expected ehazlett.alert.transitions/v1)`,
    );
  }
  const { evaluatedAt, transitions } = parsed.data;
  const mine = transitions.filter((t) => t.notify.includes(notifier));

  const raw = await ctx.readResource?.(DELIVERY_INSTANCE) ?? null;
  const ledger = raw === null ? null : DeliverySchema.safeParse(raw);
  if (ledger && !ledger.success) {
    ctx.logger.warning(
      "Delivery ledger is unreadable; treating everything as undelivered",
    );
  }
  const same = ledger?.success && ledger.data.evaluatedAt === evaluatedAt &&
      ledger.data.source === source
    ? ledger.data
    : null;
  const delivered = new Set(
    (same?.results ?? []).filter((r) => r.ok).map((r) => r.key),
  );
  const todo = mine.filter((t) => !delivered.has(t.key));
  return {
    notifier,
    source,
    evaluatedAt,
    todo,
    alreadyDelivered: mine.length - todo.length,
    earlier: (same?.results ?? []).filter((r) => r.ok),
  };
}

/** Write the ledger: earlier successes plus this run's results. */
export async function recordDelivery(
  ctx: NotifierContext,
  work: Work,
  results: DeliveryResult[],
  now: Date,
): Promise<{ name: string }> {
  const fresh = new Set(results.map((r) => r.key));
  const ledger = DeliverySchema.parse({
    schema: DELIVERY_SCHEMA,
    notifier: work.notifier,
    source: work.source,
    evaluatedAt: work.evaluatedAt,
    attemptedAt: now.toISOString(),
    results: [...work.earlier.filter((r) => !fresh.has(r.key)), ...results],
  });
  return await ctx.writeResource("delivery", DELIVERY_INSTANCE, ledger);
}

// --- HTTP ---------------------------------------------------------------------

/** The subset of `fetch` notifiers use; injectable for tests. */
export type Fetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

/** Outcome of {@link request}. */
export type RequestResult = {
  ok: boolean;
  attempts: number;
  status?: number;
  /** Response body, truncated, for callers that parse it. */
  body?: string;
  error?: string;
};

/** Options for {@link request}. */
export type RequestOptions = {
  timeoutMs: number;
  retries: number;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** Which failed statuses are worth retrying. Default: 408, 425, 429, 5xx. */
  retryable?: (status: number) => boolean;
  /** Text to keep out of errors and bodies; the URL's forms are added. */
  secrets?: string[];
  /** Smallest wait between attempts. Default 1s. */
  minBackoffMs?: number;
};

const MAX_BACKOFF_MS = 30_000;
const BODY_LIMIT = 2_000;

const defaultRetryable = (s: number): boolean =>
  s === 408 || s === 425 || s === 429 || s >= 500;

/** Replace every secret in `text` with `[redacted]`. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  const longestFirst = secrets.filter((x) => x.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const s of longestFirst) {
    out = out.split(s).join("[redacted]");
  }
  return out;
}

/** Seconds from a Retry-After header (delta-seconds or HTTP date), if any. */
export function retryAfterMs(
  header: string | null,
  now: number,
): number | undefined {
  if (!header) return undefined;
  const n = Number(header);
  if (Number.isFinite(n) && n >= 0) return n * 1000;
  const t = Date.parse(header);
  return Number.isNaN(t) ? undefined : Math.max(0, t - now);
}

/**
 * Make one HTTP request, retrying network errors, timeouts, and retryable
 * statuses with exponential backoff (1s, 2s, 4s… capped at 30s, or the
 * server's Retry-After). Never throws for a failed request; an aborted
 * `signal` ends retries early, including mid-backoff.
 *
 * Delivery is at-least-once: a request that times out after the server
 * accepted it is sent again on retry. Neither webhooks nor Pushover offer an
 * idempotency key to prevent that.
 */
export async function request(
  url: string,
  init: RequestInit | (() => Promise<RequestInit>),
  opts: RequestOptions,
): Promise<RequestResult> {
  const doFetch: Fetch = opts.fetch ?? ((u, i) => fetch(u, i));
  const sleep = opts.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const retryable = opts.retryable ?? defaultRetryable;
  const secrets = [...urlSecrets(url), ...(opts.secrets ?? [])];
  const minBackoff = opts.minBackoffMs ?? 1000;
  let last: RequestResult = { ok: false, attempts: 0 };
  for (let attempt = 1; attempt <= opts.retries + 1; attempt++) {
    if (opts.signal?.aborted) {
      return { ...last, attempts: attempt - 1, error: "cancelled" };
    }
    const timeout = AbortSignal.timeout(opts.timeoutMs);
    const signal = opts.signal
      ? AbortSignal.any([opts.signal, timeout])
      : timeout;
    let wait: number | undefined;
    try {
      // Built per attempt, so time-sensitive headers (a signature) are fresh.
      const base = typeof init === "function" ? await init() : init;
      const res = await doFetch(url, { ...base, signal });
      // Redact before truncating: a cut must not leave half a secret behind.
      const body = redact(await res.text(), secrets).slice(0, BODY_LIMIT);
      if (res.ok) {
        return { ok: true, attempts: attempt, status: res.status, body };
      }
      last = {
        ok: false,
        attempts: attempt,
        status: res.status,
        body,
        error: `HTTP ${res.status}${body ? `: ${body.slice(0, 300)}` : ""}`,
      };
      if (!retryable(res.status)) return last;
      wait = retryAfterMs(res.headers.get("retry-after"), Date.now());
    } catch (err) {
      last = {
        ok: false,
        attempts: attempt,
        error: timeout.aborted
          ? `timed out after ${opts.timeoutMs}ms`
          : redact(describeError(err), secrets).slice(0, 500),
      };
    }
    if (attempt <= opts.retries) {
      const ms = Math.min(
        MAX_BACKOFF_MS,
        Math.max(minBackoff, wait ?? minBackoff * 2 ** (attempt - 1)),
      );
      await abortable(sleep(ms), opts.signal);
    }
  }
  return last;
}

/** Resolve when `p` does, or as soon as `signal` aborts. */
function abortable(p: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return p;
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done);
    p.then(done, done);
  });
}

/** An error's message with its causes, e.g. "fetch failed: connection refused". */
function describeError(err: unknown): string {
  const parts: string[] = [];
  let e: unknown = err;
  for (let depth = 0; e !== undefined && e !== null && depth < 4; depth++) {
    parts.push(e instanceof Error ? e.message : String(e));
    e = e instanceof Error ? e.cause : undefined;
  }
  return parts.filter(Boolean).join(": ");
}

/**
 * The forms in which a secret URL can appear in an error: as given, as the
 * runtime normalises it, and its path, query, and long path segments (a chat
 * webhook's token is usually one segment).
 */
export function urlSecrets(url: string): string[] {
  const out = [url];
  if (!URL.canParse(url)) return out;
  const u = new URL(url);
  out.push(u.href);
  if (u.pathname.length > 1) out.push(u.pathname);
  if (u.search) out.push(u.search.slice(1));
  for (const seg of u.pathname.split("/")) {
    if (seg.length >= 8) {
      out.push(seg);
      try {
        out.push(decodeURIComponent(seg));
      } catch { /* not percent-encoded */ }
    }
  }
  // Longest first, so a whole URL is replaced before its parts.
  return [...new Set(out)].sort((a, b) => b.length - a.length);
}

/** The origin of a URL, safe to log even when the full URL is a secret. */
export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "(invalid url)";
  }
}

// --- text ---------------------------------------------------------------------

/** One-line description of a transition, for chat and push messages. */
export function describeTransition(t: Transition): string {
  const sev = t.severity.toUpperCase();
  switch (t.kind) {
    case "firing":
      return `${
        t.severity === "crit" ? "🔴" : "🟠"
      } FIRING ${sev} ${t.rule}: ${t.summary}`;
    case "changed":
      return `${t.severity === "crit" ? "🔺" : "🔻"} NOW ${sev} (was ${
        (t.previousSeverity ?? "?").toUpperCase()
      }) ${t.rule}: ${t.summary}`;
    case "reminder":
      return `🔁 STILL FIRING ${sev} ${t.rule}: ${t.summary}`;
    case "resolved":
      return `✅ RESOLVED ${t.rule}: ${t.summary}`;
  }
}

/** Shorten `text` to `max` characters, marking the cut. */
export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
