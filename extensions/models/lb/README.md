# @ehazlett/lb

Load balancers on overlay networks. A load balancer is a small `@ehazlett/vm` VM
(`lb-<name>`, Alpine, 1 vCPU, 256 MiB) on an `@ehazlett/network/overlay`
network, running `nox-gateway --role lb`. It routes HTTP by host and path, and
TCP/UDP listeners, to pools of the network's attachments, which are picked by
tag (or `vm:<name>`) and health-checked. The `@ehazlett/gateway` edges end TLS
for its hostnames and forward plain HTTP to it. Published listeners are also
relayed from the edges' ports.

| Type                    | Owns                                                                             | Methods                                                |
| ----------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `@ehazlett/lb/balancer` | One load balancer (behavior `loadbalancer-<name>`): spec, state, metrics history | `set`, `apply`, `status`, `metrics`, `delete`, `adopt` |

`set` and `delete` only write data. `apply` runs on the VM's host: it compiles
the spec against the network's current leases (so a VM tagged into a pool joins
it), sends nox-gateway and the config to the guest over vsock (nox-agent), and
records what the LB reports. `metrics` runs `nox-gateway metrics` in the VM and
records its last 24 h of per-minute history.

## Workflows

| Workflow                  | What it does                                                                                 |
| ------------------------- | -------------------------------------------------------------------------------------------- |
| `@ehazlett/lb/lb-create`  | Record the spec, create the LB VM on the network, add its rules, send its config, route it   |
| `@ehazlett/lb/lb-update`  | Change the spec, the network's rules, the config and the edge route                          |
| `@ehazlett/lb/lb-apply`   | Send every LB (or one) its config against the current leases, record backends' health        |
| `@ehazlett/lb/lb-metrics` | Record one LB's last 24 h of traffic (requests, status codes, latency, top clients)          |
| `@ehazlett/lb/lb-rename`  | Create the new LB beside the old one, move the edge route in one reload, delete the old one  |
| `@ehazlett/lb/lb-delete`  | Remove its route and ports, delete its VM and release its address, drop its rules, forget it |

A load balancer on overlay network `apps` in front of the VMs tagged `web`:

```sh
swamp workflow run '@ehazlett/lb/lb-create' --input-file shop.yaml
```

```yaml
# shop.yaml
name: shop
network: apps
host: hv-1
hostnames: [shop.example.com]
pools:
  - { name: web, select: web, port: 8080, check: { path: /healthz } }
routes:
  - { name: all, path: /, pool: web }
imageUrls:
  x86_64: https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/cloud/nocloud_alpine-3.23.4-x86_64-uefi-cloudinit-r0.qcow2
```

`lb-create` and `lb-delete` handle the LB VM themselves. The create leases the
VM's address on the overlay network, has the host apply its membership, checks
the host has the lease's bridge, creates the VM with `@ehazlett/vm/create-vm`
(with the lease as its NIC), and brings every member in line. The delete does
the reverse with `@ehazlett/vm/delete-vm` and the lease's release. These are the
same steps nox's `create-vm` and `delete-vm` take on an overlay network, and
nox's `wrapper_workflow_test.ts` keeps the two in step. lb doesn't depend on
nox.

## End-to-end test

`@ehazlett/lb/e2e` runs `@ehazlett/pki`, `@ehazlett/gateway` and this package
without nox, on a test host that can't reach a nox server
(`@ehazlett/vm/e2e-nonox` checks it first): a CA (`gateway-ca`), an edge on test
ports (`@ehazlett/gateway/gateway-add`), an http route with a certificate the CA
issued, the route's removal; then an overlay network the host joins, two backend
VMs on it, an LB in front of them with both backends healthy, and `lb-delete`.
`@ehazlett/lb/e2e-overlay-vm` and `e2e-overlay-vm-delete` make and delete a VM
on an overlay network the way `lb-create` does; `@ehazlett/lb/e2e-teardown`
removes a run's resources by prefix. Test hosts, local mode, `noxUrls`/`isolate`
and cleanup are as in vm's README.

```sh
swamp workflow run '@ehazlett/lb/e2e' --input host=e2e-1
```

## Requirements

- Overlay networks from `@ehazlett/network/overlay`, with the LB VM's host and
  the edges joined to the network.
- Hosts set up by `@ehazlett/vm`, with its host helpers (the guest's nox-agent,
  which `@ehazlett/vm/create-vm` installs at first boot, is how `apply` and
  `metrics` reach the VM) and the `nox-gateway` binary on the host (fetched as
  for an edge, see `@ehazlett/gateway`).
- The `nox-gateway` vault (edge routes) and `nox-vm-keys` (the VM's SSH keys).

## Upgrading from `@ehazlett/nox`

Before 2026.12.12.2 these workflows were named `@ehazlett/nox/<name>`; they are
now `@ehazlett/lb/<name>`, with the same short name, inputs and outputs
(`@ehazlett/nox/lb-create` is now `@ehazlett/lb/lb-create`). Update whatever
calls them by name: `swamp workflow run`, a nested step's `workflowIdOrName`,
scripts and UIs. Past runs stay recorded under the old names. Behaviors, their
types and their data are unchanged.

## Development

From the repository root:

```sh
deno task check:lb
deno task test:lb
```

The package's files are listed in `nox/package_boundaries_test.ts`. It fails
when a file imports anything outside this package, `@ehazlett/gateway`,
`@ehazlett/vm` and the shared host helpers in `extensions/models/_lib/host/`. It
also fails when a workflow calls a package that the manifest doesn't list as a
dependency.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
