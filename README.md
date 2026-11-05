# @ehazlett/rhizome

Networks that span hosts, set up and kept in line by swamp workers.

A rhizome network has a **name**, a DNS **domain** and a **subnet**. Hosts
(swamp workers) join it; things attach to it on any member host (nox attaches
VM NICs) and keep their address wherever they run.

- **WireGuard mesh.** Each member host makes its own key (the private key never
  leaves the host) and publishes its public key and endpoint. Peers' allowed
  IPs are the addresses each host currently holds, so moving an attachment to
  another host is a route change.
- **Same gateway on every host.** Each member has a bridge (`rz-<net>`) with the
  network's gateway address and the same MAC everywhere. Ports are isolated and
  the bridge answers ARP for the subnet, so all traffic goes through the host's
  router.
- **Default-deny firewall.** Traffic between attachments is dropped unless an
  allow rule permits it: `{from, to, ports}` with tags (`web -> db : tcp 5432`),
  stateful and unordered. Outbound internet access is on by default (NAT through
  the attachment's host).
- **DNS.** Each member answers `<name>.<domain>` (and `<name>`) on the gateway
  and forwards everything else. Change the domain by re-running
  `rhizome-create`.

## Behaviors

| Type | One per | Runs on |
|---|---|---|
| `@ehazlett/rhizome/network` | network (`rhizome-<net>`) | anywhere (data only): config, leases, tags, rules |
| `@ehazlett/rhizome/member` | network × host (`rhizome-<net>-<worker>`) | that host: `join`, `apply`, `leave`, `sync` |

## Workflows

| Workflow | Does |
|---|---|
| `rhizome-create` | Create or update a network, then apply on every member |
| `rhizome-join` | Join a host, then apply on every member |
| `rhizome-apply` | Bring every member in line (after any change) |
| `rhizome-leave` | Take a host off a network, then apply on the rest |
| `rhizome-tag` | Set an attachment's tags, then apply |
| `rhizome-rules` | Replace the allow rules, then apply |
| `rhizome-delete` | Delete a network (refused while anything is attached): every host leaves, then its config and rules go |

To attach something: `network.allocate {name, host, tags}` returns a lease with
the bridge, MAC, address, gateway, nameservers and MTU to configure it with
(`isolated: true`: isolate its bridge port). Then run `rhizome-apply`.
`network.release {name}` and `rhizome-apply` detach it.

## Host requirements

Debian/Ubuntu with root (the swamp worker). Missing tools are installed on
join and apply: `wireguard-tools`, `nftables`, `iproute2`, `dnsmasq-base`.
Members must reach each other on the network's UDP port.
