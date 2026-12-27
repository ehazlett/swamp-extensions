# @ehazlett/e2e

**The end-to-end suites of `@ehazlett/vm` and the packages built on it
(network/overlay, volume/strata, gateway, lb, pki and nox), and the test-only
helpers they run on a test host.**

> **Test hosts only, never a fleet host.** The suites and the testhost change
> the host on purpose: they make VMs, bridges, nftables tables, units and edges,
> block the host's network traffic, break a network move, and rename its
> directories. Run them only on dedicated test hosts (swamp workers labelled
> `e2e: vm`), never on a host that runs real VMs, and through a serve that
> doesn't manage production hosts.

## Overview

Every e2e suite of the VM family ships here, as a workflow named
`@ehazlett/e2e/<name>`, and this package depends on the packages they test.
Those packages don't depend on it, so pulling `@ehazlett/vm` (or lb, strata,
nox) doesn't install the suites or the testhost. A package's own suites carry
its name (`vm-…`, `lb-…`, `volume-strata-…`); the suites across packages don't.

The suites also need a few things on the test host that no real package should
do: check that the host can't reach a nox server (or block it from one), watch
VMs across a change, measure loss and round-trip times to a guest or from inside
one (to check overlay QoS), make a host move fail part way, and put a host back
on its old layout. `@ehazlett/e2e/testhost` does those things, and nothing else.
You don't run it by hand: the suites call it as steps placed on the test host's
worker.

## Quick start

```sh
# Install the suites (pulls in vm, network/overlay, volume/strata, gateway, lb,
# pki and nox)
swamp extension pull @ehazlett/e2e

# Pick the test workers: only those labelled e2e: vm
swamp worker list --json

# Run a suite on one
swamp workflow run @ehazlett/e2e/vm-nonox --input host=e2e-1
```

## Examples

### Run vm's suite with migrations

```sh
swamp workflow run @ehazlett/e2e/vm --input host=e2e-1 --input hostB=e2e-2
```

### Run the suites across packages on two hosts

```sh
swamp workflow run @ehazlett/e2e/two-host --input hostA=e2e-1 --input hostB=e2e-2
```

### Run the Strata suite

```sh
swamp workflow run @ehazlett/e2e/volume-strata-standalone --input '{
  "host": "e2e-1", "instance": "ins_abc123",
  "strata": {"url": "https://strata.example.com", "source": "src_abc123"}}'
```

### Call the testhost from a suite

A step placed on the test host, as `@ehazlett/e2e/vm-nonox` does:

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

## Test hosts

A test host is a Linux host with `/dev/kvm`, x86_64 or aarch64 (a VM will do,
where its own host gives it nested virtualization), running a worker labelled
`e2e: vm`. The suites never create one. Bind the label to the worker's token and
reserve it on the serve (`reserved-worker-labels: [e2e]` in `serve.yaml`, then
restart), so no other worker can take test work:

```sh
swamp worker token create e2e-1 --duration 720h --label e2e=vm
```

- Every suite but `gateway-access` runs `vm-preflight` first. On a small disk,
  lower `minDiskGb` (default 20). `hostB` must have the same architecture;
  without it migrations are skipped.
- Resources are named `e2e-<first 8 characters of the run id>-...` (or the
  `prefix` input). The last job tears them down even after a failure.
  `keep: true` skips it. A cancelled or crashed run leaves them: clean up with
  the suite's teardown and the prefix, or run `@ehazlett/e2e/sweep`.
- One run per host at a time: the NAT subnets have fixed defaults.
- Local mode (`host: local`, `local: true`) runs the steps on the machine
  running swamp. Only from a local swamp (never through a serve), as root, on
  Linux with `/dev/kvm`, and only on a machine you are happy to change.
- The standalone suites (`vm`, `vm-nonox`, `lb-standalone`,
  `volume-strata-standalone`) check that the hosts can't reach nox: `noxUrls`
  lists nox servers they must not reach, and with `isolate: true` the suite
  blocks them with an nft table and removes it afterwards.
- When a suite fails, read
  `swamp report get @swamp/workflow-summary --workflow '<suite>' --json` before
  re-running.

## Suites

### vm

| Workflow                     | Covers                                                              | Hosts |
| ---------------------------- | ------------------------------------------------------------------- | ----- |
| `@ehazlett/e2e/vm-preflight` | The host is fit: `/dev/kvm`, memory, disk, tools                    | 1     |
| `@ehazlett/e2e/vm-lifecycle` | Image import, create, resize, stop, start, delete                   | 1     |
| `@ehazlett/e2e/vm-helpers`   | Helper install and upgrade; a checksum mismatch is refused          | 1     |
| `@ehazlett/e2e/vm`           | All of vm, including live and offline migration with `hostB`        | 1–2   |
| `@ehazlett/e2e/vm-nonox`     | The hosts can't reach nox (with `isolate: true`, blocks them first) | 1–2   |
| `@ehazlett/e2e/vm-teardown`  | Deletes the vm family's resources under a name prefix               | -     |

With `hostB`, `@ehazlett/e2e/vm` first upgrades both hosts to the newest
cloud-hypervisor their kernels run, since migration needs matched versions.

### lb

| Workflow                             | Covers                                                                                                                                                                                                | Hosts |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| `@ehazlett/e2e/lb-standalone`        | pki, gateway and lb together: a CA, an edge on test ports, a route, two overlay backends, an LB, delete                                                                                               | 1     |
| `@ehazlett/e2e/gateway-access`       | Who may reach a load balancer through an edge: no rules, a subnet, nobody, everyone, from three source addresses, over HTTPS and a published TCP port. Makes no VM: needs Linux with systemd, not KVM | 1     |
| `@ehazlett/e2e/lb-overlay-vm`        | A VM on an overlay network, made the way `lb-create` makes its own (for the lb suites)                                                                                                                | -     |
| `@ehazlett/e2e/lb-overlay-vm-delete` | Deletes one, releasing its overlay lease                                                                                                                                                              | -     |
| `@ehazlett/e2e/lb-teardown`          | Deletes the run's LBs, overlay VMs, vm resources, routes, overlay networks, certificates and CA                                                                                                       | -     |

The edge listens on test ports (`https` default `:8443`, `gateway-access`'s
`httpsPort` 8443). After a cancelled `gateway-access` run, clean up with
`lb-teardown` and the run's prefix, then `gateway-remove`: `sweep` doesn't see
what it published.

### volume/strata

| Workflow                                 | Covers                                                                           | Hosts |
| ---------------------------------------- | -------------------------------------------------------------------------------- | ----- |
| `@ehazlett/e2e/volume-strata-standalone` | A VM, then a Strata volume created, attached, detached and deleted (without nox) | 1     |
| `@ehazlett/e2e/volume-strata-teardown`   | Detaches the run's Strata volumes, deletes its vm resources, then the volumes    | -     |

Without `strata.url` and the host's `instance`, it is skipped and says why.
`subnet` sets the suite's NAT network. `scripts/e2e-strata.sh` in this
repository can stand up a throwaway Strata console and node on a test host.

### Across packages (nox)

| Workflow                      | Covers                                                                                                | Hosts                  |
| ----------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------- |
| `@ehazlett/e2e/gateway`       | A CA, an edge on test ports, an http route with a CA-issued certificate, removal                      | 1                      |
| `@ehazlett/e2e/lb`            | An overlay network, two backend VMs, an LB with both backends healthy                                 | 1                      |
| `@ehazlett/e2e/volume-strata` | Strata volume create, attach, detach, delete (skipped without `strata.url`)                           | 1                      |
| `@ehazlett/e2e/vm-delete`     | rename-vm and delete-vm on a NAT and an overlay VM; console keys and the overlay lease go             | 1                      |
| `@ehazlett/e2e/qos`           | Overlay VMs pinged unshaped, with delay and loss, rate-limited, with path rules, then cleared (QoS)   | 1                      |
| `@ehazlett/e2e/two-host`      | Image copy between hosts, overlay VMs on both, live and offline migration                             | 2 (skipped with fewer) |
| `@ehazlett/e2e/upgrade-setup` | With the release before vm's own names: the host put back on nox's layout, a NAT and an overlay guest | 1                      |
| `@ehazlett/e2e/upgrade`       | With the new release: a move made to fail part way, then the host moved under running guests          | 1                      |
| `@ehazlett/e2e/teardown`      | Delete every package's resources under a `prefix`                                                     | -                      |
| `@ehazlett/e2e/sweep`         | Teardown of every `e2e-` resource untouched for `olderThanHours` (6), then an orphan check            | -                      |

The in-place upgrade needs the serve's repo switched between two releases
between `upgrade-setup` and `upgrade`: `scripts/e2e-upgrade.sh` in this
repository does that.

## Reference

### Methods

| Method                     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `noxCheck`                 | Reports whether nox-bootstrap or nox's console agent is on the host, and whether each of `urls` accepts a TCP connection. `noxFree` is the answer                                                                                                                                                                                                                                                                                                                                                                                |
| `isolate`, `release`       | Block the host's traffic to the addresses of `urls` (at least one) with an nft table of its own, `inet e2e_nonox`, replaced whole each time; `release` removes it                                                                                                                                                                                                                                                                                                                                                                |
| `watch`, `watchStop`       | Ping each of `targets` (`name`, `ip`) five times a second from a transient unit `e2e-ping-<name>`, and record each of `vms`' VMM process. `watchStop` reports lost pings per target and whether every VM kept its process                                                                                                                                                                                                                                                                                                        |
| `probe`                    | Wait (up to `waitSeconds`, 180) for `ip` to answer, then ping it `count` times (100), `interval` seconds apart (0.05), and record loss and round-trip times as `probe-<name>`. The host's pings cross the overlay bridge both ways, so a guest's QoS link profile shows in them. With `vsockSocket` (a guest's vm record's) the pings go from inside that guest, through its nox-agent's exec (guests without `ping`, such as Ubuntu's minimal images, get an ICMP echo from python3), so a path between two VMs can be measured |
| `clients`                  | Connects to an edge on the host from each of `sources` (loopback addresses): over HTTPS to each of `hosts` and to a published `tcpPort`, with a small backend on `backendPort` meanwhile. Records `served`, `refused` (a 403, or a connection closed without a byte) or `failed` (anything else) for each as `clients-<name>`                                                                                                                                                                                                    |
| `breakMove`, `unbreakMove` | Put a file where a NAT `network`'s new unit drop-in directory goes, so `vm/host install` fails part way through moving it and undoes its changes; `unbreakMove` removes only that file                                                                                                                                                                                                                                                                                                                                           |
| `resetOldLayout`           | On an empty host (no VM or network units or directories), move vm's paths and names back to the ones nox used (`/var/lib/nox`, `/opt/nox`, `90-nox.conf`) and remove vm's unit templates                                                                                                                                                                                                                                                                                                                                         |

The one global argument, `worker`, records the test host's worker name; it is
informational.

### Which suites use the testhost

| Suites                                                                                      | Methods                                                                              |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `@ehazlett/e2e/vm-nonox`, `@ehazlett/e2e/vm`                                                | `noxCheck`, `isolate` (vm-nonox); `release` (vm)                                     |
| `@ehazlett/e2e/volume-strata-standalone`, `@ehazlett/e2e/lb-standalone`                     | `release`, after running `@ehazlett/e2e/vm-nonox`                                    |
| `@ehazlett/e2e/qos` (overlay link profiles and path rules, for `@ehazlett/network/overlay`) | `probe`                                                                              |
| `@ehazlett/e2e/gateway-access`                                                              | `clients`                                                                            |
| `@ehazlett/e2e/upgrade-setup`, `@ehazlett/e2e/upgrade` (in-place upgrade from nox's layout) | `resetOldLayout` (setup); `watch`, `watchStop`, `breakMove`, `unbreakMove` (upgrade) |

### Commands it runs

`nft` (`isolate`, `release`), `getent` (for names DNS doesn't resolve, such as
`/etc/hosts` entries), `systemd-run`, `systemctl` and `ping` (`watch`, `probe`),
`curl` (`clients`), `ping` or `python3` inside a guest through its nox-agent's
exec (`probe` with `vsockSocket`), and `systemctl daemon-reload`
(`resetOldLayout`). Every argument comes from validated inputs: URLs, IPv4
addresses, and names matching `[a-z0-9-]`.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
