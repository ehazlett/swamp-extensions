/**
 * `@ehazlett/notify/pushover` — deliver the alert transitions routed to this
 * notifier as Pushover messages: one per transition up to a cap, then a
 * summary. Severity sets the priority; `crit` defaults to emergency priority,
 * which repeats until acknowledged, and is cancelled when the alert resolves.
 *
 * @module
 */
import { z } from "npm:zod@4";
import type { Transition } from "../../_lib/alert.ts";
import {
  deliveryResource,
  type DeliveryResult,
  describeTransition,
  type Fetch,
  findWork,
  notifierArgs,
  type NotifierContext,
  notifierName,
  recordDelivery,
  request,
  type RequestResult,
  truncate,
} from "../../_lib/notify.ts";

/** Pushover's API root. */
export const API = "https://api.pushover.net/1";

const Priority = z.number().int().min(-2).max(2);

const GlobalArgsSchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9]{30}$/, {
    message: "a 30-character Pushover application token",
  }).meta({ sensitive: true }).describe("Pushover application API token"),
  user: z.string().regex(/^[A-Za-z0-9]{30}$/, {
    message: "a 30-character Pushover user or group key",
  }).meta({ sensitive: true }).describe("Pushover user or group key"),
  device: z.string().regex(/^[A-Za-z0-9_-]{1,25}(,[A-Za-z0-9_-]{1,25})*$/)
    .optional().describe("Send only to these devices (comma-separated)"),
  priorities: z.strictObject({
    warn: Priority.default(0),
    crit: Priority.default(2),
    // An emergency for a resolve would page about a cleared alert, and no
    // later transition would ever cancel it.
    resolved: Priority.max(1, {
      message:
        "at most 1: an emergency for a resolved alert could never be cancelled",
    }).default(-1),
  }).default({ warn: 0, crit: 2, resolved: -1 }).describe(
    "Pushover priority for warn and crit (-2..2; 2 is emergency) and resolved (-2..1) transitions",
  ),
  retry: z.number().int().min(30).max(10_800).default(300).describe(
    "Emergency messages repeat every this many seconds until acknowledged",
  ),
  expire: z.number().int().min(30).max(10_800).default(3600).describe(
    "Emergency messages stop repeating after this many seconds",
  ),
  sound: z.string().regex(/^[a-z0-9_-]{1,40}$/).optional().describe(
    "Pushover sound name",
  ),
  maxMessages: z.number().int().min(1).max(20).default(5).describe(
    "Messages per run; further transitions are summarized in one more",
  ),
  ...notifierArgs,
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Schema identifier of the emergency receipts record. */
export const RECEIPTS_SCHEMA = "ehazlett.notify.pushover.receipts/v1" as const;
/** Data instance of the receipts record. */
export const RECEIPTS_INSTANCE = "active";

const ReceiptsSchema = z.object({
  schema: z.literal(RECEIPTS_SCHEMA),
  receipts: z.array(z.object({
    key: z.string().describe("Alert key the emergency message was for"),
    receipt: z.string(),
    expiresAt: z.string(),
  })),
});

type Receipt = z.infer<typeof ReceiptsSchema>["receipts"][number];

/** Test seams; not part of the published arguments. */
type Seams = {
  _fetch?: Fetch;
  _sleep?: (ms: number) => Promise<void>;
  _now?: Date;
};

type Message = {
  title: string;
  message: string;
  priority: number;
  timestamp?: number;
};

/** The Pushover priority for a transition. */
export function priorityFor(t: Transition, g: GlobalArgs): number {
  return t.kind === "resolved"
    ? g.priorities.resolved
    : g.priorities[t.severity];
}

/** The message for one transition. */
export function messageFor(t: Transition, g: GlobalArgs): Message {
  const head = t.kind === "resolved" ? "RESOLVED" : t.severity.toUpperCase();
  const body = [describeTransition(t), t.description].filter(Boolean).join(
    "\n",
  );
  const ts = Math.floor(Date.parse(t.at) / 1000);
  return {
    title: truncate(`${head} ${t.rule} on ${t.target}`, 250),
    message: truncate(body, 1024),
    priority: priorityFor(t, g),
    ...(Number.isFinite(ts) ? { timestamp: ts } : {}),
  };
}

/** One message summarizing transitions past the cap. Never emergency. */
export function summaryFor(rest: Transition[], g: GlobalArgs): Message {
  const lines = rest.slice(0, 15).map(describeTransition);
  if (rest.length > lines.length) {
    lines.push(`…and ${rest.length - lines.length} more`);
  }
  // A summary has no single alert to cancel when it resolves, so it is
  // capped below emergency.
  const priority = Math.min(1, Math.max(...rest.map((t) => priorityFor(t, g))));
  return {
    title: `${rest.length} more alert change${rest.length === 1 ? "" : "s"}`,
    message: truncate(lines.join("\n"), 1024),
    priority,
  };
}

// 429 is Pushover's monthly-quota refusal: retrying soon cannot help.
const retryable = (s: number): boolean => s === 408 || s >= 500;

function errorOf(r: RequestResult): string {
  if (r.ok) return "";
  try {
    const parsed = JSON.parse(r.body ?? "") as { errors?: unknown };
    if (Array.isArray(parsed.errors) && parsed.errors.length) {
      return `HTTP ${r.status}: ${parsed.errors.join("; ")}`;
    }
  } catch { /* not JSON */ }
  return r.error ?? "failed";
}

/** The `@ehazlett/notify/pushover` model. */
export const model = {
  type: "@ehazlett/notify/pushover",
  version: "2026.11.11.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    delivery: deliveryResource,
    receipts: {
      description:
        "Receipts of emergency messages still repeating, so they can be cancelled when their alert clears",
      schema: ReceiptsSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    send: {
      description:
        "Send the source's latest transitions routed to this notifier, once each",
      arguments: z.object({}),
      execute: async (
        args: Seams,
        context: NotifierContext & { globalArgs: GlobalArgs },
      ): Promise<{ dataHandles: { name: string }[] }> => {
        const g = context.globalArgs;
        const now = args._now ?? new Date();
        const notifier = notifierName(g.notifier, context);
        const work = await findWork(context, notifier, g.source);
        if (work.todo.length === 0) {
          context.logger.info(
            "Nothing to send for {notifier} from {source} ({already} already delivered)",
            { notifier, source: g.source, already: work.alreadyDelivered },
          );
          return { dataHandles: [] };
        }
        const opts = {
          timeoutMs: g.timeoutMs,
          retries: g.retries,
          fetch: args._fetch,
          sleep: args._sleep,
          signal: context.signal,
          retryable,
          // Pushover asks clients to wait at least 5 seconds before retrying.
          minBackoffMs: 5_000,
          secrets: [g.token, g.user],
        };
        const post = (path: string, fields: Record<string, string>) =>
          request(`${API}${path}`, {
            method: "POST",
            body: new URLSearchParams({ token: g.token, ...fields }),
          }, opts);

        // Receipts from earlier runs, minus those Pushover has already let
        // go. An alert can hold more than one if a cancel failed.
        const raw = await context.readResource?.(RECEIPTS_INSTANCE) ?? null;
        const stored = ReceiptsSchema.safeParse(raw);
        if (raw !== null && !stored.success) {
          context.logger.warning(
            "Emergency receipts are unreadable; earlier emergencies cannot be cancelled and will stop at their expiry",
          );
        }
        let receipts: Receipt[] = (stored.success ? stored.data.receipts : [])
          .filter((r) => Date.parse(r.expiresAt) > now.getTime());
        const handles: { name: string }[] = [];
        // What is stored now; pruning expired receipts counts as a change.
        let saved = JSON.stringify(stored.success ? stored.data.receipts : []);
        // Persist receipts whenever they change, so a run that dies midway
        // still knows every emergency it already sent.
        const saveReceipts = async () => {
          const current = JSON.stringify(receipts);
          if (current === saved) return;
          saved = current;
          handles.push(
            await context.writeResource("receipts", RECEIPTS_INSTANCE, {
              schema: RECEIPTS_SCHEMA,
              receipts: [...receipts], // a snapshot: the list keeps changing
            }),
          );
        };

        // Stop the repeating emergencies held for an alert, except `keep`.
        // A receipt is dropped only once Pushover has cancelled it or says it
        // is gone; otherwise it is kept for the next run to try again.
        const cancelFor = async (t: Transition, keep?: string) => {
          for (const r of receipts.filter((x) => x.key === t.key)) {
            if (r.receipt === keep) continue;
            const res = await post(`/receipts/${r.receipt}/cancel.json`, {});
            const gone = res.ok ||
              (res.status !== undefined && res.status >= 400 &&
                res.status < 500 && /receipt/i.test(res.body ?? ""));
            if (gone) {
              receipts = receipts.filter((x) => x !== r);
            } else {
              context.logger.warning(
                "Could not cancel the emergency for {rule} on {target}: {error}",
                { rule: t.rule, target: t.target, error: errorOf(res) },
              );
            }
          }
        };

        const send = async (m: Message): Promise<RequestResult> =>
          await post("/messages.json", {
            user: g.user,
            title: m.title,
            message: m.message,
            priority: String(m.priority),
            ...(m.timestamp !== undefined
              ? { timestamp: String(m.timestamp) }
              : {}),
            ...(m.priority === 2
              ? { retry: String(g.retry), expire: String(g.expire) }
              : {}),
            ...(g.device ? { device: g.device } : {}),
            ...(g.sound ? { sound: g.sound } : {}),
          });

        const result = (
          t: Transition,
          r: RequestResult,
        ): DeliveryResult => ({
          key: t.key,
          kind: t.kind,
          ok: r.ok,
          attempts: r.attempts,
          ...(r.status !== undefined ? { status: r.status } : {}),
          ...(r.ok ? {} : { error: errorOf(r) }),
        });

        // Most urgent first, so the cap can never push a page into the
        // summary behind a run of resolves.
        const ordered = [...work.todo].sort((a, b) =>
          priorityFor(b, g) - priorityFor(a, g)
        );
        const each = ordered.slice(0, g.maxMessages);
        const rest = ordered.slice(g.maxMessages);
        context.logger.info(
          "Sending {count} message(s) for {transitions} transition(s) to Pushover",
          {
            count: each.length + (rest.length ? 1 : 0),
            transitions: work.todo.length,
          },
        );
        const results: DeliveryResult[] = [];
        let ledger: { name: string } | undefined;
        for (const t of each) {
          const m = messageFor(t, g);
          // Send first: cancelling the old emergency before a failed re-send
          // would leave a still-critical alert paging nobody.
          const r = await send(m);
          const receipt = r.ok && m.priority === 2
            ? parseReceipt(r.body)
            : undefined;
          if (r.ok && m.priority === 2 && !receipt) {
            context.logger.warning(
              "Pushover accepted the emergency for {rule} on {target} without a receipt; it cannot be cancelled and repeats until acknowledged or expired",
              { rule: t.rule, target: t.target },
            );
          }
          if (receipt) {
            receipts.push({
              key: t.key,
              receipt,
              expiresAt: new Date(now.getTime() + g.expire * 1000)
                .toISOString(),
            });
            await saveReceipts();
          }
          // The old emergency is superseded once the new message is out, and
          // is unwanted anyway once the alert is no longer critical.
          if (r.ok || m.priority < 2) await cancelFor(t, receipt);
          results.push(result(t, r));
          // Record each delivery as it happens, so a run killed midway does
          // not send what it already delivered again (receipts first).
          await saveReceipts();
          ledger = await recordDelivery(context, work, results, now);
        }
        if (rest.length) {
          const r = await send(summaryFor(rest, g));
          // A summary replaces no emergency: only alerts that are no longer
          // critical have theirs stopped.
          for (const t of rest) {
            if (priorityFor(t, g) < 2) await cancelFor(t);
            results.push(result(t, r));
          }
        }

        // Receipts before the ledger: if the run dies between the two
        // writes, the worst case is a re-sent message, not an emergency that
        // can no longer be cancelled.
        await saveReceipts();
        if (rest.length || !ledger) {
          ledger = await recordDelivery(context, work, results, now);
        }
        handles.push(ledger);
        const failed = results.filter((r) => !r.ok);
        if (failed.length) {
          throw new Error(
            `${failed.length} of ${results.length} transition(s) not delivered to Pushover: ${
              failed[0].error
            }`,
          );
        }
        context.logger.info("Delivered {count} transition(s) to Pushover", {
          count: results.length,
        });
        return { dataHandles: handles };
      },
    },
  },
};

function parseReceipt(body: string | undefined): string | undefined {
  try {
    const r = (JSON.parse(body ?? "") as { receipt?: unknown }).receipt;
    return typeof r === "string" && /^[A-Za-z0-9]{1,64}$/.test(r)
      ? r
      : undefined;
  } catch {
    return undefined;
  }
}
