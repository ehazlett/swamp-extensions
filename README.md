# swamp-extensions

Swamp extensions published under the `@ehazlett` collective. One package per
directory; each is versioned, scored, and published on its own.

| Package                     | What it does                                                                   |
| --------------------------- | ------------------------------------------------------------------------------ |
| `@ehazlett/probe/system`    | Read-only host probe: CPU, load, memory, swap, disk by path                    |
| `@ehazlett/alert/rules`     | Threshold, status, and staleness alerting over probe samples                   |
| `@ehazlett/notify/webhook`  | Deliver alerts as signed JSON, Slack, Discord, or ntfy messages                |
| `@ehazlett/notify/pushover` | Deliver alerts to phones, with emergencies cancelled on resolve                |
| `@ehazlett/node/inventory`  | Read-only node inventory: OS, distro, kernel, CPU, memory, boot time           |
| `@ehazlett/node/services`   | Status, start, stop, restart, enable, disable via systemd, OpenRC, launchd     |
| `@ehazlett/node/packages`   | Survey and apply updates via apt, dnf, Homebrew, with confirm-guarded upgrades |
| `@ehazlett/vm`              | VMs on Linux KVM hosts: hosts, images, disks, NAT networks, migration          |
| `@ehazlett/network/overlay` | WireGuard overlay networks across hosts, with DNS and tag-based rules          |
| `@ehazlett/volume/strata`   | Durable Strata block volumes, attached on any Strata node                      |
| `@ehazlett/pki`             | A private CA, server certificates it renews, ACME certificates                 |
| `@ehazlett/gateway`         | Edge gateways: one route table pushed to every edge, managed domains           |
| `@ehazlett/lb`              | Load balancers: a small overlay VM routing to health-checked pools             |
| `@ehazlett/nox`             | One consumer of the above: host enrollment and a fleet built from them         |

## Families

- **`probe/*`** — read a system and write one normalized sample
  (`ehazlett.probe.sample/v1`). A probe never changes what it observes.
- **`alert/*`** — evaluate samples against rules and track alert state.
- **`notify/*`** — deliver one message (Pushover, webhooks, …).
- **`node/*`** — what a node is and what can be done to it: inventory, services,
  packages. Inventory is read-only; the others change the node and guard
  anything disruptive behind an explicit `confirm`.
- **The nox family** (`vm`, `network/overlay`, `volume/strata`, `pki`,
  `gateway`, `lb`, `nox`): a fleet of VM hosts and edges run through swamp
  workers. Each package works on its own. Dependencies only point down: `lb` →
  `gateway`, `vm`, `network/overlay`; `gateway` → `pki`, `network/overlay`.
  `nox` is the composition package that depends on all of them.

## Layout

```
extensions/models/
  _lib/sample.ts         the sample contract, bundled into every probe
  _lib/command.ts        bounded, shell-free command runner for node/*
  _lib/privilege.ts      sudo -n escalation from trusted system paths
  _lib/node.ts           a node's name (macOS: scutil, never DHCP)
  _lib/host/             host-side helpers every nox-family package bundles
  vm/ pki/ gateway/ lb/  nox-family packages (also network/overlay/,
  volume/strata/, nox/)
  probe/system/          one package: manifest.yaml, source, tests, README
```

Each package sets `paths.base: manifest`. Shared modules under `_lib/` are
imported relatively and packed into each package's archive by
`swamp extension push`.

## Develop

This directory is a swamp repo, so packages load as local types:

```sh
deno task check      # type-check every package
deno task test       # run every package's tests
swamp extension fmt extensions/models/probe/system/manifest.yaml
swamp extension quality extensions/models/probe/system/manifest.yaml --isolated
```

## Quality bar

Every package must score grade A on `swamp extension quality --isolated`, carry
sibling `_test.ts` files covering success and failure paths, and have a recorded
adversarial review before it is pushed.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING`.
