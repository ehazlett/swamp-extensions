# @ehazlett/nox

Nox's fleet layer, on top of `@ehazlett/vm` (VMs on Linux KVM hosts, see its
README): host enrollment, VMs on overlay networks (`@ehazlett/network/overlay`)
and with durable Strata volumes (`@ehazlett/volume/strata`), the gateway (edges,
routes, domains, with certificates from `@ehazlett/pki`) and load balancers.

| Type                        | Owns                                                          |
| --------------------------- | ------------------------------------------------------------- |
| `@ehazlett/nox/enrollment`  | One host joining nox: asked, joined, removed, kept as history |
| `@ehazlett/gateway/edge`    | nox-gateway on one edge host, where every connection lands    |
| `@ehazlett/gateway/routes`  | The routes every edge serves                                  |
| `@ehazlett/gateway/domains` | Custom domains and their certificates                         |
| `@ehazlett/lb/balancer`     | A load balancer: a small overlay VM routing to pools of VMs   |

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
key, resize, NAT migration and host-configure/upgrade workflows moved to vm with
their `@ehazlett/nox/` names, until the split's final rename.

## End-to-end tests

The suites that cross packages ship here until they get a test-only
`@ehazlett/e2e` package, so production packages don't depend on gateway, lb or
overlay. They run vm's `@ehazlett/vm/e2e-preflight` first; test hosts, the
`e2e: vm` label, local mode and cleanup are as in vm's README.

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

nox is splitting into `@ehazlett/pki`, `@ehazlett/volume/strata`,
`@ehazlett/vm`, `@ehazlett/gateway`, `@ehazlett/lb` and a thin `@ehazlett/nox`.
pki (`extensions/models/pki/`), volume/strata
(`extensions/models/volume/strata/`) and vm (`extensions/models/vm/`) are their
own packages already; nox declares them as dependencies.
`package_boundaries_test.ts` lists each file's package and fails when a file
imports from a package its own doesn't depend on. Host-side helpers they all
need live in `extensions/models/_lib/host/`. A new file goes in the test's
table.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
