# @ehazlett/nox

nox is the composition package. The fleet's parts are packages of their own:

| Package                     | What it brings                                                  |
| --------------------------- | --------------------------------------------------------------- |
| `@ehazlett/vm`              | VMs on Linux KVM hosts: hosts, images, disks, NAT networks, VMs |
| `@ehazlett/network/overlay` | WireGuard overlay networks across hosts, with DNS and tag rules |
| `@ehazlett/volume/strata`   | Durable Strata block volumes, attached on any Strata node       |
| `@ehazlett/pki`             | A private CA, server certificates, ACME certificates            |
| `@ehazlett/gateway`         | Edges, the route table they serve, managed domains              |
| `@ehazlett/lb`              | Load balancers: a small overlay VM routing to pools of VMs      |

nox depends on all of them. It adds what only makes sense once they are
combined: host enrollment (hosts joining and leaving nox from its UI), VMs on
overlay networks and with Strata volumes, edges connected from the UI, the
fleet's checks and type migrations, and the end-to-end suites that cross
packages. Use the packages on their own for one part, and nox for the whole
fleet.

| Type                       | Owns                                                          |
| -------------------------- | ------------------------------------------------------------- |
| `@ehazlett/nox/enrollment` | One host joining nox: asked, joined, removed, kept as history |

| Workflow                                                 | What it does                                                                 |
| -------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `host-add`, `host-connect`, `host-update`, `host-remove` | A hypervisor host is connected, set up, updated or taken out of nox          |
| `gateway-add`                                            | `@ehazlett/gateway/gateway-add`, then the enrollment records the edge joined |
| `gateway-disconnect`                                     | Take an edge-only machine out of nox (nox-bootstrap leave), record it        |
| `console-agent`, `check-hosts`, `type-migrate`           | The UI's console agent, the scheduled fleet check, moving data to a new type |
| `create-vm`, `delete-vm`, `rename-vm`, `vm-action`       | vm's workflows with overlay networks and Strata volumes (below)              |
| `migrate-vm`, `migrate-vm-offline`                       | Move an overlay VM to another host, live or while stopped                    |
| `network-relink`, `network-resize`                       | Move an overlay network onto new link names; resize its subnet in place      |
| `volume-attach`, `volume-detach`                         | Attach or detach a Strata volume on a VM                                     |

All are `@ehazlett/nox/<name>`.

## VMs on overlay networks and with volumes

`create-vm`, `delete-vm`, `rename-vm` and `vm-action` keep their names and
inputs, and wrap vm's NAT-only workflows of the same short names
(`@ehazlett/vm/create-vm`, ...). On an overlay network (`overlay`) they lease,
move or release the VM's address there and bring every member in line, and pass
vm's workflow `network: ""` (with the lease as `nic` on a create). With Strata
volumes (`volumes`, `strata`) `vm-action` starts them before a start and stops
them after a stop, and `rename-vm` records the new name on them. `migrate-vm`
and `migrate-vm-offline` (overlay VMs), `network-relink`, `network-resize`,
`volume-attach` and `volume-detach` stay here whole. The image, NAT network,
key, resize, NAT migration and host-configure/upgrade workflows moved to vm, the
Strata volume workflows to `@ehazlett/volume/strata`, and the gateway's and the
load balancers' workflows to `@ehazlett/gateway` and `@ehazlett/lb`. Since
2026.12.12.2 they carry those packages' names (`@ehazlett/nox/image-import` is
now `@ehazlett/vm/image-import`, `@ehazlett/nox/gateway-route` is now
`@ehazlett/gateway/gateway-route`, and so on; same short names, inputs and
outputs). Update callers by name; past runs stay under the old names.

## End-to-end tests

The suites that cross packages ship here until they get a test-only
`@ehazlett/e2e` package. They run vm's `@ehazlett/vm/e2e-preflight` first; test
hosts, the `e2e: vm` label, local mode and cleanup are as in vm's README.

| Workflow                      | What it covers                                                                                                            | Hosts                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `@ehazlett/e2e/volume-strata` | Strata volume create, attach, detach, delete (skipped without `strata.url`)                                               | 1                      |
| `@ehazlett/e2e/gateway`       | A CA, an edge on test ports, an http route with a CA-issued certificate, removal                                          | 1                      |
| `@ehazlett/e2e/lb`            | An overlay network, two backend VMs, an LB in front of them, both backends healthy                                        | 1                      |
| `@ehazlett/e2e/two-host`      | Image copy between hosts, overlay VMs on both, live and offline migration                                                 | 2 (skipped with fewer) |
| `@ehazlett/e2e/teardown`      | Deletes every package's resources under a prefix (LBs, Strata volumes, overlay VMs, then vm's teardown, routes, overlays) | -                      |
| `@ehazlett/e2e/sweep`         | Teardown of every `e2e-` resource untouched for `olderThanHours` (6), then orphan check on test hosts                     | -                      |

```sh
swamp workflow run '@ehazlett/e2e/two-host' --input hostA=e2e-1 --input hostB=e2e-2
```

## Development

From the repository root:

```sh
deno task check:nox
deno task test:nox
```

`package_boundaries_test.ts` lists every file of the family and its package. It
fails when a file imports from a package its own doesn't depend on, when a
package's workflows call a package that its manifest doesn't list, or when a
manifest ships other behaviors than its own (nox's only enrollment). Host-side
helpers every package needs live in `extensions/models/_lib/host/`. A new file
goes in the test's table. `wrapper_workflow_test.ts` checks that nox's wrappers
pass vm's and gateway's workflows what they share, and that lb's overlay VM
steps match nox's `create-vm` and `delete-vm`.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
