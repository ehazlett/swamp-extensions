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
(`nox-agent`) that every vm VM runs. `set` and `delete` only write data.

## At a glance

| Type or workflow        | Purpose                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `@ehazlett/lb/balancer` | One load balancer (behavior `loadbalancer-<name>`): spec, state, metrics               |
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
networkRules:
  - network: apps
    rules: # the network's whole rule list, including the LB's
      - { from: edge, to: vm:lb-shop, ports: tcp 80 }
      - { from: vm:lb-shop, to: web, ports: tcp 8080 }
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
networkRules:
  - network: apps
    rules:
      - { from: edge, to: vm:lb-shop, ports: "tcp 80,5432" }
      - { from: vm:lb-shop, to: web, ports: tcp 8080 }
      - { from: vm:lb-shop, to: vm:db-01, ports: tcp 5432 }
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

Pass the network's rule list without the LB's rules. The list replaces all of
the network's rules, so keep any others (here, one for SSH):

```sh
swamp workflow run @ehazlett/lb/lb-delete --input name=shop --input network=apps \
  --input 'networkRules:json=[{"network":"apps","rules":[{"from":"admin","to":"web","ports":"tcp 22"}]}]'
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

| Workflow     | Required                                                        | Optional (default)                                                                                                                                       |
| ------------ | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lb-create`  | `name`, `network`, `host`, `pools`, `routes`, `imageUrls`       | `hostnames`, `listeners`, `certificate`, `networkRules`, `edgeNetworks`, `skipRoute` (false), `vcpus` (1), `memoryMb` (256), `diskGb` (1), `skipMembers` |
| `lb-update`  | `name`, `network`, `pools`, `routes`                            | `hostnames`, `listeners`, `certificate`, `networkRules`, `edgeNetworks`, `skipMembers`                                                                   |
| `lb-apply`   |                                                                 | `name` (empty: all), `bootSeconds` (20), `refresh` (false), `failOnError` (false)                                                                        |
| `lb-metrics` | `name`                                                          | `step` (5 minutes: 1, 5, 15 or 60), `top` (10, 1–10), `since` (RFC 3339; empty: last 24 h)                                                               |
| `lb-rename`  | `from`, `to`, `network`, `host`, `pools`, `routes`, `imageUrls` | `hostnames`, `listeners`, `certificate`, `networkRules` (both LBs'), `finalRules` (without the old one's), `edgeNetworks`, `skipMembers`                 |
| `lb-delete`  | `name`, `network`                                               | `hostRoutes` (its custom hostnames' `h-<slug>` routes), `networkRules`, `skipMembers`                                                                    |

- `imageUrls` is the Alpine cloud image per architecture: `{x86_64, aarch64}`.
- `certificate` names the edge certificate for the hostnames (for example a
  managed domain's wildcard). Empty: one is issued from the gateway's CA.
- `networkRules` is `[{network, rules}]`, and each list **replaces** the
  network's whole rule list. Without rules the edges can't reach the LB and the
  LB can't reach its pools: the overlay firewall is default-deny. The LB VM is
  tagged `lb` on the network.
- `edgeNetworks` (`[{network, host}]`) gives edges an address on the network
  first. `skipMembers` leaves offline overlay members out of member applies.

### What the workflows do

- **`lb-create`** records the spec, leases the VM's address on the overlay
  network, has the host apply its membership, checks the host has the network's
  bridge, creates the VM with `@ehazlett/vm/create-vm` (the lease as its NIC),
  brings every member in line, sets the rules, sends the config, publishes its
  ports and routes its hostnames (`gateway-route`, route `lb-<name>`).
- **`lb-delete`** reverses it: removes the edge route and published ports,
  deletes the VM with `@ehazlett/vm/delete-vm`, releases the lease, sets the
  rules and forgets the balancer.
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

### End-to-end suite

`@ehazlett/lb/e2e` runs pki, gateway and lb together on one test host: a CA, an
edge on test ports, a route with a CA-issued certificate, then an overlay
network, two backend VMs and an LB with both backends healthy, and `lb-delete`.
The edge listens on test ports (`https` default `:8443`). It **changes the
host** (VMs, bridges, nftables, units, an edge), so only pass a worker labelled
`e2e: vm`:

```sh
swamp workflow run @ehazlett/lb/e2e --input host=e2e-host-1
```

- Its teardown runs whether it passed or not (`keep: true` leaves resources for
  debugging). `@ehazlett/lb/e2e-teardown` with the run's prefix cleans up later,
  including its certificates and CA.
- `noxUrls` with `isolate: true` cuts a host off from a nox server for the run.
  On a small disk, lower `minDiskGb` (default 20).
- `host: local` with `local: true` runs on the machine running swamp. Only do
  that from a local swamp (never through a serve), on Linux with nested KVM, as
  root, and with the operator's OK.
- If it fails, read its `@swamp/workflow-summary` report before re-running.

### Local mode

The host name `local` means the machine running swamp: steps for it run
unplaced, there. Use it only from a local swamp. A worker named `local` can't be
placed on.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
