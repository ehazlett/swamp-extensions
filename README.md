# swamp-extensions

Extensions for [Swamp](https://github.com/swamp-club/swamp), published under
`@ehazlett`. Each one is versioned separately, so install only what you need.

## Extensions

| Extension                                                                  | Description                                                                   |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [`@ehazlett/probe/system`](extensions/models/probe/system/README.md)       | CPU, memory and disk usage for a host                                         |
| [`@ehazlett/probe/ping`](extensions/models/probe/ping/README.md)           | Which hosts answer, packet loss and round-trip time                           |
| [`@ehazlett/alert/rules`](extensions/models/alert/rules/README.md)         | Alert rules over probe samples                                                |
| [`@ehazlett/notify/webhook`](extensions/models/notify/webhook/README.md)   | Alert notifications to Slack, Discord, ntfy or any webhook                    |
| [`@ehazlett/notify/pushover`](extensions/models/notify/pushover/README.md) | Alert notifications via Pushover                                              |
| [`@ehazlett/node/inventory`](extensions/models/node/inventory/README.md)   | OS, kernel and hardware details for a node                                    |
| [`@ehazlett/node/services`](extensions/models/node/services/README.md)     | Manage services (systemd, launchd, …)                                         |
| [`@ehazlett/node/packages`](extensions/models/node/packages/README.md)     | Package updates (apt, dnf, brew)                                              |
| [`@ehazlett/vm`](extensions/models/vm/README.md)                           | VMs on Linux KVM hosts                                                        |
| [`@ehazlett/tart`](extensions/models/tart/README.md)                       | macOS and Linux VMs on Apple silicon with Tart                                |
| [`@ehazlett/xcode`](extensions/models/xcode/README.md)                     | Build and test macOS and iOS projects on a Mac worker                         |
| [`@ehazlett/ward`](extensions/vaults/ward/README.md)                       | Vault provider for Ward: secrets approved with Touch ID                       |
| [`@ehazlett/network/overlay`](extensions/models/network/overlay/README.md) | WireGuard overlay network between hosts                                       |
| [`@ehazlett/volume/strata`](extensions/models/volume/strata/README.md)     | Block volumes for VMs                                                         |
| [`@ehazlett/pki`](extensions/models/pki/README.md)                         | Private CA and Let's Encrypt certificates                                     |
| [`@ehazlett/gateway`](extensions/models/gateway/README.md)                 | Public ingress through edge hosts                                             |
| [`@ehazlett/lb`](extensions/models/lb/README.md)                           | Load balancing across a pool of backends                                      |
| [`@ehazlett/nox`](extensions/models/nox/README.md)                         | A VM fleet built on vm, overlay, strata, pki, gateway and lb                  |
| [`@ehazlett/e2e`](extensions/models/e2e/README.md)                         | End-to-end tests for the VM packages (not for real hosts)                     |
| [`@ehazlett/aster/provider/nox`](extensions/models/provider/nox/README.md) | Machine provider on the Nox API (offline tested against a fake of it)         |
| [`@ehazlett/aster/provider/ssh`](extensions/models/provider/ssh/README.md) | Machine provider over hosts you already have, in a `@swamp/ssh` fleet         |
| [`@ehazlett/swamp/serve`](extensions/models/swamp/serve/README.md)         | Install and enroll a swamp serve over SSH (offline tested only)               |
| [`@ehazlett/swamp/cluster`](extensions/models/swamp/cluster/README.md)     | Plan and apply one serve on a machine from any provider (offline tested only) |

## Usage

Each extension has its own README with install steps, a quick start and
examples. Click an extension's name in the table above to open it.

## Development

This repo is a swamp repo, so every extension under `extensions/` loads as a
local type without installing anything. Shared code lives in
`extensions/models/_lib/` and gets bundled into the extensions that import it.

```sh
deno task check:all   # type-check everything
deno task test:all    # run all tests
deno task verify      # fmt, lint, check and test
deno task hooks       # refuse commits with private information, once per clone
deno task acceptance  # the cluster acceptance scenarios, both providers, offline
swamp extension quality extensions/models/probe/system/manifest.yaml --isolated
```

Before an extension is pushed it should score an A on
`swamp extension quality --isolated` and have tests for success and failure
paths.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING`.
