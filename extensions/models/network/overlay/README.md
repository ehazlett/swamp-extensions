# @ehazlett/network/overlay

**Build private networks that span several Linux hosts over WireGuard. Anything
attached to one, such as a VM, keeps its address whichever host it runs on.**

## Overview

An overlay network has a name, a DNS domain and an IPv4 subnet. Hosts join it,
and things attach to it on any member host. Each host gets the same gateway
address, a WireGuard tunnel to every other member, a firewall that denies
traffic between attachments unless a rule allows it, and a small DNS server that
answers `<name>.<domain>` for everything attached. When an attachment moves to
another host, only routes change: its address, MAC and DNS name stay.

The work is split in two. The network itself (settings, address leases, tags and
firewall rules) is plain swamp data, with nothing on any host. Each host's part
runs on that host's swamp worker, as root: `join` makes the host's WireGuard key
(the private key never leaves the host), and `apply` brings the host's bridge,
tunnel, routes, firewall and DNS in line with the data. The package's workflows
do both halves for you: change the data, then apply on every member.

It needs a swamp worker on each host and `swamp serve` to place steps on those
workers. It needs no vault. Or use the machine running swamp itself as a host
named `local`. It is part of the VM fleet family but stands alone.
[`@ehazlett/gateway`](../../gateway/README.md) gives its edges addresses on
these networks to proxy into them, [`@ehazlett/lb`](../../lb/README.md) puts
load balancers on them, and [`@ehazlett/nox`](../../nox/README.md) attaches its
VMs to them.

## At a glance

| Workflow                                      | Does                                                                              |
| --------------------------------------------- | --------------------------------------------------------------------------------- |
| `@ehazlett/network/overlay/network-create`    | Create a network, or change its settings, then apply on every member              |
| `@ehazlett/network/overlay/network-join`      | Join a host, then apply on every member                                           |
| `@ehazlett/network/overlay/network-edge`      | Give a host its own address on the network and join it                            |
| `@ehazlett/network/overlay/network-set-rules` | Replace the network's allow rules, or one owner's set, then apply                 |
| `@ehazlett/network/overlay/network-set-qos`   | Replace the network's QoS (link profiles, path rules), or one owner's, then apply |
| `@ehazlett/network/overlay/network-tag`       | Set an attachment's tags, then apply                                              |
| `@ehazlett/network/overlay/network-apply`     | Bring every member in line with the data (after any change)                       |
| `@ehazlett/network/overlay/network-leave`     | Take a host off the network, cleaning it up                                       |
| `@ehazlett/network/overlay/network-forget`    | Drop a host that's gone, without touching it                                      |
| `@ehazlett/network/overlay/network-delete`    | Delete a network: every host leaves, then its data goes                           |

| Type                               | Name it                  | Runs                     |
| ---------------------------------- | ------------------------ | ------------------------ |
| `@ehazlett/network/overlay`        | `overlay-<net>`          | Anywhere (data only)     |
| `@ehazlett/network/overlay/member` | `overlay-<net>-<worker>` | On that host, as root    |
| `@ehazlett/network/overlay/watch`  | `overlay-watch-<worker>` | On that host (read-only) |

## Before you start

- **Hosts:** Debian or Ubuntu Linux, each running a swamp worker as root
  (`swamp worker connect`). The workflows' `host` input is the worker's name, as
  `swamp worker list` shows it. Missing tools (`iproute2`, `wireguard-tools`,
  `nftables`, `procps`, and `dnsmasq-base` when DNS is on) are installed on join
  and apply.
- **A UDP port per network:** members must reach each other on it (default
  `51820`), and it must be free on every member. Each network needs its own.
- **Serve:** run the workflows through your `swamp serve` so their steps reach
  the workers. In a local repository without serve, use `host=local`: steps for
  that host run on this machine.

## Quick start

```sh
# Install the extension
swamp extension pull @ehazlett/network/overlay

# Create the network. This only records it; no host changes yet
swamp workflow run @ehazlett/network/overlay/network-create \
  --input name=lab --input domain=lab.internal --input subnet=10.250.0.0/16

# Join two hosts. Each makes its own WireGuard key and peers with the others
swamp workflow run @ehazlett/network/overlay/network-join \
  --input network=lab --input host=host-a
swamp workflow run @ehazlett/network/overlay/network-join \
  --input network=lab --input host=host-b

# Allow web servers to reach the database. Everything else between
# attachments stays blocked
swamp workflow run @ehazlett/network/overlay/network-set-rules \
  --input '{"network": "lab", "rules": [{"from": "web", "to": "db", "ports": "tcp 5432"}]}'

# See the network, its leases and rules, and one host's member record
swamp data query 'behavior("overlay-lab")' --select content
swamp data query 'behavior("overlay-lab-host-a")' --select content
```

## Examples

### Give a host its own address on the network

A host normally only routes for what's attached to it. An edge address lets the
host itself connect into the network, as a gateway or load balancer does. It is
leased as `edge-<host>`, and only rules `from: edge` let it reach anything:

```sh
swamp workflow run @ehazlett/network/overlay/network-edge \
  --input network=lab --input host=host-c
```

### Tag an attachment so rules cover it

Tags replace the attachment's old tags:

```sh
swamp workflow run @ehazlett/network/overlay/network-tag \
  --input '{"network": "lab", "name": "my-vm", "tags": ["web"]}'
```

### Slow down a group of VMs (network simulation)

Link profiles shape an attachment's own link: what it receives (`down`) and what
it sends (`up`). Here every `web` VM gets a 10 Mbit/s, 40 ms ± 5 ms downlink and
a 2 Mbit/s uplink that drops 1% of packets, and `db-01` a 256 kbit/s link both
ways:

```sh
swamp workflow run @ehazlett/network/overlay/network-set-qos \
  --input '{"network": "lab", "profiles": [
    {"match": "vm:db-01", "down": {"rate": "256kbit"}, "up": {"rate": "256kbit"}},
    {"match": "web", "down": {"rate": "10mbit", "delay": "40ms", "jitter": "5ms"},
     "up": {"rate": "2mbit", "loss": "1%"}}]}'
# Back to full speed
swamp workflow run @ehazlett/network/overlay/network-set-qos \
  --input '{"network": "lab", "profiles": []}'
```

### Put a WAN between two tiers (network simulation)

Path rules impair traffic between groups instead of a whole link. Here only what
`web` VMs send to `db` VMs is 40 ms ± 5 ms late and loses 1%; web to anything
else, and db's replies, are untouched (add the reverse rule for a symmetric
WAN):

```sh
swamp workflow run @ehazlett/network/overlay/network-set-qos \
  --input '{"network": "lab", "profiles": [], "paths": [
    {"from": "web", "to": "db", "delay": "40ms", "jitter": "5ms", "loss": "1%"}]}'
```

### Make a change while a host is offline

Workflows that apply on every member take `skipMembers`. The rest are updated
now; run `network-apply` again once the host is back:

```sh
swamp workflow run @ehazlett/network/overlay/network-set-rules \
  --input '{"network": "lab", "skipMembers": ["host-b"], "rules": [{"from": "any", "to": "web", "ports": "tcp 80,443"}]}'
swamp workflow run @ehazlett/network/overlay/network-apply --input network=lab
```

### Remove a host

`network-leave` cleans the host up. If the host is gone for good, use
`network-forget`, which only drops its record so the others stop peering with
it. Both refuse while anything attached still runs on that host.

```sh
swamp workflow run @ehazlett/network/overlay/network-leave \
  --input network=lab --input host=host-b
swamp workflow run @ehazlett/network/overlay/network-forget \
  --input network=lab --input host=host-b
```

### Delete the network

Refused while anything is attached. Every member leaves first:

```sh
swamp workflow run @ehazlett/network/overlay/network-delete --input network=lab
```

## Reference

### `network-create` inputs

Re-run it with new values to change a network; every member applies the change.

| Input      | Default    | Meaning                                                                     |
| ---------- | ---------- | --------------------------------------------------------------------------- |
| `name`     | (required) | A DNS label: 1–63 lowercase letters, digits and dashes                      |
| `domain`   | (required) | DNS domain; attachments resolve as `<name>.<domain>`                        |
| `subnet`   | (required) | IPv4 CIDR for the whole network, e.g. `10.250.0.0/16`                       |
| `port`     | `51820`    | WireGuard UDP port on every member (1024–65535); checked free on each first |
| `mtu`      | `1420`     | MTU for attachments (1280–1500); WireGuard adds up to 80 bytes              |
| `internet` | `true`     | Attachments may reach the outside, NAT'd through their host                 |
| `dns`      | `true`     | Members answer `<name>.<domain>` (and `<name>`) on the gateway              |

The network behavior also takes `nameservers` (default `1.1.1.1`, `9.9.9.9`,
handed to attachments when DNS is off) and `reserved` (addresses never leased,
for example load balancer addresses). The gateway is the subnet's first address.
A subnet can be resized only if the gateway stays the same and every lease stays
inside it.

The other workflows take `network` and, where they act on one host, `host` (a
worker name). `network-join` and `network-edge` also take `address`: the address
other members reach this host on (default: the source of its default route).
`network-join`, `network-edge`, `network-apply`, `network-tag`,
`network-set-rules`, `network-set-qos` and `network-forget` take `skipMembers`;
the host being joined is always applied.

### Firewall rules

Rules are allow-only, stateful (replies are allowed) and unordered. Each is
`{from, to, ports, note?}`. `network-set-rules` replaces them all (nothing is
applied when they're already the same).

- `from`, `to`: a tag (`web` or `tag:web`), `vm:<name>`, or `any` (any address
  in the subnet, members' edge addresses included). `from` may also be `edge`:
  only members' edge addresses.
- `ports`: `all`, `icmp`, or `tcp`/`udp` with ports and ranges (`tcp 5432`,
  `tcp 80,443`, `udp 53`, `tcp 8000-8100`).

With no rules, no attachment reaches another. Each can still reach the gateway's
DNS, and the outside when `internet` is on.

### Owned rule sets

Extensions that need rules for what they manage keep them apart from the
network's own list, each under an owner name: a load balancer uses `lb-<name>`
and the gateway uses `gateway`. `network-set-rules` with `owner` replaces that
owner's set instead of the network's own rules, and applies it on every member;
an empty `rules` removes the set. It's skipped when the set is already the same,
or the network is gone.

- Without `owner` it never touches owned sets, and with one it never touches the
  network's own rules or another owner's set, so nobody has to read and rewrite
  someone else's rules.
- Each set compiles into a firewall chain of its own (`own_<owner>`, dashes as
  underscores), which `to_vm` jumps to before its final drop. Rules only allow,
  so this doesn't change what they do; it keeps them easy to tell apart in
  `nft list ruleset`.
- `rename` updates `vm:<name>` in every set too, and `delete` removes them.
- A member needs this version (2026.12.14.1) to compile owned sets. An older
  member ignores them, so update the members before an extension relies on them.

```sh
swamp workflow run @ehazlett/network/overlay/network-set-rules \
  --input '{"network": "lab", "owner": "backup", "rules": [{"from": "vm:backup-01", "to": "db", "ports": "tcp 5432"}]}'
swamp data query 'behavior("overlay-lab") && name == "owned-backup"' --select content
```

### Link profiles (QoS)

Profiles are for simulating networks: a slow, distant or lossy link on some of
the attachments. Each is `{match, down?, up?, note?}`, and `network-set-qos`
replaces them all, with the [path rules](#path-rules-qos) beside them (nothing
is applied when both are already the same). With `owner` it replaces that
owner's set instead, as with [owned rule sets](#owned-rule-sets): a simulation
can set its own and clear it afterwards (empty `profiles` and `paths`) without
touching anyone else's.

- `match`: a tag (`web` or `tag:web`), `vm:<name>`, or `any` (every attachment).
  Edges aren't shaped.
- `down` (what the attachment receives) and `up` (what it sends): any of `rate`
  (`512kbit`, `10mbit`, `1gbit`), `delay` and `jitter` (`us`, `ms`, `s`; jitter
  needs a delay) and `loss` (a percentage, `0.5%`).
- Profiles are ordered. An attachment gets the first that matches it: the
  network's own list first, then owners' sets by owner name.
- A profile is enforced on the attachment's own host and covers all of its
  traffic (to other attachments on any host, to edges, to the outside), since
  everything it sends or receives goes through that host's bridge. It follows
  the attachment when it moves (`place`, then apply on both hosts).
- `delay` is one way: a `down` and an `up` delay of 20 ms each add 40 ms to a
  round trip, and a VM talking to another shaped VM adds both their delays.
- On the host: down is an HTB class with a netem leaf per attachment on the
  bridge's egress (picked by destination address; unshaped traffic passes
  straight through), up the same on an IFB device, `ovq-<id>`, that the bridge's
  ingress redirects the attachment's packets to.
  `tc -s class show dev
  ov-<id>` and `dev ovq-<id>` show them.
- Apply reloads the tree only when it changed (the IFB's alias holds its hash),
  and a reload replaces it whole, which drops what was queued in it at that
  moment. The boot unit loads it too.
- Hosts need `tc` (iproute2) and the kernel's `sch_htb`, `sch_netem`, `ifb`,
  `act_mirred` and `cls_u32` modules. On Ubuntu cloud kernels netem may be in
  `linux-modules-extra-$(uname -r)`; apply says so when one is missing.
- A member needs 2026.12.15.1 or later to shape: an older one ignores the
  profiles.

```sh
swamp data query 'behavior("overlay-lab") && name == "qos"' --select content
```

### Path rules (QoS)

A path rule impairs one path, not a whole link: only what `from`'s attachments
send to `to`. Each is
`{from, to, rate?, delay?, jitter?, loss?, reorder?,
duplicate?, note?}`, passed
to `network-set-qos` as `paths` (the network's own, or with `owner` that owner's
set, together with its profiles; `paths` left out means none).

- `from`: a tag, `vm:<name>` or `any` (every attachment). `to`: the same, or
  `edge` (the members' edge addresses). `to: any` is the network's subnet (every
  attachment, the gateway address and edges), never the outside. Traffic an edge
  address sends doesn't go through the IFB, so `from: edge` is refused.
- `rate` (per sender: each `from` attachment gets its own), `delay` and `jitter`
  (jitter needs a delay), `loss`, `reorder` and `duplicate` (percentages;
  reorder needs a delay, since netem reorders by sending some packets without
  it).
- Rules are ordered, the network's own first, then owners' sets by owner name.
  For each packet the first rule whose `from` matches the sender and `to` the
  destination wins; the rest don't apply to it.
- A rule is applied once, on the sender's host, so a packet crossing two hosts
  is impaired once. `delay` is one way: for a round trip, add the reverse rule.
- A rule adds to the sender's `up` profile: delays and jitters add, losses
  compound, and the sender's `up` rate caps the rule's. The receiver's `down`
  profile still applies on its own host.
- On the host, on the IFB `ovq-<id>`: a sender with rules gets a class at its
  `up` rate (unlimited without one) with one child per rule and a default child
  (its own `up` shaping) for everything else, each with a netem leaf. u32
  filters pick the child by source and destination, in rule order. Children are
  `1:<sender><path>` in hex (`1:101` is the first sender's first rule, `1:100`
  its default); `tc -s class show dev ovq-<id>` shows their counters.
- A tree without rules is the same as before path rules, so upgrading doesn't
  reload it. Members need 2026.12.15.2 to apply rules; an older one ignores
  them.
- At most 200 rules per set. Some newer kernels refuse a netem `duplicate` in a
  tree with other netems; apply says so, and the fix is to drop `duplicate`.

### Attaching things

Attaching is done by whatever runs the attachment (the `@ehazlett/nox` VM
workflows, for instance), with the network behavior's methods followed by
`network-apply`:

| Method     | Inputs                                        | Does                                                                                |
| ---------- | --------------------------------------------- | ----------------------------------------------------------------------------------- |
| `allocate` | `name`, `host`; optional `ip`, `tags`, `kind` | Return the attachment's lease, making one if needed (next free address unless `ip`) |
| `place`    | `name`, `host`                                | It now runs on another host (a migration)                                           |
| `tag`      | `name`, `tags`                                | Replace its tags                                                                    |
| `rename`   | `name`, `to`                                  | It was renamed: same address and MAC; rules and profiles naming `vm:<name>` follow  |
| `release`  | `name`                                        | Detach it (no-op if there's no lease)                                               |

A lease holds what a NIC needs: `bridge`, `mac`, `ip`, `prefix`, `gateway`,
`nameservers`, `mtu`, and `isolated` (isolate its bridge port). `kind` is
`attachment` (the default) or `edge`. The other network methods are `create`,
`setRules` (with `owner` for an owned set), `setQos` (likewise), `delete`
(refused while anything is attached or any host is a member), `sync` and
`relink` (moves leases from the old `rz-<id>` bridge name to `ov-<id>` once
every member has applied).

### Member methods

Each runs on its own host; a member refuses to run on any other host than the
one it joined from.

| Method      | Does                                                                                                           |
| ----------- | -------------------------------------------------------------------------------------------------------------- |
| `join`      | Make the host's key, publish its public key and endpoint, bring the network up. `rotate: true` makes a new key |
| `apply`     | Bring the host in line with the network's data. Idempotent                                                     |
| `check`     | Say what `apply` would change, changing nothing                                                                |
| `checkPort` | Check a UDP port is free for this network on the host                                                          |
| `leave`     | Tear down the host's bridge, tunnel, firewall, DNS and key. Refused while attachments run there                |
| `forget`    | Drop the member's record without touching the host. Runs on serve                                              |
| `sync`      | Refresh the record (bridge up, WireGuard handshakes), changing nothing                                         |

`join` refuses a behavior not named `overlay-<net>-<worker>`.

`@ehazlett/network/overlay/watch` has one method, `check`. It runs on the host,
compares the host's links, WireGuard handshakes and DNS units with its member
records, and records (as `due`) the networks whose record is out of date, so a
scheduled fleet check can run `sync` for just those. It changes nothing.

### On each member host

`<id>` is the network's name when that is a letter followed by up to 10 letters
or digits; otherwise `x-` and a 7-character hash of the name (Linux limits
interface names to 15 characters).

| What                   | Name                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Bridge, WireGuard link | `ov-<id>`, `ovw-<id>`                                                                                                     |
| QoS IFB (QoS on)       | `ovq-<id>`                                                                                                                |
| Boot unit              | `overlay-<net>.service`: runs `boot.sh` at boot, before VMs start                                                         |
| DNS unit (DNS on)      | `overlay-<net>-dns.service` (dnsmasq)                                                                                     |
| Firewall               | nftables table `inet overlay_<id>` (dashes as underscores)                                                                |
| Network files (root)   | `<stateDir>/<net>/`: `network.json`, `fw.nft`, `boot.sh`. `stateDir` is the member's argument, default `/var/lib/overlay` |
| DNS files              | `/etc/overlay/dns/<net>/`: `hosts`, `dnsmasq.conf`                                                                        |
| WireGuard private key  | `/etc/wireguard/overlay/<net>.key`, root only                                                                             |

Every member's bridge has the gateway address and the same MAC. Bridge ports are
isolated and the bridge answers ARP for the subnet, so all traffic between
attachments goes through the host's router and firewall.

### How apply behaves

- It reads what the host has and changes only what differs, adding new addresses
  and routes before removing stale ones, so WireGuard sessions and attached VMs
  stay up.
- The firewall is reloaded every time; the new ruleset replaces the network's
  table atomically.
- Afterwards it reads the host again and fails if anything still differs. The
  exception is a peer's endpoint: WireGuard follows a peer that roams (behind
  NAT, say), so that is only a warning. A peer with a handshake in the last 300
  s keeps the endpoint WireGuard learned.
- At boot, the network's unit runs the same steps from nothing.
- `leave` always finishes and can run again, even if `network.json` is missing
  or broken.
- A port already used by another network, another WireGuard tunnel or any other
  process is refused with a message naming the port and host.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
