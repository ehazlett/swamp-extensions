# @ehazlett/node/inventory

**Record what a machine is (its OS, distribution, kernel, CPU, memory and boot
time) so you can list and compare a fleet.**

## Overview

`node/inventory` answers "what is this machine running?" Its one method, `sync`,
reads the host name, operating system, distribution and version, kernel, CPU
model and count, physical memory and boot time. It writes one record per host.
Linux and macOS records have the same shape, so you can compare a mixed fleet
without platform-specific code.

The record also tells you when something changed. Every `sync` writes a fresh
record with a new `collectedAt`, but `changedAt` moves only when a fact really
changed, such as an upgrade, a new kernel, a reboot or more memory. "What
changed, and when" is one field, not a diff between versions.

Inventory is read-only. It changes nothing on the host and needs no special
privileges. It records facts, not moving figures: for CPU load, memory use and
disk space, use [`@ehazlett/probe/system`](../../probe/system/README.md). To act
on a host, see [`@ehazlett/node/services`](../services/README.md) and
[`@ehazlett/node/packages`](../packages/README.md), which file their records
under the same host name.

To inventory a fleet, run `sync` on each host's swamp worker. Each host writes
its own record, named after its host name.

## Quick start

```sh
# Install the extension
swamp extension pull @ehazlett/node/inventory

# Create a behavior. It needs no arguments
swamp behavior create @ehazlett/node/inventory host-inventory

# Record this host
swamp behavior run host-inventory sync

# Read it back
swamp data query 'behavior("host-inventory")' --select content
```

## Examples

### Read one host's record

Each record is named after its host, so you can fetch a single host:

```sh
swamp data query 'behavior("host-inventory") && name == "web-01"' --select content
```

### Use a host's facts in a workflow

Reference a field from another behavior or a workflow step with a CEL
expression:

```yaml
${{ data.latest("host-inventory", "web-01").attributes.distroVersion }}
```

### Forget a retired host

A host's record stays until you delete it, so a retired or renamed host stays
listed. Remove it:

```sh
swamp data delete host-inventory web-01
```

### Allow more time on a slow host

Raise the limit on any one command or file read (the default is 10 seconds):

```sh
swamp behavior create @ehazlett/node/inventory slow-inventory \
  --global-arg commandTimeoutMs=30000
```

## Reference

### Arguments

| Argument           | Default | Meaning                                                    |
| ------------------ | ------- | ---------------------------------------------------------- |
| `commandTimeoutMs` | `10000` | Longest any one command or file read may run (1000–120000) |

`sync` takes no inputs.

### Output

Each record follows the `ehazlett.node.inventory/v1` format:

```json
{
  "schema": "ehazlett.node.inventory/v1",
  "hostname": "web-01",
  "os": "linux",
  "arch": "aarch64",
  "distroId": "debian",
  "distroVersion": "13",
  "distroVersionFull": "13.2",
  "distroName": "Debian GNU/Linux 13 (trixie)",
  "kernelVersion": "6.12.48+deb13-arm64",
  "cpuModel": "Cortex-A72",
  "cpuCount": 4,
  "memoryBytes": 8589934592,
  "bootedAt": "2026-11-01T09:00:00.000Z",
  "collectedAt": "2026-11-12T03:00:00.000Z",
  "changedAt": "2026-11-09T22:14:05.000Z"
}
```

| Field               | Linux                                                | macOS                                            |
| ------------------- | ---------------------------------------------------- | ------------------------------------------------ |
| `hostname`          | the kernel's host name                               | `HostName`, else `LocalHostName.local`           |
| `os`                | `linux`                                              | `darwin`                                         |
| `arch`              | `x86_64` or `aarch64`                                | `x86_64` or `aarch64`                            |
| `distroId`          | os-release `ID` (`debian`, `fedora`, `arch`)         | `macos`                                          |
| `distroVersion`     | os-release `VERSION_ID` (`13`, `24.04`, `9.4`)       | product version (`26.1`)                         |
| `distroVersionFull` | point release (`13.2`, `24.04.3`), else `VERSION_ID` | version and Rapid Security Response (`26.1 (a)`) |
| `distroName`        | os-release `PRETTY_NAME`, else `NAME`                | `macOS 26.1`                                     |
| `kernelVersion`     | `uname -r`                                           | the Darwin release (`25.1.0`)                    |
| `cpuModel`          | `/proc/cpuinfo` model name, else `lscpu`             | `machdep.cpu.brand_string`                       |
| `cpuCount`          | CPUs online (`/sys/devices/system/cpu/online`)       | `hw.logicalcpu`                                  |
| `memoryBytes`       | physical memory                                      | physical memory                                  |
| `bootedAt`          | `/proc/stat` `btime`                                 | `kern.boottime`                                  |
| `collectedAt`       | when this record was taken                           | the same                                         |
| `changedAt`         | when any fact above last changed                     | the same                                         |

A record may also carry an `errors` list (see
[When something fails](#when-something-fails)).

### Reading the fields

- **`distroVersion`** is the release as each distribution numbers it, so its
  detail varies: Debian `13`, Ubuntu `24.04`, RHEL `9.4`. Compare
  `distroVersionFull` to see point releases. On Debian it comes from
  `DEBIAN_VERSION_FULL` or `/etc/debian_version`; elsewhere from os-release
  `VERSION` when that extends `VERSION_ID`. Rolling distributions such as Arch
  have neither, so both are null.
- **`cpuCount`** is the machine's count. CPU affinity or a container's CPU quota
  doesn't change it.
- **`arch`** is the architecture of the swamp runtime, so a Mac running an
  x86_64 swamp under Rosetta reports `x86_64`.
- **`cpuModel`** is null rather than an error when it can't be found. Most ARM
  Linux kernels don't name the CPU in `/proc/cpuinfo`, so `lscpu` is tried; some
  virtual machines defeat both.
- **`bootedAt`** comes from the wall clock, so a clock step (NTP, or a VM
  resumed after its host slept) can move it without a reboot. A boot time within
  60 seconds of the previous record's counts as the same boot and keeps the
  previous value.

### Host names

The host name is the record's identity:

- Two hosts with the same name (`localhost`, or a stock image's default)
  overwrite each other.
- The record name keeps only `A–Z a–z 0–9 . _ -` and replaces anything else with
  `-`. The record's `hostname` field keeps the real name, and a warning is
  logged.
- On macOS the name is the `HostName` an administrator set
  (`scutil --set HostName`), else the Bonjour name (`LocalHostName.local`, such
  as `studio.local`). The kernel's own name isn't used: with no `HostName`,
  macOS takes it from DHCP or reverse DNS, so a laptop changing networks would
  look like a new host.

### Commands it runs

| Platform | Commands                                                                                                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux    | `cat` of `/etc/os-release` (or `/usr/lib/os-release`), `/etc/debian_version` (Debian 12 and older), `/proc/stat`, `/proc/cpuinfo`, `/sys/devices/system/cpu/online`; `lscpu` |
| macOS    | `scutil --get HostName`, `scutil --get LocalHostName`, `sw_vers`, `sysctl -n` of `machdep.cpu.brand_string`, `hw.logicalcpu` and `kern.boottime`                             |

Files are read with `cat` because swamp doesn't let extensions read `/proc`
directly. Every command runs without a shell, with fixed arguments under the
`C.UTF-8` locale (`C` on macOS), and is killed after `commandTimeoutMs`. Nothing
needs root.

### When something fails

A fact that can't be read (a missing file, a failed or timed-out command, a
value too long to be real, a boot time in the future) is listed in the record's
`errors` and logged as a warning. The fact keeps its value from the previous
record, or is `null` if there is none. A failed read is not a change:
`changedAt` moves neither when a read fails nor when it recovers. The record is
still written.

`sync` fails and writes nothing on an operating system other than Linux or
macOS, or when the host name can't be found (on macOS, when `scutil` can't name
the Mac), since the name is the record's identity.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
