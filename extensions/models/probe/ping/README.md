# @ehazlett/probe/ping

**Ping a group of hosts: which answer, how many packets get lost, and how long
the round trip takes.**

## Overview

`probe/ping` answers "is this host up, and is the network to it healthy?" Its
one method, `sample`, pings every host you list from the machine it runs on, and
records for each one:

- **whether it answers** (`ping.reply`);
- **packet loss** (`ping.packet_loss`, from 0 to 1);
- **round-trip time** (`ping.rtt.avg` and `ping.rtt.max`, in seconds).

The probe is read-only and needs no root. It uses the `ping` command of the
system, which macOS has and most Linux distributions install (`iputils-ping` on
Debian and Ubuntu).

Samples use the shared `ehazlett.probe.sample/v1` format, so the usual pipeline
applies: probe, check the sample with
[`@ehazlett/alert/rules`](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/alert/rules/README.md),
and deliver alerts with
[`@ehazlett/notify/pushover`](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/notify/pushover/README.md)
or
[`@ehazlett/notify/webhook`](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/notify/webhook/README.md).

## Quick start

```sh
# Install the extension
swamp extension pull @ehazlett/probe/ping

# Create a behavior listing the hosts to ping
swamp behavior create @ehazlett/probe/ping web-ping \
  --global-arg target=web \
  --global-arg 'hosts=["web-01","web-02"]' \
  --global-arg domain=example.com

# Ping them
swamp behavior run web-ping sample

# Read the result
swamp data query 'behavior("web-ping")' --select content
```

## Examples

### Alert when a host is down, and when packets get lost

A status rule reports a host that doesn't answer, and a threshold rule its
packet loss. With `for: 2` the loss must be there in two samples in a row, so
one short disturbance stays quiet. The staleness rule reports that nobody is
pinging:

```sh
swamp behavior create @ehazlett/alert/rules ping-alerts \
  --global-arg 'sources=["web-ping"]' \
  --global-arg 'rules=[
    {"name":"host-down","status":"ping.reply","unknownAs":"crit"},
    {"name":"packet-loss","metric":"ping.packet_loss","warn":0.2,"crit":0.5,"for":2},
    {"name":"ping-stale","staleAfter":"30m"}
  ]' \
  --global-arg 'routes=[{"notify":["pushover-ping"]}]'
```

Then run `web-ping sample`, `ping-alerts evaluate` and the notifier from a
scheduled workflow; the
[`alert/rules` README](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/alert/rules/README.md#run-the-whole-pipeline-on-a-schedule)
has the full probe → evaluate → notify workflow.

### Measure small losses

Loss can't be finer than one packet: with the default 10 packets, the smallest
loss is 10%. Send more to see less, and further apart to cover more time. This
takes about 30 seconds and sees 2%:

```sh
swamp behavior create @ehazlett/probe/ping uplink-ping \
  --global-arg target=uplink \
  --global-arg 'hosts=["192.0.2.1"]' \
  --global-arg count=50 \
  --global-arg intervalMs=600
```

## Reference

### Arguments

| Argument         | Default | Meaning                                                                    |
| ---------------- | ------- | -------------------------------------------------------------------------- |
| `target`         |         | Name of this group of hosts; the sample's target                           |
| `hosts`          |         | Host names or IPv4 addresses, each once; at least one                      |
| `domain`         |         | Appended to every host for its address: `web-01` becomes `web-01.<domain>` |
| `count`          | `10`    | Packets sent to each host (1–100)                                          |
| `intervalMs`     | `200`   | Time between two packets to one host; at least 200                         |
| `replyTimeoutMs` | `2000`  | How long to wait for a reply; rounded up to whole seconds on Linux         |
| `concurrency`    | `16`    | Hosts pinged at once (1–64)                                                |

`sample` takes no inputs. A host gets `count × intervalMs + replyTimeoutMs`, and
10 seconds more for a slow name lookup, before its ping is ended.

### Output

One sample for the whole group, stored as a `sample` instance named after the
target (characters outside `A-Za-z0-9._-` become `-`). Each host has its own
series, with the label `host`:

```json
{
  "schema": "ehazlett.probe.sample/v1",
  "probe": "@ehazlett/probe/ping",
  "target": "web",
  "collectedAt": "2027-01-01T12:00:04.512Z",
  "metrics": [
    {
      "name": "ping.packet_loss",
      "value": 0.1,
      "unit": "1",
      "labels": { "host": "web-01" }
    },
    {
      "name": "ping.rtt.avg",
      "value": 0.000181,
      "unit": "s",
      "labels": { "host": "web-01" }
    },
    {
      "name": "ping.rtt.max",
      "value": 0.00025,
      "unit": "s",
      "labels": { "host": "web-01" }
    }
  ],
  "status": [
    {
      "name": "ping.reply",
      "state": "ok",
      "detail": "9 of 10 replies from web-01.example.com",
      "labels": { "host": "web-01" }
    },
    {
      "name": "ping.reply",
      "state": "crit",
      "detail": "0 of 10 replies from web-02.example.com",
      "labels": { "host": "web-02" }
    }
  ]
}
```

| Name               | Kind   | Meaning                                                                                    |
| ------------------ | ------ | ------------------------------------------------------------------------------------------ |
| `ping.reply`       | status | `ok` with at least one reply, `crit` with none, `unknown` when the host couldn't be pinged |
| `ping.packet_loss` | metric | Share of the packets without a reply, 0 to 1                                               |
| `ping.rtt.avg`     | metric | Average round trip, in seconds                                                             |
| `ping.rtt.max`     | metric | Longest round trip, in seconds                                                             |

**A host that doesn't answer at all has no metrics**, only `ping.reply` as
`crit`. So an outage is one alert, not a second one for 100% packet loss.

### When something fails

A host is `unknown` when `ping` gave no result for it: its name doesn't resolve,
or the ping had to be ended. The sample's `errors` says why, and the other hosts
are still recorded. The method fails only when there is no `ping` command, the
platform isn't supported, or the sample can't be written.

### Limits

- On macOS, `ping` uses IPv4 only. On Linux, a name with only an IPv6 address
  works too; an IPv6 address itself is not accepted in `hosts`.
- Many hosts and firewalls limit how many pings they answer, which looks like
  packet loss. Raise `intervalMs` for those.

### Command it runs

`ping -n -c <count> -i <seconds> -W <timeout> <address>`, without a shell. Host
names can't start with a dash, so they are never read as options.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
