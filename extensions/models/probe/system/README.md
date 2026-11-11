# @ehazlett/probe/system

A read-only host probe for swamp. One `sample` method measures CPU utilization,
load, memory, swap, and the disk and inode usage of the paths you configure,
then writes a single normalized sample per host. Linux and macOS, x86_64 and
aarch64, with the same output shape on every platform.

The probe never changes the host it observes and needs no privileges: it reads
`/proc/stat` on Linux (with `cat`), runs `top` on macOS, and runs `df` on both.

## Install

```sh
swamp extension pull @ehazlett/probe/system
```

## Use

Create a model. With no arguments it measures the filesystem containing `/`:

```sh
swamp model create @ehazlett/probe/system host-probe
```

Or name the paths to measure. Each path's _containing_ filesystem is reported,
labelled with the path (and an optional `label`):

```sh
swamp model create @ehazlett/probe/system host-probe \
  --global-arg 'filesystems=[{"path":"/"},{"path":"/var/lib/postgresql","label":"db"},{"path":"/tank","label":"pool"}]'
```

Take a sample and read it back:

```sh
swamp model method run host-probe sample
swamp data query 'modelName == "host-probe"' --select content
```

Run it across many hosts by dispatching the same model to each worker; each host
writes its own data instance, named after its host name. Host names are the
identity, so two hosts sharing a name (`localhost`, a stock image's default)
overwrite each other, and a host whose name changes starts a new instance. The
instance name keeps `A–Z a–z 0–9 . _ -` and replaces anything else with `-` (the
sample's `target` keeps the real name, and a warning is logged).

A path that does not exist on a host is reported as a status of `unknown`, not
as an error, so one path list can serve a mixed fleet.

A path that exists but is not mounted — an empty `/tank` directory while the
pool is exported — is silently measured as its parent filesystem by `df`. Set
`expectMount: true` on paths that must be mount points; when one is not, or the
path does not exist at all, the probe reports a `crit` status and no capacity
figures for it, instead of the parent's. Symlinks are resolved first, so a
symlink to a mount point counts as mounted:

```sh
swamp model create @ehazlett/probe/system nas-probe \
  --global-arg 'filesystems=[{"path":"/"},{"path":"/tank","label":"pool","expectMount":true}]'
```

> **macOS:** `/` is the sealed, read-only system volume and is almost always
> nearly empty. User data lives on `/System/Volumes/Data` — measure that path to
> see how full a Mac really is.

## Configuration

| Argument           | Default           | Meaning                                                                            |
| ------------------ | ----------------- | ---------------------------------------------------------------------------------- |
| `filesystems`      | `[{"path": "/"}]` | Absolute paths to measure, each with an optional `label` and `expectMount`         |
| `cpuWindowMs`      | `1000`            | Window over which CPU utilization is measured; whole seconds on macOS (rounded up) |
| `commandTimeoutMs` | `10000`           | Upper bound on any one command, so `df` on a hung network mount cannot stall a run |

The `sample` method also accepts a `filesystems` input that overrides the
configured paths for a single run. A path listed twice is measured once, with
the first entry's label.

## Output

Each sample follows the `ehazlett.probe.sample/v1` contract shared by every
`@ehazlett/probe/*` extension:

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

Metric names follow OpenTelemetry semantic conventions. Ratios are 0–1.

| Metric                                 | Unit      | Labels                                          |
| -------------------------------------- | --------- | ----------------------------------------------- |
| `system.cpu.utilization`               | `1`       |                                                 |
| `system.cpu.logical.count`             | `{cpu}`   |                                                 |
| `system.cpu.load_average.{1m,5m,15m}`  | `1`       |                                                 |
| `system.memory.limit`                  | `By`      |                                                 |
| `system.memory.usage`                  | `By`      | `state`: `used`, `available`                    |
| `system.memory.utilization`            | `1`       | `state`: `used`                                 |
| `system.paging.usage`                  | `By`      | `state`: `used`, `free` (only when swap exists) |
| `system.paging.utilization`            | `1`       | (only when swap exists; Linux only)             |
| `system.filesystem.limit`              | `By`      | `path`, `label`, `device`, `mountpoint`         |
| `system.filesystem.usage`              | `By`      | as above, plus `state`: `used`, `free`          |
| `system.filesystem.utilization`        | `1`       | as above                                        |
| `system.filesystem.inodes.usage`       | `{inode}` | as above, plus `state`: `used`, `free`          |
| `system.filesystem.inodes.utilization` | `1`       | as above                                        |

Filesystem utilization is `used / (used + free)`, matching `df`'s own capacity
figure. `used` plus `free` is often less than `limit`: on ext4 the difference is
blocks reserved for root, and on APFS, ZFS, and btrfs it is space taken by other
volumes or datasets sharing the same pool. That difference is not reported as a
state of its own, because no one name fits it everywhere. An over-full
filesystem (negative available space) reports utilization `1` and `free` `0`. A
filesystem with no capacity at all, such as `/proc`, reports its zero sizes but
no utilization, since `0` would read as an empty disk. Memory `used` is
`total − available`. Inode metrics are omitted for filesystems without fixed
inodes — btrfs on Linux, autofs and similar on macOS — and for macOS `devfs`,
whose inode table always reads as full.

Swap utilization is not reported on macOS: macOS grows its swap files on demand,
so used-over-total sits near 1 on a healthy machine and would mislead a
threshold. Swap usage in bytes is still reported.

Inside a container, CPU and memory figures describe the whole host (they come
from `/proc/stat` and the kernel's memory counters), while
`system.cpu.logical.count` may reflect the container's CPU limit.

Statuses a sample can carry:

| Status                        | State       | Meaning                                                          |
| ----------------------------- | ----------- | ---------------------------------------------------------------- |
| `system.filesystem.present`   | `unknown`   | The path does not exist on this host                             |
| `system.filesystem.collected` | `unknown`   | The path could not be measured (timeout, error); see `detail`    |
| `system.filesystem.mounted`   | `ok`/`crit` | With `expectMount`: whether the path exists and is a mount point |

Every status is labelled with the path, so a rule keyed on one mount sees that
mount's failure rather than a series that silently stops.

## Commands run

The probe spawns no shell. These are the only processes it starts, with the
configured path passed as a single argument after `--`, so it can never be read
as an option. Paths must be absolute; anything else is rejected before `df`
runs.

| Platform | Command                      | Purpose             |
| -------- | ---------------------------- | ------------------- |
| Linux    | `cat -- /proc/stat`          | CPU utilization     |
| macOS    | `top -l 2 -n 0 -s <seconds>` | CPU utilization     |
| both     | `df -Pk -- <path>`           | Filesystem capacity |
| both     | `df -Pi -- <path>`           | Inode usage         |

On Linux, `/proc/stat` is read twice, `cpuWindowMs` apart; it is read through
`cat` because Deno requires full permissions to read `/proc` directly. With
`expectMount`, the path's symlinks are resolved (`realpath`) and compared with
the mount point `df` reports. Commands run under `LC_ALL=C.UTF-8` on Linux and
`LC_ALL=C` on macOS, so messages are never localized and non-ASCII mount names
are not escaped. At most four paths are measured at once.

When a command outlives `commandTimeoutMs` it is sent `SIGKILL` and abandoned:
the sample records the timeout, reports the path as
`system.filesystem.collected: unknown`, and moves on. Each hung path costs at
most `commandTimeoutMs` per run; the other paths, CPU, and memory are measured
as usual.

On Linux a `df` waiting on a dead NFS server (hard mount, NFSv4) is killable, so
`SIGKILL` reaps it and nothing is left behind; this was tested against a stopped
NFS server on Debian 13. Some waits survive even `SIGKILL` — a wedged block
device, a misbehaving kernel filesystem driver — and such a `df` lingers until
the kernel lets it go, though it can no longer stall the sample. While it
lingers, later runs in the same process refuse to start another for the same
path, so a path that stays wedged holds one stuck `df`, not one per run. A
worker that starts a fresh process for every run gets no such protection: each
run there can leave one more.

## Failure behaviour

A sample is written whenever anything could be measured. Whatever could not be —
a `df` that timed out, a CPU read that failed — is listed in the sample's
`errors` array and logged as a warning, and the rest of the sample stands. The
method fails, and writes nothing, only when nothing at all could be collected or
the platform is unsupported.

## Staleness

Each host's sample is kept indefinitely as that host's latest. A host that stops
reporting — decommissioned, or its worker down — keeps showing its last sample,
so consumers should judge freshness from `collectedAt` rather than from the
sample's existence.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
