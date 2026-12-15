# swamp-extensions

**Swamp extensions for monitoring hosts, managing nodes, and running a fleet of
VMs, published under the `@ehazlett` collective.**

[Swamp](https://github.com/swamp-club/swamp) automates infrastructure with
_behaviors_ (typed resources with methods you can run), _workflows_ (steps that
chain behaviors together), and _data_ (the versioned results those methods
record). Each package here adds behavior types, and often workflows, for one
job. Every package is versioned and published on its own, so install only the
ones you need.

## Which package do I want?

| I want to…                                            | Package                                                          |
| ----------------------------------------------------- | ---------------------------------------------------------------- |
| Measure CPU, memory and disk usage on a host          | [`@ehazlett/probe/system`](extensions/models/probe/system)       |
| Raise alerts when those numbers cross a line          | [`@ehazlett/alert/rules`](extensions/models/alert/rules)         |
| Send alerts to Slack, Discord, ntfy or any webhook    | [`@ehazlett/notify/webhook`](extensions/models/notify/webhook)   |
| Send alerts to my phone                               | [`@ehazlett/notify/pushover`](extensions/models/notify/pushover) |
| Know what OS, kernel and hardware a node has          | [`@ehazlett/node/inventory`](extensions/models/node/inventory)   |
| Start, stop and restart services (systemd, launchd …) | [`@ehazlett/node/services`](extensions/models/node/services)     |
| Check for and apply package updates (apt, dnf, brew)  | [`@ehazlett/node/packages`](extensions/models/node/packages)     |
| Run VMs on Linux KVM hosts                            | [`@ehazlett/vm`](extensions/models/vm)                           |
| Run macOS or Linux VMs on Apple silicon Macs          | [`@ehazlett/tart`](extensions/models/tart)                       |
| Connect hosts with a private WireGuard network        | [`@ehazlett/network/overlay`](extensions/models/network/overlay) |
| Give VMs durable block volumes                        | [`@ehazlett/volume/strata`](extensions/models/volume/strata)     |
| Run a private CA or get Let's Encrypt certificates    | [`@ehazlett/pki`](extensions/models/pki)                         |
| Route public traffic to services through edge hosts   | [`@ehazlett/gateway`](extensions/models/gateway)                 |
| Load-balance across a pool of backends                | [`@ehazlett/lb`](extensions/models/lb)                           |
| Run a whole VM fleet built from the packages above    | [`@ehazlett/nox`](extensions/models/nox)                         |

`@ehazlett/e2e` holds the VM family's end-to-end suites and the test-only hooks
they run, and depends on the packages it tests. Never use it on a real host.

## Getting started

Every package follows the same pattern: install it, create a behavior from one
of its types, run a method, and read the result.

```sh
# Install a package
swamp extension pull @ehazlett/probe/system

# Create a behavior from one of its types
swamp behavior create @ehazlett/probe/system host-probe

# Run one of its methods
swamp behavior run host-probe sample

# Read what it recorded
swamp data query 'behavior("host-probe")' --select content
```

Packages that manage hosts (`vm`, `tart`, `network/overlay` and the rest of the
fleet family) are mostly driven through their workflows, which send each step to
a swamp worker running on the right machine:

```sh
swamp workflow run @ehazlett/vm/create-vm --input host=host-a --input name=my-vm
```

Each package's README has a quick start and examples.

## How the packages fit together

- **Monitoring:** `probe/*` → `alert/*` → `notify/*`. A probe reads a system and
  writes a sample (`ehazlett.probe.sample/v1`) without changing anything. An
  alert behavior checks samples against rules and tracks what is firing. A
  notifier delivers each alert.
- **Node operations:** `node/inventory` only reads. `node/services` and
  `node/packages` change the node, and anything disruptive needs an explicit
  `confirm: true`.
- **The VM fleet family:** `vm`, `network/overlay`, `volume/strata`, `pki`,
  `gateway`, `lb` and `nox`. Each works on its own, and dependencies only point
  down:

  ```
  nox ──► lb ──► gateway ──► pki
          │        └───────► network/overlay
          ├────► vm
          └────► network/overlay
  (nox uses all of them, plus volume/strata)
  ```

- **Macs:** `tart` stands alone.

## Developing

This directory is itself a swamp repo, so every package loads as a local type
without installing anything.

```
extensions/models/
  _lib/                 shared code bundled into the packages that import it
  probe/system/         one package: manifest.yaml, sources, tests, README
  vm/ pki/ gateway/ …   the rest, one directory each
scripts/                helpers for releases and end-to-end tests
```

Each package sets `paths.base: manifest`. Shared modules under `_lib/` are
imported with relative paths, and `swamp extension push` packs them into each
package's archive.

```sh
deno task check       # type-check the monitoring and node packages
deno task test        # run their tests
deno task check:all   # type-check every package
deno task test:all    # test every package
deno task verify      # fmt check, lint, check and test
swamp extension fmt extensions/models/probe/system/manifest.yaml
swamp extension quality extensions/models/probe/system/manifest.yaml --isolated
```

### Quality bar

Before a package is pushed it must score grade A on
`swamp extension quality --isolated`, have `_test.ts` files covering success and
failure paths, and have a recorded adversarial review (see `reviews/`).

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING`.
