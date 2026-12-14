# @ehazlett/notify/webhook

**Post alerts to an HTTP endpoint: signed JSON for your own service, or a
ready-made Slack, Discord or ntfy message.**

## Overview

`notify/webhook` is the last step of a monitoring pipeline. A probe such as
[`@ehazlett/probe/system`](../../probe/system/README.md) samples a host,
[`@ehazlett/alert/rules`](../../alert/rules/README.md) turns the samples into
alert changes (_transitions_) and routes each one to named notifiers, and this
package delivers the ones routed to it:

```text
probe/system ──sample──▶ alert/rules ──transitions──▶ notify/webhook ──POST──▶ your endpoint
```

Its one method, `send`, reads the latest transitions of an `alert/rules`
behavior, keeps those whose `notify` list names this notifier, and sends them
all in one POST. It keeps a ledger of what it delivered, so running `send` again
for the same evaluation sends nothing, and after a failure it sends only what is
still owed.

The URL, signing secret and extra headers are secrets (a Slack or Discord
webhook URL is itself a credential). swamp refuses them as literal values, so
they always come from a vault.
[`@ehazlett/notify/pushover`](../pushover/README.md) is the sibling notifier for
phone alerts.

## Before you start

You need an `alert/rules` behavior (named `alerts` here; see its
[quick start](../../alert/rules/README.md#quick-start)) whose routes name this
notifier, and a vault for the URL. New repositories have a `default` vault;
check with `swamp vault search`, or create one with
`swamp vault create local_encryption default`.

## Quick start

```sh
# Install
swamp extension pull @ehazlett/notify/webhook

# Store the endpoint URL in the vault (prompts with hidden input)
swamp vault put default ops-webhook-url

# Create the notifier. Its behavior name is the name alert routes use
swamp behavior create @ehazlett/notify/webhook webhook-ops \
  --global-arg 'url=${{ vault.get(default, ops-webhook-url) }}' \
  --global-arg 'format=slack'

# Deliver whatever the latest evaluation routed to webhook-ops
swamp behavior run alerts evaluate
swamp behavior run webhook-ops send

# See what was delivered
swamp data query 'behavior("webhook-ops")' --select content
```

## Examples

### Send alerts after every evaluation

Add a guarded step after `evaluate` in your workflow. A true guard skips the
step, so this one runs only when something is routed to `webhook-ops`. The
[`alert/rules` README](../../alert/rules/README.md#run-the-whole-pipeline-on-a-schedule)
has the full probe → evaluate → notify workflow:

```yaml
- name: evaluate
  task: { type: behavior, behavior: alerts, methodName: evaluate }
- name: notify-webhook
  dependsOn: [{ step: evaluate, condition: { type: succeeded } }]
  guard: >-
    ${{ size(data.latest("alerts", "last-run").attributes.transitions.filter(t,
    "webhook-ops" in t.notify)) == 0 }}
  task: { type: behavior, behavior: webhook-ops, methodName: send }
```

And route alerts to it in the `alerts` behavior:

```json
[{ "match": { "severity": "crit" }, "notify": ["webhook-ops"] }]
```

### Sign requests for your own receiver

With `format=json` (the default) and a `secret` of 16 or more characters, each
request carries an HMAC signature your service can check:

```sh
swamp vault put default ops-webhook-url
swamp vault put default ops-webhook-secret
swamp behavior create @ehazlett/notify/webhook webhook-ops \
  --global-arg 'url=${{ vault.get(default, ops-webhook-url) }}' \
  --global-arg 'secret=${{ vault.get(default, ops-webhook-secret) }}'
```

### Push to an ntfy topic with an access token

Store the extra headers as one JSON object:

```sh
swamp vault put default ntfy-url        # e.g. https://ntfy.example.com/alerts
echo '{"Authorization":"Bearer tk_..."}' | swamp vault put default ntfy-headers
swamp behavior create @ehazlett/notify/webhook ntfy-ops \
  --global-arg 'url=${{ vault.get(default, ntfy-url) }}' \
  --global-arg 'headers=${{ vault.get(default, ntfy-headers) }}' \
  --global-arg 'format=ntfy'
```

### Use a different notifier name or alert behavior

`notifier` sets the name routes use (default: the behavior name). `source` names
the `alert/rules` behavior to read (default: `alerts`):

```sh
swamp behavior create @ehazlett/notify/webhook db-team-discord \
  --global-arg 'url=${{ vault.get(default, db-discord-url) }}' \
  --global-arg 'format=discord' \
  --global-arg 'notifier=webhook-db' \
  --global-arg 'source=db-alerts'
```

## Reference

### Arguments

| Argument    | Default           | Meaning                                                            |
| ----------- | ----------------- | ------------------------------------------------------------------ |
| `url`       |                   | `http` or `https` URL to POST to. Required. Vault only             |
| `format`    | `json`            | `json`, `slack`, `discord` or `ntfy`                               |
| `secret`    |                   | At least 16 characters; signs each request. Vault only             |
| `headers`   |                   | Extra headers as a JSON object, e.g. `Authorization`. Vault only   |
| `notifier`  | the behavior name | The name alert routes use for this notifier                        |
| `source`    | `alerts`          | The `@ehazlett/alert/rules` behavior to read                       |
| `timeoutMs` | `10000`           | Longest each request may take (1000–60000)                         |
| `retries`   | `2`               | Retries after a network error, timeout, 408, 425, 429 or 5xx (0–5) |

`headers` may not set `content-type`, `content-length`, `host` or the signature
headers. `send` takes no inputs.

### Formats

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
      "key": "[\"disk-full\",\"@ehazlett/probe/system\",\"web-01\",[[\"device\",\"/dev/sda1\"],[\"mountpoint\",\"/\"],[\"path\",\"/\"]]]",
      "rule": "disk-full",
      "probe": "@ehazlett/probe/system",
      "target": "web-01",
      "labels": { "path": "/", "device": "/dev/sda1", "mountpoint": "/" },
      "severity": "crit",
      "value": 0.97,
      "threshold": 0.95,
      "summary": "system.filesystem.utilization {path=/, device=/dev/sda1, mountpoint=/} on web-01 is 0.97 (>= 0.95)",
      "activeSince": "2026-11-11T17:38:02.114Z",
      "at": "2026-11-11T17:43:21.303Z",
      "notify": ["webhook-ops"]
    }
  ]
}
```

`key` stays the same for the life of an alert, so a receiver can match a
`resolved` to its `firing`.

**`slack`** and **`discord`** send one line per transition, for an incoming
webhook URL:

```text
🔴 FIRING CRIT disk-full: system.filesystem.utilization {path=/} on web-01 is 0.97 (>= 0.95)
✅ RESOLVED disk-full: system.filesystem.utilization {path=/var} on web-02 is 0.41
```

At most twenty lines, then "…and N more". Discord messages are cut to its
2,000-character limit and never mention anyone. Slack text is escaped, so a
label such as `<!channel>` arrives as text, not a mention or link.

**`ntfy`** posts the same lines as plain text to a topic URL, with a `Title`,
`Priority` (5 when any firing alert is critical, 4 for warnings, 2 when
everything has resolved) and `Tags`. The body stays under 3,800 bytes, below the
size at which ntfy turns a message into an attachment.

### Verifying signatures

With `secret` set, every request carries two headers:

| Header                  | Value                                               |
| ----------------------- | --------------------------------------------------- |
| `x-signature-timestamp` | Unix seconds when the request was signed            |
| `x-signature-256`       | `sha256=` + hex HMAC-SHA256 of `<timestamp>.<body>` |

Recompute the HMAC over the timestamp, a `.` and the raw body, compare in
constant time, and reject requests whose timestamp is more than a few minutes
old to stop replays. Each retry is signed afresh, so a late retry still carries
a current timestamp. In Deno (`crypto.subtle.verify` compares in constant time):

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

### Delivery

Each `send` records what it delivered for the evaluation it read, in the
`delivery` resource (record `last`):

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

- **Once each, at least once.** Transitions already delivered for an evaluation
  are not sent again, so resuming or re-running a workflow doesn't repeat
  notifications. But a request that times out after the server accepted it is
  retried and arrives twice. A receiver that must not double-count should
  de-duplicate on `evaluatedAt` plus each transition's `key`.
- **Retries** back off 1s, 2s, 4s, capped at 30s, or follow the server's
  `Retry-After`. A 4xx other than 408, 425 and 429 is not retried.
- **A failed send fails the step** after recording the failure, so the workflow
  shows it. The next `send` for the same evaluation retries what wasn't
  delivered. Once `alert/rules` evaluates again, its new transitions replace the
  old ones and anything still undelivered is dropped.
- **Nothing to send** (nothing routed here, or all delivered) makes no request
  and writes nothing.
- **`send` fails** if the `source` behavior has never run `evaluate` or isn't an
  `alert/rules` behavior.

The URL, secret and header values never appear in logs, data or errors. Logs
name only the URL's origin, and error text is scrubbed of all three.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
