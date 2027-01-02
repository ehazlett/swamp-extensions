# @ehazlett/swamp/cluster

Plan and apply one swamp serve on a machine that a provider hands over as an SSH
target, and its worker pools, each replica a worker on a machine of its own (see
[Worker pools](#worker-pools)). The cluster knows no provider: it calls the
contract methods (`../../provider/contract`) of the provider behavior its
operator configuration names, through `context.runModel`. Serve is installed
over SSH by `@ehazlett/swamp/serve`.

It runs in one of two modes, chosen by the `live` setting (see
[Live mode](#live-mode)):

- **The simulation** (the default): a loopback Hub simulation, a synthetic pair
  of release pins, loopback providers only. Every result says `simulated` and
  `synthetic`.
- **Live mode**: the Hub is the swamp that runs `cluster-apply`, reached through
  its own `@ehazlett/swamp/federation` behavior; the release is the pinned
  build; the provider can be at any HTTPS origin. Results say `simulated: false`
  and `synthetic: false`.

**Offline tested only.** Live mode is tested in a sandbox against a real Hub
serve, a real member and the fake Nox API. No live run has been made yet.

## Selecting a provider

The cluster spec names a provider (`provider: lab`). The operator configuration
has one entry of that name under `providers`. The entry says which provider
behavior serves it: `behavior`, or the entry's own name when it has none.

```sh
swamp extension pull @ehazlett/swamp/cluster
# Any provider, pulled separately. The cluster does not depend on one.
swamp behavior create <provider type> lab ...
```

- Providers are not in this package's `dependencies`. Pull the one you use and
  create its behavior as its own README says. The cluster finds it by name.
- The cluster never reads a provider type. Every provider is called with the
  same four methods (`capabilities`, `ensureMachine`, `inspectMachine`,
  `inspectOperation`) and answers with the same records.
- A behavior that does not exist, whose type is not installed, or that does not
  answer `capabilities` stops the apply in `validate`, before the claim and
  before any other write. The reason is `provider: <one line>`.
- swamp lets an extension call a behavior type of another extension only when
  the two are in the same collective or the caller lists the other in its
  manifest `dependencies`. A provider outside `@ehazlett` therefore needs a
  build of this package that lists it.

An entry has one of two shapes, told apart by its fields:

| The provider            | Entry fields                                                           |
| ----------------------- | ---------------------------------------------------------------------- |
| makes machines          | `baseUrl`, `project`, `network`, `image`, `credentialRef`, `limits`    |
| hands over hosts it has | `hosts` (a host selector), `sizeClass`, `limits`. No image, no network |

```json
{
  "profiles": { "stable": "20261213.225510.0-sha.9320de7f" },
  "providers": {
    "lab": {
      "behavior": "lab-vms",
      "baseUrl": "http://127.0.0.1:18080",
      "project": "aster-test",
      "network": "demo-lab",
      "image": "debian-13",
      "credentialRef": "vault:aster-test/api",
      "limits": { "cpus": 4, "memoryMb": 8192, "diskGb": 64 }
    },
    "racks": {
      "hosts": "tag:small",
      "sizeClass": "small",
      "limits": { "cpus": 2, "memoryMb": 3800, "diskGb": 38 }
    }
  }
}
```

- The entry is the operator's statement of what the request may use. The
  provider's own settings (API address, credentials, fleet, size classes) are
  the global arguments of its behavior. Keep the two in step: the cluster checks
  the entry against what the provider's `capabilities` offers (image, network,
  limits, size class) on every apply, and refuses a request the provider does
  not offer.
- `hosts` is recorded in the plan digest, so a changed selector is a new plan.
  The provider's own size class holds the selector it acts on.
- A machine made from an image must have a catalog size (memory 512 to 16384 MB
  in powers of two, disk from the list in `validation.ts`) and the image's
  smallest disk. A host that exists is whatever size it is, up to `limits`. The
  cluster compares the resources the provider observed with the request and
  refuses a smaller machine.
- In the simulation an entry with a `baseUrl` must name an HTTP origin on
  `127.0.0.1` to be applied. In live mode any origin validation admits does:
  HTTPS, or plain HTTP on `127.0.0.1` for an offline fake.

## Standalone cluster validation

Use `planCluster(desired, operator)` to propose one serve and its worker pools.
Pass plain decoded data, rejecting duplicate keys during decoding and retaining
unknown fields for validation. Supply trusted operator configuration separately.
The request can select a configured provider by name and the stable profile.
Only the operator can pin the exact Swamp build or set a target.

The public plan includes `resolvedVersion`, the machine's name (the contract's
`machineName` of the serve's logical identity, the same for every provider) and
a digest covering the selected entry and limits. The digest detects drift. It
grants no permission to write. An unknown provider and an entry of neither shape
are refused here, before anything is called.

Inside **each** mutating method, including retries, hold the current exclusive
claim and invoke the guard before any infrastructure write.

```ts
await withValidatedCluster(
  desired,
  operator,
  suppliedPlan,
  async (plan, target) => {
    // Recheck claim ownership, authoritative revision, live authorization,
    // inventory and provider identity before writing. Keep target private.
    return await ensureUnderClaim(plan, target);
  },
);
```

Pass `undefined` for a fresh plan. A supplied plan must match the recomputed one
in full. Use only the arguments passed to the callback for dispatch. Never log
or return the private target. The guard does no I/O, credential resolution,
claim handling or live authorization.

## Offline checks

From the extension checkout, set `ASTER_ROOT` to the Aster checkout. Set
`OPERATOR_FILE` only if the operator fixture lives in another checkout.

```sh
export PATH="$HOME/.swamp/deno:$PATH"
pkg=extensions/models/swamp/cluster
deno fmt --check "$pkg"
deno lint "$pkg"
deno check "$pkg"
deno test "$pkg/validation_test.ts"
config=${OPERATOR_FILE:-"$ASTER_ROOT/config/operator.example.json"}
deno test --allow-read="$ASTER_ROOT/examples,$config" "$pkg/validation_test.ts" -- "$ASTER_ROOT" "$config"
```

The first suite uses in-memory data. The second adds three required Aster file
tests covering standalone, distributed and multi-cluster YAML with the operator
example. Missing files fail that run. Both use a counting callback and need no
infrastructure access.

## Live mode

Set `live: true` in the settings `initialize(root, settings, payloads)` writes
(setup.ts; `initializeSimulation` is the same function). The settings are bound
into the controller's scope, so a state directory is one mode or the other for
good.

| Setting      | Live mode                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------ |
| `live`       | `true`                                                                                                             |
| `hub`        | The Hub's HTTPS origin as members reach it (`https://<host>[:<port>]`, no path). Members join it                   |
| `hubName`    | The Hub's federation name. Checked against the Hub's own member list                                               |
| `member`     | The member's name at the Hub, where a `_` may be in it. Not the cluster's own name: the Hub keeps a behavior by it |
| `federation` | `{ behavior, vault }`: the Hub's `@ehazlett/swamp/federation` behavior, and the Hub vault join tokens go into      |
| `sources`    | The vault and key of each of the member's five secret files (`club`, `signin`, `key`, `cert`, `ca`), in the Hub    |
| `layout`     | Where the serve lives on the member (serve's default when absent)                                                  |

The simulation's settings have no `federation`, and their `hub` is a loopback
origin. A live `hub` must be HTTPS.

### Where it runs

The Hub runs `cluster-apply` itself, with no placement, so every step has
`runModel` and the Hub's vaults. Start it through the Hub's serve:

```sh
swamp workflow run @ehazlett/swamp/cluster-apply --input cluster=<name> \
  --server <the Hub serve> --json
```

A serve holds its repository's writer lease, so create the definitions (or
change them) while it is stopped, or through the serve.

### The join token

Nothing in the cluster or serve holds a join token:

1. The Hub's federation behavior (`mintToken`) mints a single-use token for the
   member, valid 10 minutes, straight into the Hub vault key
   `<federation.vault>/join-<member>`. Its record holds the vault reference and
   the token's SHA-256, never the token.
2. Serve's secret delivery (the code of `deliverSecret` with a `vault` source)
   reads that key inside the bootstrap method and streams it over SSH standard
   input into the member's 0600 join file.
3. The member joins with it (`swamp serve hub join`) and starts its serve.
4. Serve reads the first check-in with `getMember`, waiting for it (every 5 s,
   at most 8 times) within the bootstrap's deadline.
5. Once the Hub has confirmed the member, `forgetToken` deletes the vault key of
   the now used token, and the member's join file is removed.

Revoking:

- A delivery that certainly left nothing on the member (refused before a byte
  was sent, a refused directory or file, a wrong host key, a digest mismatch)
  revokes the token at once (`revokeToken`, which deletes its vault key too).
  The next apply mints a new one.
- A delivery whose end is unknown (a timeout, a lost connection after the bytes
  went) revokes nothing. The next apply finds the member without a join file and
  the Hub's one unused token still in the vault, and delivers that token again.
  A join file that did arrive is reconciled as before.
- A token is never revoked once the member could have used it. One that expired
  unused is left to expire.

The cluster reads the Hub only through serve (`readHub` with the live access):
the member record (`getMember`) and the token reservations (`listTokens`), never
a token.

### The release

The operator's `stable` profile names one exact build of the list in
`../serve/state.ts` (`builds`: version, both sizes and both SHA-256 digests);
any other is refused. The proposal records it as `release`. A new cluster is
made with that build. One that exists keeps the build it runs, which is no part
of its identity: when the profile names another, the plan says
`upgrade: { from, to }`, an apply still works at the build it runs, and
[an upgrade](#upgrade-to-another-build) moves it. In live mode bootstrap
installs exactly the pinned build. The archive is `<stateDir>/release.tar.gz`
(0600), checked by size and digest before each use. When there is none, the
first bootstrap downloads it once from swamp's artifact store
(`https://artifacts.swamp-club.com/swamp/<version>/…`) and keeps it. A different
file there stops the apply (`release archive changed`). That is the first
build's file; any other's is `release-<version>.tar.gz` beside it.

### Records

Every phase writes an `apply` record (and `finalize` the last), with no secret:

- `memberId`, `instanceId`, and the Hub name check;
- the provider reference: `providerId` (for Nox, the VM's immutable `id`),
  `providerBinding`, `machineId`, `operationId` (the provider's create run);
- `resolvedVersion`, and the plan's `release` digests;
- `smokeRunId`, `marker` and `digest` of the smoke run;
- the checks `guest`, `serve`, `enrollment`, `visibility`, `smoke`, `placement`;
- `simulated` and `synthetic`, both `false` in live mode, on every record of a
  live state directory, a refusal included (`controller busy`, `stale
  claim`).

The Hub's federation behavior records the token (`token-<member>`: state,
expiry, vault reference, SHA-256, whether its key was deleted) and the member
(`member-<member>`).

### The member's secret files

| File                | Comes from                                                                                                                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `club`, `signin`    | **One shared member token** (the person's decision, 2026-12-18): a collective token made once with `swamp auth token create`, whose `key` is `club` and whose `signinToken` is `signin`. Every member gets it                     |
| `key`, `cert`, `ca` | Per cluster, made with openssl as below. Local commands reach the member serve at `https://localhost:9443`; workers at `https://<listen>:9443`, which the cert names. `ca` is also the member serve's `--ca-cert` towards the Hub |
| `join`              | The Hub's federation behavior, per apply (above)                                                                                                                                                                                  |
| `access`            | Made on the member by its own swamp, never leaves it                                                                                                                                                                              |

The pinned swamp runs no command, serve included, without a Swamp Club
credential, so a member without `club` and `signin` stops at `repo` with
`not-signed-in`. Revoking the shared member token signs every member out at
once; a per-member token can replace it later without a change on the member.

A member that gets workers later needs a certificate that names its address:
make one as below with `IP:<address>` and put it in the vault keys before the
apply that sets `listen`: serve delivers `key`, `cert` and `ca` again with the
new unit, before the serve restarts.

A Hub with a certificate from a public CA (hub.example.com) needs nothing in
`ca` for the Hub: the member's system store has it. Put the member CA there
anyway, since the member serve's own certificate chains to it:

```sh
d=$(mktemp -d) && cd "$d"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -days 825 -subj /CN=<cluster>-member-ca -keyout ca.key -out ca.pem
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -subj /CN=localhost -keyout member.key -out member.csr
# <address>: the member's provider network address (serve's `listen`), where
# workers reach it. Leave `,IP:<address>` out for a member without workers.
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:<address>\n' > ext
openssl x509 -req -in member.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
  -days 825 -extfile ext -out member.pem
swamp vault put aster <cluster>-key  < member.key
swamp vault put aster <cluster>-cert < member.pem
swamp vault put aster <cluster>-ca   < ca.pem
shred -u ca.key member.key && cd / && rm -rf "$d"
```

### Hub-side setup for a live run

On the Hub (hub-01: `/var/lib/swamp-hub/repo`, as the `swamp-hub` account,
through its serve), before the first live apply:

1. **Packages**: `@ehazlett/swamp/cluster` (with serve and federation),
   `@ehazlett/aster/provider/nox` and `@swamp/ssh`, from a local source
   (`aster/stage_source.ts` and `serve-hub sources`), never the registry.
2. **Vaults** (names are the operator's; these are the ones used here):
   - `aster`: the Nox API token (`nox-token`), the shared member token
     (`member-club`, `member-signin`), and each cluster's `<cluster>-key`,
     `<cluster>-cert`, `<cluster>-ca`;
   - `joins`: empty; the federation behavior writes and deletes `join-<member>`;
   - the provider's `keyVault` (for example `aster`): each machine's key waits
     there until its host record holds it.
3. **The Nox token** (`aster/nox-token`): a token of a Nox user with the admin
   role (create and delete VMs) and console access (the jump host).
4. **The jump identity file**: a private key file on the Hub, readable by the
   serve's account only (for example `/var/lib/swamp-hub/secrets/nox-jump`,
   0600), whose public half is in that Nox user's key library. The provider's
   `jumpIdentityFile` names it. ssh reads it itself for the jump hop.
5. **The provider behavior and fleet**: `@ehazlett/aster/provider/nox` as its
   README shows (`stateDir` under the account's directory,
   `credentialRef:
   vault:aster/nox-token`, `keyVault`, `jumpIdentityFile`,
   `policy.worker`), and its `@swamp/ssh` fleet with
   `hosts: fleetHosts("<behavior>")`.
6. **The federation behavior**: `@ehazlett/swamp/federation`, named in
   `federation.behavior`, with `server` the Hub serve's own address. In the
   tests the serve runs token auth, and the behavior has `tokenFile` (an admin
   server token) and `caCert`. hub-01's serve runs OAuth: without `tokenFile`,
   the commands use the account's own sign-in to that serve (its loopback
   `swamp auth server-login` to `http://127.0.0.1:9091`). The live run confirms
   that one before its first apply.
7. **The shared member token**: an owner or admin of the collective runs
   `sh club-key.sh --server <the Hub> --collective <collective>` once
   (`@ehazlett/aster`), which makes it with the scopes `serve:*` and
   `oauth:manage` and puts it into `aster/member-club` and
   `aster/member-signin`, never in a file or a shell history.
8. **The cluster**: `initialize` with `live: true`,
   `hub:
   https://hub.example.com`, `hubName: aster`, the member name,
   `federation:
   {behavior, vault: joins}` and `sources` naming the vault keys
   above, then
   `swamp behavior create @ehazlett/swamp/cluster <name> --global-arg
   stateDir=<root>`.
9. **Members' outbound access**: HTTPS to the Hub's origin, and to
   `registry.npmjs.org` once (swamp bundles the smoke behavior).

## Desired specs from outside: `revise`

`swamp behavior run <cluster> revise --input 'desired:json={...}'` stages a new
desired spec on a cluster that exists, as `reconfigure` does, with the cluster's
own settings, operator configuration and payloads. Aster's `aster-cluster-plan`
and `aster-cluster-apply` call it with the authoritative revision before the
cluster's own steps.

- Every refusal of `reconfigure` holds: an apply in flight (`controller busy`),
  a changed serve identity (size, provider, environment or name), pools without
  the `workers` setting and the placed smoke, and every validation rule.
- `provider` may name the provider behavior instead of the operator's entry: the
  entry of that name, or else the one entry whose `behavior` it is.
- A pool may give its `sizeClass` and its sizes both. When the operator has that
  class with the same sizes the class is kept, so the pool record is what the
  operator's own spec made; otherwise the sizes are.
- `build` (empty by default) is the swamp build to upgrade to: it becomes the
  operator's `profiles.stable`, so the next `plan` has an `upgrade` for
  `cluster-upgrade` to take. Only a build this package can make is taken. It
  moves nothing by itself: an apply leaves the build alone.
- It writes one `revision` record: `status` (`staged` or `refused`), `reason`,
  `desiredDigest`, `digest` and `workersDigest` of what is staged, `simulated`,
  `revisedAt`. A refusal is a record, not a failed method, so a workflow can say
  why.

A `plan`, `scalePlan` or `rotatePlan` that fails writes a `failure` record
(`plan-failure`, `scalePlan-failure`, `rotatePlan-failure`) before it does:
`method`, `run`, `reason`, `failedAt`. `run` is the method's optional input: the
workflow run it is a step of. A later step reads the reason there, held to its
own run.

## Created from outside: `initialize`

`swamp behavior run <cluster> initialize --input 'settings:json={...}'
--input 'desired:json={...}' --input 'operator:json={...}'`
creates the cluster's state directory (the behavior's `stateDir`) from settings,
a desired spec and an operator configuration, as the setup script does, with the
smoke payloads this package carries (`payloads.ts`, generated from serve's files
by `gen_payloads.ts`). Aster's cluster template calls it through `runModel`, so
a Hub creates clusters without a broad behavior-create grant.

- `settings` are the setup settings without the payload hashes: `hub`,
  `hubName`, `member`, `sources`, and optionally `live`, `federation`, `layout`,
  `workers`, `listen`; `serviceRevision` defaults to a checksum of the Hub and
  sources.
- `desired` is spelled as `revise` spells it (the provider behavior's name, a
  pool's size class beside its sizes).
- A state directory that holds this cluster is `exists` and changes nothing,
  also when `desired` changed: `revise` stages the change, or says why it cannot
  be. The operator's `profiles.stable` may differ too: an upgrade moves the
  build.
- Anything else there is refused, with what to do:
  - `a different cluster (<environment>/<name> on <provider>) is at this state directory`:
    give the new one another name;
  - `this cluster was made with other settings (<which>)`, or
    `with another provider entry`: put them back, or plan the cluster as it is;
  - `no complete cluster is at this state directory`: a setup that stopped, or
    something else. Look at it, move it away and run `initialize` again.
- It records `initialization`: `status` (`created`, `exists`, `refused`),
  `reason`, `stateDir`, `simulated`, `initializedAt`. A refusal is a record, not
  a failed method.

## The narrow destroy

Five methods and one workflow, `@ehazlett/swamp/cluster-destroy`, remove a
cluster's own machines and its Hub membership, and nothing else.

```sh
swamp behavior run <cluster> destroyPlan          # writes destroy-plan
swamp workflow run @ehazlett/swamp/cluster-destroy \
  --input cluster=<cluster> --input fingerprint=<destroy-plan's fingerprint>
```

### What is kept

`destroyPlan` takes two choices (null is the default, for a caller that passes
them on). The fingerprint covers them, so the workflow needs only the
fingerprint: it does what was reviewed.

| Input         | Default | Says                                                                                                                   |
| ------------- | ------- | ---------------------------------------------------------------------------------------------------------------------- |
| `finalBackup` | `true`  | Back up the member before anything is removed. A simulated member has nothing to back up: `false` there                |
| `backups`     | `keep`  | `delete` deletes the backups there are, last of all. A final backup is always kept, and deletes no older one by itself |

- **A final backup that fails stops the destroy** before anything is removed:
  `blocked`, `final backup: ...`. Run it again, or plan with
  `finalBackup=false`: what is not in a backup is then lost.
- A destroy that stopped after its final backup takes a new one while the member
  still runs, as it may have written since. Once the member is removed or does
  not answer, the one that was taken counts (`taken`).
- Backups are what is left of the cluster's data. The key that opens them
  (`backup-<member>` in the Hub's vault) is kept with every other vault key.
  `cluster-restore` does not bring a destroyed cluster back: the Hub has removed
  the member, and its credential is void.
- The backups of a destroyed cluster can go later: plan with `backups=delete`
  and run the workflow with that fingerprint.

### The plan

- `machines`: every machine the journal knows, the serve and each worker, those
  that left the plan too (`inPlan` false). `delete` when the provider's machine
  is the one the journal binds, or is being made by a create the journal holds;
  `gone` when the provider has none; `left` when it is not this cluster's to
  delete. One destroy takes 11 workers: more are in `waiting`, for the next.
- `member` (`remove` when the Hub lists it), its unused join tokens, the
  `networkPaths` the provider set, the `backups` by file, the `finalBackup`.
- `notRevoked`: what stays valid because the member's serve does not answer. A
  cluster whose serve is unreachable can be destroyed; this says at what cost.
  The member's own access and admin tokens end with its serve, so they stay
  valid on a lent host that still runs it.
- `kept`: what is kept, and why.
- `refusals`: why a destroy of this plan would be refused. Empty in most plans.

`status` is `nothing` when nothing is left and the journal says `destroyed`.

### The Hub's own infrastructure is refused

Whatever the journal and the provider say, a destroy never deletes the machine
the workflow runs on, and never removes the Hub's own member record. One such
machine refuses the whole plan. It is checked in the plan and again right before
each delete:

- A machine that answers over SSH says which it is: its machine id and boot id
  are held to this machine's.
- One that does not is held to its addresses and host key, as the provider and
  the journal have them, against this machine's addresses, the address in the
  Hub's origin and the host keys in `/etc/ssh`.
- When this machine's own id cannot be read, nothing is planned or deleted.

A scale deletes machines through the same check.

### The run

1. `destroyStart` refuses a fingerprint that is no plan of now
   (`stale destroy plan`) and a claim held by an apply (`controller busy`).
2. `destroyBackup` takes the final backup. In a workflow without this step the
   next one takes it.
3. One `destroyWorker` step per worker: the worker package's `remove`, which
   drains it and revokes its tokens on the member (`revoke` alone when its
   machine is out of reach), then the provider's `deleteMachine`.
4. `destroyFinish` revokes the member's join tokens and removes the member
   through serve's `writeHub`, takes the network paths away, deletes the serve's
   machine, then the backups that are to go. It removes nothing while a worker
   is still to be removed.

**What stopped goes on** from a new plan and its fingerprint, whatever stopped
it: a failure (`blocked`), a killed or cancelled run, or `pending`. A new run
takes the place of one that was killed, and the old one's steps are refused from
then on.

**`pending`** is something that is not over: a deletion the provider took and
has not ended, or did not answer about in time, or a worker that still drains.
The workflow succeeds; the record says `pending`. Plan and run it again.

When nothing is left the journal says `destroyed`: the binding, provider id and
operation are cleared, and apply, plan and revise refuse with
`cluster destroyed`. A repeat plans `nothing` and its destroy changes nothing.

The name can be used again: `initialize` with another `member` name (the Hub
removed the old one for good) starts a fresh cluster at the same state
directory, on any environment or provider. The old directory stays beside it as
`<stateDir>.destroyed-<n>`, with the backups that were kept. From then on they
are no longer this cluster's: its methods neither list nor delete them, so
delete them before (`backups=delete`) or remove what is in that directory by
hand (Aster's `aster-cluster-purge` does). `forget` deletes every record of a
destroyed cluster, and nothing else. The method is not named `destroy`: swamp
reads a method of that name as a delete and would mark every record of the
cluster deleted.

| Record        | Name            | Holds                                                                                                                                                                                                             |
| ------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `destroyPlan` | `destroy-plan`  | `simulated, environment, cluster, destroyed, status, refusals, retention, machines, waiting, member, finalBackup, backups, networkPaths, notRevoked, kept, fingerprint, plannedAt`                                |
| `destroy`     | `destroy-<run>` | `status (refused, progress, pending, blocked, destroyed, nothing), phase, reason, machines (each with result and tokens), member, finalBackup, backups, networkPaths, waiting, notRevoked, startedAt, finishedAt` |

## Backup and restore

```sh
swamp workflow run @ehazlett/swamp/cluster-backup --input cluster=<cluster>
swamp behavior run <cluster> listBackups          # writes backups
swamp workflow run @ehazlett/swamp/cluster-restore \
  --input cluster=<cluster> --input backup=<id> [--input newMachine=true]
```

A backup is the member serve's whole state (repo, datastore, vaults, config,
tokens, TLS key) as one consistent copy. The serve is down while its own machine
writes the copy, and is started again whatever happens. What it holds and how it
travels is serve's: see
[Backup and restore](../serve/README.md#backup-and-restore) there.

- **Where**: `<stateDir>/backups/<id>.backup` on the Hub's disk, 0600, encrypted
  with the key `backup-<member>` in the Hub's vault (the federation vault, or in
  the simulation the one of the member's TLS key). The first backup makes the
  key. **Without that key no backup opens**: a backup of the Hub has to hold its
  vault. A cluster that has backups and no key refuses, and makes no new one.
- **How many**: the newest three. A fourth deletes the oldest, after it is
  itself written, read back and proved.
- **When not**: while an apply, a destroy or a restore has the cluster
  (`controller busy`, `restore in progress`). An apply that meets a running
  backup is refused the same way; run it again.

### What a restore does

`restoreStart` proves the backup (whole, this member's, of the pinned swamp
build) and that the Hub still has the member, then claims the cluster as an
apply does. After `propose` and `ensure`, `restoreState` puts the state in
place. The apply's own steps then verify it: `bootstrap` (readiness and the
check-in at the Hub), every worker, every pool's placed smoke, `smoke`.
`restoreFinish` ends it:

| `status`             | The member                                                                          | Next                                                                    |
| -------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `restored`           | Runs the backup's state, verified. What it replaced is deleted                      |                                                                         |
| `reverted`           | The restored serve fell short (`reason`). The state it replaced is back and started | With worker pools, `cluster-apply`: it gives workers their tokens again |
| `unchanged`          | It stopped before the state was replaced                                            | Read `reason`                                                           |
| `refused`            | Nothing was touched                                                                 | Read `reason`                                                           |
| `blocked`, `pending` | The restore is open: applies are refused (`restore in progress`)                    | Run `cluster-restore` again                                             |

A restore whose Hub died with it holds its claim, as an apply's does: see
[Recovery](#recovery), then run `cluster-restore` again. It first puts back what
the last one replaced.

- **Everything after the backup is gone** on the member: runs, data,
  definitions, vault values, users and grants. The Hub's own records stay.
- **Federation membership.** The member's credential at the Hub is in the
  backup, and the Hub issues it once, at the join. So the restored serve is the
  same member, with the same member ID, and checks in without a join token, on
  the same machine or on a new one. Its start is a new instance to the Hub. If
  the member was removed at the Hub since, that credential is void: the restore
  is refused before anything is touched. Two serves of one member must never run
  at once, which is why `newMachine` wants the old machine gone.
- **Workers.** Enrollments and tokens are in the member's datastore, so they are
  as they were at the backup. A worker whose tokens have not changed since
  reconnects by itself. For any other, the restore's worker steps give it the
  tokens the restored member knows, or new ones, and start it again. A cluster's
  replicas are the plan's of today, not the backup's. A worker whose size or
  labels have changed needs a scale first: the restore stops as an apply does,
  and with `newMachine` it is `refused` before the cluster is claimed (put the
  spec back with `revise`, restore, then scale). A scale is refused while a
  restore is open.
- **Revoked tokens come back.** An access or worker token that was revoked or
  rotated after the backup is valid again on the restored member until it
  expires, and the ones made since are not known there. After a restore of a
  backup from before a rotation the reason says so: run `cluster-rotate` again.
  If one was revoked because it leaked, revoke it again
  (`swamp access token revoke`, `swamp worker token revoke`), and check for
  workers that are no longer in the plan.
- **The secret files** (Swamp Club key and sign-in, TLS key, certificate and CA)
  are the Hub's vaults' of today, not the backup's.

### Onto a new machine

With `newMachine` the serve's machine has to be gone, as its provider sees it:
the cluster deletes no machine for a restore. If the provider still reports it,
delete it there first (one call; the restore waits a little for a deletion that
is still running). For `@ehazlett/aster/provider/nox`, do that also when the VM
was deleted behind the provider's back:

```sh
swamp behavior run <provider behavior> deleteMachine --input \
  'machine:json={"environment":"<environment>","cluster":"<cluster>","role":"serve","pool":"serve","ordinal":0}'
```

`ensure` then makes the machine again, and the member is installed and restored
there. Workers are pointed at its address. The TLS certificate in the vault has
to name that address (see
[The member's secret files](#the-members-secret-files)); replace it first when
the address changes. There is no older state to go back to on a new machine, so
a restore that falls short stays open, and running it again goes on from there.

| Record    | Name            | Holds                                                                                                                  |
| --------- | --------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `backup`  | `backup-<run>`  | `status (stored, refused, failed), reason, backup, serve (running, stopped, down, unknown), downSeconds, kept, pruned` |
| `backups` | `backups`       | Each backup: `id, createdAt, version, memberId, machineId, size, sha256, keyId, workers`                               |
| `restore` | `restore-<run>` | `status, phase, reason, newMachine, backup, memberId`. The apply's steps in it write `apply` records of the same run   |

For another operation that holds the cluster's lock and claim (an upgrade, a
destroy), `takeClusterBackup` in `backup.ts` is the backup alone, and a method
of `cluster.ts` for each phase of the restore can be a step of its workflow.

## Upgrade to another build

```sh
# The operator's profile names the new build (`reconfigure`), then:
swamp behavior run <cluster> plan --json       # upgrade: { from, to }, fingerprint
swamp workflow run @ehazlett/swamp/cluster-upgrade \
  --input cluster=<cluster> --input fingerprint=<fingerprint> [--input back=true]
```

It takes the fingerprint of the plan that was read. After any change of the
profile, the spec or the machines that plan is `stale` and is refused. The
cluster has to be whole first (`cluster-apply`), and only a newer build is an
upgrade.

1. The new binary is copied beside the old one and checked by size and digest,
   with the serve running.
2. A [backup](#backup-and-restore), then the binaries change places. `bootstrap`
   starts the serve and holds it to readiness and to its check-in at the Hub,
   both with the new version. Then the smoke run; with pools, on a worker that
   still has the old build.
3. **If any of that fails**, the old binary comes back, and the backup's state
   with it once the new build was started: a build changes swamp's own databases
   at its first start. The serve is verified again.
4. The workers, one at a time: drained, installed, connected. The serve is
   always first, on the way back too. One that does not come up is put back on
   the old build and the upgrade stops there, open.
5. Every pool's placed smoke, then `smoke`.

| `status`             | The cluster                                                                        | Next                                                   |
| -------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `upgraded`           | All of it runs the new build, verified                                             |                                                        |
| `rolled-back`        | On the old build again (`reason`). A worker named there as not back needs a repair | `cluster-inspect`, `cluster-repair` for that worker    |
| `unchanged`          | It stopped before the binaries changed places                                      | Read `reason`                                          |
| `refused`            | Nothing was touched                                                                | Read `reason`                                          |
| `blocked`, `pending` | The upgrade is open. `serve` and `workers` say which build each has                | The same command: on, or back with `--input back=true` |

- **While one is open**, applies, backups, restores, scales and repairs are
  refused (`upgrade in progress`), and so is a change of the profile.
- **A destroy** is refused too, unless it is planned without a final backup
  (`finalBackup` false): that is the way out of an upgrade that can neither go
  on nor back.
- **Interrupted.** An upgrade whose Hub died with it holds its claim, as an
  apply's does: see [Recovery](#recovery), then run the same command.
- **Going back loses what came after the backup** on the member: runs, data and
  definitions made on the new build. The Hub's own records stay.
- **Backups of another build are not restored** (`another swamp build`). Take a
  new one after an upgrade.
- **The Hub is not upgraded here.** A member newer than its Hub works with the
  two builds in the list.

The record is `upgrade-<run>`:
`status, phase, reason, from, to, direction,
resumed, serve, workers, backup`.
The apply's steps in it write `apply` records of the same run.

## A public address

`cluster-public` puts an applied cluster on the internet, and `cluster-private`
takes it off again. People open the address the provider gave it and sign in
with Swamp Club to the dashboard of the cluster's serve.

```sh
swamp workflow run @ehazlett/swamp/cluster-public \
  --input cluster=demo --input 'admins=["alice"]'
swamp workflow run @ehazlett/swamp/cluster-private --input cluster=demo
```

It needs a provider with the feature `public-address` (see its README for what
that takes), and a shared Swamp Club key with the scopes `serve:*` and
`oauth:manage`: the serve registers its sign-in with it. Aster's `club-key.sh`
makes one and puts it into the Hub's vault. A key that lacks one of them is
refused before anything is touched, and a new key reaches the cluster with the
next `cluster-public`. Every cluster's serve has this key, so whoever is root on
one can register sign-in clients for the collective.

1. `publicOpen` asks the provider for the address. The serve is not touched.
2. `publicServe` restarts the serve behind it. When the serve asks for a
   person's approval, the record `public` says `waiting`, with the link and the
   code in `signIn`.
3. `publicApprove` waits until the serve is ready, about ten minutes at most.
4. `publicFinish` asks the address itself: `/ready` has to answer, and the API
   has to refuse a request without a sign-in. A new load balancer may take a
   while: it is given 15 minutes.

When any of it does not work out, `publicFinish` puts back what there was: no
address (`closed`, with the reason), or the address with the people it had
before (`kept`). The serve answers nobody while it waits, so its workers and its
Hub are without it for that time.

`admins` (1 to 16 Swamp Club usernames) have every right on the serve.
`collectives` (up to 16) may sign in and read workflows, behaviors and data. Run
the workflow again with other people to change who gets in; the address stays.

The address is in the cluster's journal, not in its desired spec: the plan and
the member's identity stay as they are, and every other operation keeps the
serve behind it. While a change of it is half done those are refused, until one
of the two workflows ran to its end. A destroy names the address in its plan and
removes it. After a repair or a restore onto a new machine, run `cluster-public`
again.

A backup taken before the cluster was public knows nothing of its sign-in: run
`cluster-private` before you restore one.

## Rotate the credentials

```sh
# For a new certificate or Swamp Club key: put it in the Hub's vault first.
swamp behavior run <cluster> rotatePlan --json      # parts, restarts, notes, fingerprint
swamp workflow run @ehazlett/swamp/cluster-rotate \
  --input cluster=<cluster> --input fingerprint=<fingerprint> \
  [--input 'kinds:json=["ssh-keys","worker-tokens"]']
```

**Rotate right after a new CA is in the vault.** An apply, a scale or a repair
gives the workers it sets up the vault's CA, and the serve has the old
certificate until the rotation: such a worker does not connect
(`not-connected`). If that happened, put the old CA back in the vault (it is the
`ca` file on the serve's machine), repair, and then store the new one again.

A person starts it: no workflow of this package has a schedule. The
[drift report](#drift-and-repair) says what ends soon (`rotate`). The plan reads
only. With `kinds`, give the plan and the workflow the same ones; none is all.

| Kind            | New one                                                                                | Old one                                                    |
| --------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `ssh-keys`      | The provider's `rotateKey`, one machine at a time. Skipped when it has no such feature | Refused by the machine, shown with a login                 |
| `swamp-club`    | The key and sign-in token in the Hub's vault. Skipped when the member has them         | Works until a person revokes it at Swamp Club              |
| `certificate`   | The TLS key, certificate and CA in the vault. Skipped when the member has them         | Cannot be revoked: valid until its end. Its key is deleted |
| `member-tokens` | The serve's own probe and admin tokens, made on the member                             | Revoked, and refused by the serve                          |
| `worker-tokens` | Each worker's enrollment and server token, one worker at a time, drained               | Revoked. The server token is shown to be refused           |

1. The SSH keys, the serve's machine first.
2. **With another CA**, each worker is restarted once to trust both, so that it
   finds the serve before and after. That is left out when the certificate in
   use has already ended.
3. The serve's files and tokens are delivered beside the old ones, with the
   serve running, and exchanged in one restart. `bootstrap` verifies it, then
   the smoke run. A certificate that does not fit its key, its CA, its names or
   the clock is refused before that.
4. **If any of that fails**, the old files come back and the serve is verified
   again. New probe and admin tokens stay: the old ones are revoked by then.
5. The workers, then every pool's placed smoke, then `smoke`.

| `status`             | The cluster                                                                       | Next                            |
| -------------------- | --------------------------------------------------------------------------------- | ------------------------------- |
| `rotated`            | Everything the plan said, verified                                                |                                 |
| `partly`             | Verified, and `parts` says what was `rolled-back` or `left`, each with its reason | Put that right, then a new plan |
| `unchanged`          | It stopped before anything was changed                                            | Read `reason`                   |
| `refused`            | Nothing was touched                                                               | Read `reason`                   |
| `blocked`, `pending` | The rotation is open                                                              | The same command                |

- **The `ca` file is also what the member trusts the Hub with.** For a Hub with
  a certificate from a private CA, a new `ca` holds the member's new CA and the
  Hub's. Without the Hub's the member cannot check in, and the rotation puts the
  old files back. The plan's notes say when a CA of the old file is not in the
  new one.
- **A worker that is offline** keeps what it has and is named (`left`). The
  others go on. After a new CA it does not find the serve until it is rotated or
  repaired.
- **While one is open**, applies, backups, restores, scales, upgrades and
  repairs are refused (`rotation in progress`), and so is a destroy, unless it
  is planned without a final backup.
- **Interrupted.** As an upgrade: see [Recovery](#recovery), then run the same
  command.
- **Backups from before a rotation hold the old tokens.** Restoring one brings
  them back: rotate again after it. The notes say how many there are.
- **No value is recorded.** The plan, the record and the journal have names,
  dates and results. While the workers trust the old and the new CA, the two are
  in the Hub's vault, as `trust-<member>`: next to the backups' key.

The record is `rotation-<run>`:
`status, phase, reason, parts, resumed, workers, downSeconds, notes`. The
apply's steps in it write `apply` records of the same run. It needs `diff` and
`cmp` (diffutils) and `curl` on the member, and `curl` on each worker's machine.

## Worker pools

A cluster may have up to 8 pools and 8 replicas in all. Its serve's `execution`
is `local` (steps run on the member, and on workers when placed) or
`remote-only` (steps run only on workers; a step with no placement is refused).
Remote-only needs a pool. `examples/distributed.yaml` is the distributed
example: a remote-only serve with general x1, build x2 and deploy x1, sized by
the operator's `small` class (`examples/operator.example.json`).

`serve.schedules: true` lets the serve run the schedules of its workflows, and
`serve.activity: true` has it keep an audit log of 30 days. Either is off when
left out. They are not part of the serve's identity: an apply of a spec that
changes them restarts the serve in place.

```yaml
workerPools:
  - name: build # 1 to 30 characters, unique in the cluster
    replicas: 2
    sizeClass: small # an operator `sizeClasses` entry, or cpus/memoryMb/diskGb
    labels: { role: build } # at most 15; `pool` is the cluster's own
```

Each replica is a stable logical machine,
`{environment, cluster, role: worker,
pool, ordinal}`, made through the
provider's `ensureMachine` as the serve's is, and named `<pool>-<ordinal>` as a
worker (its principal and token on the member). Every worker carries its pool's
labels and `pool=<name>`. The worker package (`@ehazlett/swamp/worker`) is
installed on it through `runModel`, in its order: `install`, `deliverToken` (an
enrollment token and a server token, both minted on the member and delivered
straight to the worker's 0600 files), `connect`, `health`. The worker connects
to `wss://<listen>:9443`.

Pools need three settings, given to `initializeSimulation` or `initializeLive`,
or changed on an existing cluster with `reconfigure`:

| Setting              | Holds                                                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `workers`            | `{behavior, layout?, tokenDuration?}`: the worker package's behavior (a definition holding no settings) and its layout |
| `placedWorkflowHash` | The SHA-256 of serve's `workflows/serve-smoke-placed.yaml`, given as the `placedWorkflow` payload                      |
| `listen`             | The member's address for its workers. Without it, the first non-loopback IPv4 the provider reports for the member      |

`reconfigure(root, settings, payloads)` changes only these settings (and needs
the same serve identity): the serve's plan digest covers what a cluster without
pools has always covered, so an existing member gains pools, and switches to
remote-only, in place. Serve then reconfigures it: its listener, its admin
token, the placed smoke, the remote-only unit.

Changing the number, size or labels of a cluster's workers takes a scale: see
[Scaling workers](#scaling-workers).

### Network paths

Every worker's machine has to reach the serve's machine on TCP port 9443. Before
the first worker's machine is made, `ensure` gives the provider the whole list
of those paths (`setNetworkPaths`): one per replica of the plan, and one per
worker that left the plan and is still there.

### Machines made side by side

An apply asks for the machines of its new workers in `ensure`, right after the
serve's, and waits only for the serve's: they boot while the serve is installed.
Each worker's own step then finds its machine and goes on. So an apply that
stops at the serve may leave workers' machines too: the next apply goes on with
them, and a destroy deletes them.

- A provider that manages the network sets exactly these, as the cluster's own
  set, and touches no other rule. A worker that left the plan keeps its path
  until a scale has drained it and deleted its machine. A repeat apply changes
  nothing.
- A provider that does not manage it only records them: the operator lets them
  through.
- A worker that does not connect is checked from its own machine. When that
  cannot open a TCP connection to the serve, the apply blocks with `worker
  <name> connect: worker machine cannot reach the serve at
  <address>:9443 (timeout)`, or `(refused)`.
- `destroyFinish` takes the paths away before it deletes the serve's machine. A
  cluster that never had workers never asks for any.

### What a step says while it runs

The phases of an apply, a public address and a destroy log one line before each
part that takes a while, such as `Installing swamp on the serve's machine` or
`Taking the serve out of the Hub`. swamp streams them to whoever follows the
run. They name machines, workers, pools and the public hostname, and never a
secret. Nothing reads them back: the records alone say how a phase went.

### Phases with pools

`cluster-apply` runs, after `bootstrap`, one `worker-<slot>` step per replica
(slots 0 to 7; a slot past the last replica does nothing), `workers` (every
replica healthy, none left over), one `place-<slot>` step per pool, then
`smoke`. Each is one method execution, so every replica and every pool has the
full call budget of its own.

- **Placement proof.** `place` runs serve's placed smoke on the member with
  `--input pool=<name>`: its one step is placed by `pool=<name>`. The run is
  read back by its run ID, and the digest its step measured (SHA-256 of the
  machine id and boot id where it ran) has to be the digest the cluster measures
  over SSH, on its own, on one worker of that pool. A step that ran on a worker
  of another pool fails with
  `placement mismatch: the step ran on a worker of
  another pool`, one on no
  worker of the cluster with `... on no worker of its
  pool`, and two workers
  that measure the same with `placement ambiguous`.
- **Repeat apply.** A worker whose machine, binding, binary, unit and tokens are
  in place is reused: no create, no install, no token mint and no restart. Its
  check says `reuse`, `kept` and `unchanged`.
- **Unplaced steps.** On a remote-only member, a step with no placement is
  refused by swamp itself. The live rows check it with the member's own CLI.

`swamp behavior run <cluster> inspect` reads, with no write, the serve and every
replica's machine at the provider, their bindings, each worker's health, and the
workers the plan no longer has (`extra`).

### Scaling workers

`reconfigure` and `revise` stage another number, size or labels of workers. The
workflow `@ehazlett/swamp/cluster-scale` changes the cluster to it, in place:

```sh
swamp behavior run <cluster> scalePlan            # writes scale-plan
swamp workflow run @ehazlett/swamp/cluster-scale \
  --input cluster=<cluster> --input fingerprint=<scale-plan's fingerprint>
```

**Only a scale takes a worker away.** A plain `cluster-apply` makes the workers
the plan has more of, and leaves the ones it no longer has alone: their
machines, tokens and network paths stay, they go on taking steps of their pool,
and `inspect` lists them as `extra`. It refuses a worker whose size or labels
changed (`worker <name>: its labels changed, run cluster-scale`; a size its
machine does not have is `machine below the requested size: <name>`).

`scalePlan` reads only. It lists every worker, what it was made with (`from`)
and what the plan wants (`to`), its machine now, and an `action`:

| Action    | When                                                                                                                            | What the scale does                                      |
| --------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `keep`    | Nothing changed                                                                                                                 | Verifies it, as an apply does                            |
| `add`     | The plan has one more                                                                                                           | Makes it, as an apply does                               |
| `replace` | Its size or labels changed (its token is bound to its labels), its machine is gone, or a scale began to take it out and stopped | Takes it out, then makes it again under the same name    |
| `remove`  | The plan no longer has it                                                                                                       | Takes it out, and its network path and journal entry too |

`pools` says for each pool whether it has no worker for a while (`gap`): a pool
of one whose worker is replaced, or a pool that goes. The `fingerprint` covers
the staged configuration, the serve, every change and the machine each one is
about. A scale whose plan would say something else now is refused (`stale plan`)
before it changes anything.

The scale runs under the cluster's claim, so no apply or destroy runs beside it:
`validate`, `claim`, `scale` (the plan again, held to the fingerprint),
`ensure`, `bootstrap`, `change-<slot>`, `workers`, `place-<slot>`, `smoke`,
`finalize`. Each `change` step does the next change that is not done, one at a
time: first the kept workers, then the new ones, then the replaced ones, then
the ones that leave. Placement is tested again on every pool after that.

- **Taking a worker out**: it is drained (the worker package's `remove`: one
  SIGTERM, on which its running steps finish) and its tokens are revoked on the
  member, then its machine is deleted, then its network path goes. The journal
  has each part before the next begins.
- **A pool of more than one worker keeps one serving.** A worker is replaced
  only while another of its pool is verified or healthy. When all of a pool are
  to be replaced, one that does not serve goes first.
- **The drain limit** is the worker package's `drainTimeoutSec` (15 minutes).
  Steps that have not ended by then leave the scale `pending` with
  `still draining: its steps did not end in time`, and the worker keeps its
  machine. It takes no new steps, and systemd ends it at the limit. Run the same
  command again.
- **A machine that is not there any more** has nothing to drain: its worker's
  tokens are revoked on the member (the worker package's `revoke`). So are those
  of one that does not run, or that the provider cannot reach. One that ran when
  the plan was made and does not when its turn comes stops the scale: plan
  again. A provider that cannot tell a machine that is gone from one that does
  not answer reports it as failed, and then a worker the plan keeps is refused
  (`machine failed`).
- **Only machines the journal binds are deleted.** A machine whose create the
  journal holds is bound first. Any other is `left`, and the record says so.
- **A run that stopped goes on with the same command**, the same fingerprint
  included, whether it failed, was cancelled or left something pending. The
  journal keeps the accepted plan, and what is there has to be that plan, half
  done: nothing is made, drained or deleted twice. After a run that was killed
  the claim is released first (see [Recovery](#recovery)). Another change staged
  in between needs a new plan.
- **To no workers** needs `execution: local`: a remote-only serve runs no step
  itself, so the spec is refused with
  `serve.execution remote-only needs a worker pool`. From a remote-only serve,
  apply `local` first. The serve keeps its listener until the last worker is
  drained.
- **Limits.** One scale takes out at most 8 workers that leave. More are listed
  as `waiting`: plan and scale again. Changing `execution` restarts the serve in
  `bootstrap`, as in an apply, before any worker is drained.

| Record      | Name            | Holds                                                                                                                                                                          |
| ----------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `scalePlan` | `scale-plan`    | `simulated, environment, cluster, status (planned, nothing), changes, pools, waiting, fingerprint, plannedAt`                                                                  |
| `apply`     | `<phase>-<run>` | What an apply's phases write, with `scale`: `fingerprint, resumed, steps, pools, waiting, changes` (each with `out`, `tokens`, `drained` and `reason`). It is null in an apply |

### Drift and repair

The workflow `@ehazlett/swamp/cluster-inspect` says what differs between a
cluster and its plan, and `@ehazlett/swamp/cluster-repair` puts it right when a
person asks:

```sh
swamp workflow run @ehazlett/swamp/cluster-inspect --input cluster=<cluster>
swamp workflow run @ehazlett/swamp/cluster-repair \
  --input cluster=<cluster> --input fingerprint=<the drift record's fingerprint>
```

**The report** is the `drift` record. It reads only, and is refused
(`controller busy`) while an apply, a scale or a repair has the claim. `status`
is `clean`, `drift` or `refused`. An open restore is one reason to refuse
(`restore in progress`). Each of its `findings` has a subject, a `cause`, a
`reason`, whether it may pass by itself (`lasting`: `transient` or `permanent`)
and an `action`:

| Action           | When                                                                                                                                                                                                                                                 | What is done                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `restart`        | The serve or a worker does not run, or a worker runs and is not connected                                                                                                                                                                            | A repair starts it, a worker after a stop                                            |
| `reinstall`      | Its binary, unit or other files are missing or changed, or the serve runs and does not answer                                                                                                                                                        | A repair puts them back, the secret files from the vault as it is now, and starts it |
| `enroll`         | A worker's token expired, was revoked or is bound to another machine                                                                                                                                                                                 | A repair revokes what is left, makes new tokens and starts it                        |
| `replace`        | A worker's machine is gone at its provider, or was taken out and not made again                                                                                                                                                                      | A repair makes it again, as a scale does                                             |
| `paths`          | The network does not have exactly the cluster's paths                                                                                                                                                                                                | A repair sets them                                                                   |
| `wait`           | The provider, the Hub or a machine does not answer, a machine is still being made, or the Hub has not seen the serve lately                                                                                                                          | Nothing. Look again later                                                            |
| `apply`, `scale` | The staged plan is another one, or a worker is not in it any more                                                                                                                                                                                    | Nothing: `cluster-apply` or `cluster-scale` does that                                |
| `restore`        | The serve's machine is gone, or it lost its repo, its Hub link or its unit file                                                                                                                                                                      | Nothing: `cluster-restore` does that, with `newMachine` when the machine is gone     |
| `rotate`         | A credential ends soon, or has ended                                                                                                                                                                                                                 | Nothing: `cluster-rotate` does that                                                  |
| `person`         | An unknown machine is in the place of one of the cluster's, a machine is stopped, its address or host key changed, a secret file is not private any more, a file of a user's takes the place of the serve's own smoke, or the Hub removed the member | Nothing. The reason says what to look at                                             |

- **Your own workflows on the member are no drift.** The serve's row in
  `machines` counts them (`userContent`), and they are not in the fingerprint.
  Only the serve's own files in its repo are held to anything (see
  `@ehazlett/swamp/serve`).
- **A stale check-in replaces nothing.** It is a finding of its own, always
  `wait`, and a repair never touches the serve's machine for any reason.
- **A provider that cannot tell a machine that is gone** from one that does not
  answer (existing hosts) never leads to `replace`: the worker is left, and the
  report says that its machine cannot be reached.
- **While the serve is down** its workers cannot be asked for. Their machines
  are looked at, and a repair of the serve verifies every worker after it.
- `credentials` lists what has an end: each worker's enrollment and server
  token, the serve's TLS certificate and CA (the vault's copies), its own probe
  and admin tokens and an unused join token, with their dates and never a value.
  `expiresWithinDays` (default 14) says how soon is `soon`. The certificate of
  an unreadable value is `unknown`.
- `repair` says what a repair would do with the report: `available`, `nothing`,
  `wait` or `blocked`, with `repairReason`.

**The repair** takes the claim, looks at everything again and refuses a report
that is not what it finds (`stale report`). What may pass by itself and
credentials that end soon are not part of the fingerprint. Then it goes serve
first (`mend`, `bootstrap`), then one worker at a time (`change`), and ends as
an apply does, with one placed smoke per pool.

- **Tries.** What may pass is tried three times at most, 5 and 20 seconds apart,
  and then leaves the repair `pending`. A refusal stops it at once (`blocked`),
  with the reason.
- **The same command goes on** with a repair that stopped, was cancelled or is
  pending: the journal keeps the findings it accepted, and what is found then
  has to be what is left of them.
- **Until it has ended verified** no rotation is planned or started
  (`a repair is not finished`). A verified apply ends it too.
- **A worker it can do nothing for** is left as it is. The others are repaired,
  and the repair ends not verified: `left as it is: <worker>: <reason>`.
- It is refused while the staged plan is not the one the cluster runs, or the
  serve needs a restore or a person.

**On a schedule.** No workflow of this package has one. An operator who wants a
regular report gives one to a workflow of their own that runs `cluster-inspect`:
[examples/inspect-schedule.yaml](examples/inspect-schedule.yaml). It needs a
serve that takes schedules. Do not schedule `cluster-repair`: it takes a
fingerprint, so that a person has read the report.

| Record      | Name             | Holds                                                                                                                                                  |
| ----------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `drift`     | `drift`          | `simulated, run, status, reason, environment, cluster, repair, repairReason, machines, findings, credentials, fingerprint, startedAt, finishedAt`      |
| `driftStep` | `drift-step-<n>` | One step of the report: `run, slot, parts, status, reason`                                                                                             |
| `apply`     | `<phase>-<run>`  | What an apply's phases write, with `scale` and `repair`: `fingerprint, parts, resumed, findings, serve, workers, left`. `repair` is null in the others |

## Apply one member

This section is the simulation's. For live mode, see [Live mode](#live-mode).

Use a trusted Linux controller with one isolated management repo. Keep the
controller state, installed code and both repos private, with one writer and no
untrusted behavior grants. The Hub must be a loopback simulation with dedicated
name authority for the entire operation. Do not point the simulation at a shared
Hub.

1. Verify Aster's `config/extensions.lock.json` against the extension checkout.
   Each package lists the SHA-256 of every file, relative to the package path.
   Hash the compact UTF-8 JSON array of sorted [path, hex digest] pairs to check
   the package hash. Check both member payloads individually. Keep the original
   directory structure under `extensions/models` for relative imports.
2. Create the provider behavior and its `@swamp/ssh` fleet as the provider's
   README says, and store the serve's five secret files (`club`, `signin`,
   `key`, `cert`, `ca`) in a vault.
3. Initialize an absent absolute directory under a trusted private parent on
   durable local storage. Call `initializeSimulation(root, settings, payloads)`
   from setup.ts exactly once. Supply decoded desired and operator documents
   (reject duplicate keys before decoding), a loopback hub origin, hubName,
   member, serviceRevision, the two payload hashes workflowHash and
   behaviorHash, and `sources`: the vault and key of each of the five files.
   `layout` says where the serve lives on the member (serve's default when
   absent). Payloads are the exact workflow and behavior bytes as Uint8Arrays.
   See `Fixture` in fixture.ts for a disposable example. The initializer uses
   the synthetic archive and binary in pins().
4. Install the cluster and serve code, `@swamp/ssh`, the provider and the
   cluster-apply YAML in the management repo. Only the smoke payloads belong on
   the member. In an isolated local management shell with no inherited serve
   settings, use the pinned CLI and the initialized directory. Keep the Hub
   simulation running on the same port across retries.

```sh
set -eu
swamp behavior create @ehazlett/swamp/cluster aster-cluster --global-arg "stateDir=$root" --json
swamp behavior run aster-cluster plan --json
swamp workflow validate @ehazlett/swamp/cluster-apply --json
swamp workflow run @ehazlett/swamp/cluster-apply --json
```

The workflow applies the behavior named `aster-cluster`. Pass
`--input cluster=<name>` for another one: a repo can hold a cluster per
provider.

The plan is read-only except for the Swamp observation and the records the
provider writes for `capabilities` and `inspectMachine`. Optionally pass
`--input fingerprint="$fingerprint"` to run with the current plan's fingerprint.
A stale value blocks dispatch. For another apply, validate again and start a new
run. The claim and all phases check their own state. A failed-step resume cannot
use a released claim. To inspect one apply, use
`swamp workflow history get "$run_id" --json`. Check the main job's finalize
outputs and final verdict. Each phase writes an apply resource. A verified
result requires the guest, serve, enrollment, visibility, smoke and placement
checks. Missing IDs are null. Unchecked phases never count as successes. The
simulated and synthetic fields remain true even with real CLI execution.

### What each phase does with the provider

| Phase       | Provider calls                                                                                                                                                                                                         |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `validate`  | `capabilities`. Nothing is written                                                                                                                                                                                     |
| `claim`     | `capabilities` again, then the claim                                                                                                                                                                                   |
| `propose`   | `capabilities` and `inspectMachine`: `absent` is a create, a pending create a resume, anything else reuse. A worker's machine below its pool's size is refused, and a refusal over a worker's machine names the worker |
| `ensure`    | The same reads, `ensureMachine`, `inspectOperation` while it has an operation, then SSH readiness. For a cluster with pools `setNetworkPaths`, and `ensureMachine` for each new worker, before that wait               |
| `bootstrap` | `inspectMachine` before the first command and again when that answer is 30 seconds old                                                                                                                                 |
| `worker`    | For its replica: the reads of `ensure`, `ensureMachine`, `inspectOperation`, SSH readiness                                                                                                                             |
| `change`    | Of a scale. As `worker`, or to take one out: `inspectMachine`, `deleteMachine`, `inspectOperation` while it has an operation, `setNetworkPaths`                                                                        |
| `place`     | `inspectMachine` of the serve, before its first command                                                                                                                                                                |
| `smoke`     | The same                                                                                                                                                                                                               |

- **The operation handle is saved before its first poll.** A provider that
  cannot finish `ensureMachine` at once returns an operation. It is in the
  controller's journal before `inspectOperation` is called, at most 8 times in
  one `ensure`. A failed operation blocks with its diagnostic. One that is still
  pending leaves the apply pending, and the next apply resumes it.
- **Binding.** The provider's own id of the machine is `providerId`. The
  provider binding is a digest of the provider behavior, the machine's name and
  that id, and `machineId` is a UUID derived from it. A machine that reports
  another id, name or SSH target later is `machine binding changed` or
  `SSH target changed`, and nothing acts on it.
- **A failed machine the provider cannot identify is for an operator.** The
  apply stops with `machine failed` and calls no method that writes. This is a
  create the provider's backend refused for good (Nox's
  `create request
  conflict` or `expired`), and a host that does not answer.
- **SSH readiness.** The machine is ready when the provider says it runs and
  hands over its SSH target, the resources it observed cover the request, the
  target's fleet reaches it with a pinned host key, and a command runs there.
  `ensure` (and `worker`, for a worker's machine) checks up to 14 times in live
  mode, about 110 s in all with waits of 3 s at first and up to 20 s later,
  since a fresh VM takes about a minute to boot. The simulation checks 4 times,
  0.5 s apart. Otherwise it leaves the apply pending with
  `SSH readiness pending`. The target is saved then, and serve gets that target
  and no other.
- **A machine that carries someone else's serve.** When the machine already
  holds a serve installation of another scope, `bootstrap` stops at its first
  read with
  `collision: the machine carries a serve installation that is not
  this cluster's`.
  Nothing is written on the machine and no token is issued. The provider's
  record of the machine stays.
- **Secrets.** Serve reads the target's private key and the five secret files
  from the vault inside its own code (`vaultSecrets`), when it delivers each one
  over SSH standard input, the way its `deliverSecret` method does. The cluster
  passes vault and key names. It reads no vault and holds no secret value. Serve
  also asks the Hub for the join token itself, through its own transport, at the
  Hub origin and name in its settings: no cluster code receives it. The cluster
  reads the Hub only through serve's `readHub` (member record and token
  reservations, never a token), in `hub.ts`.

### Call limits

swamp allows 100 `runModel` calls in one method execution, counting the calls a
provider makes itself, and `runModel` exists only where the method runs on the
orchestrator.

- Keep every step of the workflow without a placement. A step placed on a worker
  is refused with `provider calls need the orchestrator`.
- Each `runModel` call takes the lock of the behavior it calls, and lets go of
  it when the method ends. The cluster calls the provider and the fleet, a
  provider may call the fleet, and nothing calls the cluster. Never give a
  provider or a fleet a method that calls back.
- Clusters that apply at the same time over the same provider, fleet, worker or
  federation behavior therefore take turns, one call each. A call that waited 60
  seconds for its turn (`SWAMP_LOCK_TIMEOUT_MS`) waits again, five times in all,
  and then fails the step. The next apply goes on from there.
- The lock is gone before the caller reads the result, so every result is read
  by the version its call wrote, and a worker's must also name the worker's own
  machine.
- A first bootstrap makes 52 SSH calls, so the provider cannot be asked about
  the machine before every command. It is asked before the first command of
  `bootstrap` and of `smoke`, and again when that answer is 30 seconds old. The
  claim, the configuration and the payload hashes are read again before every
  command, as before.
- The smoke run's history is read at most 12 times. The proof is the step's
  outputs when the history has them (a local read) and the `measurement`
  resource's attributes otherwise: read through the member's serve, the history
  has no step outputs, and carries the attributes for a reader with
  `read data:serve-measure`. When it has both, they must agree.
- Each worker replica is a method of its own (`worker-<slot>`): its machine and
  its four worker package calls, each of which makes its own SSH calls. Each
  pool's placement is one too (`place-<slot>`), and so is each `change-<slot>`
  of a scale, which takes a replaced worker out in one and makes it in the next.
  A drift report is a method for the serve and one per worker, for the same
  reason, and so is each `review-<slot>`, `mend-<slot>` and `change-<slot>` of a
  repair.
- The scenarios fail when one method causes more than 90 calls.

The controller rechecks Hub visibility before each member command. A Hub outage
or pending check-in during smoke verification leaves the apply and visibility
pending. Smoke stays unchecked before submission. Once a run ID is recorded, the
result retains it and marks smoke pending until a fresh apply verifies
execution.

## Recovery

Do not recreate missing state, change lock inodes, edit journals or reclaim by
age. A mismatched name, pin, member or machine requires investigation. Keep a
single 0700 directory per environment, cluster, serve and ordinal with its 0600
files. All operator changes must exclude running applies. The lock protects each
transition. The saved owner and generation span separate workflow steps.

A busy controller may be processing a request. If interrupted, stop all
executors and retries for this root and independently establish that the owner
has terminated. Reconcile pending effects against the provider operation, the
machine, native join state and Hub. If termination or ownership is uncertain,
leave the claim intact. Only after reconciliation may an operator call the
private `releaseReconciled(root, runId, generation)` in state.ts for the exact
recorded owner. It preserves resource checkpoints. Start a new validated apply.
A lost create response, incomplete serve initialization or ambiguous token
issuance can still require manual reconciliation. Never delete a machine or
member as part of retry.

## Simulation and repeatable checks

Serve's Hub transport posts the typed serve HubRequest to /federation and
expects {hub, data} with the configured name; the fixture's Hub returns 503 for
unavailability. The cluster hands serve no Hub transport. No credentials, raw
helper output or transport callbacks are workflow inputs.

From the extension root, with the bundled Deno and dependencies cached, run:

```sh
deno task test:swamp:full
bash extensions/models/swamp/cluster/check_cli.sh
```

`deno task test:swamp` is the dev loop: the unit tests and a fast set of one
cheap scenario per suite. `test:swamp:full` runs everything, test files side by
side, each rig's scenarios spread over `SWAMP_TEST_SHARDS` sandboxes (default
3). The repository's AGENTS.md lists every knob.

Both need what the SSH harness needs (`bwrap`, `sshd`, `ssh`, `ssh-agent`,
`ssh-add`, the pinned `@swamp/ssh` pulled once: see
`../../provider/contract/README.md`) and a cached swamp sign-in.

| File                            | Holds                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------- |
| `controller_test.ts`            | One test per scenario and provider. It runs `check_controller.ts` once        |
| `check_controller.ts`           | Inside the sandbox: the scenarios against each provider, then the secret scan |
| `scenarios.ts`                  | The scenarios. One body each, with no provider in it                          |
| `fixture.ts`                    | The sshd, the scratch swamp repo, the Hub, one member, one cluster            |
| `rigs.ts`                       | The two providers a cluster is tested over, behind one interface              |
| `relay.ts`, `relay_behavior.ts` | Make each call of the controller's swamp context inside swamp                 |
| `member_double.ts`              | The member's swamp CLI and measurement, made up or real                       |
| `check_cli.ts`, `check_cli.sh`  | The real workflow through the swamp CLI, against each provider                |
| `acceptance*.ts`, `audit.ts`    | The acceptance suite: see below                                               |

- **Both providers are real behaviors behind `runModel`.** One is the provider
  over the fake Nox API, whose VM answers SSH at the harness sshd with the key
  the provider made for it. The other is the bring-your-own provider over an
  operator's `@swamp/ssh` fleet whose one host is that sshd. The member is
  serve's helper double behind the sshd, so every command and every secret
  delivery is real SSH.
- **The scenarios** run the controller in the sandbox process and make each of
  its `runModel`, `readModelData` and vault calls inside a swamp method
  (`relay`), because the many applies of a scenario do not fit in 100 calls.
  Each controller method still has to stay under 90 calls of its own.
- **Four scenarios have no bring-your-own form**: a create run that fails, goes
  missing or is cancelled, and a create whose reply is lost. That provider
  claims a host that already exists. It starts no operation, so there is no run
  to fail, go missing or be cancelled. `controller_test.ts` lists them as
  ignored tests with that reason. What stands in their place is a claim that is
  refused or whose answer is lost, and the acceptance suite below tests it
  through the CLI (`lost create response`): a claim is either on record or it is
  not, and the next apply finds out which.
- **`check_cli.sh`** runs `swamp workflow run` for each provider: every phase is
  its own execution of the registered cluster behavior, with swamp's real call
  limit, vault and data. The member runs the real swamp CLI in a member repo:
  only the detached acknowledgement is made up, and the run history and the
  measurement are real. It also tries a stale plan, an old resume during
  contention and an invalid DAG.
- **Secrets.** The join token and the member's secret files are sentinels made
  at run time. After the scenarios, and at the end of the CLI check, every file
  the runs left (swamp's data with every command `@swamp/ssh` recorded, logs,
  reports, plans, journals, provider state) and everything swamp printed is read
  for a sentinel or a private key. The members' private directories and the
  sshd's key files are the only exceptions.
- `CLUSTER_SCENARIOS='<name>,<name>' deno task test:swamp` runs only those
  scenarios, for both providers, or one with its `nox:` or `ssh:` prefix (in
  either task).

## Acceptance suite

The eight first-milestone acceptance scenarios and the five worker pool rows,
each against both providers, in one command from the repository root:

```sh
deno task acceptance
```

It needs what the two checks above need. The offline and live rows run side by
side, each spread over `SWAMP_TEST_SHARDS` sandboxes. It is also part of
`deno task test:swamp:full`, and so of `deno task test:all`.
`ACCEPTANCE_SCENARIOS='<name>,<name>' deno task acceptance` runs only those
rows, for both providers, or one with its `nox:` or `ssh:` prefix.

| File                      | Holds                                                                   |
| ------------------------- | ----------------------------------------------------------------------- |
| `acceptance_test.ts`      | One test per row and provider, and the audit. It runs the check once    |
| `live_acceptance_test.ts` | The live rows and their audit (below)                                   |
| `check_acceptance.ts`     | Inside the sandbox: the rows against one provider, the audit after each |
| `acceptance.ts`           | The thirteen rows. One body each, with no provider in it                |
| `audit.ts`                | The secret scan                                                         |
| `fixture.ts`, `rigs.ts`   | The same sshd, repo, Hub, member and providers as the checks above      |

Every apply is one `swamp workflow run @ehazlett/swamp/cluster-apply` of the
real swamp CLI, in a bubblewrap sandbox per provider: no network but the
sandbox's own loopback, an isolated `HOME`, and no inherited serve settings. A
row gets a cluster behavior whose operator entry names one provider behavior,
and that name is all that differs between the two runs of a row. What the row
does to the provider's backend (lose an answer, put someone else in the way) it
does through the rig's interface in `rigs.ts`, which says for each provider what
that is.

| Row                                | What runs                                                                                                              | Evidence                                                                                                                                                               |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plan on an empty environment       | `plan`, twice                                                                                                          | One proposal, `create`, for the cluster's machine. No write at the provider's backend, no login at the sshd, no member command, no Hub token, the journal unchanged    |
| First apply                        | `plan`, then an apply with its fingerprint                                                                             | One machine, and it is the one the backend holds for the cluster. One member, online, one token, one join. No worker pool, no worker in the run. Smoke verified        |
| Repeat apply                       | Two applies                                                                                                            | The same machine, provider, binding and member IDs. The backend saw no new create or claim. No second token or join, nothing installed again. A new smoke run          |
| Lost create response               | An apply for each way the answer gets lost, then two more                                                              | See below                                                                                                                                                              |
| Interrupted bootstrap              | An apply whose swamp process is killed while the member joins, an apply, the operator's release, an apply              | The claim stands and the second apply says `controller busy`. After the release the apply verifies on the same machine. No new create or claim, one token, one install |
| Unowned machine with the same name | Two applies for each collision, then one with it gone                                                                  | See below                                                                                                                                                              |
| Hub unavailable                    | The Hub goes away once the machine is reached. Two applies, one with it back, one with it away again, one with it back | Enrollment `pending`, then visibility `pending` for the enrolled member. The same machine throughout, nothing made again or deleted, one token                         |
| Credential handling                | `plan` and two applies, then the audit and the planted values                                                          | Each secret is in its 0600 file on the member, the join token is gone, and the audit below finds none of them anywhere else                                            |

The worker pool rows run the distributed example's pools (general x1, build x2,
deploy x1, remote-only) on machines of their own: an sshd each at a loopback
address of its own, with its own `/etc/machine-id` (a nested bubblewrap), so
each measures as another machine. The worker package is a double
(`worker_double.ts`) with its methods and records, which delivers made-up tokens
to 0600 files. There is no worker swamp in the simulation: where the member's
placed step landed is made up from the controller's own journal (the first
worker of the pool, or of another pool when the row says so), and measured as
that machine. The live rows run real workers.

| Row                                    | What runs                                                                                                                 | Evidence                                                                                                                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plan with worker pools                 | `plan`, twice                                                                                                             | The serve and four replicas proposed, `create`, with their machine names. No write anywhere                                                                                      |
| First apply with worker pools          | `plan`, then an apply                                                                                                     | Five machines. Every worker installed, two tokens minted, started, healthy, of a distinct machine. Each pool's placed step matched a worker of that pool. Remote-only, listening |
| Repeat apply reuses every worker       | Two applies                                                                                                               | Every replica `reuse`. No create at the backend, the same delivered tokens, binary, unit and tokens `kept`, start `unchanged`, one start each                                    |
| Step placed on the wrong pool          | An apply whose build step lands on a deploy worker                                                                        | The apply blocks, placement `failed`, `placement mismatch: ... another pool` for build, general verified                                                                         |
| A worker that cannot reach the serve   | An apply over a provider that cannot set rules (where it manages the network), one with the path closed, one with it open | The first blocks in `ensure` before any worker. The second blocks at the worker's `connect` with the address it cannot reach. The last verifies: no new machine, token or rule   |
| Scale through its workflow             | An apply, a scale to one worker more, one to two fewer that swamp cancels while a worker drains, the same command again   | A stale fingerprint changes nothing. The cancelled run leaves no claim. The same command verifies: each worker drained once, its machine, tokens and path gone, no new machine   |
| Credential handling with worker tokens | Two applies, then the audit                                                                                               | Each worker's enrollment and server token in its 0600 file, and the audit, which looks for every one of them, finds none anywhere else                                           |

The two rows that differ by provider:

| Row                  | A provider that makes machines (the fake Nox API)                                                                                                                                                                                                  | A provider over hosts that exist (`@swamp/ssh` fleet)                                                                                                                                                                                                                                                                                                                                                  |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Lost create response | The create is accepted and its replies are dropped. The apply stops with `provider: create reply lost`. The next apply sends the same keyed request, which Nox answers with the first create's run and VM, and verifies that machine: one VM, ever | A claim has no reply to lose on the wire. Its two equivalents: the fleet cannot be asked, so the claim is refused before its record is written, and the claim is on record but the method fails after it (the host key cannot be read), so the caller never learns what it claimed. Both applies stop with the provider's refusal. The next apply recovers the host of the recorded claim and verifies |
| Unowned machine      | A VM of the machine's name that the provider did not make: `VM name collision`, no write to the API                                                                                                                                                | The fleet's only host is claimed by another logical machine: `no-free-host`, and no claim. Then the host carries a serve installation of another scope: the cluster claims the host (a record in swamp), reads the installation and stops with `collision: ...`, with no write on the host                                                                                                             |

In both collision cases nothing is installed, no token is issued, and the member
double's state is what it was. With the other one gone the same cluster applies
cleanly.

### The secret audit

Every secret of a run is made in the run: the join token, the club and sign-in
credentials, the member's access token, the TLS key (a real P-256 key) and
certificates, the fleet's SSH key, the sshd's host key, and the key the provider
makes for each machine. The audit also reads every key of every vault of the
management repo and looks for each value it holds.

It looks for each secret as it is, line by line, with its line breaks taken out,
and as base64 and base64url at every byte offset, in:

- every file under the sandbox: the swamp data directory of the management repo
  and of every member repo (data, method outputs, workflow run history, reports,
  logs, the stored plans, the vault's own store), the controller, provider and
  serve journals, the sshd's log, the fake API's log of every request and body,
  the member doubles' state and command log, and `HOME`;
- everything every swamp process printed, to standard output and standard error,
  with the run histories and the workflow and method summary reports read back
  through the CLI;
- the committed fixtures: every file of `extensions/models/provider` and
  `extensions/models/swamp`.

It fails on any hit, and on any whole private key whoever made it. The only
files it leaves out are the test's own list of secrets, the sshd's private key
files and the files a secret is delivered to on the member (`club`, `signin`,
`key`, `cert`, `ca`, `access`, `join`). It runs after every row, pass or fail.
The last row then plants each secret in each form, in turn in swamp's data, a
journal, a provider log, the sshd's directory, a member's state, `HOME` and the
CLI output, and expects the audit to fail and name it.

In the simulation serve asks the Hub simulation for the join token itself and
hands it to the member: no cluster code receives it. The audit finds it in none
of the places above.

### The live rows

`deno task acceptance` also runs the eight rows, two worker pool rows and three
backup and restore rows over live mode (`live_acceptance_test.ts`,
`live_acceptance.ts`, `check_live.ts`, `live_fixture.ts`), spread over
`SWAMP_TEST_SHARDS` sandboxes, each with a Hub of its own. `ACCEPTANCE_LIVE=0`
leaves them out; `ACCEPTANCE_SCENARIOS='live: <row>'` runs one.

- **The Hub** is a real swamp serve of the pinned build
  (`federation.role:
  hub`, token auth, HTTPS with the test's CA). Its
  repository is the management repository, and it runs every `cluster-apply` and
  `plan` through its serve, with no placement. Members and its federation
  behavior reach it through a relay the test can cut; the operator's CLI reaches
  it directly.
- **The join token** goes the live route: the federation behavior mints it into
  the Hub's `joins` vault, serve delivers it from there, and the key is deleted
  after the join. Every row checks that the Hub has one token for the member,
  `used`, and no key left.
- **The member** is the sshd's login user, with serve's own helper, the real
  pinned release (downloaded once into `~/.cache/swamp-serve/`) and the real
  swamp. systemd and the member's one esbuild download are stood in for, as in
  serve's real member check.
- **The provider** is `@ehazlett/aster/provider/nox` over the fake Nox API.
- **The workers** (the pool rows) are real: each replica's VM is an sshd at a
  loopback address of its own (127.0.0.10 and up) with its own `/etc/machine-id`
  and its own directory mounted at the worker layout's one path, and the real
  `@ehazlett/swamp/worker` installs the pinned release there (through a fake
  `curl`), mints both tokens on the member and starts the real
  `swamp worker connect` (a fake `systemctl`) against `wss://127.0.0.2:9443`.
  Each worker gets the sandbox's cached sign-in and esbuild in its directory
  beforehand (an online member vouches for its workers; this one is offline).

| Row                                | What differs from the simulation                                                                                                                                                                                 |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plan on an empty environment       | The proposal says `simulated: false` and carries the pinned release's digests                                                                                                                                    |
| First apply                        | The Hub's own view: the member online, TLS, token auth, local, no workers, the instance. The smoke run read back with the member's own CLI                                                                       |
| Repeat apply                       | Nothing restarted (the member's systemd log) or reinstalled (the binary's mtime)                                                                                                                                 |
| Lost create response               | As the simulation's Nox form: the keyed create recovers the VM                                                                                                                                                   |
| Interrupted bootstrap              | The Hub serve itself is killed, with the run in it, as the member's serve is being started. The token is delivered and unused. After the release the same token joins: no second mint                            |
| Unowned machine with the same name | A VM of the name that Nox did not make, then a member whose helper is another program: `collision`, nothing written                                                                                              |
| Hub unavailable                    | The Hub's address goes away for members and the federation behavior once the machine is reached: enrollment pending, then visibility pending, nothing minted while away                                          |
| Credential handling                | The audit reads every key of every vault of the Hub, the join token the member received, the shared member token, the TLS key, the access token, the Hub's admin token; and it finds them planted in each form   |
| First apply with worker pools      | Four real workers, the Hub sees the member remote-only with 4 workers, each pool's placed run read back by run ID with the member's own CLI, and an unplaced `serve-measure` run refused by the member's swamp   |
| Repeat apply reuses every worker   | Every worker unit started once (the fake systemd), each worker's token files byte for byte the same, binary, unit and tokens `kept`                                                                              |
| Backup and restore, same machine   | A full disk and a cut connection leave no file and a running serve; damaged and foreign files are refused; a serve that does not start puts the replaced state back; a restore has the old runs only; three kept |
| Restore onto a new machine         | The machine and all on it are gone. The same member ID on a new VM with no second join; an unfinished restore bars the apply and goes on                                                                         |
| Restore with worker pools          | A worker whose server token was replaced since the backup gets the backup's again; the others are not started again                                                                                              |
| Upgrade to another build           | Both real builds. A stale plan and a wrong archive change nothing; then the new build with the same member, runs and user content, and an apply, backup and restore on it                                        |
| An upgrade whose serve fails       | The new serve does not start, does not check in, or fails its smoke run: the old build on the backup's state each time                                                                                           |
| A worker that does not come back   | It has the old build again and the upgrade is open; the same command goes back, and another time on                                                                                                              |
| Rotate every credential            | A new key per machine, certificate, CA and tokens; each old token and key refused; a stale plan and an empty one refused; a restore of a backup from before says what it brings back                             |
| A rotation whose serve fails       | It does not start with the new certificate, or does not check in at the Hub: the old files again, the new tokens kept, then the same certificate goes through                                                    |
| A rotation with an offline worker  | That one left and named, the other's ended token replaced; both rotated once it is back                                                                                                                          |
| A rotation stopped at each step    | As the upgrade's, with everything else refused in between                                                                                                                                                        |
| An upgrade stopped at each step    | Every step in both directions cut off and its claim released; the same command takes it from there                                                                                                               |

After every row the audit also looks for the member serve's admin token and each
worker's enrollment and server token, read from their files.

### No live infrastructure

Each sandbox asserts at start that its network namespace has no interface but
`lo` and no route, that a connection to another address fails as unreachable,
that no `SWAMP_SERVE_*` or `SWAMP_SERVER_*` setting is inherited and that `HOME`
is inside the sandbox. The fake API, the Hub simulation and the sshd listen on
`127.0.0.1` there, worker machines on `127.0.0.10` and up, and a member's
listener for its workers on `127.0.0.2`: the sandboxed script may reach
`127.0.0.1` to `127.0.0.63` and nothing else.

This proves orchestration and evidence checks in simulation. Physical machine
isolation, live TLS and federation, and a live provider need separate tests.
