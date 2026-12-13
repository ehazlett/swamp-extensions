# @ehazlett/gateway

Edge gateways run through swamp workers. An edge is a host running `nox-gateway`
(the gateway binary, built from nox's source), where every inbound connection
lands. swamp keeps one route table (HTTP routes that end TLS at the edge, TLS
passthrough, an SSH jump host, published TCP/UDP ports) and pushes it with its
certificates to every edge. Each edge checks the new config and reloads in
place, and an edge that refuses a config keeps serving its old one. Certificates
come from `@ehazlett/pki` (a private CA for internal names, ACME for custom
hostnames) and from managed domains' ACME wildcards. An upstream on an
`@ehazlett/network/overlay` network is reached by giving the edges an address on
that network.

| Type                        | Owns                                                                                 | Methods                                                       |
| --------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `@ehazlett/gateway/edge`    | nox-gateway on one edge host (behavior `gateway-<worker>`): unit, user, listen ports | `install`, `apply`, `status`, `disconnect`, `remove`, `adopt` |
| `@ehazlett/gateway/routes`  | The route table every edge serves, the SSH jump host and published ports (data only) | `set`, `rename`, `remove`, `ssh`, `ports`, `adopt`            |
| `@ehazlett/gateway/domains` | Managed domains and custom hostnames' ACME settings (data only)                      | `set`, `remove`, `setCustom`, `release`, `adopt`              |

`edge` methods run on the edge host, as workflow steps placed on its worker.
`routes` and `domains` only write data on serve.

## Workflows

| Workflow                                                    | What it does                                                                            |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `@ehazlett/gateway/gateway-add`                             | Make a host an edge: install nox-gateway on these listen addresses, serve the table     |
| `@ehazlett/gateway/gateway-apply`                           | Push the route table and its certificates to every edge (or one)                        |
| `@ehazlett/gateway/gateway-status`                          | Record every edge's state, routes' connections and errors, certificate expiry           |
| `@ehazlett/gateway/gateway-remove`                          | Stop being an edge: remove nox-gateway, its unit, config, certificates and user         |
| `@ehazlett/gateway/gateway-ca`                              | Make the CA that signs certificates for internal names (`@ehazlett/pki/ca`)             |
| `@ehazlett/gateway/gateway-route`, `gateway-route-remove`   | Add, change or remove a route (an http route gets a CA certificate unless one is named) |
| `@ehazlett/gateway/gateway-route-rename`                    | Rename a route and repoint it, with its custom hostnames, in one reload                 |
| `@ehazlett/gateway/gateway-hostname`                        | Add a custom hostname to a route, with an ACME (HTTP-01) certificate                    |
| `@ehazlett/gateway/gateway-ssh`                             | Set the edges' SSH jump host: on or off, port, users and keys, the VMs it reaches       |
| `@ehazlett/gateway/gateway-custom`                          | Custom hostnames' ACME contact, server and HTTP-01 forwarding                           |
| `@ehazlett/gateway/gateway-domain`, `gateway-domain-remove` | Add, change or remove a managed domain                                                  |
| `@ehazlett/gateway/gateway-domain-cert`                     | Issue or renew a managed domain's wildcard (DNS-01)                                     |
| `@ehazlett/gateway/gateway-renew`                           | Renew every certificate that is due or whose CA changed, then push them                 |

An edge with a route to a service, its certificate from the CA:

```sh
swamp workflow run '@ehazlett/gateway/gateway-ca'
swamp workflow run '@ehazlett/gateway/gateway-add' --input host=edge-1
swamp workflow run '@ehazlett/gateway/gateway-route' --input name=app \
  --input 'hosts:json=["app.example.internal"]' --input upstream=http://10.0.0.5:8080
```

The workflows that take `edgeNetworks` and `networkRules` give edges an address
on an overlay network (`@ehazlett/network/overlay/network-edge`) and set that
network's allow rules (`network-rules`) before the push, so an edge can reach an
upstream there. Pass the default empty lists for upstreams the edges already
reach.

## Requirements

- `install` puts the `nox-gateway` binary in place when it's missing (and again
  with `upgrade`). It ships in the same pinned, checksummed `vm-helpers-<date>`
  release as `@ehazlett/vm`'s host helpers (from 2026.12.12.2), built
  reproducibly from nox's source, and goes to `/opt/vm/nox-gateway/nox-gateway`
  (`/opt/nox/nox-gateway/nox-gateway` on a host not moved yet, or where
  `nox-bootstrap` put it). Every download is checked against its SHA-256 first;
  a mismatch is refused and the old copy stays. The host needs `curl` and to
  reach the release (or a mirror).
- **Where it comes from:** the public release by default. `install`'s
  `binarySource` picks another: `nox:<nox UI URL>` (a nox UI's mirror), or a URL
  template with `{version}`, `{helper}` (`nox-gateway`), `{kind}` (`gateway`)
  and `{arch}`; `binaryCaCert` trusts a private CA. The edge keeps both
  (`/etc/nox/gateway/binary-source.json`), so later installs and `gateway-add`
  runs without them use them; `binarySource: default` goes back to the public
  release. `binaryVersion` with `binarySha256` installs a build of one's own.
  `gateway-add` (and nox's `@ehazlett/nox/gateway-add`) takes all four and hands
  them to `install`; left empty (the default), they change nothing:

  ```sh
  swamp workflow run '@ehazlett/gateway/gateway-add' --input host=edge-1 \
    --input binarySource=nox:https://nox.example.internal:7444 \
    --input "binaryCaCert=$(cat nox-ca.pem)"
  ```
- **On a host nox manages** (with `nox-bootstrap` or nox's console agent), and
  no source chosen, `install` keeps fetching it from nox as before:
  `nox-bootstrap update`, or the nox UI the console agent uses.
- `disconnect` takes an edge-only machine out of nox (`nox-bootstrap leave`); it
  is only for hosts nox manages. `remove` works anywhere.

## Vaults

Certificate keys, the ACME account, managed domains' DNS-provider credentials
and the SSH jump host's key are kept in the `gateway` vault, shared with
`@ehazlett/pki`. Create it before the first run:

```sh
swamp vault create local_encryption gateway
```

- **Another name:** the jump host key's vault is the `routes` behavior's
  `sshHostKey` resource `vaultName`, and pki's resources say where its keys go.
  swamp's per-behavior override in a definition
  (`resources: { sshHostKey: { vaultName: <name> } }`) or a step's
  `dataOutputOverrides` changes it. The workflows' `vaults:` allow-lists and
  `gateway-domain-cert`'s `vault.get` name `gateway` (and the old
  `nox-gateway`), so a third name means changing your copy of those too: swamp's
  allow-lists are fixed names.
- **Upgrading from `nox-gateway`:** before 2026.12.12.4 these secrets went to
  `nox-gateway`. Records written then name that vault and keep resolving (keep
  it, the workflows allow both names). New ones go to `gateway`, and
  `gateway-domain-cert` reads DNS credentials from it, so copy them over:
  `scripts/vault-rename.sh` from this repository creates `gateway` and copies
  every old key.

## Running the e2e suites

`@ehazlett/lb/e2e` runs gateway, pki and lb on a test host that can't reach nox:
a CA (`gateway-ca`), an edge from `gateway-add` on test ports, routes and the
load balancer behind them. See lb's README, "Running the e2e suites", for test
hosts (swamp workers labelled `e2e: vm`), the local fallback and cleanup.
`gateway-add` installs `nox-gateway` from the helper release (see
"Requirements"), so the test host needs to reach it.

## Using with nox

`@ehazlett/nox` builds its edges on this package. Its
`@ehazlett/nox/gateway-add` wraps `gateway-add` and also records the machine's
enrollment, and its `gateway-disconnect` takes an edge-only machine out of its
fleet. nox's `@ehazlett/e2e/gateway` suite covers that path.

## Upgrading from `@ehazlett/nox`

Before 2026.12.12.2 the workflows that came from nox (all but `gateway-add`)
were named `@ehazlett/nox/<name>`; they are now `@ehazlett/gateway/<name>`, with
the same short name, inputs and outputs (`@ehazlett/nox/gateway-route` is now
`@ehazlett/gateway/gateway-route`). Update whatever calls them by name:
`swamp workflow run`, a nested step's `workflowIdOrName`, scripts and UIs. Past
runs stay recorded under the old names. Behaviors, their types and their data
are unchanged.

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
