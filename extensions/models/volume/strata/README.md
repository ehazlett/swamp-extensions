# @ehazlett/volume/strata

**Create durable block volumes on a Strata console, attach them to VMs, and move
them between hosts with their data.**

## Overview

A volume made with this package lives on its own, apart from any VM. You can
create it, grow it, snapshot it and clone it, then attach it to a VM as a block
device on any host that is a Strata node. When the VM moves to another host, the
volume moves with it. When the VM is deleted, the volume stays until you delete
it.

Each volume is one behavior, named `vol-<volume>`. Its methods only call the
Strata console's API, so they run on `swamp serve` (or a local repository) and
change nothing on a host themselves. The console's API token is kept in the
`providers` vault, and the workflows read it from there at run time. It is never
stored in a definition.

Attaching a volume to a VM needs two more things: the VM's host must be a Strata
node, and the VM must be an [`@ehazlett/vm`](../../vm/README.md)
cloud-hypervisor VM. The `volume-attach` and `volume-detach` workflows run the
VM's own `attachVolume`/`detachVolume` on that host's swamp worker, so this
package depends on `@ehazlett/vm`. It is part of the VM fleet family, and
[`@ehazlett/nox`](../../nox/README.md) uses it for its VMs' volumes.

## At a glance

| Workflow                                  | Does                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------- |
| `@ehazlett/volume/strata/volume-create`   | Create a volume. A rerun finds the volume it made instead of a new one |
| `@ehazlett/volume/strata/volume-attach`   | Attach a volume to a VM: a block device on its host, hot-plugged in    |
| `@ehazlett/volume/strata/volume-detach`   | Detach a volume from its VM (the device stays on the host)             |
| `@ehazlett/volume/strata/volume-resize`   | Grow a volume (never shrinks)                                          |
| `@ehazlett/volume/strata/volume-snapshot` | Take a snapshot, or delete one                                         |
| `@ehazlett/volume/strata/volume-clone`    | Make a new volume from a snapshot                                      |
| `@ehazlett/volume/strata/volume-move`     | Move a VM's volumes to another host during a live migration            |
| `@ehazlett/volume/strata/volume-sync`     | Refresh a volume's record from the console                             |
| `@ehazlett/volume/strata/volume-delete`   | Delete a volume and its data. Refused while a VM uses it               |

## Before you start

- **A Strata console** reachable over HTTPS from the machine running swamp, an
  admin-scope API token for it, and the volume provider settings from the
  console's Admin → Volume Providers page (at least the S3 source, `src_…`).
- **The token in a vault:**

  ```sh
  swamp vault create local_encryption providers
  swamp vault put providers strata-token    # prompts for the token
  ```

- **To attach:** hosts that are Strata nodes, each with its Strata instance id
  (`ins_…`), running a swamp worker; VMs from `@ehazlett/vm`; and `vm`'s
  `vm-keys` vault, which its VM steps read.

## Quick start

```sh
# Install the extension
swamp extension pull @ehazlett/volume/strata

# Store the console's API token
swamp vault create local_encryption providers
swamp vault put providers strata-token

# Create a 20 GiB volume. It isn't on any host yet
swamp workflow run @ehazlett/volume/strata/volume-create --input '{
  "name": "data-1", "provider": "strata", "sizeGb": 20,
  "strata": {"url": "https://strata.example.com", "source": "src_abc123"}}'

# Attach it to a running VM on host-a. The guest sees it as
# /dev/disk/by-id/virtio-nv-data-1
swamp workflow run @ehazlett/volume/strata/volume-attach --input '{
  "name": "data-1", "provider": "strata", "vm": "my-vm", "host": "host-a",
  "instance": "ins_abc123",
  "strata": {"url": "https://strata.example.com", "source": "src_abc123"}}'

# Read the volume's record: state, size, host, device, VM, snapshots
swamp data query 'behavior("vol-data-1")' --select content
```

Every workflow takes `name`, `provider` (always `strata`) and the same `strata`
settings object. Pass the same settings each time.

## Examples

### Grow a volume

An attached volume grows live where the host's kernel allows it. Growing the
filesystem inside the guest is up to you.

```sh
swamp workflow run @ehazlett/volume/strata/volume-resize --input '{
  "name": "data-1", "provider": "strata", "sizeGb": 50,
  "strata": {"url": "https://strata.example.com", "source": "src_abc123"}}'
```

### Snapshot a volume and clone it

A snapshot is crash-consistent and copies no data. Freeze the guest's filesystem
first if you need more. Snapshot ids (32 hex digits) are listed in the volume's
record under `details.snapshots`.

```sh
swamp workflow run @ehazlett/volume/strata/volume-snapshot --input '{
  "name": "data-1", "provider": "strata", "action": "create", "snapshot": "before-upgrade",
  "strata": {"url": "https://strata.example.com", "source": "src_abc123"}}'

swamp workflow run @ehazlett/volume/strata/volume-clone --input '{
  "name": "data-1", "provider": "strata", "snapshot": "<snapshot id>", "to": "data-2",
  "strata": {"url": "https://strata.example.com", "source": "src_abc123"}}'
```

To delete a snapshot, run `volume-snapshot` with `"action": "delete"` and the
snapshot's id as `snapshot`. Clones made from it are not affected.

### Detach a volume

Unmount it in the guest first. The device stays on the host, so attaching it to
a VM there again is quick. If the VM has already been deleted, pass
`"unplug": false` to only record that no VM uses the volume.

```sh
swamp workflow run @ehazlett/volume/strata/volume-detach --input '{
  "name": "data-1", "provider": "strata", "vm": "my-vm", "host": "host-a",
  "strata": {"url": "https://strata.example.com", "source": "src_abc123"}}'
```

### Delete a volume

This deletes its data for good. It is refused while a VM uses the volume.

```sh
swamp workflow run @ehazlett/volume/strata/volume-delete --input '{
  "name": "data-1", "provider": "strata",
  "strata": {"url": "https://strata.example.com", "source": "src_abc123"}}'
```

## Reference

### The `strata` settings

| Field       | Default    | Meaning                                                                    |
| ----------- | ---------- | -------------------------------------------------------------------------- |
| `url`       | (required) | The console, `https://host[:port]`                                         |
| `caCert`    | none       | PEM of the CA the console's certificate chains to, if not publicly trusted |
| `prefix`    | `nox`      | Starts each console volume's name (`<prefix>-<volume>`) and labels it      |
| `source`    | none       | The console's S3 source (`src_…`); required to create                      |
| `class`     | none       | Catalogue class for its attachments (`cls_…`)                              |
| `extentKib` | `1024`     | Extent size: 256, 512, 1024, 2048 or 4096. Fixed at create                 |

Volume names are lowercase letters, digits and dashes, and `<prefix>-<volume>`
must fit in 63 characters. A volume's size is capped by its extent size: at most
262,144 extents, so 256 GiB with the default 1024 KiB.

Each console volume carries the labels `nox/prefix` and `nox/volume`. That is
how a volume is found again (so a rerun of `create` adopts the one it made), and
why the default prefix is `nox`: volumes made by `@ehazlett/nox` carry the same
labels. Use your own `prefix` to keep several installs apart on one console. Two
console volumes with the same labels are an error; remove the extra.

### Workflow inputs

| Workflow          | Inputs besides `name`, `provider`, `strata`                                  |
| ----------------- | ---------------------------------------------------------------------------- |
| `volume-create`   | `sizeGb`, `requireNew` (default `false`)                                     |
| `volume-attach`   | `vm`, `host` (the VM's worker), `instance` (that host's `ins_…`)             |
| `volume-detach`   | `vm`, `host`, `unplug` (default `true`)                                      |
| `volume-resize`   | `sizeGb` (the new size)                                                      |
| `volume-snapshot` | `action` (`create` or `delete`), `snapshot` (create: a name; delete: the id) |
| `volume-clone`    | `snapshot` (the id), `to` (the new volume's name), `requireNew` (`false`)    |
| `volume-move`     | `volumes`, `vm`, `host`, `instance`; no `name` or `provider`                 |
| `volume-sync`     | none                                                                         |
| `volume-delete`   | none                                                                         |

By default `volume-create` adopts a volume that already has the name's labels,
and `volume-clone` adopts one labelled for `to` without cloning. With
`requireNew: true` both fail instead, before anything is made, when the new
volume has a record, or the console has a volume with its labels or with its
exact name. The last covers a clone whose labelling failed: Strata clones start
with no labels and take none in the request, so that copy is never adopted, and
you remove it from the console. If two runs make the same volume at once, the
clone that finds a second one fails, names both and deletes neither. A volume
whose delete still waits for its purge has a record until `volume-sync` finishes
it.

`volume-move` is for a live migration's pause, once the old host has let go of
the devices (`@ehazlett/nox` runs it). Each volume is drained on the old host
and started on the new one, still attached to the VM.

### Methods

The workflows call these on `vol-<volume>`. All run on serve.

| Method           | Does                                                                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`         | Create the console volume at `sizeGb`. Adopts one already labelled for this volume, unless `requireNew`. `providerId` records that console volume only              |
| `resize`         | Grow to `sizeGb`; never shrinks                                                                                                                                     |
| `attach`         | Make it a block device on `host` (`instance`), moving it from another host if needed. No VM involved                                                                |
| `bind`, `unbind` | Record the VM now using it, or that none does                                                                                                                       |
| `renameVm`       | Record that its VM was renamed (`from`, `to`)                                                                                                                       |
| `stop`           | Stop its device while its VM is stopped (`waitSeconds`); it stays placed. `attach` starts it again                                                                  |
| `snapshot`       | Take a snapshot (`name`). The volume must have been attached once                                                                                                   |
| `deleteSnapshot` | Delete a snapshot by id; final                                                                                                                                      |
| `clone`          | Make a console volume for `name` from a snapshot; that volume's own `create` then adopts it. Records its console id (`clone`); `requireNew` refuses an existing one |
| `sync`           | Refresh from the console; records the volume as gone if the console no longer has it                                                                                |
| `delete`         | Release it from its host (draining its journal), then delete it and purge its data                                                                                  |
| `adopt`          | Write another behavior's latest data as this one's                                                                                                                  |

Safety guards:

- `attach` to another host is refused while a VM uses the volume, unless it is
  that VM's migration (`vm` set to the same VM).
- `delete` is refused while a VM uses the volume.
- A device the Strata node refuses to start fails with the node's reason (for
  example a guardrail it hit).

### Data

Each volume writes one `volume` record, the same shape every
`@ehazlett/volume/*` provider uses:

| Field            | Meaning                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ |
| `state`          | `available`, `attached`, `deleting`, `error`, …                                                                    |
| `sizeBytes`      | Current size                                                                                                       |
| `host`, `device` | The worker it's placed on and its block device there (null when none)                                              |
| `vm`             | The VM using it (null when none)                                                                                   |
| `serial`         | virtio serial the guest sees, `/dev/disk/by-id/virtio-<serial>`: `nv-<name>`, shortened with a hash for long names |
| `providerId`     | The console volume's id (`cvl_…`)                                                                                  |
| `details`        | Strata name, source, class, extent size, instance, placement, `snapshots`                                          |
| `capabilities`   | All true for Strata: move between hosts, snapshots, clone, live grow                                               |

### Vaults

- `providers`, key `strata-token`: the console token, for every workflow.
- `vm-keys` (from `@ehazlett/vm`): read by the VM step of `volume-attach` and
  `volume-detach`.

swamp's `vaults:` allow-lists are fixed names: to read the token from another
vault, edit the `vault.get` and `vaults:` lines in your own copy of the
workflows.

### Testing

The end-to-end suites ship in [`@ehazlett/e2e`](../e2e/README.md), not here:
`@ehazlett/e2e/volume-strata-standalone` creates a VM with
`@ehazlett/vm/create-vm`, then creates, attaches, detaches and deletes a volume
through this package's workflows, and `@ehazlett/e2e/volume-strata-teardown`
cleans up after a run. They were `@ehazlett/volume/strata/e2e` and
`@ehazlett/volume/strata/e2e-teardown` before volume/strata 2026.12.15.1. They
change the test host, so run them only on dedicated test hosts.
`scripts/e2e-strata.sh` in this repository can stand up a throwaway Strata
console and node on a test host.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
