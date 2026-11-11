# @ehazlett/alert/rules

Alert rules for swamp, evaluated over the samples written by `@ehazlett/probe/*`
extensions (the `ehazlett.probe.sample/v1` contract). One `evaluate` method
compares every rule against each target's latest sample, keeps each alert's
state between runs, and records only the changes worth notifying about — so a
workflow notifies when an alert fires, changes severity, or resolves, not on
every run.

It reads samples other models wrote and writes only its own state; it never
touches the hosts being monitored, and it sends nothing itself. Delivering a
notification is the job of a notifier step in your workflow.

## Install

```sh
swamp extension pull @ehazlett/alert/rules
```

## Use

Create a model with your rules and routes:

```sh
swamp model create @ehazlett/alert/rules alerts \
  --global-arg 'rules=[
    {"name":"disk-full","metric":"system.filesystem.utilization","warn":0.8,"crit":0.95,"for":2},
    {"name":"pool-unhealthy","status":"zfs.pool.health"},
    {"name":"probe-stale","staleAfter":"15m"}
  ]' \
  --global-arg 'routes=[
    {"match":{"severity":"crit"},"notify":["pushover-oncall","webhook-ops"]},
    {"notify":["webhook-ops"]}
  ]'
```

Run it after your probes, typically as the next step of the same scheduled
workflow:

```sh
swamp model method run alerts evaluate
```

Read what is firing, and what the last run changed:

```sh
swamp data query 'modelName == "alerts" && name == "current"' --select content
swamp data query 'modelName == "alerts" && name == "last-run"' --select content
```

By default `evaluate` reads every v1 sample in the repository, whichever model
wrote it. Set `sources` to a list of model names to read only those; a source
with no samples is logged as a warning, since it is usually a misspelling.

Each probe and target should have one source. When two models report the same
probe on the same target, only the newest sample is evaluated, and every run
logs a warning; use `sources` to pick one model when the duplication is
deliberate.

| Argument      | Default                 | Meaning                                                  |
| ------------- | ----------------------- | -------------------------------------------------------- |
| `rules`       | one `probe-stale` (15m) | The rules below                                          |
| `routes`      | `[]`                    | Where transitions go (see Routes)                        |
| `forgetAfter` | `7d`                    | Resolve alerts for a target silent this long (see below) |
| `sources`     | every model             | Model names to read samples from                         |

## Rules

Every rule has a unique `name`, and may narrow itself with `probe` (a probe
type) and `target` (a host name or cluster id). Rule names are part of each
alert's identity, so renaming a rule resolves its alerts and starts new ones. A
`description` — a runbook link, say — is carried onto every transition.

**Threshold rules** compare a metric:

| Field           | Default | Meaning                                              |
| --------------- | ------- | ---------------------------------------------------- |
| `metric`        |         | Metric name, e.g. `system.filesystem.utilization`    |
| `warn`, `crit`  |         | Thresholds; at least one. Crit is checked first      |
| `op`            | `>=`    | What counts as a breach: `>=`, `>`, `<=`, or `<`     |
| `where`         |         | Only series whose labels include all of these        |
| `for`           | `1`     | Consecutive breaching samples before the alert fires |
| `renotifyAfter` |         | Remind at this interval while firing, e.g. `4h`      |

Every labelled series is its own alert: one rule over
`system.filesystem.utilization` raises a separate alert for each path on each
host. With `op` `<` or `<=` (alert when free space falls), `warn` must be at or
above `crit`; with `>` or `>=`, at or below it.

**Status rules** follow a probe's own classification of a state, such as a ZFS
pool reporting `DEGRADED`:

| Field                           | Default | Meaning                                                                                                  |
| ------------------------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `status`                        |         | Status name, e.g. `zfs.pool.health`                                                                      |
| `unknownAs`                     | `warn`  | What a status the probe could not classify means: `warn`, `crit`, or `ignore` (keep the alert as it was) |
| `where`, `for`, `renotifyAfter` |         | As for threshold rules                                                                                   |

A status of `warn` or `crit` alerts at that severity; `ok` clears.

**Staleness rules** catch a probe that silently stops — the failure no other
rule can see, because a target with no new samples breaches nothing:

| Field           | Default | Meaning                                               |
| --------------- | ------- | ----------------------------------------------------- |
| `staleAfter`    |         | Fire when a target's latest sample is older than this |
| `severity`      | `crit`  | `warn` or `crit`                                      |
| `renotifyAfter` |         | Remind at this interval while stale                   |

Staleness is judged per probe and target. With no `rules` configured, the model
runs one staleness rule, `probe-stale`, at `15m` — three missed runs of a
5-minute schedule.

Durations are whole numbers of `s`, `m`, `h`, or `d`, combinable: `90s`, `30m`,
`1h30m`, `2d`.

## How alerts change

Each alert is identified by its rule, probe, target, and series labels, and
moves through these states:

```text
       breach            for reached           clear
ok ─────────────▶ pending ─────────────▶ firing ─────────▶ ok
                    │ clear (no notification)  │
                    └───────────▶ ok           └─ severity change, reminder
```

Only changes are recorded, as transitions of four kinds:

| Kind       | When                                                         |
| ---------- | ------------------------------------------------------------ |
| `firing`   | An alert starts firing                                       |
| `changed`  | A firing alert moves between `warn` and `crit`               |
| `reminder` | A firing alert's `renotifyAfter` has elapsed                 |
| `resolved` | A firing alert clears, or can no longer be evaluated (below) |

A pending alert that clears before it fires is dropped silently.

`for` counts **distinct samples**, not runs: evaluating twice against the same
sample counts once, so running `evaluate` more often than the probes cannot make
an alert fire early. With a 5-minute schedule, `for: 2` fires on the second
breaching sample: between five and ten minutes after a breach begins, depending
on where in the schedule it starts.

Once an alert is firing it stays firing until a sample clears it; raising `for`
on a firing alert does not demote it to pending.

An alert that is not observed in a run is handled by what is known:

- **A newer sample without the series** — a path no longer measured — the alert
  **resolves**, with "series no longer reported".
- **The rule was removed** — the alert resolves, with "rule removed".
- **No newer usable sample** — the target went quiet, its sample is unusable,
  its data was deleted, or the read came back empty — the alert is **held** as
  it was, staleness alerts included. Missing data is never taken as recovery;
  whether a target has gone quiet is the staleness rule's question, so a host
  that stops reporting raises `probe-stale` rather than resolving its disk
  alert. A run that reads no usable samples at all while alerts are active logs
  a warning.
- **Held for longer than `forgetAfter`** (default `7d`) since its last sample —
  a decommissioned host — the alert resolves, with "no data for …". This applies
  only while other samples are being read: when nothing at all can be read the
  source is broken, not the targets, and every alert is held.

## Routes

Routes decide which notifiers each transition goes to. They are tried in order
and the **first match wins**; a route with no `match` matches everything, so put
it last as the default. Every condition in `match` must hold:

| Field      | Matches                                                  |
| ---------- | -------------------------------------------------------- |
| `severity` | `warn` or `crit`                                         |
| `kind`     | `firing`, `changed`, `reminder`, or `resolved`           |
| `rule`     | Rule name                                                |
| `probe`    | Probe type                                               |
| `target`   | Host name or cluster id                                  |
| `labels`   | Series labels that must all be present with these values |

```json
[
  { "match": { "kind": "resolved" }, "notify": ["webhook-ops"] },
  {
    "match": { "severity": "crit" },
    "notify": ["pushover-oncall", "webhook-ops"]
  },
  {
    "match": { "labels": { "path": "/var/lib/postgresql" } },
    "notify": ["webhook-db"]
  },
  { "notify": ["webhook-ops"] }
]
```

A transition no route matches is still recorded, with an empty `notify` list.
Notifier names are free text: they are what your workflow's notifier steps look
for.

## Output

The `state` resource (instance `current`) holds every pending and firing alert:

```json
{
  "schema": "ehazlett.alert.state/v1",
  "evaluatedAt": "2026-11-11T17:20:41.006Z",
  "alerts": [
    {
      "key": "[\"disk-full\",\"@ehazlett/probe/system\",\"web-01\",[[\"path\",\"/\"]]]",
      "rule": "disk-full",
      "probe": "@ehazlett/probe/system",
      "target": "web-01",
      "labels": { "path": "/" },
      "state": "firing",
      "severity": "crit",
      "value": 0.962,
      "threshold": 0.95,
      "summary": "system.filesystem.utilization {path=/} on web-01 is 0.962 (>= 0.95)",
      "breaches": 3,
      "activeSince": "2026-11-11T17:10:02.114Z",
      "firingSince": "2026-11-11T17:15:40.871Z",
      "lastSampleAt": "2026-11-11T17:20:02.530Z",
      "lastNotifiedAt": "2026-11-11T17:15:40.871Z"
    }
  ]
}
```

The `transitions` resource (instance `last-run`) holds the latest run's changes,
each with the alert's fields, its `kind`, `previousSeverity` for a `changed`,
and the `notify` list chosen by the routes. A run with nothing to say writes an
empty list, so a notifier step can guard on it directly. A step is skipped when
its guard is true, so the guard says "nothing for me":

```yaml
- name: notify-webhook
  guard: >-
    ${{ size(data.latest("alerts", "last-run").attributes.transitions.filter(t,
    "webhook-ops" in t.notify)) == 0 }}
  dependsOn:
    - step: evaluate
      condition:
        type: succeeded
```

Transition history is kept for the last 500 runs — about 42 hours on a 5-minute
schedule.

## Failure behaviour

Bad input is dropped as narrowly as possible and logged as a warning. A metric
or status entry that is malformed or not a finite number is dropped and the rest
of its sample kept; an alert whose own series was the dropped entry is held, not
resolved, so one bad value cannot make it flap. A sample with no usable probe,
target, or time is skipped. A sample dated more than five minutes ahead of the
evaluating host's clock is still evaluated — a host with a fast clock stays
visible, and is never judged stale — and a warning names it. `evaluate` fails,
writing nothing, when samples cannot be read at all.

Transitions are written before state, so if the state write fails the next run
repeats the transitions: that failure can cause a duplicate notification but not
a lost one. The guarantee stops there. `last-run` holds only the latest run, so
if a notifier step fails, or `evaluate` runs again before notifiers read it,
those transitions are not re-sent; the alert's state is unaffected and it is
still listed in `current`.

A previous state that cannot be read — written by an incompatible version — is
logged and replaced. Firing alerts then notify again, and alerts that had
cleared in the meantime never send their `resolved`.

Keep one `alert/rules` model per set of rules. Two models evaluating the same
samples each keep their own state and each notify.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
