# @ehazlett/aster/provider/nox

The machine provider contract (`../contract/README.md`) on the Nox API. One
provider behavior makes, reads, starts, stops and deletes VMs, and hands each
over as an SSH target with its own key and the guest's own host key pinned.

It is tested offline against a fake of the Nox API (`nox_fixture.ts`) with the
shapes and rules of the live one. It needs Nox with VM ids, keyed creates and
guest host keys.

## Setup

With Aster, [connect it](../../aster/README.md#connecting-a-provider): the type
`@ehazlett/aster/provider/nox/setup` says what to ask for, tries the token, and
lists the token's projects, networks, hosts and images to choose from. It only
reads.

By hand:

```sh
install -d -m 700 /var/lib/aster/nox
swamp vault put aster nox-token   # a Nox API token, from stdin
swamp behavior create @ehazlett/aster/provider/nox nox \
  --global-arg stateDir=/var/lib/aster/nox \
  --global-arg fleet=nox-ssh \
  --global-arg keyVault=default \
  --global-arg 'target:json={"baseUrl":"https://nox.example.com","project":"aster","network":"lab","image":"debian-13","credentialRef":"vault:aster/nox-token","limits":{"cpus":4,"memoryMb":8192,"diskGb":64}}' \
  --global-arg 'policy:json={"deadlineMs":60000}' \
  --global-arg jump=auto
```

| Global argument    | Holds                                                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `stateDir`         | An absolute private directory (0700) that exists. Each machine gets one directory in it                                                                                                                            |
| `fleet`            | The `@swamp/ssh` definition whose `hosts` is `fleetHosts("<this behavior>")`. Create it once, as the contract README shows                                                                                         |
| `keyVault`         | The vault a new private key waits in until the machine's host record holds it                                                                                                                                      |
| `target`           | The Nox origin (HTTPS; plain HTTP only on `127.0.0.1`, for an offline fake), the project, the one network and image on offer, the vault reference of the API token (`vault:<vault>/<key>`) and the limits          |
| `policy`           | `deadlineMs`, the deadline of one call (at most 120000), and optionally `worker`, the Nox host of every new VM. Without it Nox chooses. It cannot change while there are machines                                  |
| `jumpIdentityFile` | Optional. A private key file on the runner that Nox's edge jump host admits (a key in the token user's Nox key library). Set, every target goes through the jump host. Unset, targets use the VM's overlay address |
| `jump`             | Optional, `auto`: new machines are reached through the jump host when this Nox has one, with a key the provider makes itself, else at their overlay address. Not with `jumpIdentityFile` or `sshPort`              |
| `sshPort`          | Optional, without a jump host only: the port the VMs' sshd answers on (default 22)                                                                                                                                 |

The API token is read from the vault inside each method and sent only as the
`Authorization: Bearer` header. It is never a record, a log line, an error, an
argument or part of a checkpoint. A token's user needs the admin role to create
and delete VMs, and console access (operator or admin) for the jump host.

The `fleet` definition has no host until the first machine runs, and
`@swamp/ssh` refuses an empty fleet: validate it after that.

A machine's directory holds `operator.json`, `lock` and `checkpoint.json`
(0600). `operator.json` is the machine's identity, size, image and network, and
the Nox origin, project and worker it was made on: a machine is refused once
those provider settings change. The checkpoint stores the phase, the create's
request key, its run, the VM's Nox `id` and the key's library ID and
fingerprint. Its checksum detects corruption. Protect the files against
tampering and rollback, and never replace a lock. No file of a machine holds a
private key or the API token. A checkpoint of the simulated provider
(2026.12.18.3 and before) is refused with `checkpoint mismatch`.

## Methods

The contract methods, with the contract's arguments and records.

| Method                 | Answers                                                                                                                                                                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities`         | The image, limits and network on offer, and the features: `stop`, `rotate-key` and, with a domain for it, `public-address`. No size classes: the catalog names none. GETs only                                                    |
| `inspectMachine`       | The machine as it is now, and its SSH target once it has run. GETs only, and the checkpoint is not changed. This is also the plan: `absent` means `ensureMachine` would create, `pending` with an operation means it would resume |
| `ensureMachine`        | The owned machine as it is, or the one create it submitted, as a `pending` machine with an `ensure` operation. Never waits for the run                                                                                            |
| `inspectOperation`     | One step of an operation: reads its run and, when the run succeeded, verifies and records the result. `pending`, `succeeded`, or `failed` with one fixed line. Never an API body                                                  |
| `startMachine`         | The running machine, or a `start` operation                                                                                                                                                                                       |
| `stopMachine`          | The stopped machine, or a `stop` operation                                                                                                                                                                                        |
| `deleteMachine`        | `absent`, or a `delete` operation. Also removes the key from the Nox library, the host record and the machine's directory                                                                                                         |
| `rotateKey`            | The machine, with a `rotate-key` operation until its new key is the only one. See [A new key](#a-new-key)                                                                                                                         |
| `setNetworkPaths`      | The cluster's paths as its own rule set on the network: `set`, or `unchanged` when Nox had it                                                                                                                                     |
| `inspectNetworkPaths`  | Whether the cluster's rule set is exactly these paths: `unchanged` or `differs`. Reads only                                                                                                                                       |
| `ensurePublicAddress`  | The cluster's load balancer and its generated name. See [A public address](#a-public-address)                                                                                                                                     |
| `inspectPublicAddress` | The same, read only                                                                                                                                                                                                               |
| `deletePublicAddress`  | `absent` once the load balancer is gone                                                                                                                                                                                           |

Machine states map like this:

| The provider knows                                   | `state`                                       |
| ---------------------------------------------------- | --------------------------------------------- |
| Nothing, and Nox has no VM of that name              | `absent`                                      |
| A create was sent and its answer is not in yet       | `pending`, no operation: the next ensure asks |
| A create Nox refused for good (`create request ...`) | `failed`. An operator has to decide           |
| A create run is saved                                | `pending`, with the operation                 |
| A verified VM that is `running`, `stopped`, `failed` | the same                                      |
| A verified VM in any other state, or one that moves  | `pending`                                     |
| A delete is under way                                | `pending`                                     |

What every method keeps:

- **One create, keyed.** A fresh `requestId` is saved with the intent before the
  POST, and the run ID and the VM's `id` from the reply before the first poll.
  Nox answers the same key and body with the first create's `{runId, id}` and
  starts nothing, so a lost reply, a 429, a `502 swamp_error` or a 503 is
  answered by sending the same request again, within the call's deadline and
  then from the next `ensureMachine` (`create reply lost` until then). Never a
  second VM. `409 idempotency_conflict` (`create request conflict`) and
  `409 idempotency_expired` (`create request expired`) are for an operator: the
  machine is `failed` and nothing is sent again. `409 vm_exists` is another
  create of the name (`VM name collision`), and any other refusal (`400`, `404`)
  made nothing: both forget the intent, so the next ensure starts with a new
  key. The per-machine lock serialises the creates of one name. Without a
  `worker` in the policy Nox chooses the host of each create, the one of the
  network with the most room; a create sent again is still the same one.
- **Binding by the VM's id.** The machine is bound when its create run succeeded
  with `inputs.id` and `inputs.name` of the create, and `GET /vms?id=` shows
  that VM with the create's `createRequestId`, the project, network, image (when
  Nox knows it), size and the one key the provider sent. From then on it is
  found by `?id=` only: a rename or a migration to another worker keeps the
  binding, and start, stop and delete use its current name. A VM that was
  resized, re-keyed or moved to another project or network raises
  `VM binding missing or changed`, and nothing acts on it. One that is gone, or
  replaced (another id under its name), is `absent` for `inspectMachine`; an
  ensure, start or stop of it still raises that error, so nothing makes it again
  until `deleteMachine` has forgotten it.
- **Reads are retried, absence is confirmed.** 429s, 5xx (503
  `fleet_unavailable`, `owner_elsewhere` during a rollout) and lost replies are
  read again within the deadline. A VM that Nox has not shown yet after its
  create is `pending`; two VMs under one id (a rename Nox has not caught up
  with) or a VM still being filled in are read again; a bound VM is gone only
  when two reads agree. `401` is `Nox credential refused` and `403`
  `Nox permission refused`, from every method; any other refusal is one fixed
  line, never an API body.
- **An unowned name is a collision.** A VM of the name that this provider did
  not make raises `VM name collision` from every method, before any write.
- **Start, stop and delete verify first.** They act only on a bound machine they
  just verified, send their write once (again only after Nox's 429 or 503, which
  start nothing), and are idempotent: a machine in the end state is returned as
  it is, a saved run is returned again, and after a lost reply the next call
  reads the VM before it sends anything. Delete sends `X-Nox-Confirm` with the
  VM's current name. A machine the provider never made is `machine not found`
  for start and stop and `absent` for delete. A machine whose create is
  unresolved is `machine not owned`.
- **A created VM is not a ready guest.** The `ensure` operation succeeds when
  the VM is bound. The SSH target comes later, once the VM runs and Nox has read
  the guest's host keys (below); until then the machine has no `ssh`.
- **One call per machine.** Each call holds the machine's lock, and a concurrent
  one raises `provider busy`. `policy.deadlineMs` covers the HTTP of one call.
- **A failed operation changes nothing but its own run.** A failed create stays
  saved and is reported again (Nox replays a failed create too). A failed start,
  stop or delete run is reported once and forgotten, so the next call sends a
  new one. A run that Nox cancelled or interrupted has failed.

A machine whose create is `failed` or unresolved cannot be deleted through the
provider in this phase: its directory, its library key and its vault key stay
for the operator.

## The machine's key

Each machine gets its own Ed25519 key, made in memory.

1. The private half is written to `keyVault` as `ssh-<behavior>-<machine>` and
   read back. Only then is the public half sent to the Nox key library, under
   the machine's name (Nox takes 32 characters: a longer name keeps its start
   and its 16-digit digest).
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

### The host key and the route

The SSH target pins the guest's own Ed25519 host key, as Nox read it from the
guest's `/etc/ssh/ssh_host_*_key.pub` through its agent (`Vm.sshHostKeys`, shown
once two reads 10 s apart agree). Nothing is trusted on first use and nothing is
injected. Until Nox has the keys the machine is handed over without `ssh`, and
the caller reads it again. A listed Ed25519 key whose fingerprint does not match
it is `invalid SSH host key`; a guest with none is `VM has no Ed25519 host key`.

With `jumpIdentityFile`, the target goes through Nox's edge jump host: its
`jump` is the host, port, user and host key of `GET /api/v1/ssh`, with that
file, and the target's address is `<name>.<network>` on port 22, which the jump
host relays to the VM's own sshd. The host record carries the matching
`jumpProxyCommand` as `proxyCommand` (see the contract README). Without it, the
target is the VM's overlay address on `sshPort` (22).

With `jump` set to `auto`, which connecting a provider in Aster does, nobody
supplies that file: the provider makes `jump-key` (0600) in `stateDir` and adds
its public half to the token user's Nox key library as `aster-jump-<digest>`,
before the first machine is made. The key only opens the relay: each machine
still checks its own. A Nox without a jump host gives targets at the overlay
address, which the runner must reach itself. Each machine keeps the way it was
made with. Deleting the provider leaves the key in the library: remove it there.

The target also has the login user (`keys.loginUser`), the vault reference, and
the fleet and host name. It never holds key material, and neither do the
records, the logs, the checkpoint or anything sent to Nox. The host record is
written once. A running VM that later reports another address, host key or user,
or a jump host with another address, port, user or key, raises
`SSH target changed`.

A vault that cannot be read is never taken for an empty one. A bound machine
whose private half is gone from the vault raises `SSH private key missing`
rather than being handed over without a target.

### A new key

`rotateKey` replaces a machine's key while it runs. `inspectOperation` takes the
steps, and each is saved in the checkpoint before the next:

1. A new key is made, stored beside the old one in `keyVault`, registered in the
   Nox library and put on the VM. The old one still works.
2. A login with the new key alone has to work. When it does not, the new key is
   taken off again and the operation has failed: the machine has the key it had.
3. The new private key replaces the old one under the host record's vault key.
   From here it only goes forward.
4. The old key is taken off the VM. A login with it has to be refused, and one
   with the new key still has to work.
5. The old library entry and the waiting vault copies are deleted.

A rotation cut off anywhere leaves at least one key that opens the machine, and
the vault key the target names is one of those. The same `rotation` id goes on
with it. Nothing else changes the machine meanwhile, but `deleteMachine` can
delete it. The logins use `ssh` itself, on the runner, with the key in an agent.

### What delete leaves in the vault

`deleteMachine` removes, in this order, the VM, the key in the Nox library, the
`ssh-<behavior>-<machine>` vault key if it is still there, the machine's
directory, the host record, and the vault key that record referred to. The
record goes first because the fleet is made of every machine's record: one whose
key is gone fails every use of the fleet, by any cluster. swamp's
`deleteResource` leaves a record's vault key, so the provider deletes it itself
through the vault service. A key the vault fails to delete is named as left,
like the ones below.

A method that runs on a worker cannot delete vault keys: a worker's vault
service has no `delete`. There the keys stay, the delete still ends, and it says
which keys are left: in its log line (`left in the vault: ...`) and in the
`diagnostic` of the succeeded `delete` operation. Remove them with
`swamp vault delete <vault> <key>`. Run the provider on the serve to leave
nothing.

## A cluster's network rules

A Nox network lets nothing through that no rule allows. `setNetworkPaths` keeps
the paths one cluster needs as a rule set of its own on the network, with the
owner `cluster-<environment>-<cluster>-<digest>` (63 characters at most):
`vm:<worker VM>` to `vm:<serve VM>`, `tcp <port>`.

- It reads the network first and writes only when the set differs. A write
  replaces that one owner's set, so a repeat after a lost reply adds nothing.
  Without paths the set is removed.
- It never changes the network's own list, which people edit, nor the set of the
  gateway, a load balancer or another cluster. Rules only allow, so a rule set
  by hand for the same path does no harm and can be removed afterwards.
- A rule may name a VM that is not made yet. A renamed VM is named as it is now.
- It returns once Nox shows the set, or fails with one line:
  `network rules
  refused`, `network rules failed` (its run failed three
  times).
- A set that Nox shows is stored. A host that is offline takes it up later, so
  the paths may open after the method has returned.
- It needs a Nox with `PUT /networks/<name>/rules/<owner>`, and a token whose
  user may manage networks. An older Nox answers
  `this Nox cannot set a cluster's
  network rules: update Nox`; clusters
  without workers need no rules and work.

## A public address

Nothing to set: the provider lists the `public-address` feature when Nox has a
managed domain that generates names (`GET /api/v1/domains`), and uses Nox's
default one, or else the first that does. Without one, or on a Nox too old to
say, it offers no public addresses and everything else works.

`ensurePublicAddress` makes one Nox load balancer per cluster,
`<environment>-<cluster>-<digest>` (30 characters at most), on the provider's
network and in its project. Nox generates its hostname, gets the certificate and
adds the rules the load balancer needs as a set of its own. It runs as a small
VM and forwards plain HTTP to one port of one VM of the cluster.

- Creating one takes one to three minutes. A call that runs out of time answers
  `pending`; the next one goes on. A create whose reply was lost is found again
  by the load balancer's name, so there is never a second one.
- Another port or machine changes the pool and keeps the hostname.
- A load balancer of that name on another network is refused, never changed.
- `deletePublicAddress` waits for a create under way before it deletes. It works
  without such a domain too, so taking it out of Nox strands nothing. The
  hostname is given up for good.
- The token's user must be a Nox admin.

## The cluster package

`@ehazlett/swamp/cluster` reaches this provider only through the contract
methods, by the name of its behavior. It imports nothing from this package.

## Fake endpoint contract

`nox_fixture.ts` is a working HTTP fake of the Nox `/api/v1` routes the provider
uses, with their shapes and rules (a Nox serves its own reference at
`/api/docs.md`):

- Every request needs `Authorization: Bearer <token>` (401 `bad_token`).
- `GET /vms?id=<uuid>` (a bare array) and `GET /vms/<name>` (404 `unknown_vm`
  when absent), `GET /hosts`, `GET /networks/<name>`, `GET /images`, `GET /ssh`.
- `GET /keys`, `POST /keys` with `{name, publicKey}` (a name of at most 32
  characters; 200 with the library, 409 `key_name_taken` or `key_exists`) and
  `DELETE /keys/<id>` (200 with the library, 404 `unknown_key`).
- `POST /vms` with `requestId` (202 with `{runId, id}`; the same key and body
  replay that answer, another body is 409 `idempotency_conflict`; 409
  `vm_exists` for a name it knows), `POST /vms/<name>/actions/start` and `/stop`
  (202 with `runId`), and `DELETE /vms/<name>` with the header
  `X-Nox-Confirm: <name>` (202 with `runId`).
- `PUT /networks/<name>/rules/<owner>` with `{rules: [{from, to, ports}]}` (200
  with `{runId, rules}`, the count; 400 `bad_owner` or `bad_rules`; 502
  `swamp_error`, also for a bad endpoint or port; 504 `still_running` with the
  `runId`). An owner is 1 to 63 lowercase letters, digits and dashes, not
  starting with a dash; `gateway` and `lb-*` are Nox's own. The sets are under
  `owned` in `GET /networks/<name>`.
- `GET /runs/<id>?wait=<seconds>` with `workflow` `create-vm`, `vm-action` or
  `delete-vm`, and `inputs.name`, `inputs.id` (create and delete) and
  `inputs.action`.
- A VM has `id`, `createRequestId`, `overlay.ip`, `keys.loginUser`, and
  `sshHostKeys` once the guest's keys were read (`hostKeysAfter` reads later).

Its knobs stand for what live Nox does: replies lost after the write took
effect, a `502 swamp_error` after a create took effect, 503 `fleet_unavailable`
and `owner_elsewhere`, a VM not shown for a few reads after its create, a
rename, a VM of the name made by someone else, and refused keys. The VM answers
SSH where a test says: the acceptance rig points its address, user and guest
host key at the sandbox's sshd and sets the provider's `sshPort`.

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
- A create whose replies are lost stops the apply with `create reply lost`. The
  next apply sends the same request, gets the create's own run and VM, and
  verifies it: one VM, ever.
- A VM of the machine's name that this provider did not make stops the apply
  with `VM name collision` before any write.
- The machine's private key and the API token are in the vault and nowhere else:
  not in swamp's data, the run history, the reports, the checkpoint, the CLI
  output or any request body the fake API received.

This package writes nothing to a live Nox in its tests.
