# @ehazlett/node/inventory

Record what a node _is_: host name, operating system, distribution, kernel, CPU,
memory, and boot time. One `sync` method writes one record per host in a schema
that is the same on Linux and macOS, so a fleet of both can be listed, compared,
and checked for drift without platform-specific code.

Read-only: inventory never changes the node it describes. It records no load,
usage, or other moving figure — for those, use a probe such as
`@ehazlett/probe/system`.

Each `sync` writes a new version (so `collectedAt` shows the record is fresh),
but only `collectedAt` moves on an unchanged machine. `changedAt` is the time of
the last sync at which any other fact differed — an upgrade, a new kernel, a
reboot, more memory — so "what changed, and when" is one field, not a diff of
versions.

## Install

```sh
swamp extension pull @ehazlett/node/inventory
```

## Use

```sh
swamp model create @ehazlett/node/inventory host-inventory
swamp model method run host-inventory sync
swamp data query 'modelName == "host-inventory"' --select content
```

To inventory a fleet, run `sync` on each worker; each host writes its own
instance of the `host` resource, named after its host name. Host names are the
identity, so two hosts sharing a name (`localhost`, a stock image's default)
overwrite each other. The instance name keeps `A–Z a–z 0–9 . _ -` and replaces
anything else with `-` (the record's `hostname` keeps the real name, and a
warning is logged).

On macOS the host name is the configured `HostName` if an administrator set one
(`scutil --set HostName`), else the Bonjour name (`LocalHostName.local`, e.g.
`studio.local`). The kernel's own name is not used there: with no `HostName`,
macOS takes it from DHCP or reverse DNS, so a laptop changing networks would
appear as a new host. If `scutil` cannot name the Mac, `sync` fails rather than
file the record under a different name.

Read one host's facts from a workflow or another model:

```yaml
${{ data.latest("host-inventory", "web-01").attributes.distroVersion }}
```

A host's record is kept until you delete it, so a retired or renamed host stays
listed. Remove it with:

```sh
swamp data delete host-inventory web-01
```

## Configuration

| Argument           | Default | Meaning                                        |
| ------------------ | ------- | ---------------------------------------------- |
| `commandTimeoutMs` | `10000` | Upper bound on any single command or file read |

## Output

Each record follows `ehazlett.node.inventory/v1`:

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
| `changedAt`         | when a fact above last changed                       | the same                                         |

`distroVersion` is the release as each distribution numbers it, so its
granularity varies: Debian `13`, Ubuntu `24.04`, RHEL `9.4`. Compare
`distroVersionFull` to see point releases: on Debian it comes from
`DEBIAN_VERSION_FULL` or `/etc/debian_version`, elsewhere from the os-release
`VERSION` when that extends `VERSION_ID`. Rolling distributions such as Arch
have neither, so both are null.

`cpuCount` is the machine's, not the swamp process's: CPU affinity or a
container's CPU quota does not change it. `arch` is the architecture of the
swamp runtime, so a Mac running an x86_64 swamp under Rosetta reports `x86_64`.
Most ARM Linux kernels do not name the CPU in `/proc/cpuinfo`; `lscpu` decodes
it instead, and where it cannot (some virtual machines) or is not installed, the
model is null rather than an error.

The kernel derives boot time from the wall clock, so a clock step — NTP, or a
virtual machine resumed after its host slept — moves it without a reboot. A boot
time within 60 seconds of the previous record's is treated as the same boot and
keeps the previous value.

## Commands run

| Platform | Commands                                                                                                                                                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux    | `cat` of `/etc/os-release` (or `/usr/lib/os-release`), `/etc/debian_version` (Debian 12 and older), `/proc/stat`, `/proc/cpuinfo`, `/sys/devices/system/cpu/online`; `lscpu`             |
| macOS    | `/usr/sbin/scutil --get HostName`, `/usr/sbin/scutil --get LocalHostName`, `/usr/bin/sw_vers`, `/usr/sbin/sysctl -n` of `machdep.cpu.brand_string`, `hw.logicalcpu`, and `kern.boottime` |

Files are read through `cat` because swamp does not grant extensions direct
reads of `/proc`. Every command runs without a shell, with fixed arguments,
under the `C.UTF-8` locale (`C` on macOS) with message translation off, and is
killed after `commandTimeoutMs`. Nothing needs root.

## Failure behaviour

A fact that cannot be read — a missing file, a command that fails or times out,
a value too long to be real — is listed in the record's `errors` array (in field
order, so the same failure reads the same way every run) and logged as a
warning. The fact keeps its last known value from the previous record, or is
`null` if there is none, and a failed read is not a change: `changedAt` moves
neither when a read fails nor when it recovers. The record is still written: a
host that reports nine facts of ten is better known than one that reports none.
A boot time in the future is treated as unreadable rather than recorded.

`sync` fails, and writes nothing, on an operating system other than Linux or
macOS, or when the host name cannot be determined, since the host name is the
record's identity.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
