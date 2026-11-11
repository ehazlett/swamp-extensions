/**
 * Request bodies for each webhook format, and the HMAC signature.
 *
 * @module
 */
import type { Transition } from "../../_lib/alert.ts";
import { describeTransition, truncate } from "../../_lib/notify.ts";

/** Supported body formats. */
export const FORMATS = ["json", "slack", "discord", "ntfy"] as const;

/** A body format. */
export type Format = typeof FORMATS[number];

/** Schema identifier of the `json` format's body. */
export const WEBHOOK_SCHEMA = "ehazlett.notify.webhook/v1" as const;

/** A request ready to send. */
export type Built = { body: string; headers: Record<string, string> };

/** Context shared by every format. */
export type Envelope = {
  notifier: string;
  source: string;
  evaluatedAt: string;
};

/** Lines shown before a chat message says how many more there are. */
export const MAX_LINES = 20;
const DISCORD_LIMIT = 2_000;
/** ntfy turns a body over 4,096 bytes into an attachment; stay well under. */
export const NTFY_BODY_BYTES = 3_800;

/**
 * Slack's mrkdwn escaping. Probe data (labels, targets) reaches the message,
 * so `<!channel>` or `<https://evil|click>` must arrive as text.
 */
export const slackEscape = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Cut `text` to at most `max` UTF-8 bytes on a character boundary. */
export function truncateBytes(text: string, max: number): string {
  const enc = new TextEncoder();
  if (enc.encode(text).length <= max) return text;
  let out = "";
  let size = 0;
  for (const ch of text) {
    const n = enc.encode(ch).length;
    if (size + n + 3 > max) break; // room for "…"
    out += ch;
    size += n;
  }
  return `${out}…`;
}
const SLACK_LIMIT = 39_000;

function lines(
  transitions: Transition[],
  escape: (s: string) => string = (s) => s,
): string[] {
  const shown = transitions.slice(0, MAX_LINES).map((t) =>
    escape(describeTransition(t))
  );
  const more = transitions.length - shown.length;
  return more > 0 ? [...shown, `…and ${more} more`] : shown;
}

/** Highest urgency among the transitions, for ntfy's priority header. */
function ntfyPriority(transitions: Transition[]): string {
  const active = transitions.filter((t) => t.kind !== "resolved");
  if (active.some((t) => t.severity === "crit")) return "5";
  if (active.length) return "4";
  return "2";
}

function title(transitions: Transition[]): string {
  if (transitions.length === 1) {
    const t = transitions[0];
    return `${
      t.kind === "resolved" ? "Resolved" : t.severity.toUpperCase()
    }: ${t.rule} on ${t.target}`;
  }
  const firing = transitions.filter((t) => t.kind !== "resolved").length;
  const resolved = transitions.length - firing;
  return [
    firing ? `${firing} alert${firing === 1 ? "" : "s"} firing or changed` : "",
    resolved ? `${resolved} resolved` : "",
  ].filter(Boolean).join(", ");
}

/** Build the request for `format`. */
export function build(
  format: Format,
  env: Envelope,
  transitions: Transition[],
): Built {
  switch (format) {
    case "json":
      return {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          schema: WEBHOOK_SCHEMA,
          ...env,
          transitions,
        }),
      };
    case "slack":
      return {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: truncate(
            lines(transitions, slackEscape).join("\n"),
            SLACK_LIMIT,
          ),
        }),
      };
    case "discord":
      return {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: truncate(lines(transitions).join("\n"), DISCORD_LIMIT),
          allowed_mentions: { parse: [] },
        }),
      };
    case "ntfy":
      return {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          // ntfy reads non-ASCII header values only when RFC 2047 encoded;
          // keep the title ASCII and put the detail in the body.
          "title": asciiOnly(title(transitions)),
          "priority": ntfyPriority(transitions),
          "tags": transitions.some((t) => t.kind !== "resolved")
            ? "rotating_light"
            : "white_check_mark",
        },
        body: truncateBytes(lines(transitions).join("\n"), NTFY_BODY_BYTES),
      };
  }
}

const asciiOnly = (s: string): string =>
  s.replace(/[^\x20-\x7e]/g, "?").slice(0, 200);

const hex = (buf: ArrayBuffer): string =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join(
    "",
  );

/**
 * Signature headers for `body`: HMAC-SHA256 over `<timestamp>.<body>` with
 * `secret`, so a receiver can reject both forged and replayed requests.
 */
export async function sign(
  secret: string,
  body: string,
  now: Date,
): Promise<Record<string, string>> {
  const ts = String(Math.floor(now.getTime() / 1000));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${ts}.${body}`),
  );
  return {
    "x-signature-timestamp": ts,
    "x-signature-256": `sha256=${hex(mac)}`,
  };
}
