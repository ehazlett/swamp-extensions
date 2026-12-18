# @ehazlett/provider/nox

The machine provider contract (`../contract/README.md`) on a loopback Nox
simulator. One provider behavior makes, reads, starts, stops and deletes VMs,
and hands each over as an SSH target with its own key.

Everything here is simulated. Live Nox has no confirmed immutable VM identifier
or global name reservation, its snapshots can be stale, submitting a create can
change project membership before the run succeeds, and it reports no SSH host
key for a VM. This provider has no live mode and sends no credentials.

## Setup

```sh
install -d -m 700 /var/lib/aster/nox
swamp behavior create @ehazlett/provider/nox nox \
  --global-arg stateDir=/var/lib/aster/nox \
  --global-arg fleet=nox-ssh \
  --global-arg keyVault=default \
  --global-arg 'target:json={"baseUrl":"http://127.0.0.1:8080","project":"aster-test","network":"demo-lab","image":"debian-13","credentialRef":"vault:aster-test/nox","limits":{"cpus":4,"memoryMb":8192,"diskGb":64}}' \
  --global-arg 'policy:json={"simulation":true,"globalExclusion":true,"freshInventory":true,"immutableIdentity":true,"worker":"node-1","deadlineMs":5000}'
```

| Global argument | Holds                                                                                                                              |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `stateDir`      | An absolute private directory (0700) that exists. Each machine gets one directory in it                                            |
| `fleet`         | The `@swamp/ssh` definition whose `hosts` is `fleetHosts("<this behavior>")`. Create it once, as the contract README shows         |
| `keyVault`      | The vault a new private key waits in until the machine's host record holds it                                                      |
| `target`        | The simulator's loopback origin, the project, the one network and image on offer, a synthetic credential reference and the limits  |
| `policy`        | What the operator vouches for the simulator (the four literals), the worker that hosts the VMs and the deadline of one call, in ms |

The `fleet` definition has no host until the first machine runs, and
`@swamp/ssh` refuses an empty fleet: validate it after that.

A machine's directory holds `operator.json`, `lock` and `checkpoint.json`
(0600). `operator.json` is the machine's identity, size, image and network, and
the Nox origin, project and worker it was made on: a machine is refused once
those provider settings change. The checkpoint stores the phase, the run and
machine IDs and the key's library ID and fingerprint. Its checksum detects
corruption. Protect the files against tampering and rollback, and never replace
a lock. No file holds a private key.

## Methods

The seven contract methods, with the contract's arguments and records.

| Method             | Answers                                                                                                                                                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities`     | The image, limits and network on offer, and the `stop` feature. No size classes: the catalog names none. GETs only                                                                                                                |
| `inspectMachine`   | The machine as it is now, and its SSH target once it has run. GETs only, and the checkpoint is not changed. This is also the plan: `absent` means `ensureMachine` would create, `pending` with an operation means it would resume |
| `ensureMachine`    | The owned machine as it is, or the one create it submitted, as a `pending` machine with an `ensure` operation. Never waits for the run                                                                                            |
| `inspectOperation` | One step of an operation: reads its run and, when the run succeeded, verifies and records the result. `pending`, `succeeded`, or `failed` with one fixed line. Never an API body                                                  |
| `startMachine`     | The running machine, or a `start` operation                                                                                                                                                                                       |
| `stopMachine`      | The stopped machine, or a `stop` operation                                                                                                                                                                                        |
| `deleteMachine`    | `absent`, or a `delete` operation. Also removes the key from the Nox library, the host record and the machine's directory                                                                                                         |

Machine states map like this:

| The provider knows                                   | `state`                             |
| ---------------------------------------------------- | ----------------------------------- |
| Nothing, and Nox has no VM of that name              | `absent`                            |
| A create was sent and its answer was lost            | `failed`. An operator has to decide |
| A create run is saved                                | `pending`, with the operation       |
| A verified VM that is `running`, `stopped`, `failed` | the same                            |
| A verified VM in any other state, or one that moves  | `pending`                           |
| A delete is under way                                | `pending`                           |

What every method keeps:

- **One create.** The intent is saved before the single POST and the run ID
  before the first poll. A dropped response leaves the intent and raises
  `ambiguous create`: stop for operator reconciliation even if a matching VM
  appears. No path retries a create.
- **Binding only after attribution.** The machine is bound when its create run
  succeeded and both VM reads agree on the run's machine ID, with the size,
  project, worker, network, image and the one key the provider sent. A VM that
  was replaced, renamed, resized or re-keyed raises
  `VM binding missing or changed`, and nothing acts on it.
- **An unowned name is a collision.** A VM of the name that this provider did
  not make raises `VM name collision` from every method, before any write.
- **Start, stop and delete verify first.** They act only on a bound machine they
  just verified, send their write once, and are idempotent: a machine in the end
  state is returned as it is, a saved run is returned again, and after a lost
  reply the next call reads the VM before it sends anything. A machine the
  provider never made is `machine not found` for start and stop and `absent` for
  delete. A machine whose create is unresolved is `machine not owned`.
- **One call per machine.** Each call holds the machine's lock, and a concurrent
  one raises `provider busy`. `policy.deadlineMs` covers the HTTP of one call.
- **A failed operation changes nothing but its own run.** A failed create stays
  saved and is reported again. A failed start, stop or delete run is reported
  once and forgotten, so the next call sends a new one.

A machine whose create is `failed` or unresolved cannot be deleted through the
provider in this phase: its directory, its library key and its vault key stay
for the operator.

## The machine's key

Each machine gets its own Ed25519 key, made in memory.

1. The private half is written to `keyVault` as `ssh-<behavior>-<machine>` and
   read back. Only then is the public half sent to the Nox key library, under
   the machine's name.
2. Nox is asked what it holds before and after that one write, and the key is
   found by fingerprint. A retry after a lost request, a lost reply or a crash
   finds the stored private half and the library entry, and never makes or sends
   a second key. A library entry with the machine's name or the key's
   fingerprint that is not exactly this key, alone and unused by another VM,
   raises `unverified SSH key`.
3. The library key's ID is sent on create. Its ID and fingerprint are in the
   checkpoint, and a bound VM must carry that key and no other.
4. When the machine first runs, `inspectOperation` (or the next
   `inspectMachine`) writes its `sshHost-<machine>` record with the private key
   in the sensitive `identityContent` field, so swamp stores it in a vault and
   the record holds a reference. That reference is the target's `key`. The first
   vault key is then deleted.

The SSH target is the VM's overlay address, port 22 (the fake can say another:
`simSshPort`), its login user, its host key and fingerprint, the vault
reference, and the fleet and host name. It never holds key material, and neither
do the records, the logs, the checkpoint or anything sent to Nox. The host key
is `simHostKey` of the fake's VM: live Nox reports none, and how a new VM's host
key is trusted is open decision 2 of `docs/aster-plan.md`. The host record is
written once. A running VM that later reports another address, host key or user
raises `SSH target changed`.

A vault that cannot be read is never taken for an empty one. A bound machine
whose private half is gone from the vault raises `SSH private key missing`
rather than being handed over without a target.

### What delete leaves in the vault

`deleteMachine` removes, in this order, the VM, the key in the Nox library, the
`ssh-<behavior>-<machine>` vault key if it is still there, the machine's
directory, the vault key the host record refers to, and the host record. swamp's
`deleteResource` leaves a record's vault key, so the provider deletes it itself
through the vault service.

A method that runs on a worker cannot delete vault keys: a worker's vault
service has no `delete`. There the keys stay, the delete still ends, and it says
which keys are left: in its log line (`left in the vault: ...`) and in the
`diagnostic` of the succeeded `delete` operation. Remove them with
`swamp vault delete <vault> <key>`. Run the provider on the serve to leave
nothing.

## The cluster package

`@ehazlett/swamp/cluster` reaches this provider only through the contract
methods, by the name of its behavior. It imports nothing from this package.
`inspect`, `plan`, `ensure` and `initializeSimulation` are still exported from
`nox.ts` for this package's own tests of the logic under the methods. They are
not behavior methods.

## Fake endpoint contract

`nox_fixture.ts` is a working HTTP fake. It uses the Nox `/api/v1` routes and
response shapes:

- `GET /vms` (a bare array) and `GET /vms/<name>` (404 `unknown_vm` when
  absent), `GET /hosts`, `GET /networks/<name>`, `GET /images`.
- `GET /keys`, `POST /keys` with `{name, publicKey}` (201 with the library, 409
  `key_name_taken` or `key_exists`) and `DELETE /keys/<id>` (200 with the
  library, 404 `unknown_key`).
- `POST /vms` (202 with `runId`), `POST /vms/<name>/actions/start` and `/stop`
  (202 with `runId`), and `DELETE /vms/<name>` with the header
  `X-Nox-Confirm: <name>` (202 with `runId`).
- `GET /runs/<id>?wait=<seconds>` with `workflow` `create-vm`, `vm-action` or
  `delete-vm`, and `inputs.name` (and `inputs.action`).

A VM's address is `overlay.ip` and its login user `keys.loginUser`. The fake
reports `root`: `@ehazlett/swamp/serve` accepts a target whose user is `root` or
its service account. The worker must be online and ready with capacity, network
membership and a ready image.

The following evidence is **simulation-only**. The controlled fake must enforce
these guarantees throughout the operation.

- Both VM reads, including the absence response, require headers
  `X-Aster-Inventory: complete-fresh`, `X-Aster-Exclusion: global` and
  `X-Aster-Identity: immutable`.
- The successful `create-vm` run with matching `inputs.name` and both VM
  representations must agree on the same unique `simMachineId` UUID.
- Project, name and SSH or console fingerprints alone cannot establish
  ownership. A replaced or renamed VM blocks further use.
- `simHostKey` is the VM's SSH host key.
- `simSshPort`, when the fake sets it, is the port its VM answers SSH on, so an
  offline test can put an sshd on loopback behind the VM. Without it the target
  says 22.

## Offline checks

From the extension repository with the bundled Deno on PATH and inherited Swamp
server settings cleared, run the following commands. The proxy check launches a
separate Deno process with a counting loopback proxy. `check_swamp.ts` runs the
provider through a real swamp repo inside the contract's bubblewrap sandbox, and
the test suite runs it too when it may start processes; it needs what
`../contract/README.md` lists.

```sh
pkg=extensions/models/provider/nox
deno fmt --check "$pkg"
deno lint "$pkg"
deno check "$pkg"
deno task test:provider
deno test --allow-read --allow-write --allow-net=127.0.0.1 "$pkg"
deno run --allow-read --allow-run=deno --allow-net=127.0.0.1 "$pkg/check_proxy.ts"
deno run --cached-only --allow-read --allow-write --allow-env --allow-run "$pkg/check_swamp.ts"
swamp extension fmt "$pkg/manifest.yaml" --check --json
swamp extension push "$pkg/manifest.yaml" --dry-run
```

`deno task acceptance` runs the eight first-milestone acceptance scenarios with
this provider behind the real `cluster-apply` workflow: see the README of
`@ehazlett/swamp/cluster`. The fake's VM answers SSH at the sandbox's sshd, with
the key this provider made for it. What that suite shows of this provider:

- A plan sends GETs only, and a repeated apply sends no write at all.
- A create whose reply is lost stops the apply with `ambiguous create`. Later
  applies stop with `machine failed`, and there is one `POST /vms`, ever.
- A VM of the machine's name that this provider did not make stops the apply
  with `VM name collision` before any write.
- The machine's private key is in the vault and nowhere else: not in swamp's
  data, the run history, the reports, the checkpoint, the CLI output or any
  request the fake API received.
