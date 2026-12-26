# @ehazlett/lb

**Put a load balancer in front of a group of VMs on an overlay network, and
publish it through your edge gateways.**

## Overview

A load balancer here is a small VM (`lb-<name>`: Alpine, 1 vCPU, 256 MiB) on an
[`@ehazlett/network/overlay`](../network/overlay/README.md) network. It runs the
gateway binary in its load-balancer role. It routes HTTP by host and path, and
forwards TCP and UDP listeners, to **pools** of backends. A pool picks its
backends from the network's attachments by tag (`web`) or by VM (`vm:web-01`),
and health-checks them. A VM tagged into a pool later joins it on the next
apply.

The load balancer is reached through the
[`@ehazlett/gateway`](../gateway/README.md) edges. The edges end TLS for its
hostnames and forward plain HTTP to it. Listeners marked `publish` are also
relayed from a public port on every edge.

Dependencies only point down: lb depends on gateway,
[`@ehazlett/vm`](../vm/README.md) (which runs the LB VM) and network/overlay. lb
does not depend on nox; [`@ehazlett/nox`](../nox/README.md) uses lb as one part
of a fleet.

Where things run: the workflows create the VM on the host you name, and the
balancer's `apply`, `status` and `metrics` run on that host's swamp worker. They
reach the gateway inside the VM over vsock, through the guest agent
(`nox-agent`) that every vm VM runs. `set`, `rules` and `delete` only read and
write data.

## At a glance

| Type or workflow        | Purpose                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `@ehazlett/lb/balancer` | One load balancer (behavior `loadbalancer-<name>`): spec, state, metrics, rules        |
| `@ehazlett/lb/watch`    | One VM host (behavior `lb-watch-<worker>`): which of its LBs need a status refresh     |
| `lb-create`             | Record the spec, create the LB VM, set rules, send its config, route it                |
| `lb-update`             | Change the spec, rules, config and edge route                                          |
| `lb-apply`              | Resend every LB's (or one's) config against current leases; record health              |
| `lb-metrics`            | Record one LB's last 24 h of traffic                                                   |
| `lb-rename`             | Rename without dropping traffic: new LB beside the old, move the route, delete the old |
| `lb-delete`             | Remove the route and ports, delete the VM, drop its rules, forget it                   |

Every workflow is named `@ehazlett/lb/<name>`.

## Before you start

- **An overlay network** from `@ehazlett/network/overlay`, with the LB's host
  and the edges joined to it (or give the edges an address with `edgeNetworks`).
- **A VM host** set up by `@ehazlett/vm`, with its host helpers. The gateway
  binary is fetched for the LB from the same pinned helper release when the host
  doesn't have it.
- **At least one edge** from `@ehazlett/gateway`, and its CA (`gateway-ca`) if
  you don't bring a certificate.
- **Vaults:** `gateway` (edge certificates) and `vm-keys` (the LB VM's console
  key):

  ```sh
  swamp vault create local_encryption gateway
  swamp vault create local_encryption vm-keys
  ```

## Quick start

Write the load balancer's spec. This one serves `shop.example.com` from the VMs
tagged `web` on overlay network `apps`, running on host `host-a`:

```yaml
# shop.yaml
name: shop
network: apps
host: host-a
hostnames: [shop.example.com]
pools:
  - { name: web, select: web, port: 8080, check: { path: /healthz } }
routes:
  - { name: all, path: /, pool: web }
imageUrls:
  x86_64: https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/cloud/nocloud_alpine-3.23.4-x86_64-uefi-cloudinit-r0.qcow2
```

```sh
# Install the extension (pulls in gateway, vm, network/overlay and pki)
swamp extension pull @ehazlett/lb

# Create the load balancer from the spec
swamp workflow run @ehazlett/lb/lb-create --input-file shop.yaml

# Read back its spec and state (backends' health)
swamp data query 'behavior("loadbalancer-shop")' --select content
```

## Examples

### Pick up new backends

After you tag more VMs `web`, resend the config so they join the pool:

```sh
swamp workflow run @ehazlett/lb/lb-apply --input name=shop
```

### Add a TCP listener published on the edges

Change the spec with `lb-update` (it takes the same spec fields as `lb-create`,
without `host` and `imageUrls`). Here a Postgres pool is reachable at
`lb-shop:5432` inside the network and on port 28432 of every edge:

```yaml
# shop-update.yaml
name: shop
network: apps
hostnames: [shop.example.com]
pools:
  - { name: web, select: web, port: 8080, check: { path: /healthz } }
  - { name: db, select: vm:db-01, port: 5432, check: { kind: tcp } }
routes:
  - { name: all, path: /, pool: web }
listeners:
  - {
      name: pg,
      protocol: tcp,
      port: 5432,
      pool: db,
      publish: true,
      publicPort: 28432,
    }
```

```sh
swamp workflow run @ehazlett/lb/lb-update --input-file shop-update.yaml
```

### See its traffic

Record the last 24 hours in 15-minute buckets, then read it back:

```sh
swamp workflow run @ehazlett/lb/lb-metrics --input name=shop --input step=15
swamp data query 'behavior("loadbalancer-shop") && name == "metrics"' --select content
```

### Delete it

This also takes the LB's rules out of the network's firewall:

```sh
swamp workflow run @ehazlett/lb/lb-delete --input name=shop --input network=apps
```

## Reference

### The spec

| Field       | Meaning                                                                                                     |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| `name`      | 1–30 lowercase letters, digits and dashes, starting with a letter. VM and edge route are `lb-<name>`        |
| `network`   | The overlay network it serves                                                                               |
| `hostnames` | Up to 50 names the edges route to it (default none)                                                         |
| `pools`     | 1–20 pools: `{name, select, port, check}`                                                                   |
| `routes`    | Up to 50 HTTP routes: `{name, path, pool, hosts}`. Empty means TCP/UDP listeners only                       |
| `listeners` | Up to 16 TCP/UDP listeners: `{name, protocol, port, pool, publish, publicPort, proxyProtocol, idleSeconds}` |

- **`select`**: a tag (`web` or `tag:web`) or `vm:<name>`.
- **`check`**: `kind` (`http` or `tcp`; empty means `http` when `path` is set,
  otherwise no check), `path`, `intervalSeconds` (5), `timeoutSeconds` (2),
  `rise` (2), `fall` (3).
- **Route `hosts`**: limit a route to these hosts (empty: any). `path` starts
  with `/`. Each route's `pool` must exist.
- **Listeners**: `port` is the port on the LB (VMs reach it at
  `lb-<name>:<port>`). `publish` with `publicPort` (28000–32678) relays it from
  every edge; you pick the port and keep it. `proxyProtocol` sends backends a
  PROXY v2 header with the client's address (they must parse it). `idleSeconds`
  ends a UDP flow after that long without a datagram (default 30).

### Workflow inputs

| Workflow     | Required                                                        | Optional (default)                                                                                                                                             |
| ------------ | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lb-create`  | `name`, `network`, `host`, `pools`, `routes`, `imageUrls`       | `hostnames`, `listeners`, `certificate`, `edgeNetworks`, `skipRoute` (false), `vcpus` (1), `memoryMb` (256), `diskGb` (1), `skipMembers`, `requireNew` (false) |
| `lb-update`  | `name`, `network`, `pools`, `routes`                            | `hostnames`, `listeners`, `certificate`, `edgeNetworks`, `skipMembers`                                                                                         |
| `lb-apply`   |                                                                 | `name` (empty: all), `bootSeconds` (20), `refresh` (false), `failOnError` (false)                                                                              |
| `lb-metrics` | `name`                                                          | `step` (5 minutes: 1, 5, 15 or 60), `top` (10, 1–10), `since` (RFC 3339; empty: last 24 h)                                                                     |
| `lb-rename`  | `from`, `to`, `network`, `host`, `pools`, `routes`, `imageUrls` | `hostnames`, `listeners`, `certificate`, `edgeNetworks`, `skipMembers`, `requireNew` (false)                                                                   |
| `lb-delete`  | `name`, `network`                                               | `hostRoutes` (its custom hostnames' `h-<slug>` routes), `skipMembers`                                                                                          |

- `imageUrls` is the Alpine cloud image per architecture: `{x86_64, aarch64}`.
- `certificate` names the edge certificate for the hostnames (for example a
  managed domain's wildcard). Empty: one is issued from the gateway's CA.
- `edgeNetworks` (`[{network, host}]`) gives edges an address on the network
  first. `skipMembers` leaves offline overlay members out of member applies.
- `requireNew` refuses a name that already has a load balancer record, or whose
  VM `lb-<name>` has a record, a directory or a root disk on the host, or a
  lease on the network, before anything is recorded. Without it, `lb-create`
  replaces the record and adopts the rest. `lb-rename` checks the new name
  (`to`) and leaves the old load balancer as it is when it refuses.

### Firewall rules

The overlay firewall drops traffic between attachments unless a rule allows it,
so `lb-create` and `lb-update` set the LB's own rules as the network's owned
rule set `lb-<name>` (`@ehazlett/network/overlay/network-set-rules`):

| Rule                                                      | When                                                                               |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `edge` → `vm:lb-<name>`, `tcp 80`                         | It has HTTP routes                                                                 |
| `any` → `vm:lb-<name>`, each listener's protocol and port | For each listener                                                                  |
| `vm:lb-<name>` → each pool's `select`, on the pool's port | For each pool, over `tcp` when a route uses it and each protocol its listeners use |

The set is replaced whole on each `lb-update` and removed by `lb-delete`. It
compiles into a firewall chain of its own, so the network's own rules (set with
`network-set-rules` without an owner) and other owners' sets are never touched,
and you don't need to keep the LB's rules when you change the network's. Nothing
is applied when the set hasn't changed. The balancer's `rules` method works out
the set and records it as its `rules` data.

The LB VM is also tagged `lb` on the network.

### Who may reach it through the edges

`lb-create` takes `access`, a list of IPv4 subnets that covers the load
balancer's hostnames, custom hostnames and published ports:

```yaml
access:
  - { subnet: 203.0.113.0/24, note: Office }
  - { subnet: 198.51.100.7, note: Home }
```

Left out, a new load balancer is public (`0.0.0.0/0`), and running `lb-create`
again keeps what is stored. An empty list lets nobody in. Change it later with
`@ehazlett/gateway/gateway-access`; `lb-update` doesn't touch it. The
[gateway README](../gateway/README.md#who-may-reach-a-load-balancer) says what
the edges need for it and what it doesn't cover.

### What the workflows do

- **`lb-create`** stores who may reach it through the edges, records the spec,
  leases the VM's address on the overlay network, has the host apply its
  membership, checks the host has the network's bridge, creates the VM with
  `@ehazlett/vm/create-vm` (the lease as its NIC), brings every member in line,
  sets its firewall rules, sends the config, publishes its ports and routes its
  hostnames (`gateway-route`, route `lb-<name>`).
- **`lb-rename`** gives the new load balancer the old one's access rules before
  it is recorded, and again right before its ports and route move. If that
  fails, nothing moves and the old one stays.
- **`lb-update`** records the new spec, replaces its owned rule set with the
  rules the new spec needs, sends the config and updates the edge route.
- **`lb-delete`** reverses `lb-create`: removes the edge route and published
  ports, deletes the VM with `@ehazlett/vm/delete-vm`, releases the lease,
  removes its owned rule set, forgets the balancer (it fails when it can't
  remove the balancer's record) and then its access rules, unless the edges'
  tables still have something of it. It deletes the VM only when the VM has a
  record: a directory or root disk left by a create that failed before that
  stays on the host, and a later `lb-create` with `requireNew` is refused until
  you run `@ehazlett/vm/delete-vm` for `lb-<name>`.
- **`lb-apply`** compiles each spec against the network's current leases (so
  tagged VMs join and deleted ones leave), sends the binary when it differs and
  the config, and records backends' health. Unchanged configs aren't reloaded. A
  run over every LB carries on past one that fails, unless `failOnError`.
  `refresh` fetches the binary again and rolls it out.
- **`lb-metrics`** records the gateway's per-bucket requests, status codes,
  latency and top clients. A failed read fails the run and keeps the last good
  record.
- **`@ehazlett/lb/watch`'s `check`** asks each LB VM on its host for its status
  and records (`due`) the LBs whose state record no longer matches (health, what
  it serves, errors, version). A scheduled fleet check then runs `status` only
  for those. It changes nothing.

### Where the binary comes from

`apply` sends the host's copy of the gateway binary to the VM. When the host has
none, it fetches one: from the pinned, checksummed helper release, through the
helper source and CA that `@ehazlett/vm/host` keeps, or, on a host running nox's
console agent, from that agent's nox UI.

### Vaults

The workflows use `gateway` and `vm-keys`. See the
[gateway](../gateway/README.md) and [vm](../vm/README.md) READMEs for using
other names.

### End-to-end suites

lb's end-to-end suites ship in [`@ehazlett/e2e`](../e2e/README.md), not here:
`@ehazlett/e2e/lb-standalone` runs pki, gateway and lb together on one test host
(a CA, an edge on test ports, a route with a CA-issued certificate, then an
overlay network, two backend VMs and an LB with both backends healthy, and
`lb-delete`), and `@ehazlett/e2e/lb-teardown` cleans up after a run. They were
`@ehazlett/lb/e2e` and `@ehazlett/lb/e2e-…` before lb 2026.12.15.1. They change
the host, so run them only on dedicated test hosts.

### Local mode

The host name `local` means the machine running swamp: steps for it run
unplaced, there. Use it only from a local swamp. A worker named `local` can't be
placed on.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
