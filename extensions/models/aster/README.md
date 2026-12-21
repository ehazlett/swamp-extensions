# @ehazlett/aster

Aster turns a swamp serve into a cluster-manager Hub. It provisions swamp
serves, and later their workers, through `@ehazlett/swamp/cluster`, and lists
them in the Aster app.

This build ships the app with one read-only view, the list of clusters this
swamp manages; the `@ehazlett/aster/aster-setup` workflow that turns a swamp
into a cluster manager; and each cluster's desired revisions, with the
`aster-cluster-plan`, `aster-cluster-apply` and `aster-cluster-refresh`
workflows that act on them (see [Desired revisions](#desired-revisions)). The
app starts no workflow and runs no method yet. The plan is in
`docs/aster-plan.md` of the source repository.

## What it depends on

- `@ehazlett/swamp/cluster`: plans and applies a cluster. The app reads its
  data.
- `@ehazlett/swamp/serve`: installs and enrolls the serve a cluster runs.
- `@ehazlett/swamp/worker`: installs and connects the workers of a cluster's
  worker pools.
- `@ehazlett/swamp/federation`: the Hub side of federation (member tokens and
  members).

Providers are not dependencies. Pull the one you use (for example
`@ehazlett/provider/ssh` for hosts you already have) and create its behavior as
its README says. The cluster finds it by name, and Aster finds clusters by type.
Nothing in this package names a provider, a Hub or a host.

## Turning a swamp into a cluster manager

1. Pull Aster and at least one provider package:

   ```sh
   swamp extension pull @ehazlett/aster
   swamp extension pull @ehazlett/provider/ssh   # or another provider
   ```

2. Run `aster-setup` (through the serve, if one runs):

   ```sh
   swamp workflow run @ehazlett/aster/aster-setup \
     --input 'providers:json=[{"name":"hosts","type":"@ehazlett/provider/ssh","globalArguments":{...}}]'
   ```

3. Set `federation.role: hub` in `.swamp/serve.yaml` (serve.yaml version 2) and
   restart the serve. `aster-setup` prints this step and never takes it: on the
   swamp build these packages are tested with, a serve reads its federation role
   only when it starts, and a serve cannot safely restart itself from one of its
   own workflows.

   ```yaml
   version: 2
   federation:
     role: hub
   ```

4. Approve the app (needs admin on `access:swamp/app-approval`):

   ```sh
   swamp app approve @ehazlett/aster
   ```

   Approving shows the app's grant: `data:read` only. Add `--server <url>` to
   approve it on a serve, where one approval covers every instance.

Run `aster-setup` again at any time. It creates only what is not there, changes
nothing that is, and reports what is still missing.

## aster-setup

Three steps on one behavior, `aster-setup` of type `@ehazlett/aster/setup`:

| Step     | Does                                                                                                                                                                                                          | Writes    |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `check`  | Reads the swamp build and the configured federation role (`swamp serve fingerprint`) and the app platform this build serves (what `swamp app init` writes, in a throwaway repo). The app needs platform 1.10. | `checks`  |
| `ensure` | Finds the installed provider types and creates the behaviors below. A behavior that exists is compared with what setup would create and left as it is.                                                        | `ensure`  |
| `report` | Lists what is still missing, with how to fix each, and the manual steps. The `@ehazlett/aster/setup-report` report prints them after the run.                                                                 | `missing` |

**Providers are found by type.** A provider type is any installed behavior type
with every method of the provider contract (`capabilities`, `ensureMachine`,
`inspectMachine`, `inspectOperation`, `startMachine`, `stopMachine`,
`deleteMachine`). No provider, Hub or host is named in this package. A provider
behavior needs settings only its operator knows (a fleet, a project, a key
reference), so setup creates one only for a `providers` entry, and reports an
installed provider type that has no behavior. An entry whose type is not
installed is reported as skipped.

### Inputs

| Input         | Default                                                    | Is                                                                                                                                |
| ------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `providers`   | `[]`                                                       | Provider behaviors to create: `{name, type, globalArguments}`. Names and settings only: a key or credential is a vault reference. |
| `sizeClasses` | `small` 2/4096/40, `medium` 4/8192/80, `large` 8/16384/160 | `{name, cpus, memoryMb, diskGb}` each.                                                                                            |
| `vaults`      | `{}`                                                       | The vault for each purpose: `ssh-keys`, `join-tokens`, `serve-secrets`. A purpose left out uses the vault named `aster`.          |
| `keyPattern`  | `ssh-{environment}-{cluster}`                              | The vault key of each cluster's SSH key. Must name `{cluster}`; `{environment}` is the only other placeholder.                    |

### What it creates

| Behavior                      | Type                             | Holds                                                                                                                              |
| ----------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| each `providers` entry's name | the entry's type                 | The entry's settings. Created through `runModel` by type, which saves the definition and runs `capabilities` once.                 |
| `aster-size-<name>`           | `@ehazlett/aster/size-class`     | CPU, memory and disk of one class. `ensure` records which providers' limits cover it.                                              |
| `aster-vault-<purpose>`       | `@ehazlett/aster/vault-ref`      | The vault's name for one purpose, and whether it exists. It never reads, writes or records a value.                                |
| `aster-ssh-key-policy`        | `@ehazlett/aster/ssh-key-policy` | One Ed25519 key per cluster, in the vault `aster-vault-ssh-keys` names, under the key `keyPattern` makes. Names only, never a key. |

Setup creates no vault: a missing vault is reported with the command that
creates it, since the backend is the operator's choice.

**What a provider created before its first `capabilities` call fails is
`incomplete`**: swamp saves the definition before it runs the method, so the
behavior is there and its settings need a look. The next run finds it as it is.

**A provider from another collective.** `runModel` runs a type from the caller's
own collective (`@ehazlett/...`) or from a manifest dependency. For a pulled
provider type of another collective, swamp saves the definition and then refuses
the `capabilities` call, so setup reports it `incomplete` and has no limits for
it. Run its `capabilities` yourself (`swamp behavior run <name> capabilities`);
the next setup run reads them.

### What is still missing

The `missing` record and the report list, each with how to fix it:

- a swamp build older than the tested one, or an app platform below 1.10;
- a federation role other than `hub`, with the two manual steps;
- a behavior that `differs`, is a `conflict` (same name, another type), was
  `skipped`, is `incomplete` or `failed`;
- no provider behavior at all, or an installed provider type without one;
- a size class no provider's limits cover;
- a vault that does not exist.

```sh
swamp report get @ehazlett/aster/setup-report --model aster-setup
swamp data query 'model("aster-setup") && name == "missing"' --select content
```

## Desired revisions

One behavior, `aster-revisions` (type `@ehazlett/aster/revisions`), holds what
every cluster should be. Create it once (the plan, apply and refresh workflows
also create it on their first run):

```sh
swamp behavior create @ehazlett/aster/revisions aster-revisions
```

Each cluster (an `@ehazlett/swamp/cluster` behavior, made by its operator as
that package's README says) has numbered revisions and one authoritative
revision. Every check of a spec is in `propose`; the app passes inputs through.

```sh
swamp behavior run aster-revisions propose --input cluster=ci \
  --input 'spec:json={"environment":"development","name":"ci",
    "topology":"distributed","provider":"lab-vms","serve":{"sizeClass":"small"},
    "workerPools":[{"name":"build","replicas":2,"sizeClass":"small",
    "labels":{"role":"build"}}]}'
swamp workflow run @ehazlett/aster/aster-cluster-plan --input cluster=ci
swamp workflow run @ehazlett/aster/aster-cluster-apply --input cluster=ci \
  --input fingerprint=<the plan record's fingerprint>
swamp workflow run @ehazlett/aster/aster-cluster-refresh --input cluster=ci
```

### The spec

| Field         | Rule                                                                                                                                                 |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment` | Lowercase name, 1 to 41 characters. Fixed after the cluster's first revision                                                                         |
| `name`        | The cluster's name in its identity (its machines' names). Same rule, fixed                                                                           |
| `topology`    | `standalone`: one serve, `local` execution, no pools. `distributed`: 1 to 8 pools; `execution` is `remote-only` unless `local` is given              |
| `provider`    | A provider behavior. Fixed after the first revision                                                                                                  |
| `serve`       | `{sizeClass}` or `{cpus, memoryMb, diskGb}`                                                                                                          |
| `workerPools` | `{name, replicas, labels, sizeClass or sizes}`: names up to 30 characters, unique; 8 replicas in all; 15 labels at most; `pool` is the cluster's own |

**The catalog check.** A `sizeClass` is an Aster size class
(`aster-size-<name>`, from `aster-setup`). Every size, resolved, is held to the
provider's newest `capabilities` record: within its `limits`, and covered by one
of its size classes when it lists any. A refusal is the method's error, one line
naming the field
(`catalog: spec.serve needs 8 CPUs, ...; provider lab-vms makes at most
4 CPUs, ...`),
and records nothing. The cluster checks the live catalog again on every plan and
apply. A spec equal to the authoritative revision makes no new revision.

### Records (the app's contract)

On `aster-revisions`; `<cluster>` is the cluster behavior, `<n>` the revision.

| Spec            | Name                      | Holds                                                                                                                                                                 |
| --------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `revision`      | `revision-<cluster>-<n>`  | `cluster, revision, state, spec, resolved, desired, digest, catalog, previous, proposedAt`. Written once                                                              |
| `authoritative` | `authoritative-<cluster>` | `cluster, revision, digest, state, since`: the revision the workflows act on                                                                                          |
| `staged`        | `staged-<cluster>`        | `cluster, revision, digest, desired, runId, stagedAt`: what the last workflow handed the cluster                                                                      |
| `plan`          | `plan-<cluster>-<n>`      | `cluster, revision, digest, runId, status (planned, refused, failed), reason, fingerprint, proposal, plannedAt`                                                       |
| `run`           | `run-<cluster>-<runId>`   | `cluster, revision, digest, runId, kind, status (running, verified, pending, blocked, refused, failed), phase, reason, fingerprint, simulated, startedAt, finishedAt` |
| `observation`   | `observation-<cluster>`   | `cluster, revision, observedAt, inspection`: written only by refresh                                                                                                  |

`state` is `present` for every revision this build writes; `absent` is kept for
a destroy, which no workflow here acts on (plan and apply refuse one).
`proposal` and `inspection` are the cluster's own `plan` and `inspect` records.
A run record is written `running` when the apply starts, with the run ID to
follow, and again with the outcome when it ends.

### The workflows

| Workflow                | Inputs                               | Does                                                                                                                                                                                |
| ----------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aster-cluster-plan`    | `cluster`, `revision`                | `stage` (the revision must be authoritative; 0 means whichever is), the cluster's `revise` and `plan`, `recordPlan`. Fails unless planned                                           |
| `aster-cluster-apply`   | `cluster`, `revision`, `fingerprint` | `stage` and a `running` run record, `revise`, the steps of `@ehazlett/swamp/cluster-apply` as they are (so every phase records this run's ID), `recordApply`. Fails unless verified |
| `aster-cluster-refresh` | `cluster`                            | View only: the cluster's `inspect`, then `observe`. Writes no desired state                                                                                                         |

The cluster's `revise` refuses what `reconfigure` refuses: a revision that would
change the serve's size, provider or identity (a resize comes with the lifecycle
work), pools on a cluster without the `workers` setting, and anything while an
apply holds the claim. The plan record keeps the reason.

## The cluster list

The app lists every behavior of type `@ehazlett/swamp/cluster` that has planned
or applied at least once, one row each:

| Column      | From                                                                                                             |
| ----------- | ---------------------------------------------------------------------------------------------------------------- |
| Status      | the newest `apply` record (`progress`, `pending`, `blocked`, `verified`), or `planned` when there is only a plan |
| Provider    | the provider entry the cluster selected                                                                          |
| Machine     | the machine name the provider was asked for                                                                      |
| Serve size  | the plan's CPUs, memory and disk                                                                                 |
| Swamp build | the pinned build the plan resolved                                                                               |
| Updated     | the newest of those records                                                                                      |

Records written in simulation carry a `simulated` badge. The list refreshes when
cluster data changes. With no clusters it says so and names the
`@ehazlett/swamp/cluster-apply` workflow that creates one. A behavior that
exists but has never planned is not listed.

## Grants for operators

Under `swamp serve`, give each operator group only the rights it needs, as three
separate grants. The examples use a group per right and assume cluster behaviors
are named `cluster-*`; use your own subjects and naming.

**View** (the only one this build exercises): open the app and read cluster
data. The app reads nothing a viewer could not read directly: serve drops the
records of every cluster the viewer has no `read` on.

```sh
swamp access grant create --subject group:aster-view --allow read \
  --on 'access:swamp/apps/@ehazlett/aster'
swamp access grant create --subject group:aster-view --allow read \
  --on 'data:cluster-*'
swamp access grant create --subject group:aster-view --allow read \
  --on 'data:aster-revisions'
# Refresh changes nothing but the observation records.
swamp access grant create --subject group:aster-view --allow run \
  --on 'workflow:@ehazlett/aster/aster-cluster-refresh'
```

**Apply**: propose revisions, plan and apply clusters. Today that is the
revisions' `propose` and the Aster plan and apply workflows; the app's buttons
for them come in a later build.

```sh
swamp access grant create --subject group:aster-apply --allow run \
  --on 'behavior:aster-revisions'
swamp access grant create --subject group:aster-apply --allow run \
  --on 'workflow:@ehazlett/aster/aster-cluster-plan'
swamp access grant create --subject group:aster-apply --allow run \
  --on 'workflow:@ehazlett/aster/aster-cluster-apply'
```

**Destroy**: remove clusters. Keep it apart from apply, for the few people who
may delete machines. The destroy workflow comes with the lifecycle work; the
grant names it now so it is in place before the workflow ships.

```sh
swamp access grant create --subject group:aster-destroy --allow run \
  --on 'workflow:@ehazlett/swamp/cluster-destroy'
```

A workflow `run` grant covers the whole run by default. If the serve runs with
`--steps-require-explicit-grant`, also grant `run` on the behaviors the workflow
calls (`behavior:cluster-*` and the provider behaviors) to the apply and destroy
groups. Add `--server <url>` to each command to act on a serve.

## Source layout

The manifest uses swamp's typed directories, so the app stays where swamp loads
apps from: the behavior types are in `extensions/models/aster`, the report in
`extensions/reports/aster`, the workflows in `extensions/workflows/aster` and
the app in `extensions/apps/aster`.

## Tests

```sh
deno task check:aster
deno task test:aster:setup    # setup's and the revisions' decisions, swamp faked
deno task acceptance:aster    # builds the app, then the fresh-swamp acceptance
                              # and the revisions acceptance
```

`acceptance:aster` runs `check_setup.ts` in the bubblewrap harness of
`@ehazlett/provider/contract`, offline, with the pinned swamp CLI: a fresh repo
gets this package, its dependencies, `@ehazlett/provider/ssh`, the contract's
fixture provider and `@swamp/ssh` from a local extension source; `aster-setup`
runs through its serve; the test sets `federation.role: hub` and restarts the
serve; `swamp app approve @ehazlett/aster`; the app's cluster query returns no
records. A second `aster-setup` then changes no behavior, data or vault and
finds nothing missing. A secret audit reads every file, the serve log and every
line printed for the admin token and a vault value.

`acceptance:aster` also runs `check_revisions.ts`
(`revisions_acceptance_test.ts`) in the cluster package's sandboxes: a
standalone and a distributed spec on each simulated provider rig and in the
cluster's live mode (a real Hub serve runs the workflows): the catalog refusal,
plan and apply recorded by revision, refresh leaving desired state record for
record as it was, and a second revision (refused at `revise` for a resize,
planned with every machine reused for a label). `ASTER_SCENARIOS` picks rows,
such as `nox: standalone`.

## Building the app

The app lives in `extensions/apps/aster` (bun, pinned in its `mise.toml`):

```sh
cd extensions/apps/aster
bun install
bun test             # the cluster list against the SDK's mock host
bunx tsc --noEmit
swamp app build      # writes dist/, which a push ships
```

Run `swamp app build` before `swamp extension push`: `dist/` is not in git.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
