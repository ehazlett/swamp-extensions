# @ehazlett/probe/system

**Measure a host's CPU, memory, swap and disk usage, and record it in swamp.**

## Overview

`probe/system` answers the question "how busy and how full is this machine?" Its
one method, `sample`, reads CPU utilization, load average, memory, swap, and the
disk and inode usage of the paths you choose. It writes the result as a single
sample for that host.

The probe is read-only. It changes nothing on the host and needs no special
privileges. It works on Linux and macOS, on both x86_64 and Apple silicon/ARM,
and its output looks the same on every platform. That makes it the usual first
step of a monitoring pipeline: probe a host, check the sample with
[`@ehazlett/alert/rules`](../../alert/rules/README.md), then send any alerts
with [`@ehazlett/notify/webhook`](../../notify/webhook/README.md) or
[`@ehazlett/notify/pushover`](../../notify/pushover/README.md).

To watch a fleet, run the same behavior on each host's swamp worker. Each host
keeps its own sample, named after its host name.

## Quick start

```sh
# Install the extension
swamp extension pull @ehazlett/probe/system

# Create a behavior. With no arguments it measures the filesystem holding /
swamp behavior create @ehazlett/probe/system host-probe

# Take a sample
swamp behavior run host-probe sample

# Read it back
swamp data query 'behavior("host-probe")' --select content
```

## Examples

### Watch specific disks

List the paths to measure. Each path reports the filesystem that contains it,
labelled with the path and an optional `label`:

```sh
swamp behavior create @ehazlett/probe/system db-probe \
  --global-arg 'filesystems=[{"path":"/"},{"path":"/var/lib/postgresql","label":"db"}]'
```

### Catch a disk that isn't mounted

If a mount point is just an empty directory (say a ZFS pool was exported), `df`
quietly measures the parent filesystem instead. Set `expectMount: true` and the
probe reports a `crit` status for that path:

```sh
swamp behavior create @ehazlett/probe/system nas-probe \
  --global-arg 'filesystems=[{"path":"/"},{"path":"/tank","label":"pool","expectMount":true}]'
```

### Measure a different path for one run

```sh
swamp behavior run host-probe sample --input 'filesystems=[{"path":"/tmp"}]'
```

### See how full a Mac really is

On macOS, `/` is the sealed system volume and always looks nearly empty. User
data lives on `/System/Volumes/Data`:

```sh
swamp behavior create @ehazlett/probe/system mac-probe \
  --global-arg 'filesystems=[{"path":"/System/Volumes/Data","label":"data"}]'
```

## Reference

### Arguments

| Argument           | Default           | Meaning                                                                       |
| ------------------ | ----------------- | ----------------------------------------------------------------------------- |
| `filesystems`      | `[{"path": "/"}]` | Absolute paths to measure, each with an optional `label` and `expectMount`    |
| `cpuWindowMs`      | `1000`            | How long CPU utilization is measured over (macOS rounds up to whole seconds)  |
| `commandTimeoutMs` | `10000`           | Longest any one command may run, so a hung network mount can't stall a sample |

The `sample` method also takes a `filesystems` input, which replaces the
configured paths for that run only. A path listed twice is measured once.

### Output

Each sample follows the `ehazlett.probe.sample/v1` format that every
`@ehazlett/probe/*` package shares:

```json
{
  "schema": "ehazlett.probe.sample/v1",
  "probe": "@ehazlett/probe/system",
  "target": "web-01",
  "collectedAt": "2026-11-11T13:28:04.512Z",
  "metrics": [
    { "name": "system.cpu.utilization", "value": 0.197, "unit": "1" },
    {
      "name": "system.filesystem.utilization",
      "value": 0.043,
      "unit": "1",
      "labels": { "path": "/", "device": "/dev/sda1", "mountpoint": "/" }
    }
  ],
  "status": [
    {
      "name": "system.filesystem.present",
      "state": "unknown",
      "detail": "path does not exist on this host",
      "labels": { "path": "/tank", "label": "pool" }
    }
  ]
}
```

Metric names follow OpenTelemetry conventions. Ratios run from 0 to 1.

| Metric                                 | Unit      | Labels                                        |
| -------------------------------------- | --------- | --------------------------------------------- |
| `system.cpu.utilization`               | `1`       |                                               |
| `system.cpu.logical.count`             | `{cpu}`   |                                               |
| `system.cpu.load_average.{1m,5m,15m}`  | `1`       |                                               |
| `system.memory.limit`                  | `By`      |                                               |
| `system.memory.usage`                  | `By`      | `state`: `used`, `available`                  |
| `system.memory.utilization`            | `1`       | `state`: `used`                               |
| `system.paging.usage`                  | `By`      | `state`: `used`, `free` (only if swap exists) |
| `system.paging.utilization`            | `1`       | Linux only, and only if swap exists           |
| `system.filesystem.limit`              | `By`      | `path`, `label`, `device`, `mountpoint`       |
| `system.filesystem.usage`              | `By`      | as above, plus `state`: `used`, `free`        |
| `system.filesystem.utilization`        | `1`       | as above                                      |
| `system.filesystem.inodes.usage`       | `{inode}` | as above, plus `state`: `used`, `free`        |
| `system.filesystem.inodes.utilization` | `1`       | as above                                      |

A sample can also carry these statuses, each labelled with its path:

| Status                        | State       | Meaning                                                        |
| ----------------------------- | ----------- | -------------------------------------------------------------- |
| `system.filesystem.present`   | `unknown`   | The path doesn't exist on this host                            |
| `system.filesystem.collected` | `unknown`   | The path couldn't be measured (timeout or error); see `detail` |
| `system.filesystem.mounted`   | `ok`/`crit` | With `expectMount`: whether the path is a mount point          |

A missing path is a status, not an error, so one path list can serve a mixed
fleet.

### How the numbers are computed

- **Disk utilization** is `used / (used + free)`, the same figure `df` shows.
  `used + free` is often less than the total: ext4 reserves blocks for root, and
  APFS, ZFS and btrfs share a pool between volumes. A filesystem that is over
  full reports utilization `1`. One with no capacity at all, such as `/proc`,
  reports no utilization rather than a misleading `0`.
- **Memory used** is `total − available`.
- **Inode metrics** are left out for filesystems without fixed inodes (btrfs,
  autofs) and for macOS `devfs`.
- **Swap utilization** isn't reported on macOS, which grows swap on demand, so
  the ratio sits near 1 on a healthy Mac. Swap bytes are still reported.
- **Inside a container**, CPU and memory describe the whole host, while the CPU
  count may reflect the container's limit.

### Host names

Each host's sample is named after its host name, cleaned to `A–Z a–z 0–9 . _ -`
(the sample's `target` keeps the real name). Two hosts with the same name, such
as `localhost`, overwrite each other. A host that is renamed starts a new
sample.

A host that stops reporting keeps its last sample. Judge freshness from
`collectedAt`, not from whether a sample exists.

### Commands it runs

The probe starts no shell. These are the only commands it runs, with paths
passed after `--` so they can never be read as options. Paths must be absolute.

| Platform | Command                      | Purpose         |
| -------- | ---------------------------- | --------------- |
| Linux    | `cat -- /proc/stat`          | CPU utilization |
| macOS    | `top -l 2 -n 0 -s <seconds>` | CPU utilization |
| both     | `df -Pk -- <path>`           | Disk capacity   |
| both     | `df -Pi -- <path>`           | Inode usage     |

With `expectMount`, symlinks are resolved first, so a symlink to a mount point
counts as mounted. At most four paths are measured at once.

### When something fails

A sample is written whenever anything could be measured. Anything that couldn't
be, such as a `df` that timed out, is listed in the sample's `errors` and logged
as a warning. The method fails only when nothing could be collected, or the
platform isn't supported.

A command that runs past `commandTimeoutMs` is killed and that path is marked
`collected: unknown`. A `df` stuck on a dead NFS server is killed cleanly. A few
kernel waits (a wedged block device, for example) survive even `SIGKILL`; such a
`df` lingers until the kernel releases it, and later runs in the same process
won't start another one for that path.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
