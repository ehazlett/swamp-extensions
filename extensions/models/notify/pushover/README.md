# @ehazlett/notify/pushover

**Send alerts to phones through Pushover, paging until someone acknowledges a
critical one.**

## Overview

`notify/pushover` is the last step of a monitoring pipeline. A probe such as
[`@ehazlett/probe/system`](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/probe/system/README.md)
samples a host,
[`@ehazlett/alert/rules`](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/alert/rules/README.md)
turns the samples into alert changes (_transitions_) and routes each one to
named notifiers, and this package delivers the ones routed to it as
[Pushover](https://pushover.net) messages:

```text
probe/system ──sample──▶ alert/rules ──transitions──▶ notify/pushover ──▶ your phone
```

Its one method, `send`, reads the latest transitions of an `alert/rules`
behavior and sends one message per transition routed to this notifier. Severity
sets the priority. By default a critical alert is an **emergency**, which
repeats until someone acknowledges it, and that emergency is **cancelled
automatically** when the alert resolves or drops to a warning. A ledger, written
after every message, means running `send` again doesn't repeat a delivered
message. The one exception: a request that times out after Pushover accepted it
is sent again.

For chat, ntfy or your own service, use the sibling
[`@ehazlett/notify/webhook`](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/notify/webhook/README.md).

## Before you start

- A Pushover application token (create an application at pushover.net/apps) and
  the user or group key to deliver to. Both are 30 characters.
- A vault to keep them in. swamp refuses them as literal values. New
  repositories have a `default` vault; check with `swamp vault search`, or
  create one with `swamp vault create local_encryption default`.
- An `alert/rules` behavior (named `alerts` here; see its
  [quick start](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/alert/rules/README.md#quick-start))
  whose routes name this notifier.

## Quick start

```sh
# Install
swamp extension pull @ehazlett/notify/pushover

# Store the token and user key (each prompts with hidden input)
swamp vault put default pushover-token
swamp vault put default pushover-user

# Create the notifier. Its behavior name is the name alert routes use
swamp behavior create @ehazlett/notify/pushover pushover-oncall \
  --global-arg 'token=${{ vault.get(default, pushover-token) }}' \
  --global-arg 'user=${{ vault.get(default, pushover-user) }}'

# Deliver whatever the latest evaluation routed to pushover-oncall
swamp behavior run alerts evaluate
swamp behavior run pushover-oncall send

# See what was delivered, and which emergencies are still paging
swamp data query 'behavior("pushover-oncall")' --select content
```

## Examples

### Page on-call after every evaluation

Route critical alerts here in the `alerts` behavior:

```json
[{ "match": { "severity": "crit" }, "notify": ["pushover-oncall"] }]
```

Then add a guarded step after `evaluate` in your workflow. A true guard skips
the step, so this one runs only when something is routed to `pushover-oncall`.
The
[`alert/rules` README](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/alert/rules/README.md#run-the-whole-pipeline-on-a-schedule)
has the full probe → evaluate → notify workflow:

```yaml
- name: evaluate
  task: { type: behavior, behavior: alerts, methodName: evaluate }
- name: notify-pushover
  dependsOn: [{ step: evaluate, condition: { type: succeeded } }]
  guard: >-
    ${{ size(data.latest("alerts", "last-run").attributes.transitions.filter(t,
    "pushover-oncall" in t.notify)) == 0 }}
  task: { type: behavior, behavior: pushover-oncall, methodName: send }
```

A `resolved` transition keeps the severity the alert held, so a critical alert's
`resolved` matches the same route: the phone hears when it's over and the
emergency is cancelled.

### Page loudly without repeats

Priority `1` bypasses quiet hours but rings once:

```sh
swamp behavior create @ehazlett/notify/pushover pushover-oncall \
  --global-arg 'token=${{ vault.get(default, pushover-token) }}' \
  --global-arg 'user=${{ vault.get(default, pushover-user) }}' \
  --global-arg 'priorities={"warn":0,"crit":1,"resolved":-1}'
```

### Repeat emergencies every minute for half an hour

```sh
swamp behavior create @ehazlett/notify/pushover pushover-oncall \
  --global-arg 'token=${{ vault.get(default, pushover-token) }}' \
  --global-arg 'user=${{ vault.get(default, pushover-user) }}' \
  --global-arg 'retry=60' --global-arg 'expire=1800'
```

### Send to one device with a chosen sound

```sh
swamp behavior create @ehazlett/notify/pushover pushover-phone \
  --global-arg 'token=${{ vault.get(default, pushover-token) }}' \
  --global-arg 'user=${{ vault.get(default, pushover-user) }}' \
  --global-arg 'device=my-phone' --global-arg 'sound=siren'
```

## Reference

### Arguments

| Argument      | Default                            | Meaning                                                     |
| ------------- | ---------------------------------- | ----------------------------------------------------------- |
| `token`       |                                    | Application API token. Required. Vault only                 |
| `user`        |                                    | User or group key. Required. Vault only                     |
| `priorities`  | `{warn: 0, crit: 2, resolved: -1}` | Pushover priority per severity, -2 to 2 (resolved: up to 1) |
| `retry`       | `300`                              | Seconds between emergency repeats (30–10800)                |
| `expire`      | `3600`                             | Seconds before an unacknowledged emergency stops (30–10800) |
| `device`      | all devices                        | Comma-separated device names                                |
| `sound`       | the user's default                 | Pushover sound name                                         |
| `maxMessages` | `5`                                | Messages per run (1–20) before the rest go in one summary   |
| `notifier`    | the behavior name                  | The name alert routes use for this notifier                 |
| `source`      | `alerts`                           | The `@ehazlett/alert/rules` behavior to read                |
| `timeoutMs`   | `10000`                            | Longest each request may take (1000–60000)                  |
| `retries`     | `2`                                | Retries after a network error, timeout, 408 or 5xx (0–5)    |

`send` takes no inputs.

Pushover priorities: `-2` no notification, `-1` quiet, `0` normal, `1` high
(bypasses quiet hours), `2` emergency (repeats every `retry` seconds until
acknowledged or `expire` passes).

### Messages

Each transition becomes one message:

| Transition                      | Priority                | Title                          |
| ------------------------------- | ----------------------- | ------------------------------ |
| `firing`, `changed`, `reminder` | `priorities.<severity>` | `CRIT disk-full on web-01`     |
| `resolved`                      | `priorities.resolved`   | `RESOLVED disk-full on web-01` |

The body is the transition's one-line summary followed by the rule's
`description` (a runbook link, say), cut to Pushover's 1,024 characters. Its
timestamp is when the transition happened, not when it was delivered.

When a run has more than `maxMessages` transitions (a whole rack losing power,
say), the most urgent `maxMessages` are sent individually, emergencies first,
and the rest as one summary. That keeps a burst from using up your Pushover
quota or burying the phone. A summary is never an emergency, since no single
alert could cancel it; it is sent at priority `1` at most.

### Emergencies and their cancellation

When an emergency is sent, Pushover's receipt for it is kept in the `receipts`
resource (record `active`), keyed by the alert. The next message about the same
alert supersedes it:

- **Resolved, or dropped to a warning:** the emergency is cancelled, so nobody
  is paged for an alert that has cleared.
- **Still critical** (a reminder, say): the new emergency is sent first and the
  old one cancelled only once the new one is out. If the new one fails, the old
  one keeps paging, so a critical alert is never left silent.
- **Summarized:** alerts in a summary that are no longer critical have their
  emergencies cancelled; still-critical ones keep paging.

A receipt is dropped only when Pushover confirms the cancel, says the receipt no
longer exists, or its `expire` has passed. Any other failure (a network error, a
bad token) keeps it, logs a warning, and the next message about that alert tries
again. Each receipt is saved as soon as its emergency is sent, before the
delivery ledger, so a run that dies midway may re-send a message but still knows
every emergency it sent.

### Delivery

Each `send` records what it delivered for the evaluation it read, one result per
transition, in the `delivery` resource (record `last`).

- **Once each, at least once.** Transitions already delivered for an evaluation
  are not sent again, so resuming or re-running a workflow doesn't repeat pages.
  But a request that times out after Pushover accepted it is retried and arrives
  twice; the first emergency's receipt is then unknown, so it repeats until
  `expire`.
- **Retries** cover network errors, timeouts, 408 and 5xx, waiting 5s, 10s, 20s,
  capped at 30s, as Pushover asks. Other refusals are not retried: a 4xx means a
  bad token or key, and a 429 means the application's monthly quota is spent.
- **A failed send fails the step** after recording which transitions failed and
  Pushover's reason. The next `send` for the same evaluation sends only those.
  Once `alert/rules` evaluates again, its new transitions replace the old ones
  and anything still undelivered is dropped.
- **Nothing to send** makes no request and writes nothing.
- **`send` fails** if the `source` behavior has never run `evaluate` or isn't an
  `alert/rules` behavior.

The token and user key never appear in logs, data or errors.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
