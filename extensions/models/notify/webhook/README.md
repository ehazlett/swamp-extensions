# @ehazlett/notify/webhook

Deliver alerts from `@ehazlett/alert/rules` to an HTTP endpoint. One `send`
method reads the alert model's latest transitions, picks out those routed to
this notifier, and POSTs them in a single request — as signed JSON for a
receiver you own, or as a ready-made Slack, Discord, or ntfy message. Running
`send` again for the same evaluation sends nothing, and after a failure it sends
only what is still owed.

## Install

```sh
swamp extension pull @ehazlett/notify/webhook
```

## Set up

The URL, signing secret, and extra headers are secrets — a Slack or Discord
webhook URL is itself a credential — so swamp accepts them only as vault
references, never as literal values in the definition. Store them first:

```sh
swamp vault put default ops-webhook-url   # prompts for the URL
```

Then create the notifier. Its model name is the notifier name your alert routes
use, unless you set `notifier`:

```sh
swamp model create @ehazlett/notify/webhook webhook-ops \
  --global-arg 'url=${{ vault.get(default, ops-webhook-url) }}' \
  --global-arg 'format=slack'
```

And route alerts to it in your `@ehazlett/alert/rules` model:

```json
[{ "match": { "severity": "crit" }, "notify": ["webhook-ops"] }]
```

## Use

Run it after `evaluate`, typically as a guarded step of the same workflow. A
step is skipped when its guard is true, so the guard says "nothing routed to
me":

```yaml
- name: notify-webhook
  guard: >-
    ${{ size(data.latest("alerts", "last-run").attributes.transitions.filter(t,
    "webhook-ops" in t.notify)) == 0 }}
  task:
    type: model_method
    modelIdOrName: webhook-ops
    methodName: send
  dependsOn:
    - step: evaluate
      condition:
        type: succeeded
```

Or by hand:

```sh
swamp model method run webhook-ops send
```

## Configuration

| Argument    | Default        | Meaning                                                          |
| ----------- | -------------- | ---------------------------------------------------------------- |
| `url`       |                | `http` or `https` URL to POST to. Vault reference only           |
| `format`    | `json`         | `json`, `slack`, `discord`, or `ntfy`                            |
| `secret`    |                | At least 16 characters; signs each request. Vault reference only |
| `headers`   |                | Extra headers, e.g. `{"Authorization": "Bearer …"}`. Vault only  |
| `notifier`  | the model name | The name alert routes use for this notifier                      |
| `source`    | `alerts`       | The `@ehazlett/alert/rules` model to read                        |
| `timeoutMs` | `10000`        | Upper bound on each request                                      |
| `retries`   | `2`            | Retries after a network error, timeout, 408, 425, 429, or 5xx    |

`headers` may not set `content-type`, `host`, or the signature headers. Store it
in the vault as a JSON object.

## Formats

**`json`** sends everything, for a receiver you write:

```json
{
  "schema": "ehazlett.notify.webhook/v1",
  "notifier": "webhook-ops",
  "source": "alerts",
  "evaluatedAt": "2026-11-11T17:43:21.303Z",
  "transitions": [
    {
      "kind": "firing",
      "key": "[\"disk-full\",\"@ehazlett/probe/system\",\"web-01\",[[\"path\",\"/\"]]]",
      "rule": "disk-full",
      "probe": "@ehazlett/probe/system",
      "target": "web-01",
      "labels": { "path": "/" },
      "severity": "crit",
      "value": 0.97,
      "threshold": 0.95,
      "summary": "system.filesystem.utilization {path=/} on web-01 is 0.97 (>= 0.95)",
      "activeSince": "2026-11-11T17:38:02.114Z",
      "at": "2026-11-11T17:43:21.303Z",
      "notify": ["webhook-ops"]
    }
  ]
}
```

`key` is stable for the life of an alert, so a receiver can match a `resolved`
to its `firing`.

**`slack`** and **`discord`** send one line per transition, for an incoming
webhook URL:

```text
🔴 FIRING CRIT disk-full: system.filesystem.utilization {path=/} on web-01 is 0.97 (>= 0.95)
✅ RESOLVED disk-full: system.filesystem.utilization {path=/var} on web-02 is 0.41
```

Twenty lines at most, then "…and N more". Discord messages are cut to its
2,000-character limit and never mention anyone. Slack text is escaped, so a
label or host name such as `<!channel>` arrives as text, not a mention or link.

**`ntfy`** POSTs the same lines as plain text to a topic URL, with a `Title`,
`Priority` (5 when anything is critical, 4 for warnings, 2 when everything has
resolved), and `Tags`. The body is kept under 3,800 bytes, below the size at
which ntfy turns a message into an attachment. Use the `headers` argument for an
ntfy access token.

## Verifying signatures

With `secret` set, every request carries two headers:

| Header                  | Value                                               |
| ----------------------- | --------------------------------------------------- |
| `x-signature-timestamp` | Unix seconds when the request was signed            |
| `x-signature-256`       | `sha256=` + hex HMAC-SHA256 of `<timestamp>.<body>` |

A receiver recomputes the HMAC over the timestamp, a `.`, and the raw body,
compares it in constant time, and rejects requests whose timestamp is more than
a few minutes old, which stops replays. Each retry is signed afresh, so even a
late retry carries a current timestamp. In Deno:

```ts
const key = await crypto.subtle.importKey(
  "raw",
  new TextEncoder().encode(secret),
  { name: "HMAC", hash: "SHA-256" },
  false,
  ["verify"],
);
const ts = req.headers.get("x-signature-timestamp") ?? "";
const hex = (req.headers.get("x-signature-256") ?? "").replace(/^sha256=/, "");
const sig = new Uint8Array(
  (hex.match(/../g) ?? []).map((b) => parseInt(b, 16)),
);
const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 300;
const valid = fresh && await crypto.subtle.verify(
  "HMAC",
  key,
  sig,
  new TextEncoder().encode(`${ts}.${body}`),
);
```

`crypto.subtle.verify` compares in constant time.

## Delivery

Each `send` records what it delivered for the evaluation it read, in the
`delivery` resource (instance `last`):

```json
{
  "schema": "ehazlett.notify.delivery/v1",
  "notifier": "webhook-ops",
  "source": "alerts",
  "evaluatedAt": "2026-11-11T17:43:21.303Z",
  "attemptedAt": "2026-11-11T17:43:22.096Z",
  "results": [
    { "key": "…", "kind": "firing", "ok": true, "attempts": 1, "status": 200 }
  ]
}
```

- **Once each, at least once.** Transitions already delivered for that
  evaluation are not sent again, so resuming or re-running a workflow does not
  repeat notifications. A request that times out after the server accepted it is
  retried and arrives twice; webhooks have no idempotency key to prevent that,
  so a receiver that must not double-count should de-duplicate on `evaluatedAt`
  plus each transition's `key`.
- **Retries** use exponential backoff — 1s, 2s, 4s, capped at 30s — or the
  server's `Retry-After`. A 4xx other than 408, 425, and 429 is not retried.
- **A failed send fails the step** after recording the failure, so the workflow
  shows it; the next `send` for the same evaluation retries what was not
  delivered. Once the alert model evaluates again, its new transitions replace
  the old ones and anything still undelivered is not sent.
- **Nothing to send** — no transitions routed here, or all delivered — writes
  nothing and makes no request.

The URL, secret, and header values never appear in logs, data, or errors: logs
name only the URL's origin, and error text is scrubbed of all three.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
