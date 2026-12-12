# @ehazlett/network/overlay

Networks that span hosts, set up and kept in line by swamp workers.

An overlay network has a **name**, a DNS **domain** and a **subnet**. Hosts
(swamp workers) join it; things attach to it on any member host (e.g. a VM's
NIC) and keep their address wherever they run.

- **WireGuard mesh.** Each member host makes its own key (the private key never
  leaves the host) and publishes its public key and endpoint. Each member has a
  WireGuard link `ovw-<id>` whose peers' allowed IPs are the addresses each host
  currently holds, so moving an attachment to another host is a route change.
- **Same gateway on every host.** Each member has a bridge `ov-<id>` with the
  network's gateway address (the subnet's first) and the same MAC everywhere.
  Ports are isolated and the bridge answers ARP for the subnet, so all traffic
  goes through the host's router. `<id>` is the network's name when it is a
  letter followed by up to 10 letters or digits, else `x-` and a 7-character
  hash of the name (Linux limits interface names to 15 characters).
- **Default-deny firewall.** Traffic between attachments is dropped unless an
  allow rule permits it (see [Rules](#rules)). Outbound internet access is on by
  default (NAT through the attachment's host).
- **DNS.** Each member answers `<name>.<domain>` (and `<name>`) on the gateway
  and forwards everything else. Change the domain by re-running
  `@ehazlett/network/overlay/network-create`.

## Behaviors

| Type                               | One per                                   | Methods                                                                                                                             |
| ---------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `@ehazlett/network/overlay`        | network (`overlay-<net>`)                 | `create`, `allocate`, `place`, `tag`, `setRules`, `rename`, `relink`, `release`, `delete`, `sync`, `adopt`: data only, run anywhere |
| `@ehazlett/network/overlay/member` | network × host (`overlay-<net>-<worker>`) | `join`, `apply`, `check`, `checkPort`, `leave`, `sync` on that host, as root; `forget` on serve; `adopt`                            |
| `@ehazlett/network/overlay/watch`  | host (`overlay-watch-<worker>`)           | `check` on that host                                                                                                                |

`create` and `join` refuse a behavior that isn't named this way. `check` says
what `apply` would change on the host, changing nothing; `checkPort` checks that
a UDP port is free for the network on the host.

`@ehazlett/network/overlay/watch`'s `check` reads the host's links, WireGuard
handshakes and DNS units once and records (`due`) the networks whose member
record for the host no longer matches them, so a scheduled fleet check (nox's
`check-hosts`) runs only those members' `sync`. It changes nothing.

## Workflows

| Workflow                                   | Does                                                                                                                                            |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `@ehazlett/network/overlay/network-create` | Create or update a network (its port is checked free on every member first, with `checkPort`), then apply on every member                       |
| `@ehazlett/network/overlay/network-join`   | Join a host, then apply on every member                                                                                                         |
| `@ehazlett/network/overlay/network-edge`   | Give a host its own address on the network (lease `edge-<worker>`, kind `edge`): allocate it, join, apply on every member                       |
| `@ehazlett/network/overlay/network-apply`  | Bring every member in line (after any change)                                                                                                   |
| `@ehazlett/network/overlay/network-leave`  | Take a host off a network and release its `edge-<worker>` lease, then apply on the rest                                                         |
| `@ehazlett/network/overlay/network-forget` | Drop a host that's gone without touching it, and release its `edge-<worker>` lease, then apply on the rest; refused while attachments run there |
| `@ehazlett/network/overlay/network-tag`    | Set an attachment's tags, then apply                                                                                                            |
| `@ehazlett/network/overlay/network-rules`  | Replace the allow rules (`setRules`), then apply                                                                                                |
| `@ehazlett/network/overlay/network-delete` | Delete a network (refused while anything is attached): every host leaves, then its config and rules go                                          |

`network-apply`, `network-join`, `network-edge`, `network-tag`, `network-rules`
and `network-forget` take `skipMembers`: members (workers) that are offline, to
leave out of the applies. The caller applies them when they're back.
`network-join` and `network-edge` always apply the host they join.

## Attaching

`allocate {name, host, ip?, tags, kind}` returns a lease (an existing one if
there is one) with the bridge, MAC, address, gateway, nameservers and MTU to
configure the attachment with (`isolated: true`: isolate its bridge port). Then
run `@ehazlett/network/overlay/network-apply`. The address and MAC stay the same
wherever the attachment runs.

- `place {name, host}`: the attachment now runs on another host (a migration).
- `tag {name, tags}`: replace its tags (`network-tag`).
- `rename {name, to}`: it was renamed; the lease keeps its address and MAC, and
  rules naming `vm:<name>` name `vm:<to>`.
- `release {name}`: detach it.

Each is followed by `network-apply`, which moves routes, tag sets and DNS
records on every member.

## Rules

Rules are allow-only, stateful and unordered: `{from, to, ports, note?}`, set
with `setRules` (`network-rules`), which replaces them all.

- `from`, `to`: a tag (`web` or `tag:web`), `vm:<name>`, or `any` (any address
  in the subnet, the members' edge addresses included). `from` may also be
  `edge`: only the members' edge addresses.
- `ports`: `all`, `icmp`, or `tcp` or `udp` with ports and ranges (`tcp 5432`,
  `tcp 80,443`, `udp 53`, `tcp 8000-8100`).

For example `{from: web, to: db, ports: tcp 5432}`. With no rules, no attachment
reaches another; each still reaches the gateway's DNS, and the outside when
internet access is on.

## On each member host

| What                     | Name                                                                                                                       |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Bridge, WireGuard link   | `ov-<id>`, `ovw-<id>`                                                                                                      |
| Boot unit                | `overlay-<net>.service`: runs `boot.sh` at boot, before VMs start; no stop action                                          |
| Resolver unit (DNS on)   | `overlay-<net>-dns.service` (dnsmasq)                                                                                      |
| Firewall                 | nftables table `inet overlay_<id>` (dashes in `<id>` as underscores)                                                       |
| Network files, root-only | `<stateDir>/<net>/` (`stateDir` is the member's argument, default `/var/lib/overlay`): `network.json`, `fw.nft`, `boot.sh` |
| Resolver files           | `/etc/overlay/dns/<net>/`: `hosts`, `dnsmasq.conf`                                                                         |
| WireGuard private key    | `/etc/wireguard/overlay/<net>.key`, root-only (where AppArmor's `wg` profile lets `wg` read keys)                          |

Before 2026.12.01.1 the key was in `/etc/overlay/wg/`, which Ubuntu's AppArmor
profile for `wg` (it allows `/etc/wireguard/**` only) refuses, so `boot.sh`
stopped at `wg set … private-key` and the resolver unit never started. apply
moves the key to `/etc/wireguard/overlay/` (same key, same public key) and
removes the old file.

## Host requirements

Debian/Ubuntu with root (the swamp worker); nothing else. Missing tools are
installed on join and apply: `iproute2`, `wireguard-tools`, `nftables`,
`procps`, and `dnsmasq-base` when the network's DNS is on.

A member applies its network itself with `ip`, `wg`, `nft` and `sysctl`, from
the `network.json` it writes: it reads what the host has and changes only what
differs (adding addresses and routes before removing stale ones), so WireGuard
sessions and attached VMs' ports stay. The firewall is reloaded on every apply;
the ruleset replaces the network's table atomically. At boot the network's unit
runs `boot.sh`, the same steps from nothing. `check` reports what an apply would
change, changing nothing. After applying, it reads the host again and fails if
anything still differs, except a peer's endpoint: WireGuard follows a peer that
roams (e.g. behind NAT), so that is logged as a warning. A peer with a handshake
in the last 300 s keeps the endpoint WireGuard learned for it, even when its
other settings change, and `check` doesn't report it; a peer without one is set
back to its configured endpoint. `leave` takes down the links and table
`network.json` names, or the network's own names when that file is missing or
won't parse, so it always finishes and can run again.

A host set up by an earlier version moves to these names on its next `apply`, in
place and with the same WireGuard key; `leave` removes the old names too. Links
still named `rz-<id>` (bridge) and `rzw-<id>` (WireGuard) are renamed to
`ov-<id>` and `ovw-<id>`, keeping VMs attached, and every member keeps the old
names as altnames, at boot too. A host whose kernel refuses altnames stays on
its old names: it is brought in line on them (its firewall in
`fw.old-names.nft`), its `boot.sh` brings it up on them after a reboot, it logs
a warning, and it tries again on its next apply. Whatever names the old links
(its VMs) keeps working there, but a lease's `ov-<id>` bridge doesn't exist on
it: give it a kernel that takes altnames (Linux 5.5+) before putting a new VM
there or moving one named `ov-<id>` there. A pre-5.5 host that joins after the
rename is on `ov-<id>` without the `rz-<id>` altname, so a VM still naming
`rz-<id>` can't move there until its spec names `ov-<id>`. Once every member's
record shows `ifaces.bridge` as `ov-<id>` (`apply` and `sync` record what the
host has), the network's `relink` moves every lease that still names the old
bridge to `ov-<id>`. New leases, and leases `allocate` returns again, name
`ov-<id>` already.

Members must reach each other on the network's UDP port, and it must be free on
every member: each network needs its own, and none may be one something else
uses (e.g. another WireGuard tunnel). Hosts check before using it and refuse
with a message naming the port and host.

## Development

From the repository root:

```sh
deno task check:overlay
deno task test:overlay
```

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
