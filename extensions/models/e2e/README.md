# @ehazlett/e2e

**Test-only helpers that the end-to-end suites of `@ehazlett/vm` and the
packages built on it (network/overlay, volume/strata, lb, nox) run on a test
host.**

> **Test hosts only, never a fleet host.** These methods change the host on
> purpose: they block its network traffic, break a network move, and rename its
> directories. Run them only on a dedicated test host (a swamp worker labelled
> `e2e: vm`), never on a host that runs real VMs.

## Overview

The end-to-end suites in [`@ehazlett/vm`](../vm/README.md) and the packages
built on it need a few things on the test host that no real package should do:
check that the host can't reach a nox server (or block it from one), watch VMs
across a change, measure loss and round-trip times to a guest or from inside one
(to check overlay QoS), make a host move fail part way, and put a host back on
its old layout. `@ehazlett/e2e/testhost` does those things, and nothing else.

This package holds only the testhost. The suites themselves ship with the
package they test, under its `workflows/e2e/` (see [Who uses it](#who-uses-it)),
and each of those packages depends on this one.

You don't run it by hand. The suites call it as workflow steps placed on the
test host's worker. Pulling any package with suites (vm, for one) installs it.
See [vm's End-to-end suites](../vm/README.md#end-to-end-suites) to set up a test
host and run the suites.

## Quick start

```sh
# Installed with vm
swamp extension pull @ehazlett/vm

# Run a suite that uses it, on a test worker
swamp workflow run @ehazlett/vm/e2e-nonox --input host=e2e-1
```

## Examples

### Call it from a suite

A step placed on the test host, as `@ehazlett/vm/e2e-nonox` does:

```yaml
- name: host
  target: ${{ inputs.host }}
  labels: { e2e: vm }
  task:
    type: behavior
    behaviorType: "@ehazlett/e2e/testhost"
    behaviorName: ${{ "testhost-" + inputs.host }}
    methodName: noxCheck
    globalArgs:
      worker: ${{ inputs.host }}
    inputs:
      urls: ${{ inputs.noxUrls }}
```

## Reference

### Methods

| Method                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `noxCheck`                 | Reports whether nox-bootstrap or nox's console agent is on the host, and whether each of `urls` accepts a TCP connection. `noxFree` is the answer                                                                                                                                                                                                                                                                                                                                                                                |
| `isolate`, `release`       | Block the host's traffic to the addresses of `urls` (at least one) with an nft table of its own, `inet e2e_nonox`, replaced whole each time; `release` removes it                                                                                                                                                                                                                                                                                                                                                                |
| `watch`, `watchStop`       | Ping each of `targets` (`name`, `ip`) five times a second from a transient unit `e2e-ping-<name>`, and record each of `vms`' VMM process. `watchStop` reports lost pings per target and whether every VM kept its process                                                                                                                                                                                                                                                                                                        |
| `probe`                    | Wait (up to `waitSeconds`, 180) for `ip` to answer, then ping it `count` times (100), `interval` seconds apart (0.05), and record loss and round-trip times as `probe-<name>`. The host's pings cross the overlay bridge both ways, so a guest's QoS link profile shows in them. With `vsockSocket` (a guest's vm record's) the pings go from inside that guest, through its nox-agent's exec (guests without `ping`, such as Ubuntu's minimal images, get an ICMP echo from python3), so a path between two VMs can be measured |
| `breakMove`, `unbreakMove` | Put a file where a NAT `network`'s new unit drop-in directory goes, so `vm/host install` fails part way through moving it and undoes its changes; `unbreakMove` removes only that file                                                                                                                                                                                                                                                                                                                                           |
| `resetOldLayout`           | On an empty host (no VM or network units or directories), move vm's paths and names back to the ones nox used (`/var/lib/nox`, `/opt/nox`, `90-nox.conf`) and remove vm's unit templates                                                                                                                                                                                                                                                                                                                                         |

The one global argument, `worker`, records the test host's worker name; it is
informational.

### Who uses it

| Package                                                 | Suites that call the testhost                                                               | Methods                                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [`@ehazlett/vm`](../vm/README.md)                       | `@ehazlett/vm/e2e-nonox`, `@ehazlett/vm/e2e`                                                | `noxCheck`, `isolate` (e2e-nonox); `release` (e2e)                                   |
| [`@ehazlett/volume/strata`](../volume/strata/README.md) | `@ehazlett/volume/strata/e2e`                                                               | `release`, after running `@ehazlett/vm/e2e-nonox`                                    |
| [`@ehazlett/lb`](../lb/README.md)                       | `@ehazlett/lb/e2e`                                                                          | `release`, after running `@ehazlett/vm/e2e-nonox`                                    |
| [`@ehazlett/nox`](../nox/README.md)                     | `@ehazlett/e2e/qos` (overlay link profiles and path rules, for `@ehazlett/network/overlay`) | `probe`                                                                              |
| [`@ehazlett/nox`](../nox/README.md)                     | `@ehazlett/e2e/upgrade-setup`, `@ehazlett/e2e/upgrade` (in-place upgrade from nox's layout) | `resetOldLayout` (setup); `watch`, `watchStop`, `breakMove`, `unbreakMove` (upgrade) |

nox's suites are named `@ehazlett/e2e/...` but ship with nox, not with this
package.

### Commands it runs

`nft` (`isolate`, `release`), `getent` (for names DNS doesn't resolve, such as
`/etc/hosts` entries), `systemd-run`, `systemctl` and `ping` (`watch`, `probe`),
`ping` or `python3` inside a guest through its nox-agent's exec (`probe` with
`vsockSocket`), and `systemctl daemon-reload` (`resetOldLayout`). Every argument
comes from validated inputs: URLs, IPv4 addresses, and names matching
`[a-z0-9-]`.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
