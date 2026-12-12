# @ehazlett/gateway

Edge gateways run through swamp workers. An edge is a host running
`nox-gateway`, where every inbound connection lands. swamp keeps one route table
(HTTP routes that end TLS at the edge, TLS passthrough, an SSH jump host,
published TCP/UDP ports) and pushes it with its certificates to every edge. Each
edge checks the new config and reloads in place, and an edge that refuses a
config keeps serving its old one. Certificates come from `@ehazlett/pki` (a
private CA for internal names, ACME for custom hostnames) and from managed
domains' ACME wildcards. An upstream on an `@ehazlett/network/overlay` network
is reached by giving the edges an address on that network.

| Type                        | Owns                                                                                 | Methods                                                       |
| --------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `@ehazlett/gateway/edge`    | nox-gateway on one edge host (behavior `gateway-<worker>`): unit, user, listen ports | `install`, `apply`, `status`, `disconnect`, `remove`, `adopt` |
| `@ehazlett/gateway/routes`  | The route table every edge serves, the SSH jump host and published ports (data only) | `set`, `rename`, `remove`, `ssh`, `ports`, `adopt`            |
| `@ehazlett/gateway/domains` | Managed domains and custom hostnames' ACME settings (data only)                      | `set`, `remove`, `setCustom`, `release`, `adopt`              |

`edge` methods run on the edge host, as workflow steps placed on its worker.
`routes` and `domains` only write data on serve.

## Workflows

The workflows that moved here from nox keep their `@ehazlett/nox/` names until
the split's final rename (swamp-extens-10). `gateway-add` is new and already has
its final name: nox's `@ehazlett/nox/gateway-add` wraps it and also records the
machine's enrollment.

| Workflow                                                | What it does                                                                            |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `@ehazlett/gateway/gateway-add`                         | Make a host an edge: install nox-gateway on these listen addresses, serve the table     |
| `@ehazlett/nox/gateway-apply`                           | Push the route table and its certificates to every edge (or one)                        |
| `@ehazlett/nox/gateway-status`                          | Record every edge's state, routes' connections and errors, certificate expiry           |
| `@ehazlett/nox/gateway-remove`                          | Stop being an edge: remove nox-gateway, its unit, config, certificates and user         |
| `@ehazlett/nox/gateway-ca`                              | Make the CA that signs certificates for internal names (`@ehazlett/pki/ca`)             |
| `@ehazlett/nox/gateway-route`, `gateway-route-remove`   | Add, change or remove a route (an http route gets a CA certificate unless one is named) |
| `@ehazlett/nox/gateway-route-rename`                    | Rename a route and repoint it, with its custom hostnames, in one reload                 |
| `@ehazlett/nox/gateway-hostname`                        | Add a custom hostname to a route, with an ACME (HTTP-01) certificate                    |
| `@ehazlett/nox/gateway-ssh`                             | Set the edges' SSH jump host: on or off, port, users and keys, the VMs it reaches       |
| `@ehazlett/nox/gateway-custom`                          | Custom hostnames' ACME contact, server and HTTP-01 forwarding                           |
| `@ehazlett/nox/gateway-domain`, `gateway-domain-remove` | Add, change or remove a managed domain                                                  |
| `@ehazlett/nox/gateway-domain-cert`                     | Issue or renew a managed domain's wildcard (DNS-01)                                     |
| `@ehazlett/nox/gateway-renew`                           | Renew every certificate that is due or whose CA changed, then push them                 |

An edge with a route to a service, its certificate from the CA:

```sh
swamp workflow run '@ehazlett/nox/gateway-ca'
swamp workflow run '@ehazlett/gateway/gateway-add' --input host=edge-1
swamp workflow run '@ehazlett/nox/gateway-route' --input name=app \
  --input 'hosts:json=["app.example.internal"]' --input upstream=http://10.0.0.5:8080
```

The workflows that take `edgeNetworks` and `networkRules` give edges an address
on an overlay network (`@ehazlett/network/overlay/network-edge`) and set that
network's allow rules (`network-rules`) before the push, so an edge can reach an
upstream there. Pass the default empty lists for upstreams the edges already
reach.

## Requirements

- The edge host needs the `nox-gateway` binary. `install` fetches it with the
  host's `nox-bootstrap`, or from the UI its console agent uses, when it isn't
  already at `/opt/nox/nox-gateway/nox-gateway`. Generic sources come with
  swamp-extens-3.
- Certificate keys and the SSH jump host's key are kept in the `nox-gateway`
  vault. The name is kept from nox so existing data loads unchanged. Create the
  vault before the first run:

  ```sh
  swamp vault create local_encryption nox-gateway
  ```

## Development

From the repository root:

```sh
deno task check:gateway
deno task test:gateway
```

The package's files are listed in `nox/package_boundaries_test.ts`. It fails
when a file imports anything outside this package, `@ehazlett/pki` and the
shared host helpers in `extensions/models/_lib/host/`. It also fails when a
workflow calls a package that the manifest doesn't list as a dependency.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
