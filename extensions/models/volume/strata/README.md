# @ehazlett/volume/strata

Durable block volumes on a Strata console, with their own lifecycle: a volume
outlives any VM. One gets attached as a block device on any host that is a
Strata node, and moves between such hosts with its data. Volumes attach to
`@ehazlett/vm` VMs with `volume-attach` and `volume-detach`.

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
method gives the device to the VM (`@ehazlett/vm/cloud-hypervisor`'s
`attachVolume`, then `bind`).

The console's API token is a method argument, never stored in the behavior's
definition. Workflows read it from a vault.

## Workflows

| Workflow                                  | Does                                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| `@ehazlett/volume/strata/volume-create`   | Create a volume. Idempotent: a rerun adopts the volume it made                             |
| `@ehazlett/volume/strata/volume-resize`   | Grow a volume                                                                              |
| `@ehazlett/volume/strata/volume-snapshot` | Take a snapshot, or delete one                                                             |
| `@ehazlett/volume/strata/volume-clone`    | Make a volume from a snapshot of another                                                   |
| `@ehazlett/volume/strata/volume-move`     | Move a VM's volumes to another host, keeping them attached (inside a live migration pause) |
| `@ehazlett/volume/strata/volume-sync`     | Refresh a volume's record                                                                  |
| `@ehazlett/volume/strata/volume-delete`   | Delete a volume and its data. Refused while a VM uses it                                   |
| `@ehazlett/volume/strata/volume-attach`   | Attach a volume to a VM: a block device on its host, hot-plugged into the VM               |
| `@ehazlett/volume/strata/volume-detach`   | Detach a volume from its VM (its device stays on the host)                                 |

They take `name` (the volume), `provider` (`strata`) and `strata`: the console's
`url`, `caCert`, `prefix`, `source`, `class` and `extentKib`. The token comes
from the `providers` vault, key `strata-token` (see "Vaults"). `volume-attach`
and `volume-detach` also take `vm` and `host` (the VM's worker): their VM step
is `@ehazlett/vm/cloud-hypervisor`'s, so this package depends on `@ehazlett/vm`.
They moved here from `@ehazlett/nox` in 2026.12.12.2.

```sh
swamp vault create local_encryption providers
swamp vault put providers strata-token    # prompts for the console token
swamp workflow run @ehazlett/volume/strata/volume-create \
  --input '{"name": "data-1", "provider": "strata", "sizeGb": 20,
            "strata": {"url": "https://strata.example.test", "source": "src_abc"}}'
```

Each volume's console labels are `nox/prefix` and `nox/volume`, and `prefix`
defaults to `nox`: the names volumes made under `@ehazlett/nox` already carry,
kept so they're still found. Set `prefix` to keep your installs apart on a
shared console.

## Vaults

The workflows read the console token from the `providers` vault, key
`strata-token`. `volume-attach` and `volume-detach` also reach the VM with its
console key, from `@ehazlett/vm`'s `vm-keys` vault. Each workflow's `vaults:`
list allows those and the old names (`nox-providers`, `nox-vm-keys`), so records
written before the rename still resolve. To read the token from a different
vault, change the `vault.get` and `vaults:` lines of your copy of the workflows:
swamp's `vaults:` allow-lists are fixed names.

**Upgrading from the nox-named vaults:** before 2026.12.12.3 the token was in
`nox-providers`. Create `providers` and copy the token, or run
`scripts/vault-rename.sh` from this repository, which copies all three of the
family's vaults and keeps the old ones.

## Running the e2e suites

`@ehazlett/volume/strata/e2e` runs this package on a test host that can't reach
a nox server (`@ehazlett/vm/e2e-nonox` checks it first): a VM from
`@ehazlett/vm/create-vm`, then a volume created, attached, detached and deleted.
It is skipped, saying why, without a Strata console (`strata.url` and the host's
`instance`).

- **Test hosts:** swamp workers labelled `e2e: vm`, brought up out of band (a
  Linux machine or VM with KVM). Run `swamp worker list --json`, keep the
  workers with that label, and pass one as `host`. Never pass any other worker:
  the suite changes the host (VMs, bridges, nftables, units).
- **No nox:** a host that could reach a nox server (for example a VM on Nox) is
  cut off from it for the run with `noxUrls` and `isolate: true`.
- **Local fallback:** with no such worker, the suites can run on the machine
  running swamp (`host: local`, `local: true`), only with a local swamp (never
  through a serve), on Linux with `/dev/kvm` and nested KVM, run as root, and
  only with the operator's OK.
- **A throwaway Strata:** without a console to test against,
  `scripts/e2e-strata.sh up <user>@<test host> --strata <Strata checkout>
  --silo <SILO binary>`
  (in this repository) puts one on the test host itself: a SILO S3 bucket, a
  Strata node and a console with the node registered on it. It writes the
  suite's `strata` and `instance` inputs and a one-day console token for
  `strata-token`. `scripts/e2e-strata.sh down <user>@<test host>` removes all of
  it. The script's header lists what it installs.
- **Cleanup:** `@ehazlett/volume/strata/e2e-teardown` with the run's prefix
  removes its resources (`keep: true` leaves them for debugging). When the suite
  fails, read its `@swamp/workflow-summary` report before running it again.

```sh
swamp workflow run @ehazlett/volume/strata/e2e --input host=<e2e worker> \
  --input 'strata={"url": "https://strata.example.test", "source": "src_abc"}' \
  --input instance=<the host's Strata instance>
```

## Upgrading from `@ehazlett/nox`

Before 2026.12.12.1 these workflows were named `@ehazlett/nox/<name>`; they are
now `@ehazlett/volume/strata/<name>`, with the same short name, inputs and
outputs (for example `@ehazlett/nox/volume-create` is now
`@ehazlett/volume/strata/volume-create`). Update whatever calls them by name:
`swamp workflow run`, a nested step's `workflowIdOrName`, scripts and UIs. Past
runs stay recorded under the old names. Behaviors, their types and their data
are unchanged.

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
