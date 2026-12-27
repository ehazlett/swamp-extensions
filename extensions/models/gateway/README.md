# @ehazlett/gateway

**Run edge gateways on your hosts and push one shared route table, with its
certificates, to all of them.**

## Overview

An edge is a host where inbound traffic lands. This package installs the gateway
service (`nox-gateway`) on each edge host and keeps one route table in swamp:
HTTP routes that end TLS at the edge, TLS passthrough by name, an SSH jump host,
and published TCP/UDP ports. Every change is pushed to every edge. Each edge
checks the new config before it reloads in place. An edge that refuses a config
keeps serving its old one.

Certificates come from [`@ehazlett/pki`](../pki/README.md): a private CA for
internal names, and ACME (for example Let's Encrypt) for custom hostnames and
for the wildcards of managed domains. When an upstream lives on an
[`@ehazlett/network/overlay`](../network/overlay/README.md) network, the
workflows can give the edges an address on that network first, and they let the
edges through its firewall to the upstreams they route to.

Dependencies only point down: gateway depends on pki and network/overlay.
[`@ehazlett/lb`](../lb/README.md) builds on gateway (its load balancers are
routed through the edges), and [`@ehazlett/nox`](../nox/README.md) uses it for a
fleet's edges. gateway works without either.

Where things run: the `edge` behavior's methods run on the edge host, as
workflow steps placed on that host's swamp worker. The `routes` and `domains`
behaviors only write data, so they run wherever swamp runs (usually the serve).
In practice you drive everything through the workflows.

## At a glance

| Type or workflow                          | Purpose                                                                                                         |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `@ehazlett/gateway/edge`                  | The gateway service on one edge host (behavior `gateway-<worker>`)                                              |
| `@ehazlett/gateway/routes`                | The route table, SSH jump host, published ports, load balancers' access rules and edge reach (`gateway-routes`) |
| `@ehazlett/gateway/domains`               | Managed domains and custom-hostname ACME settings (behavior `gateway-domains`)                                  |
| `gateway-add`                             | Make a host an edge and serve the current table                                                                 |
| `gateway-remove`                          | Stop being an edge: remove the service, config, certificates and user                                           |
| `gateway-apply`                           | Push the table and its certificates to every edge (or one)                                                      |
| `gateway-status`                          | Record each edge's state, traffic, errors and certificate expiry (every 5 min)                                  |
| `gateway-ca`                              | Make the private CA that signs internal names                                                                   |
| `gateway-route`, `gateway-route-remove`   | Add, change or remove a route                                                                                   |
| `gateway-route-rename`                    | Rename a route and repoint it, in one reload                                                                    |
| `gateway-access`                          | Change who may reach a load balancer through the edges                                                          |
| `gateway-access-init`                     | Store the public rule for load balancers that have none                                                         |
| `gateway-theme`                           | Set the colors of the edges' error page                                                                         |
| `gateway-hostname`                        | Add a custom hostname to a route, with an ACME (HTTP-01) certificate                                            |
| `gateway-custom`                          | Set the ACME contact, server and HTTP-01 forwarding for custom hostnames                                        |
| `gateway-domain`, `gateway-domain-remove` | Add, change or remove a managed domain                                                                          |
| `gateway-domain-cert`                     | Issue or renew a managed domain's wildcard (DNS-01)                                                             |
| `gateway-ssh`                             | Turn the SSH jump host on or off and set who and what it reaches                                                |
| `gateway-renew`                           | Renew every certificate that is due, then push (daily)                                                          |

Every workflow is named `@ehazlett/gateway/<name>`.

## Before you start

- **A swamp worker on each edge host.** A workflow's `host` input is that
  worker's name. Edges run on Linux (x86_64 or aarch64) and need `curl` and a
  route to the binary's download (see
  [Where the binary comes from](#where-the-binary-comes-from)).
- **The `gateway` vault.** Certificate keys, the ACME account, DNS-provider
  credentials and the SSH jump host's key live there. It is shared with pki:

  ```sh
  swamp vault create local_encryption gateway
  ```

## Quick start

```sh
# Install the extension (pulls in pki and network/overlay)
swamp extension pull @ehazlett/gateway

# Create the vault the certificates' keys go in
swamp vault create local_encryption gateway

# Make the private CA (behavior ca-nox) that issues route certificates
swamp workflow run @ehazlett/gateway/gateway-ca

# Turn host web-01 into an edge listening on :80 and :443
swamp workflow run @ehazlett/gateway/gateway-add --input host=web-01

# Route app.example.com to a service; a certificate is issued from the CA
swamp workflow run @ehazlett/gateway/gateway-route --input name=app \
  --input 'hosts:json=["app.example.com"]' \
  --input upstream=http://10.0.0.5:8080

# Read back the route table and the edge's state
swamp data query 'behavior("gateway-routes")' --select content
swamp workflow run @ehazlett/gateway/gateway-status --input host=web-01
```

## Examples

### Pass TLS straight through to an upstream

A `passthrough` route sends TLS to the upstream untouched, picked by SNI (the
name the client asks for). Plain HTTP for the same names can go to
`httpUpstream`:

```sh
swamp workflow run @ehazlett/gateway/gateway-route --input name=git \
  --input 'hosts:json=["git.example.com"]' --input kind=passthrough \
  --input upstream=10.0.0.7:443 --input httpUpstream=10.0.0.7:80
```

### Reach an upstream on an overlay network

Give the edge an address on overlay network `apps` before the route is pushed.
The firewall rule that lets the edges reach the upstream is added for you (see
[Overlay firewall rules](#overlay-firewall-rules)):

```sh
swamp workflow run @ehazlett/gateway/gateway-route --input name=api \
  --input 'hosts:json=["api.example.com"]' \
  --input upstream=http://10.250.0.12:8080 \
  --input 'edgeNetworks:json=[{"network":"apps","host":"web-01"}]'
```

### Add a public hostname with an ACME certificate

Set the ACME contact once, then add the hostname to an existing route. The
hostname gets its own route (`h-<slug>`) and certificate:

```sh
swamp workflow run @ehazlett/gateway/gateway-custom \
  --input 'custom:json={"email":"ops@example.com","acmeServer":"https://acme-v02.api.letsencrypt.org/directory","http01":"10.0.0.2:8402"}'

swamp workflow run @ehazlett/gateway/gateway-hostname \
  --input hostname=www.example.com --input name=h-www-example-com --input parent=app
```

### Manage a domain with a wildcard certificate

An `acme` domain gets a public wildcard through DNS-01. Store the DNS provider's
credentials in the `gateway` vault under `dns-<slug>-...` keys (the slug is the
domain with dots as dashes), then add the domain:

```sh
echo "$AWS_ACCESS_KEY_ID" | swamp vault put gateway dns-apps-example-com-aws-access-key-id
echo "$AWS_SECRET_ACCESS_KEY" | swamp vault put gateway dns-apps-example-com-aws-secret-access-key

swamp workflow run @ehazlett/gateway/gateway-domain --input 'domain:json={
  "name":"apps.example.com","certificates":"acme","provider":"route53",
  "providerEnv":{"AWS_REGION":"us-east-1","AWS_HOSTED_ZONE_ID":"Z123"},
  "acmeServer":"https://acme-v02.api.letsencrypt.org/directory",
  "email":"ops@example.com","default":true}'
```

### Turn on the SSH jump host

Let `alice` jump through the edges to a VM on overlay network `apps`:

```sh
swamp workflow run @ehazlett/gateway/gateway-ssh --input enabled=true \
  --input 'users:json=[{"name":"alice","keys":["ssh-ed25519 AAAA... alice@laptop"]}]' \
  --input 'targets:json=[{"name":"db-01","network":"apps","address":"10.250.0.20"}]'
```

## Reference

### Behaviors and methods

| Type      | Methods                                                                                                      | Runs on         |
| --------- | ------------------------------------------------------------------------------------------------------------ | --------------- |
| `edge`    | `install`, `apply`, `status`, `disconnect`, `remove`, `adopt`                                                | The edge host   |
| `routes`  | `set`, `rename`, `remove`, `ssh`, `ports`, `access`, `accessInit`, `accessRemove`, `theme`, `reach`, `adopt` | Anywhere (data) |
| `domains` | `set`, `remove`, `setCustom`, `release`, `adopt`                                                             | Anywhere (data) |

- `edge` takes one global argument, `worker` (the edge host's worker name).
- `install` creates an unprivileged `nox-gateway` user that may bind low ports,
  the systemd unit and the listen addresses, and starts the service with no
  routes. Changing an address restarts it. An address already in use by another
  program is refused.
- `apply` writes the certificates the routes use, checks the config with
  `nox-gateway`, then reloads in place (open connections stay). A refused config
  is never put in place, and the step fails.
- `remove` takes out the unit, config, certificates and user. The binary stays.
- `disconnect` is only for edge-only hosts that nox manages (see
  [nox](../nox/README.md)). It is refused while VMs run on the host.
- Methods that only write data (`routes`, `domains`) don't push anything. The
  workflows push for you by running `gateway-apply` at the end.

### Workflow inputs

| Workflow                | Required                     | Optional (default)                                                                                                                                                |
| ----------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway-add`           | `host`                       | `http` (`:80`, empty for none), `https` (`:443`), `status` (`127.0.0.1:7491`), `upgrade` (false), `binarySource`, `binaryCaCert`, `binaryVersion`, `binarySha256` |
| `gateway-apply`         |                              | `host` (empty: every edge)                                                                                                                                        |
| `gateway-status`        |                              | `host` (empty: every edge)                                                                                                                                        |
| `gateway-remove`        | `host`                       |                                                                                                                                                                   |
| `gateway-ca`            |                              | `name` (`nox`, behavior `ca-nox`), `commonName` (`gateway CA`), `validityDays` (3650), `replace` (false)                                                          |
| `gateway-route`         | `name`, `hosts`, `upstream`  | `kind` (`http` or `passthrough`), `httpUpstream`, `certificate`, `ca` (`nox`), `upstreamCA`, `upstreamServerName`, `holdSeconds` (10), `system` (false)           |
| `gateway-route-remove`  | `name`                       |                                                                                                                                                                   |
| `gateway-route-rename`  | `from`, `to`, `upstream`     |                                                                                                                                                                   |
| `gateway-access`        | `lb`, `rules`                |                                                                                                                                                                   |
| `gateway-access-init`   |                              |                                                                                                                                                                   |
| `gateway-theme`         |                              | `theme` (left out: `nox-gateway`'s own colors)                                                                                                                    |
| `gateway-hostname`      | `hostname`, `name`, `parent` |                                                                                                                                                                   |
| `gateway-custom`        | `custom`                     |                                                                                                                                                                   |
| `gateway-domain`        | `domain`                     | `force` (false)                                                                                                                                                   |
| `gateway-domain-cert`   | `domain`                     | `force` (false), `secretKeys`                                                                                                                                     |
| `gateway-domain-remove` | `name`                       |                                                                                                                                                                   |
| `gateway-ssh`           | `enabled`                    | `listen` (`auto`: `:22` if free, else `:2222`), `users`, `targets`                                                                                                |
| `gateway-renew`         |                              | `force` (false)                                                                                                                                                   |

`gateway-add`, `gateway-apply`, `gateway-route` and `gateway-ssh` also take two
overlay inputs, both defaulting to `[]` (`gateway-access` and `gateway-theme`
take the second):

- `edgeNetworks`: `[{network, host}]`. Give these edges an address on an overlay
  network first (runs `@ehazlett/network/overlay/network-edge`). Leave it empty
  when the edges already have one there.
- `skipMembers`: overlay members (workers) that are offline and should be left
  out of member applies. Re-apply them when they're back.

### Who may reach a load balancer

`gateway-routes`' `access` data has one list of IPv4 subnets per load balancer
([`@ehazlett/lb`](../lb/README.md)), each with a note. The edges check it
against the address that connects to them, for the load balancer's route
`lb-<name>`, its custom hostnames' routes (`parent: lb-<name>`) and its
published ports:

| Its rules                  | Who gets in                      |
| -------------------------- | -------------------------------- |
| None stored                | Anyone, IPv6 too                 |
| `0.0.0.0/0` is one of them | Anyone, IPv6 too                 |
| Other subnets              | Only IPv4 clients in one of them |
| An empty list              | Nobody                           |

A refused client gets a 403 over HTTP and HTTPS, and a closed connection on a
published TCP port or a `passthrough` route; its UDP datagrams are dropped.
Narrowing a list also ends the connections it no longer allows. ACME HTTP-01
challenges are always answered.

```bash
swamp workflow run @ehazlett/gateway/gateway-access \
  --input '{"lb": "shop", "rules": [{"subnet": "203.0.113.0/24", "note": "Office"}]}'
```

`rules` replaces the whole list. A bare address is a `/32`; IPv6, repeats, an
address with host bits set and more than 100 rules are refused.

- **Update the edges first.** A list that isn't public is written to an edge's
  config as `allow`, which needs a `nox-gateway` whose status lists the feature
  `access`. An older one refuses the whole config and keeps serving the one it
  has, for every route. The pinned helper release has it from 2026.12.27.1 on;
  run `gateway-add` with `upgrade` and its current addresses on an edge that has
  an older one. A public load balancer adds nothing to the config, so older
  edges take that as before.
- **Before going back** to an older version of this extension or of
  `nox-gateway`, set every load balancer to `0.0.0.0/0`. An older extension
  ignores the rules, so restricted load balancers would open.
- **What it doesn't cover:** connections from the load balancer's own network
  (its firewall rules decide those), and other routes, even one that points at a
  load balancer's address.
- **An edge behind NAT or another proxy** sees that address, not the client's.

`gateway-access-init` stores `0.0.0.0/0` for each load balancer that has no
rules, which changes no edge, and leaves the others as they are.

### The error page's colors

A `nox-gateway` whose status lists the feature `theme` shows a browser a page
when it answers with an error itself: 403 (not allowed), 404 (no route), 421 or
502 (the upstream is down). Other clients get plain text. The page has colors of
its own; `gateway-theme` sets others on every edge, for dark, for light or for
both (with one, that one always shows):

```bash
swamp workflow run @ehazlett/gateway/gateway-theme --input '{"theme": {"dark": {
  "surface-0": "#101418", "surface-1": "#181d23", "line": "#2c333b",
  "fg": "#e8edf2", "fg-dim": "#c2cad3", "fg-faint": "#8c96a1"}}}'
```

- Each variant has exactly these six colors, as `#rrggbb` in lowercase. A run
  without `theme` goes back to the page's own.
- **Colors never keep an edge from getting its routes.** When the running
  `nox-gateway` doesn't have the feature, or refuses the config with the theme,
  `apply` leaves the theme out, says so in its log and applies the rest.
- **Before going back** to an older `nox-gateway` or to an older version of this
  extension, run `gateway-theme` without a theme and check that every edge took
  it. An older `nox-gateway` doesn't start on a config with a theme.

### Overlay firewall rules

Overlay networks drop traffic between attachments unless a rule allows it. Every
`gateway-apply` (which `gateway-route`, `gateway-route-remove`, `gateway-ssh`
and the others run) works out what the edges must reach on each overlay network
and sets it as that network's owned rule set `gateway`
(`@ehazlett/network/overlay/network-set-rules`):

- `edge` → `vm:<name>` on the upstream's port, for each route (or
  `httpUpstream`) whose address is an attachment on the network, by IP or
  `<name>.<domain>`. A URL without a port uses 80 or 443.
- `edge` → `vm:<name>` on `tcp 22`, for each SSH jump host target on the network
  while the jump host is on.

The set is worked out from the whole route table each time, so removing a route
removes its rule. The network's own rules and other owners' sets, such as a load
balancer's, aren't touched, and nothing is applied on a network whose set didn't
change. `gateway-routes`' `reach` method records the result as its `reach` data.

### Routes

- **`http`**: TLS ends at the edge, which proxies to `upstream`
  (`http://host:port` or `https://host:port`). Without `certificate`,
  `gateway-route` issues `cert-<route>` for the hosts from the CA in `ca`. For
  an `https` upstream, `upstreamCA` and `upstreamServerName` set how its
  certificate is checked.
- **`passthrough`**: TLS goes to `upstream` (`host:port`) by SNI, untouched.
- Route names are lowercase letters, digits and dashes. `hosts` holds 1–50
  names; `*.domain` matches one label.
- `holdSeconds` (0–120) is how long a request waits for a restarting upstream.
- Removing a route notes its names under managed domains so they aren't handed
  out again for 30 days.

### Managed domains

A domain's `certificates` is either:

- `acme`: a public wildcard through DNS-01. Needs `provider` (currently
  `route53`), `providerEnv` (`AWS_REGION`, `AWS_HOSTED_ZONE_ID`), `acmeServer`
  and `email`. Credentials are read from the `gateway` vault keys
  `dns-<slug>-aws-access-key-id` and `dns-<slug>-aws-secret-access-key`.
- `nox-ca`: an internal wildcard from the gateway's CA (`ca`, default `nox`).

Other fields: `generatedNames` (default true) lets new routes get generated
names under the domain; `default` (default false) makes it the domain new routes
use. `gateway-domain-remove` is refused while a route has a host under the
domain.

### Certificates and renewal

- `gateway-renew` runs daily (04:17). It renews each certificate that has a
  third of its lifetime left or whose CA changed, plus each `acme` domain's
  wildcard, then pushes to every edge. `force: true` re-issues everything.
- `gateway-ca` does nothing when the CA already exists, unless `replace: true`.
  After replacing it, run `gateway-renew` to re-issue every certificate.
- `gateway-status` runs every 5 minutes. An offline edge fails only its own
  step.

### Where the binary comes from

`install` (and so `gateway-add`) puts `nox-gateway` in place when it is missing,
or again with `upgrade: true`. By default it comes from the pinned, checksummed
`vm-helpers` release that also ships [`@ehazlett/vm`](../vm/README.md)'s host
helpers, and goes to `/opt/vm/nox-gateway/nox-gateway`. Every download is
checked against its SHA-256; a mismatch is refused and the old copy stays.

- `binarySource`: where to fetch from. `default` (the public release),
  `nox:<nox UI URL>` (a nox UI's mirror), or a URL template with `{version}`,
  `{helper}`, `{kind}` and `{arch}`.
- `binaryCaCert`: the PEM of a private CA the source's certificate is signed by.
- `binaryVersion` with `binarySha256`: install a build of your own.

The edge remembers the source and CA, so later runs without them use the same
ones; `binarySource: default` goes back to the public release. Left empty, they
change nothing. On a host nox manages, with no source chosen, the binary keeps
coming from nox.

### Vault

Everything secret goes in the `gateway` vault. To use a different name, override
the `sshHostKey` resource's `vaultName` (and pki's resources) and change your
copy of the workflows' `vaults:` lists, which are fixed names.

### Local mode

The host name `local` means the machine running swamp: steps for it run
unplaced, there, and records are named with it (`gateway-local`). Use it only
from a local swamp, never through a serve. A worker named `local` can't be
placed on.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
