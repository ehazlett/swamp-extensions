# @ehazlett/lb

Load balancers on overlay networks. A load balancer is a small `@ehazlett/vm` VM
(`lb-<name>`, Alpine, 1 vCPU, 256 MiB) on an `@ehazlett/network/overlay`
network, running `nox-gateway --role lb` (the gateway binary, built from nox's
source). It routes HTTP by host and path, and TCP/UDP listeners, to pools of the
network's attachments, which are picked by tag (or `vm:<name>`) and
health-checked. The `@ehazlett/gateway` edges end TLS for its hostnames and
forward plain HTTP to it. Published listeners are also relayed from the edges'
ports.

| Type                    | Owns                                                                             | Methods                                                |
| ----------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `@ehazlett/lb/balancer` | One load balancer (behavior `loadbalancer-<name>`): spec, state, metrics history | `set`, `apply`, `status`, `metrics`, `delete`, `adopt` |
| `@ehazlett/lb/watch`    | One VM host (behavior `lb-watch-<worker>`): which LBs there are out of date      | `check`                                                |

`set` and `delete` only write data. `apply` runs on the VM's host: it compiles
the spec against the network's current leases (so a VM tagged into a pool joins
it), sends nox-gateway and the config to the guest over vsock (through the guest
agent, nox-agent, that `@ehazlett/vm` VMs run), and records what the LB reports.
`metrics` runs `nox-gateway metrics` in the VM and records its last 24 h of
per-minute history.

`@ehazlett/lb/watch`'s `check` runs on a VM host: it asks the gateway of each LB
whose VM runs there for its status and records (`due`) the LBs whose state
record no longer matches it (health, what it serves, errors, version; not
traffic), so a scheduled fleet check (nox's `check-hosts`) runs `status` only
for those. It changes nothing.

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
the reverse with `@ehazlett/vm/delete-vm` and the lease's release. lb doesn't
depend on nox. (nox's own `create-vm` and `delete-vm` take the same steps on an
overlay network; its `wrapper_workflow_test.ts` keeps the two in step.)

## Running the e2e suites

`@ehazlett/lb/e2e` runs `@ehazlett/pki`, `@ehazlett/gateway` and this package on
a test host that can't reach a nox server (`@ehazlett/vm/e2e-nonox` checks it
first): a CA (`gateway-ca`), an edge on test ports
(`@ehazlett/gateway/gateway-add`), an http route with a certificate the CA
issued, the route's removal; then an overlay network the host joins, two backend
VMs on it, an LB in front of them with both backends healthy, and `lb-delete`.
`@ehazlett/lb/e2e-overlay-vm` and `e2e-overlay-vm-delete` make and delete a VM
on an overlay network the way `lb-create` does.

- **Test hosts:** swamp workers labelled `e2e: vm`, brought up out of band (a
  Linux machine or VM with KVM and `@ehazlett/vm`'s helpers; `nox-gateway` comes
  from the same helper release when it's missing). Run
  `swamp worker list --json`, keep the workers with that label, and pass one as
  `host`. Never pass any other worker: the suite changes the host (VMs, bridges,
  nftables, units, an edge on its test ports).
- **No nox:** a host that could reach a nox server (for example a VM on Nox) is
  cut off from it for the run with `noxUrls` and `isolate: true`.
- **Local fallback:** with no such worker, the suite can run on the machine
  running swamp (empty `host`, `local: true`), only with a local swamp (never
  through a serve), on Linux with `/dev/kvm` and nested KVM, run as root, and
  only with the operator's OK. It doesn't work yet: with an empty host, the
  per-host record names end in `-` and swamp refuses them.
- **Disk:** on a small disk lower `minDiskGb` (default 20).
- **Cleanup:** the suite's teardown job removes its resources whether it passed
  or not (`keep: true` leaves them for debugging); `@ehazlett/lb/e2e-teardown`
  with the run's prefix removes them later. That includes the run's certificates
  and CA, with their keys in the gateway vault. When the suite fails, read its
  `@swamp/workflow-summary` report before running it again.

```sh
swamp workflow run '@ehazlett/lb/e2e' --input host=<e2e worker> \
  --input 'noxUrls=["https://nox.example.test:7444"]' --input isolate=true
```

## Requirements

- Overlay networks from `@ehazlett/network/overlay`, with the LB VM's host and
  the edges joined to the network.
- Hosts set up by `@ehazlett/vm`, with its host helpers (the guest agent,
  nox-agent, which `@ehazlett/vm/create-vm` installs at first boot, is how
  `apply` and `metrics` reach the VM). `apply` sends the host's `nox-gateway` to
  the VM, fetching it when it's missing: from the pinned helper release
  (2026.12.12.2 on, checksum verified), through the helper source and CA the vm
  host keeps (`@ehazlett/vm/host` `install`'s `helperSource`), or, on a host
  running nox's console agent, from that agent's nox UI.

## Vaults

lb's workflows use the `gateway` vault (edge routes and certificates,
`@ehazlett/gateway`) and `vm-keys` (the LB VM's console key, `@ehazlett/vm`).
Their `vaults:` lists also allow the old names, `nox-gateway` and `nox-vm-keys`,
so records written before 2026.12.12.4 still resolve. See those packages'
READMEs for using other names and for `scripts/vault-rename.sh`, which moves an
install from the old names.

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
