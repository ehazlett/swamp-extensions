# @ehazlett/notify/pushover

Deliver alerts from `@ehazlett/alert/rules` to phones through
[Pushover](https://pushover.net). One `send` method reads the alert model's
latest transitions, picks out those routed to this notifier, and sends one
Pushover message per transition. Severity sets the priority; by default a
critical alert pages as an **emergency** that repeats until someone acknowledges
it, and that emergency is **cancelled automatically** when the alert resolves or
drops to a warning.

## Install

```sh
swamp extension pull @ehazlett/notify/pushover
```

## Set up

You need a Pushover application token (create an application at
pushover.net/apps) and the user or group key to deliver to. Both are secrets, so
swamp accepts them only as vault references:

```sh
swamp vault put default pushover-token   # prompts for the token
swamp vault put default pushover-user    # prompts for the key

swamp model create @ehazlett/notify/pushover pushover-oncall \
  --global-arg 'token=${{ vault.get(default, pushover-token) }}' \
  --global-arg 'user=${{ vault.get(default, pushover-user) }}'
```

The model name is the notifier name your alert routes use, unless you set
`notifier`:

```json
[{ "match": { "severity": "crit" }, "notify": ["pushover-oncall"] }]
```

## Use

Run it after `evaluate`, as a guarded step of the same workflow. A step is
skipped when its guard is true, so the guard says "nothing routed to me":

```yaml
- name: notify-pushover
  guard: >-
    ${{ size(data.latest("alerts", "last-run").attributes.transitions.filter(t,
    "pushover-oncall" in t.notify)) == 0 }}
  task:
    type: model_method
    modelIdOrName: pushover-oncall
    methodName: send
  dependsOn:
    - step: evaluate
      condition:
        type: succeeded
```

## Configuration

| Argument      | Default                            | Meaning                                                          |
| ------------- | ---------------------------------- | ---------------------------------------------------------------- |
| `token`       |                                    | Application API token. Vault reference only                      |
| `user`        |                                    | User or group key. Vault reference only                          |
| `priorities`  | `{warn: 0, crit: 2, resolved: -1}` | Pushover priority, -2 to 2, per severity and for resolved        |
| `retry`       | `300`                              | Seconds between emergency repeats (30 or more)                   |
| `expire`      | `3600`                             | Seconds before an unacknowledged emergency stops (10800 at most) |
| `device`      | all devices                        | Comma-separated device names                                     |
| `sound`       | the user's default                 | Pushover sound name                                              |
| `maxMessages` | `5`                                | Messages per run before the rest are summarized in one more      |
| `notifier`    | the model name                     | The name alert routes use for this notifier                      |
| `source`      | `alerts`                           | The `@ehazlett/alert/rules` model to read                        |
| `timeoutMs`   | `10000`                            | Upper bound on each request                                      |
| `retries`     | `2`                                | Retries after a network error, timeout, 408, or 5xx              |

Pushover priorities: `-2` no notification, `-1` quiet, `0` normal, `1` high
(bypasses quiet hours), `2` emergency (repeats every `retry` seconds until
acknowledged or `expire` passes). Set `priorities.crit` to `1` to page loudly
without repeats.

## Messages

Each transition becomes one message:

| Transition                      | Priority                | Title                          |
| ------------------------------- | ----------------------- | ------------------------------ |
| `firing`, `changed`, `reminder` | `priorities.<severity>` | `CRIT disk-full on web-01`     |
| `resolved`                      | `priorities.resolved`   | `RESOLVED disk-full on web-01` |

The message is the transition's one-line description followed by the rule's
`description` (a runbook link, say), cut to Pushover's 1,024 characters; its
timestamp is the time of the transition, not of delivery.

A run with more than `maxMessages` transitions — a whole rack losing power —
sends the `maxMessages` most urgent individually (emergencies first) and the
rest as one summary message, so a burst cannot exhaust your Pushover quota or
bury the phone. A summary is never an emergency, because there would be no
single alert whose resolution could cancel it; it is sent at no more than
priority `1`.

## Emergencies and their cancellation

When an emergency is sent, the notifier keeps Pushover's receipt for it in the
`receipts` resource (instance `active`), keyed by the alert. The next message
about the same alert supersedes it:

- **Resolved, or dropped to a warning** — the emergency is cancelled, so nobody
  is paged for an alert that has cleared.
- **Still critical** (a reminder, say) — the new emergency is sent first and the
  old one cancelled only once the new one is out. If the new one fails, the old
  one keeps paging; a critical alert is never left silent.
- **Summarized** — a summary replaces no emergency: alerts in it that are no
  longer critical have theirs cancelled, and still-critical ones keep paging.

A receipt is dropped only when Pushover confirms the cancel, says the receipt no
longer exists, or its `expire` has passed. Any other failure — a network error,
a bad token — keeps it, logs a warning, and the next message about that alert
tries again; an alert can hold more than one receipt while that is so. Each
receipt is saved as soon as its emergency is sent, before the delivery ledger is
written, so a run that dies midway may re-send a message but keeps track of
every emergency it sent — short of dying in the instant between Pushover
accepting one and the receipt being saved.

## Delivery

Each `send` records what it delivered for the evaluation it read, in the
`delivery` resource (instance `last`), one result per transition.

- **Once each, at least once.** Transitions already delivered for that
  evaluation are not sent again, so resuming or re-running a workflow does not
  repeat pages. A request that times out after Pushover accepted it is retried
  and arrives twice; Pushover has no idempotency key to prevent that, and the
  first emergency's receipt is then unknown, so it repeats until `expire`.
- **Retries** cover network errors, timeouts, 408, and 5xx, waiting 5s, then
  10s, 20s, capped at 30s, as Pushover asks. Pushover's other refusals are not
  retried: a 4xx means a bad token or key, and a 429 means the application's
  monthly quota is spent.
- **A failed send fails the step** after recording which transitions failed and
  Pushover's reason, so the workflow shows it; the next `send` for the same
  evaluation sends only those. Once the alert model evaluates again, its new
  transitions replace the old ones and anything still undelivered is not sent.
- **Nothing to send** writes nothing and makes no request.

The token and user key never appear in logs, data, or errors.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
