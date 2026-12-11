# @ehazlett/volume/strata

Durable block volumes on a Strata console, with their own lifecycle: a volume
outlives any VM. One gets attached as a block device on any host that is a
Strata node, and moves between such hosts with its data. nox uses it for its
VMs' durable volumes.

## Behavior

`@ehazlett/volume/strata`, one behavior per volume, named `vol-<volume>`. Its
methods only call the console's API, so they run on serve.

| Method           | Does                                                                                                                       |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `create`         | Create the console volume at `sizeGb` (no host yet). Adopts one already labelled for this volume, so a rerun is safe       |
| `resize`         | Grow the volume; never shrinks. An attached volume grows live where its host's kernel can; the guest grows its filesystem  |
| `attach`         | Make it a block device on `host` (placing it there on its first attach, moving it from another host) and record the device |
| `bind`, `unbind` | Record the VM now using it, or that none does. The device stays on its host after `unbind`, so a reattach there is quick   |
| `renameVm`       | Record that its VM was renamed                                                                                             |
| `stop`           | Stop its device while its VM is stopped; it stays placed there. `attach` starts it again                                   |
| `snapshot`       | A crash-consistent snapshot; copies no data. `deleteSnapshot` deletes one                                                  |
| `clone`          | A new volume from one of its snapshots; no data is copied and the clone doesn't depend on the snapshot afterwards          |
| `sync`           | Refresh from the console (placement, size); records the volume as gone if the console no longer has it                     |
| `delete`         | Delete it and its data (released from its host first). Refused while a VM uses it                                          |
| `adopt`          | Write another behavior's latest data as this one's, for a type migration                                                   |

It follows the volume contract in `_lib/volumeprovider.ts`: every volume
provider has the same methods and writes the same `volume` data, so callers
treat every provider alike. `attach` doesn't touch any VM; a hypervisor's own
method gives the device to the VM (nox's `@ehazlett/vm/cloud-hypervisor`
`attachVolume`, then `bind`).

The console's API token is a method argument, never stored in the behavior's
definition. Workflows read it from a vault.

## Workflows

| Workflow                        | Does                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------ |
| `@ehazlett/nox/volume-create`   | Create a volume. Idempotent: a rerun adopts the volume it made                             |
| `@ehazlett/nox/volume-resize`   | Grow a volume                                                                              |
| `@ehazlett/nox/volume-snapshot` | Take a snapshot, or delete one                                                             |
| `@ehazlett/nox/volume-clone`    | Make a volume from a snapshot of another                                                   |
| `@ehazlett/nox/volume-move`     | Move a VM's volumes to another host, keeping them attached (inside a live migration pause) |
| `@ehazlett/nox/volume-sync`     | Refresh a volume's record                                                                  |
| `@ehazlett/nox/volume-delete`   | Delete a volume and its data. Refused while a VM uses it                                   |

They take `name` (the volume), `provider` (`strata`) and `strata`: the console's
`url`, `caCert`, `prefix`, `source`, `class` and `extentKib`. The token comes
from the `nox-providers` vault, key `strata-token`. Attaching a volume to a VM
and detaching it (`volume-attach`, `volume-detach`) need a hypervisor, so those
workflows are in `@ehazlett/nox`.

```sh
swamp vault create local_encryption nox-providers
swamp vault put nox-providers strata-token    # prompts for the console token
swamp workflow run @ehazlett/nox/volume-create \
  --input '{"name": "data-1", "provider": "strata", "sizeGb": 20,
            "strata": {"url": "https://strata.example.test", "source": "src_abc"}}'
```

The workflows keep their `@ehazlett/nox/` names for now, so existing callers
work unchanged; they are renamed once when nox's split is finished.

## Development

From the repository root:

```sh
deno task check:strata
deno task test:strata
```

The package's files are listed in `nox/package_boundaries_test.ts`, which fails
when one imports anything outside this package and the shared host helpers in
`extensions/models/_lib/host/`.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
