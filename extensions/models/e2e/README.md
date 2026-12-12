# @ehazlett/e2e

Test-only hooks for the `@ehazlett/vm` family's end-to-end suites. Its one type,
`@ehazlett/e2e/testhost`, runs on a dedicated test host (a swamp worker labelled
`e2e: vm`, see vm's README) and changes it on purpose: never use it on a fleet
host.

| Method                     | Does                                                                                                                                                                                                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `noxCheck`                 | Whether the host can reach nox: nox-bootstrap or nox's console agent on it, and a TCP connect to each of `urls`. Writes `nox`; `noxFree` is the answer                                                                                                      |
| `isolate`, `release`       | Refuse the host's traffic to the addresses of `urls` (an nft table of its own, `inet e2e_nonox`, replaced whole each time), and take it away                                                                                                                |
| `watch`, `watchStop`       | Ping each target from the host (a transient unit `e2e-ping-<name>` each, 5 a second) and record each VM's VMM process (its unit's main PID); `watchStop` reports per target lost pings and whether every VM kept its process                                |
| `breakMove`, `unbreakMove` | Make a NAT network's host move fail part way: a file where its new unit drop-in dir (`/etc/systemd/system/vm-net@<net>.service.d`) goes, so `vm/host install` fails after the bridge rename and table swap and undoes them                                  |
| `resetOldLayout`           | Put an empty host (no VM or network units or dirs) back on the names it had before vm's own: `/var/lib/vm` and `/opt/vm` back to `/var/lib/nox` and `/opt/nox`, `90-vm.conf` to `90-nox.conf`, `host.json`'s `storageDir` back, vm's unit templates removed |

The suites that use it: `@ehazlett/vm/e2e-nonox` (and through it the standalone
suites `@ehazlett/vm/e2e`, `@ehazlett/volume/strata/e2e`, `@ehazlett/lb/e2e`),
and the in-place upgrade suites `@ehazlett/e2e/upgrade-setup` and
`@ehazlett/e2e/upgrade` (shipped with nox).

A suite calls it as a step placed on the test host's worker, for example the
check `@ehazlett/vm/e2e-nonox` runs:

```yaml
- name: host
  target: ${{ inputs.host }}
  labels: { e2e: vm }
  task:
    type: behavior
    behaviorType: "@ehazlett/e2e/testhost"
    behaviorName: ${{ "testhost-" + inputs.host }}
    methodName: noxCheck
    globalArgs:
      worker: ${{ inputs.host }}
    inputs:
      urls: ${{ inputs.noxUrls }}
```

The host commands it runs: `nft` (isolate, release), `getent` (names
`Deno.resolveDns` doesn't find, e.g. from `/etc/hosts`), `systemd-run`,
`systemctl` and `ping` (watch), `systemctl daemon-reload` (resetOldLayout).
Every argument comes from validated method arguments (URLs, IPv4 addresses,
names matching `[a-z0-9-]`).

## Development

```sh
deno task check:e2e
deno task test:e2e
```

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
