# @ehazlett/alert/rules

**Check probe samples against your alert rules, and record each alert that
starts, changes or clears.**

## Overview

`alert/rules` is the middle step of a monitoring pipeline. A probe such as
[`@ehazlett/probe/system`](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/probe/system/README.md)
writes a sample for each host. `alert/rules` reads those samples, checks them
against your rules, and records what changed. A notifier such as
[`@ehazlett/notify/webhook`](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/notify/webhook/README.md)
or
[`@ehazlett/notify/pushover`](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/notify/pushover/README.md)
then delivers those changes:

```text
probe/system ──sample──▶ alert/rules ──transitions──▶ notify/webhook, notify/pushover
```

Its one method, `evaluate`, compares every rule with each host's latest sample.
It remembers each alert between runs, so it records only changes: an alert that
starts firing, changes severity, needs a reminder, or resolves. Run it every
five minutes and you hear about a full disk once, not every five minutes.

Each change (a _transition_) is tagged with the notifiers it should go to, using
routes you define. `alert/rules` sends nothing itself and never touches the
monitored hosts. It reads samples that other behaviors wrote, from any
`ehazlett.probe.sample/v1` probe, and writes only its own state.

## Quick start

```sh
# Install the probe, the rules and a notifier
swamp extension pull @ehazlett/probe/system
swamp extension pull @ehazlett/alert/rules
swamp extension pull @ehazlett/notify/webhook

# Take a sample of this host
swamp behavior create @ehazlett/probe/system host-probe
swamp behavior run host-probe sample

# Create the rules: warn at 80% disk, critical at 95%, on two samples in a row.
# Send everything to the notifier named webhook-ops
swamp behavior create @ehazlett/alert/rules alerts \
  --global-arg 'rules=[
    {"name":"disk-full","metric":"system.filesystem.utilization","warn":0.8,"crit":0.95,"for":2},
    {"name":"probe-stale","staleAfter":"15m"}
  ]' \
  --global-arg 'routes=[{"notify":["webhook-ops"]}]'

# Evaluate
swamp behavior run alerts evaluate

# See what is firing or pending, and what this run changed
swamp data query 'behavior("alerts") && name == "current"' --select content
swamp data query 'behavior("alerts") && name == "last-run"' --select content
```

## Examples

### Run the whole pipeline on a schedule

A swamp workflow runs the probe, then `evaluate`, then each notifier. Create one
with `swamp workflow create host-alerts` and replace the steps in the file it
writes (`workflows/workflow-host-alerts.yaml`) with these. Keep the `id` it
generated:

```yaml
name: host-alerts
version: 1
trigger:
  schedule: "*/5 * * * *" # every five minutes, while swamp serve runs
jobs:
  - name: check
    steps:
      - name: probe
        task: { type: behavior, behavior: host-probe, methodName: sample }
      - name: evaluate
        dependsOn: [{ step: probe, condition: { type: succeeded } }]
        task: { type: behavior, behavior: alerts, methodName: evaluate }
      - name: notify-webhook
        dependsOn: [{ step: evaluate, condition: { type: succeeded } }]
        # A true guard skips the step: skip when nothing is routed to webhook-ops
        guard: >-
          ${{ size(data.latest("alerts", "last-run").attributes.transitions.filter(t,
          "webhook-ops" in t.notify)) == 0 }}
        task: { type: behavior, behavior: webhook-ops, methodName: send }
```

`data.latest("alerts", "last-run")` is this run's transitions: `alerts` is the
`alert/rules` behavior's name and `last-run` the record `evaluate` writes. Add
one guarded step per notifier. Run it once by hand with
`swamp workflow run host-alerts`.

### Page on critical, post everything else to chat

Routes are tried in order and the first match wins. Put the catch-all last:

```sh
swamp behavior create @ehazlett/alert/rules alerts \
  --global-arg 'rules=[{"name":"disk-full","metric":"system.filesystem.utilization","warn":0.8,"crit":0.95}]' \
  --global-arg 'routes=[
    {"match":{"severity":"crit"},"notify":["pushover-oncall","webhook-ops"]},
    {"notify":["webhook-ops"]}
  ]'
```

### Alert when a ZFS pool is degraded

A status rule follows the probe's own judgement of a state:

```sh
swamp behavior create @ehazlett/alert/rules pool-alerts \
  --global-arg 'rules=[{"name":"pool-unhealthy","status":"zfs.pool.health","description":"https://wiki.example.com/runbooks/zfs"}]' \
  --global-arg 'routes=[{"notify":["webhook-ops"]}]'
```

### Watch one disk with a reminder

`where` limits a rule to series with these labels. `renotifyAfter` repeats the
alert while it is still firing:

```sh
swamp behavior create @ehazlett/alert/rules db-alerts \
  --global-arg 'rules=[{"name":"db-disk","metric":"system.filesystem.utilization","where":{"label":"db"},"crit":0.9,"renotifyAfter":"4h"}]' \
  --global-arg 'routes=[{"notify":["webhook-ops"]}]'
```

### Read samples from chosen probes only

By default `evaluate` reads every probe sample in the repository. `sources`
limits it to the named behaviors:

```sh
swamp behavior create @ehazlett/alert/rules web-alerts \
  --global-arg 'sources=["web-01-probe","web-02-probe"]'
```

## Reference

### Arguments

| Argument      | Default                 | Meaning                                                        |
| ------------- | ----------------------- | -------------------------------------------------------------- |
| `rules`       | one `probe-stale` (15m) | Threshold, status and staleness rules (below)                  |
| `routes`      | `[]`                    | Which notifiers each transition goes to (below)                |
| `forgetAfter` | `7d`                    | Resolve the alerts of a target that has sent nothing this long |
| `sources`     | every behavior          | Names of the behaviors to read samples from                    |

`evaluate` takes no inputs.

Durations are whole numbers of `s`, `m`, `h` or `d`, and can be combined: `90s`,
`30m`, `1h30m`, `2d`.

### Rules

Every rule has a unique `name`. The name is part of each alert's identity, so
renaming a rule resolves its alerts and starts new ones. Any rule can also have:

- `probe`: only samples from this probe type, e.g. `@ehazlett/probe/system`
- `target`: only this host name or cluster id
- `description`: text carried onto every transition, such as a runbook link

**Threshold rules** compare a metric with a limit:

| Field           | Default | Meaning                                            |
| --------------- | ------- | -------------------------------------------------- |
| `metric`        |         | Metric name, e.g. `system.filesystem.utilization`  |
| `warn`, `crit`  |         | Thresholds; at least one. `crit` is checked first  |
| `op`            | `>=`    | What counts as a breach: `>=`, `>`, `<=` or `<`    |
| `where`         |         | Only series whose labels include all of these      |
| `for`           | `1`     | Breaching samples in a row before the alert fires  |
| `renotifyAfter` |         | Send a reminder this often while firing, e.g. `4h` |

Each labelled series is its own alert: one rule over
`system.filesystem.utilization` raises a separate alert for each path on each
host. With `op` `<` or `<=` (say, alert when free space falls), `warn` must be
at or above `crit`. With `>` or `>=` it must be at or below.

**Status rules** follow a status the probe reports, such as a ZFS pool's health.
A status of `warn` or `crit` alerts at that severity, and `ok` clears:

| Field                           | Default | Meaning                                                                      |
| ------------------------------- | ------- | ---------------------------------------------------------------------------- |
| `status`                        |         | Status name, e.g. `zfs.pool.health`                                          |
| `unknownAs`                     | `warn`  | What `unknown` means: `warn`, `crit`, or `ignore` (keep the alert as it was) |
| `where`, `for`, `renotifyAfter` |         | As for threshold rules                                                       |

**Staleness rules** catch a probe that silently stops. No other rule can see
that, because a host with no new samples breaches nothing:

| Field           | Default | Meaning                                               |
| --------------- | ------- | ----------------------------------------------------- |
| `staleAfter`    |         | Fire when a target's latest sample is older than this |
| `severity`      | `crit`  | `warn` or `crit`                                      |
| `renotifyAfter` |         | Send a reminder this often while stale                |

Staleness is judged per probe and target. With no `rules` set, the behavior runs
one staleness rule, `probe-stale`, at `15m`: three missed runs of a 5-minute
schedule.

### Routes

Routes pick the notifiers for each transition. They are tried in order and the
**first match wins**. A route without `match` matches everything, so put it
last. Every condition in `match` must hold:

| Field      | Matches                                                  |
| ---------- | -------------------------------------------------------- |
| `severity` | `warn` or `crit`                                         |
| `kind`     | `firing`, `changed`, `reminder` or `resolved`            |
| `rule`     | Rule name                                                |
| `probe`    | Probe type                                               |
| `target`   | Host name or cluster id                                  |
| `labels`   | Series labels that must all be present with these values |

`notify` is a list of notifier names. They are free text: each notifier behavior
delivers the transitions that name it (by default, its behavior name). A
transition no route matches is still recorded, with an empty `notify` list.

### How alerts change

Each alert is identified by its rule, probe, target and series labels:

```text
       breach            for reached           clear
ok ─────────────▶ pending ─────────────▶ firing ─────────▶ ok
                    │ clear (no notification)  │
                    └───────────▶ ok           └─ severity change, reminder
```

Only these changes are recorded:

| Kind       | When                                                 |
| ---------- | ---------------------------------------------------- |
| `firing`   | An alert starts firing                               |
| `changed`  | A firing alert moves between `warn` and `crit`       |
| `reminder` | A firing alert's `renotifyAfter` has passed          |
| `resolved` | A firing alert clears, or can no longer be evaluated |

A pending alert that clears before it fires is dropped silently.

- **`for` counts distinct samples, not runs.** Evaluating twice against the same
  sample counts once, so running `evaluate` more often than the probe can't make
  an alert fire early. On a 5-minute schedule, `for: 2` fires 5 to 10 minutes
  after a breach begins.
- **A firing alert stays firing** until a sample clears it. Raising `for` later
  doesn't demote it to pending.
- **Missing data is never taken as recovery.** When a target sends no newer
  usable sample, its alerts are held as they were. Noticing a silent host is the
  staleness rule's job, so a host that stops reporting raises `probe-stale`
  rather than resolving its disk alert. A newer sample that lists `errors` is
  partial: a series it leaves out is held, not resolved, since it may only have
  failed to collect.
- **An alert resolves without a clearing sample** when a newer sample without
  `errors` no longer has its series ("series no longer reported"), when its rule
  is removed ("rule removed"), or when its target's newest sample is older than
  `forgetAfter` ("no data for …"), such as a decommissioned host whose last
  sample is still stored. `forgetAfter` applies only while some other sample is
  newer than that. If nothing recent can be read, every alert is held.
- **A resolved transition's `value` and `threshold`** are those of the sample
  that cleared it, and are absent when it resolved without one.

### Output

`evaluate` writes two records:

| Record     | Resource      | Holds                                                      |
| ---------- | ------------- | ---------------------------------------------------------- |
| `current`  | `state`       | Every pending and firing alert (`ehazlett.alert.state/v1`) |
| `last-run` | `transitions` | This run's changes (`ehazlett.alert.transitions/v1`)       |

An alert in `current`:

```json
{
  "key": "[\"disk-full\",\"@ehazlett/probe/system\",\"web-01\",[[\"device\",\"/dev/sda1\"],[\"mountpoint\",\"/\"],[\"path\",\"/\"]]]",
  "rule": "disk-full",
  "probe": "@ehazlett/probe/system",
  "target": "web-01",
  "labels": { "path": "/", "device": "/dev/sda1", "mountpoint": "/" },
  "state": "firing",
  "severity": "crit",
  "value": 0.962,
  "threshold": 0.95,
  "summary": "system.filesystem.utilization {path=/, device=/dev/sda1, mountpoint=/} on web-01 is 0.962 (>= 0.95)",
  "breaches": 3,
  "activeSince": "2026-11-11T17:10:02.114Z",
  "firingSince": "2026-11-11T17:15:40.871Z",
  "lastSampleAt": "2026-11-11T17:20:02.530Z",
  "lastNotifiedAt": "2026-11-11T17:15:40.871Z"
}
```

Each transition in `last-run` carries the alert's fields, its `kind`,
`previousSeverity` for a `changed`, the rule's `description`, the time `at`, and
the `notify` list the routes chose. `key` stays the same for the life of an
alert. A run with nothing to report writes an empty list, which is what the
notifier step's guard checks. History is kept for the last 500 runs, about 42
hours on a 5-minute schedule.

### Samples it reads

- With `sources` unset, every `ehazlett.probe.sample/v1` record in the
  repository is read, whichever behavior wrote it. A name in `sources` with no
  samples is logged as a warning, since it is usually a typo.
- Each probe and target should have one source. If two behaviors report the same
  probe on the same target, only the newest sample is used and every run logs a
  warning; use `sources` to pick one.
- Keep one `alert/rules` behavior per set of rules. Two behaviors reading the
  same samples each keep their own state and each notify.

### When something fails

- **Bad input is dropped as narrowly as possible** and logged as a warning. A
  malformed or non-numeric metric is dropped and the rest of its sample kept; an
  alert whose own series was dropped is held, not resolved, so one bad value
  can't make it flap. A sample with no usable probe, target or time is skipped.
- **A host with a fast clock** (a sample dated more than five minutes ahead) is
  still evaluated, never judged stale, and named in a warning.
- **`evaluate` fails, writing nothing,** when samples can't be read at all.
- **Transitions are written before state.** If the state write fails, the next
  run repeats the transitions: you may get a duplicate notification, never a
  lost one. But `last-run` holds only the latest run, so if a notifier fails, or
  `evaluate` runs again before the notifiers read it, those transitions are not
  re-sent. The alert itself still shows in `current`.
- **A previous state that can't be read** (written by an incompatible version)
  is logged and replaced. Firing alerts then notify again, and alerts that
  cleared in the meantime never send their `resolved`.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
