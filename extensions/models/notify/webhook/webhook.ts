/**
 * `@ehazlett/notify/webhook` — deliver the alert transitions routed to this
 * notifier as one HTTP POST: JSON (optionally HMAC-signed), or a Slack,
 * Discord, or ntfy message.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  deliveryResource,
  type Fetch,
  findWork,
  notifierArgs,
  type NotifierContext,
  notifierName,
  originOf,
  recordDelivery,
  request,
} from "../../_lib/notify.ts";
import { build, FORMATS, sign } from "./format.ts";

const RESERVED_HEADERS = new Set([
  "content-type",
  "content-length",
  "host",
  "x-signature-256",
  "x-signature-timestamp",
]);

const GlobalArgsSchema = z.object({
  url: z.string().url().refine(
    (u) => URL.canParse(u) && /^https?:$/.test(new URL(u).protocol),
    { message: "an http or https URL" },
  ).meta({ sensitive: true }).describe(
    "Where to POST; treated as a secret, since chat webhook URLs are credentials",
  ),
  format: z.enum(FORMATS).default("json").describe(
    "Body format: json, slack, discord, or ntfy",
  ),
  secret: z.string().min(16).optional().meta({ sensitive: true }).describe(
    "Signs each request with HMAC-SHA256 (x-signature-256) when set",
  ),
  headers: z.record(z.string(), z.string()).optional().refine(
    (h) =>
      !Object.keys(h ?? {}).some((k) => RESERVED_HEADERS.has(k.toLowerCase())),
    {
      message:
        "headers may not set content-type, host, or the signature headers",
    },
  ).meta({ sensitive: true }).describe(
    "Extra request headers, e.g. Authorization; treated as secrets",
  ),
  ...notifierArgs,
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Test seams; not part of the published arguments. */
type Seams = {
  _fetch?: Fetch;
  _sleep?: (ms: number) => Promise<void>;
  _now?: Date;
  _clock?: () => Date;
};

/** The `@ehazlett/notify/webhook` model. */
export const model = {
  type: "@ehazlett/notify/webhook",
  version: "2026.11.11.1",
  globalArguments: GlobalArgsSchema,
  resources: { delivery: deliveryResource },
  methods: {
    send: {
      description:
        "POST the source's latest transitions routed to this notifier, once each",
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
        context.logger.info(
          "Sending {count} transition(s) as {format} to {origin}",
          {
            count: work.todo.length,
            format: g.format,
            origin: originOf(g.url),
          },
        );
        const req = build(
          g.format,
          { notifier, source: g.source, evaluatedAt: work.evaluatedAt },
          work.todo,
        );
        const clock = args._clock ?? (() => new Date());
        const res = await request(
          g.url,
          // Signed per attempt, so a retry minutes later still carries a
          // fresh timestamp a receiver's replay window accepts.
          async () => ({
            method: "POST",
            headers: {
              ...g.headers,
              ...req.headers,
              ...(g.secret ? await sign(g.secret, req.body, clock()) : {}),
            },
            body: req.body,
          }),
          {
            timeoutMs: g.timeoutMs,
            retries: g.retries,
            fetch: args._fetch,
            sleep: args._sleep,
            signal: context.signal,
            secrets: [
              ...(g.secret ? [g.secret] : []),
              ...Object.values(g.headers ?? {}),
            ],
          },
        );
        const handle = await recordDelivery(
          context,
          work,
          work.todo.map((t) => ({
            key: t.key,
            kind: t.kind,
            ok: res.ok,
            attempts: res.attempts,
            ...(res.status !== undefined ? { status: res.status } : {}),
            ...(res.error ? { error: res.error } : {}),
          })),
          now,
        );
        if (!res.ok) {
          // Fail the step so the workflow shows it; the ledger lets a re-run
          // send exactly what is still owed.
          throw new Error(
            `webhook to ${
              originOf(g.url)
            } failed after ${res.attempts} attempt(s): ${res.error}`,
          );
        }
        context.logger.info(
          "Delivered {count} transition(s) to {origin} (HTTP {status})",
          {
            count: work.todo.length,
            origin: originOf(g.url),
            status: res.status,
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
