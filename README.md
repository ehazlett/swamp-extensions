# swamp-extensions

Extensions for [Swamp](https://github.com/swamp-club/swamp), published under
`@ehazlett`. Each one is versioned separately, so install only what you need.

## Extensions

| Extension                                                        | Description                                                  |
| ---------------------------------------------------------------- | ------------------------------------------------------------ |
| [`@ehazlett/probe/system`](extensions/models/probe/system)       | CPU, memory and disk usage for a host                        |
| [`@ehazlett/alert/rules`](extensions/models/alert/rules)         | Alert rules over probe samples                               |
| [`@ehazlett/notify/webhook`](extensions/models/notify/webhook)   | Alert notifications to Slack, Discord, ntfy or any webhook   |
| [`@ehazlett/notify/pushover`](extensions/models/notify/pushover) | Alert notifications via Pushover                             |
| [`@ehazlett/node/inventory`](extensions/models/node/inventory)   | OS, kernel and hardware details for a node                   |
| [`@ehazlett/node/services`](extensions/models/node/services)     | Manage services (systemd, launchd, …)                        |
| [`@ehazlett/node/packages`](extensions/models/node/packages)     | Package updates (apt, dnf, brew)                             |
| [`@ehazlett/vm`](extensions/models/vm)                           | VMs on Linux KVM hosts                                       |
| [`@ehazlett/tart`](extensions/models/tart)                       | macOS and Linux VMs on Apple silicon with Tart               |
| [`@ehazlett/network/overlay`](extensions/models/network/overlay) | WireGuard overlay network between hosts                      |
| [`@ehazlett/volume/strata`](extensions/models/volume/strata)     | Block volumes for VMs                                        |
| [`@ehazlett/pki`](extensions/models/pki)                         | Private CA and Let's Encrypt certificates                    |
| [`@ehazlett/gateway`](extensions/models/gateway)                 | Public ingress through edge hosts                            |
| [`@ehazlett/lb`](extensions/models/lb)                           | Load balancing across a pool of backends                     |
| [`@ehazlett/nox`](extensions/models/nox)                         | A VM fleet built on vm, overlay, strata, pki, gateway and lb |
| [`@ehazlett/e2e`](extensions/models/e2e)                         | End-to-end tests for the VM packages (not for real hosts)    |

Each extension's README has a quick start and examples.

## Usage

```sh
swamp extension pull @ehazlett/probe/system
swamp behavior create @ehazlett/probe/system host-probe
swamp behavior run host-probe sample
swamp data query 'behavior("host-probe")' --select content
```

The VM packages are mostly driven through their workflows:

```sh
swamp workflow run @ehazlett/vm/create-vm --input host=host-a --input name=my-vm
```

## Development

This repo is a swamp repo, so every extension under `extensions/models/` loads
as a local type without installing anything. Shared code lives in
`extensions/models/_lib/` and gets bundled into the extensions that import it.

```sh
deno task check:all   # type-check everything
deno task test:all    # run all tests
deno task verify      # fmt, lint, check and test
swamp extension quality extensions/models/probe/system/manifest.yaml --isolated
```

Before an extension is pushed it should score an A on
`swamp extension quality --isolated`, have tests for success and failure paths,
and have a review recorded in `reviews/`.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING`.
