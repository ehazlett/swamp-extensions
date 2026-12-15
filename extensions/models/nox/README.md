# @ehazlett/nox

**Tie the VM, network, volume, gateway and load-balancer packages together into
one fleet of hosts, VMs and edges.**

## Overview

nox is a fleet built from standalone packages. Each one works on its own; nox is
the layer that combines them:

| Package                                                     | What it brings                                                            |
| ----------------------------------------------------------- | ------------------------------------------------------------------------- |
| [`@ehazlett/vm`](../vm/README.md)                           | VMs on Linux KVM hosts: host setup, images, disks, NAT networks           |
| [`@ehazlett/network/overlay`](../network/overlay/README.md) | WireGuard networks that span hosts, with DNS and tag-based firewall rules |
| [`@ehazlett/volume/strata`](../volume/strata/README.md)     | Durable Strata block volumes that outlive a VM and move with it           |
| [`@ehazlett/pki`](../pki/README.md)                         | A private CA, server certificates and ACME certificates                   |
| [`@ehazlett/gateway`](../gateway/README.md)                 | Edge gateways and the route table they serve                              |
| [`@ehazlett/lb`](../lb/README.md)                           | Load balancers: a small overlay VM in front of pools of VMs               |

Dependencies only point down. lb depends on gateway, vm and network/overlay;
gateway depends on pki and network/overlay. nox sits on top and depends on all
of them. Use a package on its own when you need one part; use nox when you want
the whole fleet.

What nox adds is what only makes sense once the parts are combined:

- **Host enrollment**: hosts joining and leaving the fleet, with a lasting
  record of who connected or removed them.
- **VMs on overlay networks and with Strata volumes**: nox's `create-vm`,
  `delete-vm`, `rename-vm` and `vm-action` wrap vm's workflows of the same name
  and add the overlay address and the volumes.
- **Moving things**: live and offline migration of overlay VMs, and in-place
  changes to overlay networks.
- **Fleet upkeep**: a scheduled health check of every host, VM, overlay
  membership and load balancer.
- **Cross-package end-to-end suites.**

nox also has a web UI (the "nox UI") that calls these workflows: Hosts →
Connect, Admin → Volumes and so on. You don't need it to run them, but a few
workflows exist only for it (noted below). Workflow steps that touch a machine
run on that machine's swamp worker; record-only steps run on the serve.

## At a glance

| Type or workflow                                   | Purpose                                                                                      |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `@ehazlett/nox/enrollment`                         | One host's enrollment record (behavior `enroll-<host>`): requested, joined, updated, removed |
| `host-add`                                         | Set up a newly connected hypervisor host and record that it joined                           |
| `host-connect`, `host-update`, `host-remove`       | Record a connect request; refresh a host's nox components; take a host out                   |
| `gateway-add`                                      | Make a host an edge (`@ehazlett/gateway/gateway-add`) and record it joined                   |
| `gateway-disconnect`                               | Take an edge-only machine out of the fleet                                                   |
| `create-vm`, `delete-vm`, `rename-vm`, `vm-action` | vm's VM workflows, plus overlay networks and Strata volumes                                  |
| `migrate-vm`, `migrate-vm-offline`                 | Move an overlay VM to another host, live or while stopped                                    |
| `volume-attach`, `volume-detach`                   | Run `@ehazlett/volume/strata`'s workflows of the same name                                   |
| `network-resize`                                   | Resize an overlay network's subnet in place                                                  |
| `check-hosts`                                      | The fleet health check, every minute                                                         |
| `console-agent`                                    | Install the nox UI's web console agent on a host                                             |

Every workflow is named `@ehazlett/nox/<name>`. The end-to-end suites are named
`@ehazlett/e2e/<name>` (see [End-to-end suites](#end-to-end-suites)).

## Before you start

- **A swamp worker on every host.** A workflow's `host` (or `from`, `to`) is
  that worker's name. The nox UI's Add host bootstraps one with `nox-bootstrap`;
  any swamp worker works for the workflows that don't call `nox-bootstrap`
  (`host-update`, `host-remove`, `gateway-disconnect`, `console-agent` do).
- **Hypervisor hosts**: Linux with KVM, x86_64 or aarch64.
- **Vaults**, one per kind of secret, shared with the packages:

  ```sh
  swamp vault create local_encryption vm-keys    # VM console keys (vm)
  swamp vault create local_encryption gateway    # certificate keys, ACME, DNS credentials (pki, gateway)
  swamp vault create local_encryption providers  # the Strata token (volume/strata), if you use volumes
  ```

## Quick start

This walk-through builds a small fleet: one host, an overlay network, an edge,
two web VMs and a load balancer in front of them. `host-a` is a hypervisor host
and `edge-1` a public-facing machine, each running a swamp worker.

```sh
# 1. Install nox (pulls in every package it builds on)
swamp extension pull @ehazlett/nox

# 2. Set up the hypervisor host: data dirs, packages, cloud-hypervisor, firmware
swamp workflow run @ehazlett/nox/host-add --input host=host-a

# 3. Make an overlay network and join the host to it
swamp workflow run @ehazlett/network/overlay/network-create \
  --input name=apps --input domain=apps.internal --input subnet=10.250.0.0/16
swamp workflow run @ehazlett/network/overlay/network-join \
  --input network=apps --input host=host-a

# 4. Make the gateway CA, then turn edge-1 into an edge with an address on apps
swamp workflow run @ehazlett/gateway/gateway-ca
swamp workflow run @ehazlett/nox/gateway-add --input host=edge-1 \
  --input 'edgeNetworks:json=[{"network":"apps","host":"edge-1"}]'

# 5. Create two VMs on the overlay network, tagged web
swamp workflow run @ehazlett/nox/create-vm --input name=web-01 --input host=host-a \
  --input overlay=apps --input 'tags:json=["web"]'
swamp workflow run @ehazlett/nox/create-vm --input name=web-02 --input host=host-a \
  --input overlay=apps --input 'tags:json=["web"]'

# 6. Put a load balancer in front of them, routed at shop.example.com
#    (shop.yaml as in the lb README's quick start)
swamp workflow run @ehazlett/lb/lb-create --input-file shop.yaml

# 7. Check the whole fleet (it also runs every minute on its schedule)
swamp workflow run @ehazlett/nox/check-hosts

# Read back the host's enrollment and facts
swamp data query 'behavior("enroll-host-a")' --select content
swamp data query 'behavior("host-host-a") && name == "host"' --select content
```

## Examples

### Live-migrate a VM to another host

The target joins the VM's overlay network first if it isn't a member. The VM
keeps its IP, MAC and name:

```sh
swamp workflow run @ehazlett/nox/migrate-vm --input name=web-01 \
  --input from=host-a --input to=host-b --input network=apps
```

Use `migrate-vm-offline` (same inputs, minus `downtimeMs`, `volumes` and the
signal inputs) between hosts whose CPUs differ.

### Give a VM a durable volume

Create the volume with `@ehazlett/volume/strata`, then attach it. It is
hot-plugged into the running VM:

```sh
swamp workflow run @ehazlett/nox/volume-attach --input name=data-01 \
  --input provider=strata --input vm=web-01 --input host=host-a \
  --input 'strata:json={"url":"https://strata.example.com"}' --input instance=ins_123
```

### Stop and start a VM with its volumes

`vm-action` stops the VM's volumes after a stop and starts them before a start:

```sh
swamp workflow run @ehazlett/nox/vm-action --input name=web-01 --input host=host-a \
  --input action=stop --input 'volumes:json=["data-01"]' \
  --input 'strata:json={"url":"https://strata.example.com"}' --input instance=ins_123
```

### Resize an overlay network

Shrink or grow the subnet in place. Addresses, rules, load balancers and edge
routes stay; nothing restarts:

```sh
swamp workflow run @ehazlett/nox/network-resize --input network=apps \
  --input subnet=10.250.0.0/20 --input prefix=20 --input bridge=ov-apps \
  --input 'vms:json=[{"name":"web-01","host":"host-a"},{"name":"web-02","host":"host-a"}]'
```

### Take a host out of the fleet

Refused while VMs run on it. On the host, `nox-bootstrap leave` stops its worker
a few seconds later; its enrollment record stays as history:

```sh
swamp workflow run @ehazlett/nox/host-remove --input host=host-b --input by=alice
```

## Reference

### Workflow inputs

| Workflow             | Required                                                                    | Optional (default)                                                                                                                                                                                                                                                                         |
| -------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `host-add`           | `host`                                                                      |                                                                                                                                                                                                                                                                                            |
| `host-connect`       | `host`, `by`, `expiresAt`                                                   |                                                                                                                                                                                                                                                                                            |
| `host-update`        | `host`                                                                      |                                                                                                                                                                                                                                                                                            |
| `host-remove`        | `host`, `by`                                                                |                                                                                                                                                                                                                                                                                            |
| `gateway-add`        | `host`                                                                      | Same as `@ehazlett/gateway/gateway-add` (`http`, `https`, `status`, `upgrade`, `binary*`, `edgeNetworks`, `skipMembers`)                                                                                                                                                                   |
| `gateway-disconnect` | `host`, `by`                                                                |                                                                                                                                                                                                                                                                                            |
| `create-vm`          | `name`, `host`                                                              | `vcpus` (2), `memoryMb` (2048), `diskGb` (20), `image` (`ubuntu-24-04`), `imageUrls`, `sha256s`, `imageDigest`, `imageSource`, `network` (`lan`), `bridge` (`vm0`), `subnet` (`10.210.0.0/24`), `ip`, `nested` (false), `loginUser`, `sshAuthorizedKeys`, `overlay`, `tags`, `skipMembers` |
| `delete-vm`          | `name`, `host`                                                              | `network` (`lan`), `keepVolume` (false), `overlay`, `skipMembers`                                                                                                                                                                                                                          |
| `rename-vm`          | `name`, `to`, `host`, `rootDisk`, `rootDiskTo`, `rootDataDir`, `rootSizeGb` | `network` (`lan`), `overlay`, `volumes`, `strata`, `skipMembers`                                                                                                                                                                                                                           |
| `vm-action`          | `name`, `host`, `action`                                                    | `force` (false), `volumes`, `strata`, `instance`                                                                                                                                                                                                                                           |
| `migrate-vm`         | `name`, `from`, `to`, `network`                                             | `downtimeMs` (300), `volumes`, `signalUrl`, `signalCa`, `skipMembers`                                                                                                                                                                                                                      |
| `migrate-vm-offline` | `name`, `from`, `to`, `network`                                             | `skipMembers`                                                                                                                                                                                                                                                                              |
| `volume-attach`      | `name`, `provider`, `vm`, `host`                                            | `strata`, `instance`                                                                                                                                                                                                                                                                       |
| `volume-detach`      | `name`, `provider`, `vm`, `host`                                            | `unplug`, `strata`                                                                                                                                                                                                                                                                         |
| `network-resize`     | `network`, `subnet`, `prefix`, `bridge`                                     | `vms` (`[{name, host}]`)                                                                                                                                                                                                                                                                   |
| `console-agent`      | `host`, `url`, `enrollToken`, `allow`                                       | `caCert`                                                                                                                                                                                                                                                                                   |

- `overlay` puts a VM on that overlay network instead of the host's NAT network
  (the host must have joined it). `tags` are its firewall tags there.
- `action` is one of `start`, `stop`, `restart`, `reboot`, `pause`, `resume`,
  `sync` or `console`. `force` skips the ACPI shutdown on a stop or restart.
- `strata` holds the Strata settings: `url`, `caCert`, `prefix`, `source`,
  `class`, `extentKib`. `instance` is the host's Strata instance (`ins_…`).
- `by` is the user doing it, kept in the enrollment record.
- `skipMembers` lists offline overlay members to leave out of member applies.
  Re-apply them when they're back.

### How the VM wrappers work

`create-vm`, `delete-vm`, `rename-vm` and `vm-action` call vm's workflows of the
same name (`@ehazlett/vm/create-vm`, ...). Without `overlay` or volumes, they
behave exactly like vm's. On an overlay network they lease, move or release the
VM's address there, pass vm's workflow `network: ""` (and the lease as its NIC
on a create), and bring every member in line afterwards. With Strata volumes,
`vm-action` starts them before a start and stops them after a stop, and
`rename-vm` records the new name on them. `rename-vm` also forgets the old
name's console key in `vm-keys`. The step that calls vm's workflow has no
placement: vm's workflow places its host steps itself and forgets the console
key on the serve, and a host passed down from the wrapper would send that forget
to the host, where it is refused. Every step is idempotent, so re-running a
failed workflow converges.

### Moving VMs and networks

- **`migrate-vm`** copies the disks while the VM runs, then cloud-hypervisor
  moves its memory. On a failure before the hand-over the VM keeps running where
  it was and the target is cleaned up. With `volumes`, the target asks
  `signalUrl` at the pause (nox UI only; its token is in the `nox-providers`
  vault as `migrate-signal-<vm>`).
- **`migrate-vm-offline`** is for hosts a running VM can't move between (their
  CPUs differ). Disks are copied while the VM runs, then only the changed blocks
  after it shuts down. On a failure the target is undone and the VM starts again
  on the source. Not for VMs with durable volumes yet.
- **`network-resize`** gives each member host and VM the new subnet without
  restarts. The network's gateway must stay, and every address must fit the new
  subnet.

### Fleet check

`check-hosts` runs every minute. Each host checks all its VMs and itself in one
step, then syncs SSH keys only for the VMs it lists as due. Hosts with overlay
memberships run an `@ehazlett/network/overlay/watch` check, and hosts running a
load balancer's VM an `@ehazlett/lb/watch` check; only the records those find
out of date get a status refresh. A quiet fleet costs about one dispatch per
host. An offline host fails only its own steps, after a short wait.

### Host enrollment

`@ehazlett/nox/enrollment` (behavior `enroll-<host>`) only records data:

| Method    | Records                                                    | Called by                           |
| --------- | ---------------------------------------------------------- | ----------------------------------- |
| `request` | Who started connecting the host, and when the link expires | `host-connect`                      |
| `joined`  | That the host joined, with its component versions          | `host-add`, `gateway-add`           |
| `updated` | That its nox components were refreshed                     | `host-update`                       |
| `removed` | That it was removed, and by whom                           | `host-remove`, `gateway-disconnect` |

The record keeps the last 50 events and outlives the host's other records.

### Host lifecycle (nox UI)

- `host-connect` records a connect request; the nox UI mints the one-use
  enrollment token itself.
- `host-update` refreshes the host's nox components (console agent,
  `nox-migrate`, `nox-agent`, `nox-host`, `nox-bootstrap`) from the nox UI it
  joined through. If units still run the old shell scripts, it re-applies what
  runs on the host in place; nothing restarts.
- `host-remove` and `gateway-disconnect` run `nox-bootstrap leave`, which stops
  the worker. `host-remove` is refused while VMs run; `gateway-disconnect` ends
  connections through that edge, so point DNS at another edge first.
- `console-agent` installs the agent that relays SSH to VMs for the nox UI's web
  console, using a one-time enrollment token from the UI.

### Vaults

| Vault           | Holds                                           | Owned by                  |
| --------------- | ----------------------------------------------- | ------------------------- |
| `vm-keys`       | VM console keys                                 | `@ehazlett/vm`            |
| `gateway`       | Certificate keys, ACME account, DNS credentials | `@ehazlett/pki`, gateway  |
| `providers`     | The Strata token (`strata-token`)               | `@ehazlett/volume/strata` |
| `nox-providers` | `migrate-signal-<vm>` tokens the nox UI writes  | nox                       |

### End-to-end suites

These suites cross packages, so they ship here. They **change the hosts they run
on** (VMs, bridges, firewall rules, units, edges): only pass swamp workers
labelled `e2e: vm`. Test hosts, local mode and cleanup work as described in the
[vm README](../vm/README.md).

| Workflow                      | Covers                                                                                              | Hosts                  |
| ----------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------- |
| `@ehazlett/e2e/gateway`       | A CA, an edge on test ports, an http route with a CA-issued certificate, removal                    | 1                      |
| `@ehazlett/e2e/lb`            | An overlay network, two backend VMs, an LB with both backends healthy                               | 1                      |
| `@ehazlett/e2e/volume-strata` | Strata volume create, attach, detach, delete (skipped without `strata.url`)                         | 1                      |
| `@ehazlett/e2e/vm-delete`     | rename-vm and delete-vm on a NAT and an overlay VM; console keys and the overlay lease go           | 1                      |
| `@ehazlett/e2e/qos`           | Overlay VMs pinged unshaped, with delay and loss, rate-limited, with path rules, then cleared (QoS) | 1                      |
| `@ehazlett/e2e/two-host`      | Image copy between hosts, overlay VMs on both, live and offline migration                           | 2 (skipped with fewer) |
| `@ehazlett/e2e/teardown`      | Delete every package's resources under a `prefix`                                                   | -                      |
| `@ehazlett/e2e/sweep`         | Teardown of every `e2e-` resource untouched for `olderThanHours` (6), then an orphan check          | -                      |

```sh
swamp workflow run @ehazlett/e2e/two-host --input hostA=e2e-host-1 --input hostB=e2e-host-2
```

Single-host suites take `host: local` with `local: true` to run on the machine
running swamp, only from a local swamp. Each suite cleans up after itself unless
`keep: true`. If one fails, read its `@swamp/workflow-summary` report before
re-running.

### Local mode

The host name `local` means the machine running swamp: its records are named
with it (`host-local`, `<network>-local`) and its steps run unplaced, there. Use
it only from a local swamp, never through a serve. A worker named `local` can't
be placed on.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
