# @ehazlett/network/overlay

Networks that span hosts, set up and kept in line by swamp workers.

An overlay network has a **name**, a DNS **domain** and a **subnet**. Hosts
(swamp workers) join it; things attach to it on any member host (nox attaches VM
NICs) and keep their address wherever they run.

- **WireGuard mesh.** Each member host makes its own key (the private key never
  leaves the host) and publishes its public key and endpoint. Peers' allowed IPs
  are the addresses each host currently holds, so moving an attachment to
  another host is a route change.
- **Same gateway on every host.** Each member has a bridge (`rz-<id>`: the
  network's name when it's 11 letters and digits or fewer, else `x-` and a hash
  of it) with the network's gateway address and the same MAC everywhere. Ports
  are isolated and the bridge answers ARP for the subnet, so all traffic goes
  through the host's router.
- **Default-deny firewall.** Traffic between attachments is dropped unless an
  allow rule permits it: `{from, to, ports}` with tags (`web -> db : tcp 5432`),
  stateful and unordered. Outbound internet access is on by default (NAT through
  the attachment's host).
- **DNS.** Each member answers `<name>.<domain>` (and `<name>`) on the gateway
  and forwards everything else. Change the domain by re-running
  `@ehazlett/network/overlay/network-create`.

## Behaviors

| Type                               | One per                                   | Runs on                                              |
| ---------------------------------- | ----------------------------------------- | ---------------------------------------------------- |
| `@ehazlett/network/overlay`        | network (`rhizome-<net>`)                 | anywhere (data only): config, leases, tags, rules    |
| `@ehazlett/network/overlay/member` | network × host (`rhizome-<net>-<worker>`) | that host: `join`, `apply`, `check`, `leave`, `sync` |

## Workflows

| Workflow                                   | Does                                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `@ehazlett/network/overlay/network-create` | Create or update a network, then apply on every member                                                 |
| `@ehazlett/network/overlay/network-join`   | Join a host, then apply on every member                                                                |
| `@ehazlett/network/overlay/network-apply`  | Bring every member in line (after any change)                                                          |
| `@ehazlett/network/overlay/network-leave`  | Take a host off a network, then apply on the rest                                                      |
| `@ehazlett/network/overlay/network-tag`    | Set an attachment's tags, then apply                                                                   |
| `@ehazlett/network/overlay/network-rules`  | Replace the allow rules, then apply                                                                    |
| `@ehazlett/network/overlay/network-delete` | Delete a network (refused while anything is attached): every host leaves, then its config and rules go |

To attach something: `network.allocate {name, host, tags}` returns a lease with
the bridge, MAC, address, gateway, nameservers and MTU to configure it with
(`isolated: true`: isolate its bridge port). Then run
`@ehazlett/network/overlay/network-apply`. `network.release {name}` and
`@ehazlett/network/overlay/network-apply` detach it.

## Host requirements

Debian/Ubuntu with root (the swamp worker); no nox components. Missing tools are
installed on join and apply: `iproute2`, `wireguard-tools`, `nftables`,
`procps`, `dnsmasq-base`.

A member applies its network itself with `ip`, `wg`, `nft` and `sysctl`, from
the `network.json` it writes: it reads what the host has and changes only what
differs (adding addresses and routes before removing stale ones), so WireGuard
sessions and attached VMs' ports stay. The firewall is reloaded on every apply;
the ruleset replaces the network's table atomically. At boot the network's unit
(`nox-overlay-<net>.service`, no stop action) runs `boot.sh`, the same steps
from nothing. A host that nox-host set up switches over on its next `apply` with
only the firewall reloaded; `check` reports what an apply would change, changing
nothing. After applying, it reads the host again and fails if anything still
differs, except a peer's endpoint: WireGuard follows a peer that roams (e.g.
behind NAT), so that is logged as a warning. A peer with a handshake in the last
300 s keeps the endpoint WireGuard learned for it, even when its other settings
change, and `check` doesn't report it; a peer without one is set back to its
configured endpoint. `leave` takes down the links and table `network.json`
names, or the network's own names when that file is missing or won't parse, so
it always finishes and can run again. Members must reach each other on the
network's UDP port, and it must be free on every member: each network needs its
own, and none may be one something else uses (e.g. another WireGuard tunnel).
Hosts check before using it and refuse with a message naming the port and host.

## Development

From the repository root:

```sh
deno task check:overlay
deno task test:overlay
```

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
