# @ehazlett/aster/provider/ssh

The machine provider contract (`../contract/README.md`) over hosts that already
exist. The hosts are the members of a `@swamp/ssh` fleet you define. This
provider claims one of them for each logical machine, measures it against a size
class and hands it over as an SSH target. It makes no machine, installs no image
and cannot power a host on or off.

`@swamp/ssh` does all the SSH work. This package holds no key and opens no
connection of its own: it calls the fleet's `resolve`, `exec` and
`collect-host-public-key` methods through `context.runModel`.

## Setup

Define the fleet first. Each host needs a pinned host key (`hostKeys`), a user
and a tag that says which size class it belongs to:

```yaml
# models/@swamp/ssh/lab-hosts.yaml
type: "@swamp/ssh"
name: lab-hosts
globalArguments:
  name: lab-hosts
  identityContentMode: agent
  transport:
    kind: ssh
    user: swamp
    identitiesOnly: true
    identityContent: ${{ vault.get('ssh', 'lab-hosts') }}
  hosts:
    - name: box-a
      address: 192.0.2.11
      tags: [small]
      transport:
        hostKeys: ["ssh-ed25519 AAAA..."]
    - name: box-b
      address: 192.0.2.12
      tags: [small]
      transport:
        hostKeys: ["ssh-ed25519 AAAA..."]
```

Then create the provider behavior over it:

```sh
swamp behavior create @ehazlett/aster/provider/ssh lab \
  --global-arg fleet=lab-hosts \
  --global-arg 'key:json={"vault":"ssh","key":"lab-hosts"}' \
  --global-arg 'sizeClasses:json=[{"name":"small","cpus":2,"memoryMb":3800,"diskGb":38}]'
```

| Global argument | Holds                                                                                                             |
| --------------- | ----------------------------------------------------------------------------------------------------------------- |
| `fleet`         | The name of the `@swamp/ssh` behavior that holds the hosts                                                        |
| `key`           | The vault and key name of the private key the fleet logs in with. A reference: the provider never reads the vault |
| `sizeClasses`   | One or more classes: `name`, `cpus`, `memoryMb`, `diskGb`, and optionally `hosts`                                 |

A class's `hosts` is the fleet selector of the hosts that belong to it, in any
form `@swamp/ssh` takes (`tag:big`, `cel:...`). Without it the selector is
`tag:<class name>`.

What a fleet host needs to be claimed:

- Its host key is pinned: `resolve` reports `hostKeyPolicy: pinned`. A host on
  `tofu`, `accept-new` or `insecure`, or with no policy, is never handed out.
- It uses the `ssh` transport and sets `user`. The user must be `root` or the
  service account, because `@swamp/ssh` copies files without `sudo`.
- Its name is lower case letters, digits and dashes, starting with a letter, as
  the contract's SSH target wants. Other hosts are skipped.

Two optional `attrs` on a fleet host change what the target says:

| Host attribute | Holds                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------- |
| `key`          | `{ vault, key }` of this host's private key, when it has its own (a per-host `identityContent`) instead of `key` |
| `hostKeyPath`  | The host's public host key file, when it is not `/etc/ssh/ssh_host_ed25519_key.pub`                              |

Use one provider behavior per fleet. Claims are records of the provider
behavior, and swamp runs one method of a behavior at a time, which is what makes
a claim exclusive. Two provider behaviors over the same hosts do not see each
other's claims.

## Methods

The ten contract methods, with the contract's arguments and records.

| Method                                                               | Answers                                                                                                                                             |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities`                                                       | The size classes, the largest of each dimension as limits, the image `existing`, no networks and no features. No fleet call                         |
| `ensureMachine`                                                      | The machine's host, or a free pinned host of its size class that it claims now. Then the same as `inspectMachine`. Never returns an operation       |
| `inspectMachine`                                                     | `absent` for a machine with no claim (no fleet call). Otherwise it probes the claimed host and returns its state, observed resources and SSH target |
| `inspectOperation`                                                   | This provider hands out no operation, so it answers from the machine as it is now: `succeeded` or `failed` with one line                            |
| `startMachine`                                                       | Refused (`unsupported`)                                                                                                                             |
| `stopMachine`                                                        | Refused (`unsupported`)                                                                                                                             |
| `deleteMachine`                                                      | `absent`. Deletes the claim record. No fleet call, no connection, nothing on the host changes                                                       |
| `rotateKey`                                                          | Refused (`unsupported`): the keys are the ones the operator gave the fleet. The `rotate-key` feature is not listed                                  |
| `setNetworkPaths`                                                    | `unmanaged`, always: the paths are recorded and nothing is called. See below                                                                        |
| `inspectNetworkPaths`                                                | `unmanaged`, always, as `setNetworkPaths`                                                                                                           |
| `ensurePublicAddress`, `inspectPublicAddress`, `deletePublicAddress` | Refused (`unsupported`): this provider puts nothing on the internet. The `public-address` feature is not listed                                     |

### Network paths are the operator's

This provider manages no network. `setNetworkPaths` records the paths a cluster
needs and answers `unmanaged`; it calls nothing. For a cluster with worker
pools, let every worker host open TCP connections to the serve's host on port
9443 yourself. A worker that cannot reach the serve stops the apply at its
`connect`, with that reason. This lists the paths:

```sh
swamp data query 'behavior("<this behavior>") && specName == "networkPaths"' \
  --select content
```

### Claims

`ensureMachine` takes the request's `size`, picks the smallest size class that
covers it, and resolves that class's selector on the fleet (no connection). It
claims the first host by name that no other machine holds and whose key is
pinned, and writes a `claim` record named `claim-<machine name>` before it
touches the host:

```json
{
  "machine": "lab-alpha-worker-0f3a9c1d2b4e5f60",
  "identity": {
    "environment": "lab",
    "cluster": "alpha",
    "role": "worker",
    "pool": "build",
    "ordinal": 0
  },
  "fleet": "lab-hosts",
  "host": "box-a",
  "sizeClass": "small",
  "size": { "cpus": 2, "memoryMb": 3800, "diskGb": 38 },
  "claimedAt": "2026-12-17T21:00:00.000Z",
  "probe": {
    "at": "2026-12-17T21:00:02.000Z",
    "reachable": true,
    "resources": { "cpus": 2, "memoryMb": 3915, "diskGb": 39 },
    "met": true
  }
}
```

- The same logical machine always gets its host back, whatever else is free.
- A host that another machine holds is never handed out. Two `ensureMachine`
  runs for the last free host give one claim and one refusal.
- A claim lasts until `deleteMachine`. A host that is unreachable, or that left
  the fleet, stays claimed.
- A request with `image` other than `existing`, or with a `network`, is refused.
- A claim has no reply that can be lost on the wire: it is a record. When
  `ensureMachine` fails before the record is written, there is no claim and the
  next call claims. When it fails after (the first probe is refused), the claim
  is on record and the next call returns to that host. Either way one logical
  machine never holds two hosts.

### The probe

`inspectMachine` runs one command on the claimed host through the fleet's
`exec`: `nproc`, `MemTotal` from `/proc/meminfo` and the size of the root file
system from `df`. The hosts must be Linux. The fleet records the command's
output, which is three numbers.

The machine record's `resources` are the observed values. The claim's `probe`
says whether they cover the size class (`met`) and, when they do not, which
dimensions fall short (`short`). A host below its class is still `running` and
still has its SSH target: the caller compares `resources` with what it asked
for.

The kernel reports less than the nominal size: a 4 GB host has about 3900 MB of
`MemTotal`, and a 40 GB disk a root file system of 38 or 39 GB. Set the classes
to what the hosts report, not to the nominal size.

| The provider sees                               | `state`                               |
| ----------------------------------------------- | ------------------------------------- |
| No claim                                        | `absent`                              |
| The probe answered                              | `running`, with `resources` and `ssh` |
| The host is not in the fleet, or did not answer | `failed`, no `resources`, no `ssh`    |
| The host's key is no longer pinned              | The method is refused (`unpinned`)    |

### The SSH target

| Field                           | Comes from                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------ |
| `address`, `port`, `user`       | The fleet's `resolve`                                                                            |
| `hostKey`, `hostKeyFingerprint` | The fleet's `collect-host-public-key`, read over the connection the pinned key has just verified |
| `key`                           | The host's `attrs.key`, or the provider's `key`                                                  |
| `fleet`, `host`                 | The fleet behavior and the host's name in it                                                     |

The provider writes no `sshHost` record: the hosts are already in the operator's
fleet, and a caller reaches them with `sshRun` as it is.

### Refusals

A request the provider will not serve fails with one line,
`refused (<code>): <reason>`. A request refused before a claim writes nothing.
When a new claim's first probe is refused (`unpinned`, `fleet`), the claim
stays, so the next `ensureMachine` returns to the same host:

| Code            | When                                                                                |
| --------------- | ----------------------------------------------------------------------------------- |
| `unsupported`   | `startMachine`, `stopMachine`, an image other than `existing`, a `network`          |
| `no-size-class` | No size class covers the requested size                                             |
| `no-free-host`  | Every host of the class is claimed, or the selector matches none                    |
| `unpinned`      | The only free hosts of the class have no pinned key, or a claimed host lost its pin |
| `size-changed`  | The machine holds a host of another size class. Delete it to claim another          |
| `fleet`         | The fleet did not answer, or a host's key file or `attrs.key` cannot be read        |

## Tests

`deno task test:provider` runs them, offline:

- `ssh_test.ts` runs the contract's `checkProvider` and the claim, probe and
  refusal cases against a fleet in memory.
- `check_fleet.ts` runs in the contract's sandbox, with a real swamp repo, the
  pinned `@swamp/ssh` and an sshd on the sandbox's loopback. It runs
  `checkProvider` with the real fleet behind `runModel`, then drives the
  provider from the CLI: claim, repeat, conflict, a race of two runs for the
  last host, release and claim again, both refusals, the probe against classes
  under, at and over the host, and deletes that the sshd sees no connection for.
  It ends with the harness's audit: no private key in any file.

`deno task acceptance` runs the eight first-milestone acceptance scenarios with
this provider behind the real `cluster-apply` workflow: see the README of
`@ehazlett/swamp/cluster`. What stands for two of its rows here:

| Row                                | With this provider                                                                                                                                         |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lost create response               | A claim refused before its record is written, then a claim on record whose method fails. The next apply recovers the host of the recorded claim            |
| Unowned machine with the same name | The only host is claimed by another logical machine (`no-free-host`), and a claimed host that already carries another serve installation (nothing written) |

It needs what the contract's harness needs (`bwrap`, `sshd`, `ssh`, `ssh-agent`,
`deno`, `swamp`, and `@swamp/ssh` pulled once).
