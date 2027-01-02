# @ehazlett/aster

Aster turns a swamp serve into a cluster-manager Hub. It provisions swamp
serves, and later their workers, through `@ehazlett/swamp/cluster`, and lists
them in the Aster app.

This build ships the app (the clusters this swamp manages, each cluster's
details, its operations followed live, a creation wizard with a plan preview, a
reviewed destroy, and environments planned and applied with results per
cluster); the `@ehazlett/aster/aster-setup` workflow that turns a swamp into a
cluster manager; each cluster's desired revisions, with the
`aster-cluster-create`, `-plan`, `-apply`, `-refresh`, `-destroy-plan` and
`-destroy` workflows that act on them (see
[Desired revisions](#desired-revisions)); the same for every cluster of an
environment at once (see [Environments](#environments)); and the Hub-wide
[cluster template](#cluster-template) the wizard creates clusters from.

## What it depends on

- `@ehazlett/swamp/cluster`: plans and applies a cluster. The app reads its
  data.
- `@ehazlett/swamp/serve`: installs and enrolls the serve a cluster runs.
- `@ehazlett/swamp/worker`: installs and connects the workers of a cluster's
  worker pools.
- `@ehazlett/swamp/federation`: the Hub side of federation (member tokens and
  members).

Providers are not dependencies. Pull the one you use (for example
`@ehazlett/aster/provider/ssh` for hosts you already have) and
[connect it](#connecting-a-provider), or create its behavior as its README says.
The cluster finds it by name, and Aster finds clusters by type. The only place
that names a provider is the list of packages to suggest when there is none
(`provider_guide.ts`).

## Turning a swamp into a cluster manager

1. Pull Aster and at least one provider package:

   ```sh
   swamp extension pull @ehazlett/aster
   swamp extension pull @ehazlett/aster/provider/nox   # or another provider
   ```

2. Run `aster-setup` (through the serve, if one runs):

   ```sh
   swamp workflow run @ehazlett/aster/aster-setup
   ```

   Then [connect a provider](#connecting-a-provider). One without a setup of its
   own, such as `@ehazlett/aster/provider/ssh`, is an input instead:

   ```sh
   swamp workflow run @ehazlett/aster/aster-setup \
     --input 'providers:json=[{"name":"hosts","type":"@ehazlett/aster/provider/ssh","globalArguments":{...}}]'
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

   Approving shows the app's grant: the reads `data:read`, `runs:read` and
   `federation:read`, and the workflows and methods it runs (see
   [Grants for operators](#grants-for-operators)). Add `--server <url>` to
   approve it on a serve, where one approval covers every instance.

Run `aster-setup` again at any time. It creates only what is not there, changes
nothing that is, and reports what is still missing.

## Connecting a provider

`aster-providers` (type `@ehazlett/aster/providers`, made by `aster-setup`)
connects a provider that says itself what it needs: one whose package has a
`<type>/setup` behavior (see the contract's README). It stores the credentials
in the vault, makes the provider behavior and its state directory, and keeps the
settings for the [cluster template](#cluster-template), so they are written
once.

**In the app**, Aster's first screen is about this until there is a provider: it
lists those there are, each with the commands that install it on the Hub and
have its serve load it, and then a button that connects it. The **Providers**
page does the same later, replaces a credential, and deletes a provider. The
form is the provider's own. A credential typed there goes to the `connect`
method as a sensitive argument, and from it into the vault: the app cannot read
the vault, and never gets it back.

**By command or with an agent**, start with what it has to say about this swamp:

```sh
swamp behavior run aster-providers look --input server=wss://hub.example.com
swamp data query 'model("aster-providers") && name == "providers"' --select content
```

The record has a guide for each provider that is installed, and for those that
can be pulled when it is not: `steps`, the commands to run yourself, and
`prompt`, a text for an agent that has a shell and does the same with you. Both
ask for a secret with a hidden prompt in your own terminal, which puts it into
the vault. An agent never sees it: it uses the key's name.

| Method              | Does                                                                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `look`              | Writes `providers`: the forms and guides, the provider behaviors there are, and the command for a fleet that is missing                                                     |
| `check`             | Tries what is given so far. Writes `checked`: the problems, by field, and what there is to choose from. Makes nothing and keeps no credential                               |
| `connect`           | Checks, stores the credentials and makes the provider. Writes `connection-<name>` with the status `connected`, or `failed` and why. Run it again to go on                   |
| `replaceCredential` | Gives a connected provider a new credential, once it works. Else nothing changes                                                                                            |
| `remove`            | Takes a provider away: the credentials that were stored for it, its state directory and its settings. Refused while a cluster or a machine is on it. Its name is free again |

They take `answers` (settings by field) and either `stored` (the vault key of
each secret, by field) or `credentials` (the secrets themselves). Use `stored`
on a command line, where an argument would stay in the shell's history.
`credentials` is for a caller that has no vault access; it is a sensitive
argument, and no record, log or output holds it.

**The SSH fleet is a command of its own.** Clusters reach a provider's machines
through a `@swamp/ssh` definition whose hosts are an expression. Only
`swamp behavior create` can save one, so the guide's last step is that command.
Until it is there, the cluster template refuses a cluster on that provider and
prints it.

A connection's name is the provider behavior's name, and `<name>-ssh` the
fleet's. A name that something else has is refused; a credential never takes the
place of another, it goes under the next free key (`<name>-token-2`). Whoever
may run `connect` decides where machines are made and with which account: give
it to those who administer the Hub (see
[Grants for operators](#grants-for-operators)).

**Removing one** (the app's **Delete**, or `remove`) leaves two definitions that
hold no secret, the provider's and its fleet's: only `swamp behavior delete` can
take those, and the next provider of the name uses them again. A credential you
lent with `stored`, or that another provider uses, stays in the vault. What was
made at the provider for the Hub, such as its API token, is yours to revoke.

## aster-setup

Five steps on one behavior, `aster-setup` of type `@ehazlett/aster/setup`:

| Step       | Does                                                                                                                                                                                                          | Writes     |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `check`    | Reads the swamp build and the configured federation role (`swamp serve fingerprint`) and the app platform this build serves (what `swamp app init` writes, in a throwaway repo). The app needs platform 1.11. | `checks`   |
| `ensure`   | Finds the installed provider types and creates the behaviors below. A behavior that exists is compared with what setup would create and left as it is.                                                        | `ensure`   |
| `themes`   | Writes Aster's dashboard themes into this repo's `dashboard-themes/` (see [Dashboard themes](#dashboard-themes)). A theme someone else wrote or edited is kept.                                               | `themes`   |
| `schedule` | Only with `refreshSchedule`: writes, changes or removes the workflow file that runs the drift report (see [The drift report on a schedule](#the-drift-report-on-a-schedule)).                                 | `schedule` |
| `report`   | Lists what is still missing, with how to fix each, and the manual steps. The `@ehazlett/aster/setup-report` report prints them after the run.                                                                 | `missing`  |

**Providers are found by type.** A provider type is any installed behavior type
with every method of the provider contract (`capabilities`, `ensureMachine`,
`inspectMachine`, `inspectOperation`, `startMachine`, `stopMachine`,
`deleteMachine`). A provider behavior needs settings only its operator knows (a
fleet, a project, a key reference), so setup creates one only for a `providers`
entry, and reports an installed provider type that has no behavior. An entry
whose type is not installed is reported as skipped.

### Inputs

| Input             | Default                                                    | Is                                                                                                                                                                     |
| ----------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `providers`       | `[]`                                                       | Provider behaviors to create: `{name, type, globalArguments}`. Names and settings only: a key or credential is a vault reference.                                      |
| `sizeClasses`     | `small` 2/4096/40, `medium` 4/8192/80, `large` 8/16384/160 | `{name, cpus, memoryMb, diskGb}` each.                                                                                                                                 |
| `vaults`          | `{}`                                                       | The vault for each purpose: `ssh-keys`, `join-tokens`, `serve-secrets`. A purpose left out uses the vault named `aster`.                                               |
| `keyPattern`      | `ssh-{environment}-{cluster}`                              | The vault key of each cluster's SSH key. Must name `{cluster}`; `{environment}` is the only other placeholder.                                                         |
| `template`        | `{}`                                                       | The [cluster template](#cluster-template)'s settings. Left empty, no template is made and the report says so.                                                          |
| `connections`     | `{}`                                                       | Where [connected providers](#connecting-a-provider) are kept: `stateRoot` (`/var/lib/aster/providers`), a directory the serve's user can write, and `vault` (`aster`). |
| `refreshSchedule` | `""`                                                       | A cron expression: refresh every cluster, with its drift report, on this schedule. `off` removes it. Empty leaves it as it is; there is none by default.               |

### What it creates

| Behavior                      | Type                               | Holds                                                                                                                              |
| ----------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| each `providers` entry's name | the entry's type                   | The entry's settings. Created through `runModel` by type, which saves the definition and runs `capabilities` once.                 |
| `aster-size-<name>`           | `@ehazlett/aster/size-class`       | CPU, memory and disk of one class. `ensure` records which providers' limits cover it.                                              |
| `aster-vault-<purpose>`       | `@ehazlett/aster/vault-ref`        | The vault's name for one purpose, and whether it exists. It never reads, writes or records a value.                                |
| `aster-ssh-key-policy`        | `@ehazlett/aster/ssh-key-policy`   | One Ed25519 key per cluster, in the vault `aster-vault-ssh-keys` names, under the key `keyPattern` makes. Names only, never a key. |
| `aster-revisions`             | `@ehazlett/aster/revisions`        | Every cluster's desired revisions (see [Desired revisions](#desired-revisions)). No settings; created through its `summary`.       |
| `aster-providers`             | `@ehazlett/aster/providers`        | Where connected providers are kept (see [Connecting a provider](#connecting-a-provider)). Created through its `look`.              |
| `aster-cluster-template`      | `@ehazlett/aster/cluster-template` | Only with `template`: the settings every cluster the wizard creates shares. Created through its `check`.                           |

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

### The drift report on a schedule

Off by default. This opts in:

```sh
swamp workflow run @ehazlett/aster/aster-setup \
  --input 'refreshSchedule=0 6 * * *'
```

The input takes a cron expression of five numeric fields, without quotes of its
own; the `schedule` record says `refused` for anything else. Setup writes
`workflows/workflow-aster-scheduled-refresh.yaml` into the repo, a workflow with
that schedule that runs `aster-fleet-refresh` and nothing else: it only reads
the clusters and records what it found. **Nothing else of Aster is ever
scheduled**: a repair, a rotation and every other operation is started by a
person. No workflow in this package has a schedule.

- The file is Aster's while it is as Aster wrote it. One that someone edited, or
  that was there already, is `kept`, never overwritten and never removed.
- A serve runs schedules unless it is started with `--no-schedule` (or has
  `schedule: false`); it reads the file when it starts. Scheduled runs run as
  serve's `scheduler`, which needs the view grants of
  [Grants for operators](#grants-for-operators).

### What is still missing

The `missing` record and the report list, each with how to fix it:

- a swamp build older than the tested one, or an app platform below 1.11;
- a federation role other than `hub`, with the two manual steps;
- a behavior that `differs`, is a `conflict` (same name, another type), was
  `skipped`, is `incomplete` or `failed`;
- no provider behavior at all, or an installed provider type without one;
- a size class no provider's limits cover;
- a vault that does not exist;
- no cluster template: the app shows clusters but cannot create them;
- a packaged theme that was `kept` (its id holds someone else's theme) or
  `skipped` (swamp serves at most 12 themes per repo), both optional;
- no `themes` record (the `themes` step never ran).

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

| Field         | Rule                                                                                                                                                                                                 |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment` | Lowercase name, 1 to 41 characters. Fixed after the cluster's first revision                                                                                                                         |
| `name`        | The cluster's name in its identity (its machines' names). Same rule, fixed                                                                                                                           |
| `topology`    | `standalone`: one serve, `local` execution, no pools. `distributed`: 1 to 8 pools; `execution` is `remote-only` unless `local` is given                                                              |
| `schedules`   | `true`: the cluster's serve runs the schedules of its workflows. Left out, none starts by itself                                                                                                     |
| `activity`    | `true`: the serve keeps an audit log of 30 days, which its dashboard shows as **Activity**. The dashboard comes with a public address; without one, `swamp audit log --server` reads it              |
| `provider`    | A provider behavior. Fixed after the first revision                                                                                                                                                  |
| `serve`       | `{sizeClass}` or `{cpus, memoryMb, diskGb}`                                                                                                                                                          |
| `workerPools` | `{name, replicas, labels}` and, as for `serve`, `sizeClass` or `cpus`, `memoryMb` and `diskGb`: names up to 30 characters, unique; 8 replicas in all; 15 labels at most; `pool` is the cluster's own |

**The catalog check.** A `sizeClass` is an Aster size class
(`aster-size-<name>`, from `aster-setup`). Every size, resolved, is held to the
provider's newest `capabilities` record: within its `limits`, and covered by one
of its size classes when it lists any. A refusal is the method's error, one line
naming the field
(`catalog: spec.serve needs 8 CPUs, ...; provider lab-vms makes at most
4 CPUs, ...`),
and records nothing. The cluster checks the live catalog again on every plan and
apply. After changing a provider's limits, run its `capabilities` method, so
that the record has them; the cluster template's entry for it has its own
`limits`. A spec equal to the authoritative revision makes no new revision.

A cluster its operator made before its first revision has its environment and
name already. When it has a `plan` record, the first `propose` refuses a spec
whose environment and name do not give the serve machine's name in it: a wrong
first revision could never be corrected.

Two clusters may not share an `environment` and `name`: their machines would
have the same names. `propose` refuses a spec whose pair is another present
cluster's.

### Records (the app's contract)

On `aster-revisions`; `<cluster>` is the cluster behavior, `<n>` the revision.

| Spec            | Name                      | Holds                                                                                                                                                                                                            |
| --------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `revision`      | `revision-<cluster>-<n>`  | `cluster, revision, state, spec, resolved, desired, digest, catalog, previous, proposedAt`. Written once                                                                                                         |
| `authoritative` | `authoritative-<cluster>` | `cluster, revision, digest, state, since`: the revision the workflows act on                                                                                                                                     |
| `staged`        | `staged-<cluster>`        | `cluster, revision, digest, desired, build, runId, stagedAt`: what the last workflow handed the cluster                                                                                                          |
| `plan`          | `plan-<cluster>-<n>`      | `cluster, revision, digest, runId, environmentRunId, status (planned, refused, failed), reason, fingerprint, proposal, plannedAt`                                                                                |
| `run`           | `run-<cluster>-<runId>`   | `cluster, revision, digest, runId, environmentRunId, kind, status, outcome, request, phase, reason, fingerprint, simulated, startedAt, finishedAt`                                                               |
| `observation`   | `observation-<cluster>`   | `cluster, revision, observedAt, runId, inspection, drift, backups`: written only by refresh                                                                                                                      |
| `target`        | `target-<cluster>`        | `cluster, made, checkedAt`: whether a cluster to destroy has a behavior, or only desired state                                                                                                                   |
| `destroyPlan`   | `destroy-plan-<cluster>`  | `cluster, runId, status (planned, nothing), fingerprint, plan, plannedAt`: the newest reviewed destroy plan; `plan` is the cluster's own `destroyPlan` record                                                    |
| `review`        | `<kind>-plan-<cluster>`   | `cluster, kind (scale, upgrade, rotate), revision, digest, runId, status (planned, nothing, refused, failed), reason, fingerprint, plan, plannedAt`: the newest plan of each; `plan` is the cluster's own record |
| `certify`       | `certify-<cluster>`       | `cluster, status (issued, kept, waiting, skipped, failed), address, reason, at`: what the apply's `certify` step did with the member certificate                                                                 |
| `summary`       | `summary`                 | `clusters, at`: how many clusters have revisions. Written by `summary`, which setup runs to create the behavior                                                                                                  |

`state` is `absent` for a revision `retire` writes from a reviewed destroy plan
(its `spec` and `resolved` are null); plan and apply refuse one. `proposal` and
`inspection` are the cluster's own `plan` and `inspect` records. A run record is
written `running` when the apply starts, with the run ID to follow, and again
with the outcome when it ends. `environmentRunId` is the environment run a plan
or apply was part of, or null (records from before environments have none).
`drift` and `backups` are the cluster's own records of the same refresh, or null
when it made none.

**A run's `kind`** is `apply`, `scale`, `repair`, `backup`, `restore`,
`upgrade`, `rotate` or `destroy`. Its `status` says what a person can do next,
and `outcome` keeps the cluster's own word:

| `status`             | Means                                                                                                                                                                                                                |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `running`            | Under way, or cut off before it wrote an outcome (its workflow run says which)                                                                                                                                       |
| `verified`           | It did what was asked. An upgrade that went back is one only when it was asked to (`back`)                                                                                                                           |
| `pending`, `blocked` | It stopped part way and is still open. The same request goes on with it; until then the cluster may refuse the others                                                                                                |
| `refused`            | Nothing was done: a stale plan, a busy cluster, another operation open                                                                                                                                               |
| `failed`             | Over, and it did not do what was asked: `rolled-back`, `reverted`, `unchanged`, `partly`, or `stored` with the serve down. Also a run that recorded no verdict of its own, such as a backup that the cluster refused |

`request` is what was asked beyond the plan: `back` of an upgrade, `backup` and
`newMachine` of a restore, `kinds` of a rotation, `admins` and `collectives` of
a public address.

### The workflows

| Workflow                     | Inputs                                                                          | Does                                                                                                                                                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aster-cluster-plan`         | `cluster`, `revision`, `environmentRun`                                         | `stage` (the revision must be authoritative; 0 means whichever is), the cluster's `revise` and `plan`, `recordPlan`. Fails unless planned                                                                                                                |
| `aster-cluster-apply`        | `cluster`, `revision`, `fingerprint`, `environmentRun`, `admins`, `collectives` | `stage` and a `running` run record, `revise`, the steps of `@ehazlett/swamp/cluster-apply` as they are (so every phase records this run's ID), `recordApply`. Fails unless verified. With `admins`, `aster-cluster-public` then runs as a run of its own |
| `aster-cluster-refresh`      | `cluster`, `expiresWithinDays`                                                  | View only: the cluster's `inspect`, its drift report (`driftLook`, `drift`; credentials that end within 14 days unless told otherwise) and its `backups`, then `observe`. Writes no desired state                                                        |
| `aster-fleet-refresh`        | `expiresWithinDays`                                                             | View only: `aster-cluster-refresh` of every present cluster, three at once                                                                                                                                                                               |
| `aster-cluster-create`       | `cluster`, `spec`                                                               | The template's `checkNames`, `propose`, the template's `create`, then `aster-cluster-plan`'s steps on the new revision. Fails unless planned                                                                                                             |
| `aster-cluster-scale-plan`   | `cluster`                                                                       | View only: `stage`, `revise`, the cluster's `scalePlan`, `recordReview`                                                                                                                                                                                  |
| `aster-cluster-scale`        | `cluster`, `fingerprint`                                                        | `stage`, `revise`, the steps of `cluster-scale`, `recordRun`                                                                                                                                                                                             |
| `aster-cluster-repair`       | `cluster`, `fingerprint`                                                        | `begin`, the steps of `cluster-repair`, `recordRun`. The fingerprint is the drift report's of the last refresh                                                                                                                                           |
| `aster-cluster-backup`       | `cluster`                                                                       | `begin`, the cluster's `backup`, `recordRun`                                                                                                                                                                                                             |
| `aster-cluster-restore`      | `cluster`, `backup`, `newMachine`                                               | `begin`, the steps of `cluster-restore`, `recordRun`                                                                                                                                                                                                     |
| `aster-cluster-upgrade-plan` | `cluster`, `build`                                                              | View only: `stage`, `revise` with the build, the cluster's `plan`, `recordReview`. No build: the template's `stable`                                                                                                                                     |
| `aster-cluster-upgrade`      | `cluster`, `fingerprint`, `back`                                                | `begin`, the steps of `cluster-upgrade`, `recordRun`                                                                                                                                                                                                     |
| `aster-cluster-rotate-plan`  | `cluster`, `kinds`                                                              | View only: the cluster's `rotatePlan`, `recordReview`                                                                                                                                                                                                    |
| `aster-cluster-rotate`       | `cluster`, `fingerprint`, `kinds`                                               | `begin`, the steps of `cluster-rotate`, `recordRun`. The kinds the plan was made for                                                                                                                                                                     |
| `aster-cluster-public`       | `cluster`, `admins`, `collectives`                                              | `begin`, the steps of `cluster-public`, `recordRun`. See [A public address](#a-public-address)                                                                                                                                                           |
| `aster-cluster-private`      | `cluster`                                                                       | `begin`, the step of `cluster-private`, `recordRun`                                                                                                                                                                                                      |
| `aster-cluster-destroy-plan` | `cluster`, `finalBackup`, `backups`                                             | View only: `findTarget`, the cluster's `destroyPlan` with what to keep, then `recordDestroyPlan`. Removes nothing. A cluster whose create was refused has no behavior to ask: its plan is `nothing`                                                      |
| `aster-cluster-destroy`      | `cluster`, `fingerprint`                                                        | `retire` (the fingerprint must be the newest destroy plan's; desired goes `absent`), the steps of `@ehazlett/swamp/cluster-destroy` as they are, `recordDestroy`. Fails unless verified, or `pending` (what is left: plan and destroy again)             |
| `aster-cluster-purge`        | `clusters`, `backups`                                                           | The template's `purge`, then that of `aster-revisions`: deletes what is left of destroyed clusters. See [Deleting destroyed clusters](#deleting-destroyed-clusters)                                                                                      |

`environmentRun` is set only by the environment workflows. Every operation fails
unless its run is `verified`.

**The lifecycle operations** are the cluster package's workflows, step for step,
between Aster's first step and its record; that package's README says what each
does and refuses. The files are generated from them:
`deno run --allow-read --allow-write gen_workflows.ts`, and a test holds them to
it.

- **Review, then run.** A plan writes a record with a fingerprint and changes
  nothing at the cluster; the run takes that fingerprint, and the cluster
  refuses it once anything the plan says is different. A repair is reviewed from
  the refresh's drift report, a restore from its list of backups.
- **Scale** changes the cluster to its authoritative revision, so desired state
  comes first: `propose` the new pools, then plan and scale. The other
  operations keep the revision they find.
- **Upgrade** goes to the build named in its plan, and going back loses the runs
  the member made on the new build. An older build than the cluster runs is
  never planned.
- One operation at a time: while one is open the cluster refuses the others, and
  each says why.

```sh
swamp behavior run aster-revisions propose --input cluster=ci --input-file spec.yaml
swamp workflow run @ehazlett/aster/aster-cluster-scale-plan --input cluster=ci
swamp data query 'model("aster-revisions") && name == "scale-plan-ci"' --select content
swamp workflow run @ehazlett/aster/aster-cluster-scale --input cluster=ci \
  --input fingerprint=<the plan's>
```

`aster-cluster-apply` runs one more step than the cluster's own apply: `certify`
on `aster-revisions`, after `ensure` and before `bootstrap`. For a cluster the
template made, it names the serve machine's provider address in the member
certificate (the address is known only once the machine exists); for any other
cluster it records `skipped` and changes nothing. It never fails the apply: a
certificate it could not issue is a `failed` record, and bootstrap goes on with
the files there.

**The narrow destroy.** Plan and destroy are separate runs, and separate grants.
The destroy acts only on the plan it names, and refuses a plan that is not the
newest or no longer matches the cluster. It removes only the machines the
cluster owns (the serve and the workers its journal binds, through the
provider's `deleteMachine`), revokes the worker tokens and the federation
member, and keeps the state directory and the cluster's records. The plan says
what else is kept: `finalBackup` (left out: a live member is backed up first, a
simulated one has nothing to back up) and `backups` (`keep`, or `delete` the
earlier ones; the final one always stays). A plan the cluster would refuse
records its `refusals`, and `retire` refuses it before desired state changes;
when the cluster refuses the destroy itself, the revision before it is
authoritative again. It never touches shared infrastructure or this Hub. A
repeat of a finished destroy plans `nothing` and changes nothing.

The cluster's `revise` refuses what `reconfigure` refuses: a revision that would
change the serve's size, provider or identity (a serve is not resized in place),
pools on a cluster without the `workers` setting, and anything while an apply
holds the claim. The plan record keeps the reason. When the cluster's plan step
itself fails, the record is `failed` with the cluster's own reason, such as
`machine below the requested size: build-0`; an environment's plan has the same
reason in the cluster's row. Only when the cluster recorded none for that run
does it say to read the run's plan step.

## A public address

A cluster can have an address on the internet: people open the dashboard of its
serve there and sign in with Swamp Club. It is off unless someone asks for it,
per cluster.

What it takes, once per Hub:

- a provider whose `capabilities` record lists `public-address`. The provider
  brings the name and the certificate: with Nox, its default domain. One that
  cannot give addresses does not list it, and the switch stays off. Run
  `aster-setup` again after it: the wizard reads the record. Setup mentions it
  when no provider offers addresses, and counts nothing as missing;
- the shared Swamp Club key (`memberToken`) with the scopes `serve:*` and
  `oauth:manage`: see [The Swamp Club key](#the-swamp-club-key). Without them
  the address is refused before the cluster is touched. The create form asks for
  this as soon as a public address is chosen, and a key that will not do comes
  with the commands for a new one.

```sh
swamp workflow run @ehazlett/aster/aster-cluster-public --input cluster=ci \
  --input 'admins=["alice","bob"]' --input 'collectives=["example-team"]'
swamp workflow run @ehazlett/aster/aster-cluster-private --input cluster=ci
```

Should the cluster's serve ask for a person's approval, its record `public` has
the link and the code, and the app shows both. `admins` have every right on the
cluster's serve, `collectives` may sign in and read. The cluster package's
README ("A public address") says what each step does, and what is put back when
one fails.

For a new cluster `aster-cluster-apply` takes the same two inputs and opens the
address once the cluster is verified. An address that does not open is a failed
`public` run; the cluster stays, and its apply stays verified.

## The Swamp Club key

Every cluster's serve runs with one key of a Swamp Club collective, from the
Hub's vault. It needs the scopes `serve:*` and `oauth:manage`. Make it on a
computer where `swamp auth login` signed you in, as an owner or admin of the
collective, and where you may write to the Hub's vault. The key is not shown:

```sh
HUB=wss://YOUR-HUB
COLLECTIVE=YOUR-COLLECTIVE
jq --version >/dev/null &&
KEY=$(swamp auth token create --collective "$COLLECTIVE" --scopes 'serve:*,oauth:manage' --name aster-clusters --json) &&
printf %s "$KEY" | jq -j .key | swamp vault put aster member-club --server "$HUB" --yes &&
printf %s "$KEY" | jq -j .signinToken | swamp vault put aster member-signin --server "$HUB" --yes
unset KEY
```

`club-key.sh` does the same with more checks: it asks first, finds your
collective, and says what is left when it stops half way:

```sh
curl -fsSLO https://raw.githubusercontent.com/ehazlett/swamp-extensions/main/extensions/models/aster/club-key.sh
sh club-key.sh --server wss://hub.example.com --collective example-team
```

It asks before it replaces the key in the vault (`aster/member-club` and
`aster/member-signin`, or `--vault`, `--club` and `--signin`), never shows it,
and makes none when it could not store it. New clusters use the new key. One
that is there gets it when it is given a public address, or by a rotation of
`swamp-club`. The old key works until you revoke it: do that once every cluster
has the new one (`swamp auth token list` and `revoke`).

## Environments

An environment is several independent clusters planned and applied together. It
is derived, not kept in a list of its own: it is every cluster whose
authoritative revision names it in `spec.environment` and is `present`. Each
cluster keeps its own serve, queue, member at the Hub, claim and runs. None
takes over for another.

```sh
# Three clusters, each a serve with 2 workers: 9 machines.
swamp workflow run @ehazlett/aster/aster-environment-create \
  --input-file examples/environment.yaml
swamp workflow run @ehazlett/aster/aster-environment-apply \
  --input environment=demo \
  --input fingerprint=<the environment plan record's fingerprint>
# Some clusters did not verify: run it again.
swamp workflow run @ehazlett/aster/aster-environment-apply \
  --input environment=demo
```

[`examples/environment.yaml`](examples/environment.yaml) names a provider
behavior `lab-vms` and the size class `small`; use your own.

| Workflow                   | Inputs                       | Does                                                                                                                                                                                       |
| -------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `aster-environment-create` | `environment`, `clusters`    | `proposeEnvironment`, the template's `createEnvironment`, then the jobs of `aster-environment-plan` over the whole environment. Fails unless every cluster is planned                      |
| `aster-environment-plan`   | `environment`                | View only: `selectEnvironment`, one `aster-cluster-plan` run per cluster, `settleEnvironment`. Fails unless every cluster is planned                                                       |
| `aster-environment-apply`  | `environment`, `fingerprint` | `selectEnvironment` (pins each cluster's revision), one `aster-cluster-apply` run per cluster, `settleEnvironment`. Fails unless every cluster is verified, once every outcome is recorded |

- `clusters` is a list of 1 to 16 `{cluster, spec}`: the cluster's behavior
  name, and [its spec](#the-spec), where `environment` may be left out. Every
  spec is checked before any revision is written; a refusal lists each cluster
  refused.
- At most 3 clusters run at once; the others wait their turn.
- A cluster that fails stops, changes and rolls back no other.
- **Retry is the same command, without `fingerprint`.** Every cluster is applied
  again; a machine that is there and is the cluster's own is reused. A
  fingerprint covers the machines a cluster had when it was planned, so the
  reviewed plan is stale (`blocked`, `stale plan`) for each cluster its apply
  changed. To review again first, plan again.
- **A reviewed plan.** With `fingerprint`, each cluster is held to the revision
  and the cluster fingerprint of that environment plan. One that changed since,
  was not planned, joined later or is no longer present is `refused` alone; the
  others go on. A fingerprint no plan of the environment has starts nothing.
- Two applies of one environment at once are safe: a cluster takes one apply at
  a time, and the other run records it as `refused` or `blocked`.
- A changed spec of a cluster that exists is planned like any other revision:
  the template leaves the cluster as it is, and its `revise` takes the change or
  refuses it with the reason. This holds for `aster-cluster-create` too.
- A cluster the template refuses to create (such as one its operator made) is
  `refused` in the plan with the reason. Propose a new spec for an operator-made
  cluster with `propose`.

### Environment records (the app's contract)

On `aster-revisions`; `<runId>` is the environment workflow's run.

| Spec                  | Name                                     | Holds                                                                                                                                                          |
| --------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environmentProposal` | `environment-proposal-<environment>`     | `environment, clusters[] {cluster, revision, changed}, proposedAt`: what the last `proposeEnvironment` took                                                    |
| `environmentPlan`     | `environment-plan-<environment>-<runId>` | `environment, runId, status (planning, planned, partial, failed), fingerprint, clusters[], startedAt, finishedAt`                                              |
| `environmentRun`      | `environment-run-<environment>-<runId>`  | `environment, runId, status (running, verified, partial, failed), fingerprint, clusters[], startedAt, finishedAt`. `fingerprint`: the reviewed plan's, or null |

Both are written when the clusters are selected and again when the run settles.
`verified` (or `planned`) is every cluster, `partial` some, `failed` none. A
cancelled workflow may settle while its clusters still stop: a cluster that
records its end later settles the apply's record again. If the serve goes away
before that, the record stays `running` (or `planning`), and the workflow run
says how it ended.

Each of `clusters[]`, in both:
`cluster, revision, digest, runId, status,
reason`. `runId` is the cluster's own
run (`run-<cluster>-<runId>`, its history and logs), null when none started.
Until the run settles, follow a cluster by its `run` record whose
`environmentRunId` is this run.

| `status` of a cluster                      | Means                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `waiting`                                  | Selected; the environment run has not settled                                                                |
| `planned`                                  | Plan only: planned, with `fingerprint` (the cluster's own) and `machines[] {name, vmName, action}`           |
| `verified`, `pending`, `blocked`, `failed` | As the cluster's own record says. `failed` also when its run ended without recording an outcome              |
| `refused`                                  | Nothing was applied: a changed plan, a revision no longer authoritative, or the cluster refused the revision |
| `not_started`                              | It was selected and has no run: read the environment's run                                                   |

A cluster in `environmentRun` also has `phase` (the last one it recorded),
`planFingerprint`, `simulated` and
`machines[] {name, vmName, providerIdBefore, providerId, result}`, the serve
(`serve`) and each worker (`<pool>-<ordinal>`) its revision asks for:

| `result`  | Means                                                                      |
| --------- | -------------------------------------------------------------------------- |
| `reused`  | It was there before the run (or being made by an earlier one) and still is |
| `created` | This run made it                                                           |
| `pending` | Its create was accepted, and not seen to end: apply again picks it up      |
| `missing` | The provider has none, or one that is not the machine this cluster had     |

The provider IDs are what the provider last recorded, not a fresh look: refresh
a cluster for that. `result` says whether the machine is there, not that the
apply went on: a cluster that refused a machine (another size, someone else's)
is `blocked`, and its `reason` says why and names the worker. A reason that
names no worker is about the serve's machine.

## Dashboard themes

The package carries ten dashboard themes converted from glyph's built-in themes
(2099, Default as "Aster Default", Catppuccin, Dracula, Gruvbox, Nord, One Dark,
Rosé Pine, Solarized, Tokyo Night), each with a light and a dark palette, in
`dashboard-themes/aster-<id>/theme.yaml`. swamp reads themes only from the
serve's repo (`<repo>/dashboard-themes/`), never from a package, so the `themes`
step (run by `aster-setup`, or alone with
`swamp behavior run aster-setup themes`) writes them there. Viewers pick them
from the sidebar's theme picker.

- **Nobody else's theme is touched.** A missing folder is written. A folder
  whose `theme.yaml` is one Aster wrote and nobody changed since (its last line
  is the SHA-256 of the rest) is brought up to date. Anything else under that id
  is `kept`, and no other file in a folder is changed. To change an Aster theme,
  copy its folder to a new id and edit the copy.
- **No `default` and no `locked`.** With several themes and no default, swamp's
  own look stays what everyone sees first.
- **At most 12.** swamp serves at most 12 themes per repo, by id; a theme that
  would push the repo past 12 is `skipped`, so none of the repo's own themes
  stops being served.

**Where they come from.** `theme_sources/` is a byte-for-byte copy of glyph's
`internal/themes/builtin/*.json`. `theme_convert.ts` completes each glyph
variant the way glyph does (its `complete`, ported and checked against glyph's
own output), maps it onto swamp's colour tokens and writes the theme files and
`themes_packaged.ts` (the same themes as a module, which the method writes from:
a running behavior cannot read package files). A theme with only a dark variant
shows it in both modes, as glyph does. Nothing reads glyph at runtime.

```sh
# refresh from a glyph checkout, then regenerate
deno run --allow-read --allow-write --allow-run \
  extensions/models/aster/theme_convert.ts --glyph /data/glyph
```

| swamp token                                               | glyph colour                                                        |
| --------------------------------------------------------- | ------------------------------------------------------------------- |
| `bg`, `surface`, `surface-inset`, `surface-hover`         | `surface-0`, `surface-1`, `surface-2`, `surface-3`                  |
| `border`, `border-strong` (`border-subtle` halfway to bg) | `line`, `line-strong`                                               |
| `text-1`, `text-2`, `text-3`                              | `fg`, `fg-dim`, `fg-faint`                                          |
| `accent`, `accent-hover`, `on-accent`                     | `primary`, `primary-hover`, `surface-0` (glyph's button text)       |
| `sidebar-*`                                               | glyph's sidebar: `surface-1` with the text tiers and `primary`      |
| `success`, `warning`, `danger`, `info`                    | `success`, `warning`, `error`, `accent-base`                        |
| `running`, `cancelled`                                    | the second tile hue (glyph's purple), `fg-faint`                    |
| each `-bg`, `accent-subtle`, `sidebar-active`             | the base colour at glyph's tint (14% dark, 12% light) over the page |
| `chart-bar-1/2/4/5`, `chart-grid`, `chart-label`          | success, error, running, cancelled, `line`, `fg-faint`              |

**Contrast.** Every theme meets WCAG in both modes: 4.5:1 for `text-1/2/3` on
`bg` and `surface`, `on-accent` on `accent`, each status colour on its `-bg` and
on `surface`, the sidebar text on `sidebar-bg` and `chart-label` on `surface`;
3:1 for the chart bars on `surface`. glyph's own floor is lower for some (4.0
for `fg-faint`, 3.0 for status colours, against the page only), so where a glyph
colour falls short the converter moves it just far enough (text toward the text
colour, status, chart and `on-accent` colours toward white or black, keeping
their hue) and lists each change, with the ratio it had, at the top of that
theme file. `themes_test.ts` checks the rules, swamp's theme.yaml schema, that
the committed files are what the converter makes of `theme_sources/`, and (when
a glyph checkout is at `GLYPH_DIR` or `/data/glyph`) that `theme_sources/` still
matches glyph.

## Cluster template

One behavior, `aster-cluster-template` (type
`@ehazlett/aster/cluster-template`), holds what every cluster the wizard creates
shares: where state goes, the Hub, the member token, the TLS vault, the swamp
release profiles and each provider's operator entry. Its `create` makes the
`@ehazlett/swamp/cluster` behavior for one cluster (through `runModel` by type,
so the app needs no grant to create behaviors) and runs its `initialize` from
the cluster's authoritative revision. Every rule of the spec stays in `propose`;
every rule of the cluster stays in the cluster's `initialize`. Their refusals
come back as written.

```sh
swamp workflow run @ehazlett/aster/aster-setup \
  --input 'template:json={"stateRoot":"/var/lib/aster/clusters",
    "live":false,"hub":"https://hub.example:8443","hubName":"aster",
    "memberToken":{"club":{"vault":"aster","key":"member-club"},
      "signin":{"vault":"aster","key":"member-signin"}},
    "tlsVault":"aster","profiles":{"stable":"<swamp release>"},
    "providers":{"lab-vms":{"baseUrl":"...","project":"...","network":"...",
      "image":"debian-13","credentialRef":"vault:aster/lab-api",
      "limits":{"cpus":4,"memoryMb":8192,"diskGb":64}}}}'
```

| Setting             | Is                                                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stateRoot`         | Absolute; each cluster's state directory is `<stateRoot>/<cluster>`                                                                                       |
| `live`              | The cluster package's live mode; false runs the simulation                                                                                                |
| `hub`, `hubName`    | The Hub members join, and its name                                                                                                                        |
| `federation`        | Live only: the `@ehazlett/swamp/federation` behavior on this Hub                                                                                          |
| `layout`, `workers` | Passed to each cluster as they are (the cluster README). Without `workers` (`{behavior}`, a worker behavior), only standalone clusters can be made        |
| `memberToken`       | Vault references of the shared member Club token: `club` and `signin`                                                                                     |
| `tlsVault`          | Where each cluster's member TLS files go: `<cluster>-key`, `-cert`, `-ca`, `-ca-key`                                                                      |
| `profiles`          | Swamp release by profile name                                                                                                                             |
| `providers`         | Each provider behavior's operator entry, by the behavior's name. A [connected](#connecting-a-provider) one needs none; a spec naming any other is refused |

`create` makes the member's TLS files when none of the four is there: a CA for
the cluster and a certificate for `localhost` and `127.0.0.1`, signed by it. A
partial set, or a certificate that CA did not sign, is refused and nothing is
replaced. The apply's `certify` adds the serve machine's address later.

A new cluster's member at the Hub is `<cluster>_member`; one made before keeps
the member name it has. The Hub takes a member's name only once, so the next
cluster of a destroyed cluster's name is `<cluster>_m2`, then `<cluster>_m3`.
The Hub keeps a behavior by each member's name, also of a removed one, and swamp
makes no cluster by a name that a behavior has. No cluster name has a `_`, so a
member never takes one. `checkNames` refuses a name that another behavior has,
before a spec is recorded. When that is an old member of the same name, already
removed, `swamp behavior delete <name>` frees it. A cluster of that name in
another state directory is refused too. A repeat with the same revision changes
nothing; `create` records `cluster-<name>` with what it made.
`createEnvironment` does the same for several clusters in one call: one that is
refused says why in `environment-<environment>` and stops no other.

### Deleting destroyed clusters

A destroy that removed everything goes on to delete what is left of the cluster:
its records, its vault keys, its state directory, and its member at the Hub, so
swamp's own fleet map lists it no more either. One whose plan keeps a backup
stays listed, as removed, with its records and keys; only its member goes. One
that the template did not make stays listed too, with all of it.
`aster-cluster-purge` deletes such a cluster for good, one or many:

```sh
swamp workflow run @ehazlett/aster/aster-cluster-purge \
  --input 'clusters=["demo"]'
```

- The template's `purge` deletes every record of the cluster's own (its
  `forget`), the vault keys made for it (`<cluster>-key`, `-cert`, `-ca`,
  `-ca-key`, and its members' `backup-` and `trust-` keys), and what is in its
  state directory. An empty `<cluster>.destroyed-<n>` stays: it counts the
  members the name had, and the Hub takes none of their names again. Of a
  cluster the template did not make, only its records go.
- The member's record goes through `forgetMember` of the Hub's
  `@ehazlett/swamp/federation` behavior, which takes only a removed member.
  swamp keeps one for good otherwise. Its credential is refused after this too.
- Then `purge` of `aster-revisions` deletes its revisions, plans and runs. The
  cluster is listed no more, and its name starts again at revision 1. The
  records of every environment that no cluster is left of go with them.
- A cluster that is not destroyed, or whose destroy has not finished, is
  refused. So is one with backups that were kept, unless `backups=true` deletes
  them too. The others are deleted, and the run fails with the reasons. A run
  that stopped goes on when it is started again.

The cluster's behavior stays, without a record: a running serve lets no method
delete one. The next cluster of the name uses it again, and
`swamp behavior delete <name>` deletes it. What the provider, the worker
behavior and the SSH fleet recorded of its machines is theirs and stays, as do
the runs of Aster's workflows, which `swamp run gc` deletes.

`check` (setup's create method) checks that each named provider has a
capabilities record, that the vaults exist, and that live mode names a
federation behavior.

`checkKey` asks Swamp Club what the shared key (`memberToken`'s `club`) may do
and records `key`: `fits`, `refused` with the reason, or `unknown` when Swamp
Club gave no answer. It never shows the key. The app runs it for a new cluster
with a public address: a refused key stops the form, an unknown one does not.

## The app

Every link is a dashboard address, so a view survives a reload and opens in a
new tab.

**Map** (`/`): the Hub, each cluster that is or is to be, grouped by
environment, and each pool with its workers.

- A cluster's card says how it is doing in one phrase (`Running`,
  `1 worker missing`, `Upgrading`) and how many of its machines run. The panel
  beside the map shows the one selected: first the one that needs someone, else
  one with an operation under way.
- A worker is running, down, missing, not there yet (planned, coming up, or an
  operation is making it) or not wanted. What is not there has a dashed outline,
  and so has the line to its pool; an operation's lines move, unless the viewer
  asked for reduced motion.
- With more than 6 clusters, a healthy one shows its workers once selected. A
  pool draws 12 places, those in trouble first, and counts the rest.
- The Hub's card counts the members online; without `read` on
  `access:swamp/federation` it says that they were not read.
- Removed clusters are only counted: the table lists them. A narrow screen gets
  a list of the clusters in place of the map.

**Table** (`/table`): one row per cluster, from every `@ehazlett/swamp/cluster`
behavior with records and every cluster `aster-revisions` names. Removed
clusters are left out until **Show removed** is on (`/table/removed`).

| Column   | From                                                                                                                                                                                                                                                                          |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desired  | the authoritative revision's state (`present`, `absent`) and number; empty before the first revision                                                                                                                                                                          |
| Topology | the authoritative spec's; before a revision, the cluster's plan (no workers: standalone)                                                                                                                                                                                      |
| Status   | the newer of Aster's run record and the cluster's newest `apply` record; else `planned`, a refused or failed plan, or `proposed`. An operation other than an apply is named beside it; a backup, and one that was refused, do not count. A running one links to its operation |
| Serve    | observed/desired serves                                                                                                                                                                                                                                                       |
| Workers  | observed/desired workers, over every pool                                                                                                                                                                                                                                     |
| Provider | the provider the cluster selected                                                                                                                                                                                                                                             |
| Updated  | the newest record of the cluster                                                                                                                                                                                                                                              |

**Cluster details** (`/clusters/<name>`): how the cluster is doing, when it was
last checked, and **Refresh** (runs `aster-cluster-refresh`: inspect, drift
report and backups), **Change** and **Destroy**. While an operation runs, a bar
says so and **Show progress** follows it. One that stopped part way is on top:
why, **Go on with** it (the same request), and for an upgrade **Go back**, which
says what is lost and has to be accepted. A run that was cancelled counts once
its history says it ended. A destroyed cluster offers **Create it again**, and
**Delete**, which [deletes what is left of it](#deleting-destroyed-clusters).

- **Overview**: every machine with its state and size, the cluster's health and
  its latest runs. A machine's state is from the newest of Aster's refresh
  (`observation-<cluster>`), the cluster's own `inspect` record and its newest
  apply. The Hub check-in is the member the cluster recorded
  (`federation.member.list`, which needs `read` on `access:swamp/federation`):
  `online`, `stale`, `offline`, `removed`, missing or not joined yet. Revision,
  member and where each pool's test job ran are under **Technical details**.
- **Maintenance**: a line for each part that is looked after, with how it is
  now, in the warning color when it needs someone. A line opens its dialog:
  - Workers: **Change workers**, or **Check against its spec**, and what it
    would do with every worker before it is started.
  - Swamp build: what the cluster runs, and a check of an upgrade to a build
    (empty: the template's) before **Upgrade**.
  - Backups: the last refresh's list, **Back up now**, and **Restore one**,
    which says what is lost before it can be started.
  - Credentials: when each ends (`ok`, `soon`, `expired`), and a check of a
    rotation: what it replaces, skips and restarts, then **Rotate**.
  - Public address: open or copy it, change who gets in, or remove it.
  - Repair: the last refresh's findings, each with what to do about it, and a
    repair while the report is current and there is something it can do.
- **Runs**: Aster's operations and plans of the cluster, each opening its
  progress.

A plan from before the last change, or of another revision, is not offered:
check again.

While a cluster is created, changed or destroyed, the stage under way also says
what is being done right now, such as `Provisioning an address in the provider`
or `Taking the serve out of the Hub`. The run's log keeps the lines.

Creating, changing and destroying a cluster, and each line of Maintenance, open
in a dialog over the page one is on, and so does the progress of what they
start. Closing a dialog stops nothing that runs. A click beside it does not
close it.

**New cluster** (`/new`), in two steps:

1. The cluster's name, its environment (one there is, or a new one), its
   provider, the size of the serve, the number and size of its workers, and
   whether it gets a public address. The name of a destroyed cluster can be used
   again once its destroy has finished. **More worker pools and labels** gives
   pools with names, sizes and labels. Without a worker the cluster is
   standalone. A size is one of the classes or your own CPU, memory and disk. A
   class over the limits in the provider's catalog cannot be chosen and says
   why. The catalog is as old as the provider behavior's last `capabilities`
   run: a size of your own is only marked, and the behaviors decide. A public
   address takes the Swamp Club usernames that get every right, and collectives
   that may look.
2. **Review**: the plan is made at once, with its progress, and makes no
   machine. **Create cluster** starts `aster-cluster-apply` with the reviewed
   revision and fingerprint (a newer plan refuses it) and goes on to its
   progress.

For a new cluster the review runs `aster-cluster-create`. **Change**
(`/new/<cluster>`) starts from the cluster's newest spec; the size of its serve
is fixed, and its public address is under Maintenance. It runs `propose`, then
`aster-cluster-scale-plan` if the cluster was applied: the review is what
happens to each worker, and **Scale** starts it. When no worker changes, and for
a cluster not applied yet, it runs `aster-cluster-plan` and shows what the plan
does with each machine, and **Apply** starts it. Going back changes nothing; a
change to anything but the access is checked again. A refusal from any behavior
is shown as it came.

**Destroying a cluster** (`/clusters/<cluster>/destroy`), in two steps:

1. Whether to take one last backup and keep the earlier ones. Neither is chosen
   at first: with no backup kept, the destroy also deletes what is left of the
   cluster, and it is listed no more.
2. **Review**: runs `aster-cluster-destroy-plan`, with its progress, and removes
   nothing. Then it shows what goes for good and what stays, or why the cluster
   refuses. **Destroy cluster** opens only once the cluster's name is typed. It
   starts `aster-cluster-destroy` with that plan's fingerprint and goes on to
   its progress. A cluster with nothing left to remove (its first apply made no
   machine, its create was refused, or `@ehazlett/swamp/cluster-destroy` was run
   on its own) is still listed: **Remove cluster** runs the same workflow, which
   then only makes desired state `absent` and takes it off the map. The table
   lists it under **Show removed**, where **Delete removed clusters** deletes
   what is left of all of them.

**Environments** (`/environments`): each environment with its number of
clusters, its last apply (how many clusters verified) and its last plan.

**Environment details** (`/environments/<environment>`):

- Clusters: how the last apply left each one: its revision (and the one desired
  now, when that is another), status, reason, machines reused, created and
  missing, and a link to its own run. A cluster that never started has no run
  and says so; one that joined since is listed as not in that run.
- **Plan environment** starts `aster-environment-plan`. The preview is that
  run's plan record: each cluster's status, reason, own run and what the plan
  does with each machine. A plan someone else makes meanwhile is offered, never
  swapped in.
- **Apply this plan** starts `aster-environment-apply` with the fingerprint of
  the plan on screen and hands over to the run. A cluster that changed since is
  refused alone, with the reason as it came.
- **Apply again**, after an apply that did not verify every cluster: the same
  workflow without the fingerprint (see [Environments](#environments)). It is
  offered only while the environment is what that apply tried: the same clusters
  at the same revisions, none refused. Otherwise the view says what changed, and
  to plan again. It frees no claim: after an apply whose swamp was killed, a
  cluster says `controller busy` until the operator releases it.

**An environment's run** (`/environments/<environment>/runs/<runId>`): the same
table for one apply, and the run's own steps followed live; a reload attaches
again. A machine that is there in a cluster that did not verify is listed with
the cluster's status (`reused, cluster blocked`): its reason says whether it was
refused. Until the run settles, each cluster shows its own run record, and
machine outcomes are not known. A cancelled run writes no outcome: the view
takes its end from the workflow run, and marks a cluster whose apply had started
and recorded none `unrecorded`. That needs `read` on the environment workflows;
without it the run shows as recorded, `running`.

**An apply** (`/runs/<run>`) shows what it makes: the cluster on the map, with
the machine being set up now, and the stages (the plan checked, the serve's
machine, the serve, each worker, a test job in each pool), each with how long it
took or has taken so far. One that stopped says at which stage and why, in the
cluster's words. The run's own steps are under **Every step of the run**. The
page can be left and opened again at any time. With a public address there is
one more stage, and while it waits for a person the page shows the code and
**Approve**, which opens Swamp Club in a new tab.

**A destroy** (`/runs/<run>`) is shown the same way: the last backup, each
worker, the serve, and each machine on the map as it goes. A deletion that still
runs at the provider ends it as not all gone, with a way to check what is left.
Last, its records and keys are deleted; if that fails, the cluster is destroyed
but still listed, and **Delete what is left** tries again.

**A public address** is on the map above its cluster, dashed until it is open,
and then a link. The rest is under **Maintenance** on the cluster's page.

**Operations** (`/operations`, `/runs/<runId>`): every run Aster recorded, of a
cluster or an environment, and one run followed live. A run's view reads the
run's history first: a finished run shows as recorded; a running one is followed
with `run.attach`. The run ID is the one in the data (`run-<cluster>-<runId>`),
and the view's address carries it, so a reload attaches again. Closing the page
stops following only; the workflow goes on.

The local dashboard starts no runs, so the wizard and destroy buttons are off
there. Records written in simulation carry a `simulated` badge. Views refresh
when cluster or revision data changes. Status colors come from the dashboard
theme's status tokens, so every theme, light or dark, applies.

## Grants for operators

The app asks for no more than it uses. Its `app.yaml` lists in `run:` the
workflows it starts (every `aster-cluster-*` one, `aster-environment-plan` and
`-apply`; it does not start `aster-environment-create` or `aster-fleet-refresh`)
and in `methods:` `propose` on `aster-revisions` and the four methods of
`aster-providers`, each pinned to its type. The app itself creates no behavior:
a new cluster comes from the [cluster template](#cluster-template) inside
`aster-cluster-create`. Each action is its own workflow, so serve's grants
decide who may do what; the viewer's own grants always apply on top, and a
refused button shows serve's refusal. An app whose `run:` list grew goes back
for approval: run `swamp app approve @ehazlett/aster` again after an upgrade.

Under `swamp serve`, give each operator group only the rights it needs, as three
separate grants. The examples use a group per right and assume cluster behaviors
are named `cluster-*`; use your own subjects and naming.

**View**: open the app, read cluster data, follow runs, see member status, and
run the workflows that change no machine (every plan, and refresh). The app
reads nothing a viewer could not read directly: serve drops the records of every
cluster the viewer has no `read` on, and refuses runs and members the same way.

```sh
swamp access grant create --subject group:aster-view --allow read \
  --on 'access:swamp/apps/@ehazlett/aster'
swamp access grant create --subject group:aster-view --allow read \
  --on 'data:cluster-*'
swamp access grant create --subject group:aster-view --allow read \
  --on 'data:aster-revisions'
# The wizard's provider and size-class choices.
swamp access grant create --subject group:aster-view --allow read \
  --on 'data:aster-size-*'
# Follow runs in the operations view (their runs and history).
swamp access grant create --subject group:aster-view --allow read \
  --on 'workflow:@ehazlett/aster/aster-cluster-*'
swamp access grant create --subject group:aster-view --allow read \
  --on 'workflow:@ehazlett/aster/aster-environment-*'
# Member status on the map and in cluster details.
swamp access grant create --subject group:aster-view --allow read \
  --on 'access:swamp/federation'
swamp access grant create --subject group:aster-view --allow read \
  --on 'workflow:@ehazlett/aster/aster-fleet-refresh'
# Plans and refreshes write records only.
for w in aster-cluster-plan aster-cluster-refresh aster-fleet-refresh \
  aster-cluster-scale-plan aster-cluster-upgrade-plan \
  aster-cluster-rotate-plan aster-cluster-destroy-plan \
  aster-environment-plan; do
  swamp access grant create --subject group:aster-view --allow run \
    --on "workflow:@ehazlett/aster/$w"
done
```

Also grant `read` on `data:<provider behavior>` for each provider the wizard
should offer.

**Apply**: propose revisions, create clusters from the template, apply, and the
lifecycle operations. Leave out of the list what a group should not do: a
restore, and an upgrade that goes back, lose what the member did since.
`aster-cluster-public` puts a cluster on the internet, and `aster-cluster-apply`
can do so too: a grant on either is a grant to publish.

```sh
swamp access grant create --subject group:aster-apply --allow run \
  --on 'behavior:aster-revisions'
for w in aster-cluster-create aster-cluster-apply aster-cluster-scale \
  aster-cluster-repair aster-cluster-backup aster-cluster-restore \
  aster-cluster-upgrade aster-cluster-rotate \
  aster-cluster-public aster-cluster-private \
  aster-environment-create aster-environment-apply; do
  swamp access grant create --subject group:aster-apply --allow run \
    --on "workflow:@ehazlett/aster/$w"
done
```

**Destroy**: remove clusters. Keep it apart from apply, for the few people who
may delete a cluster (a scale deletes the machines of workers that leave). It
acts only on a destroy plan someone reviewed (the view grant runs the plan).

```sh
swamp access grant create --subject group:aster-destroy --allow run \
  --on 'workflow:@ehazlett/aster/aster-cluster-destroy'
# What is left of destroyed clusters, and their kept backups, for good.
swamp access grant create --subject group:aster-destroy --allow run \
  --on 'workflow:@ehazlett/aster/aster-cluster-purge'
```

**Providers**: connect one, or replace its credential, in the app too. Its
accounts and machines are at stake, so keep this for the Hub's administrators.

```sh
swamp access grant create --subject group:aster-admin --allow run \
  --on 'behavior:aster-providers'
swamp access grant create --subject group:aster-admin --allow read \
  --on 'data:aster-providers'
```

**The key check** of the create form, for those who create clusters. Without it
the form says that the key could not be checked, and goes on.

```sh
swamp access grant create --subject group:aster-apply --allow run \
  --on 'behavior:aster-cluster-template'
```

A workflow `run` grant covers the whole run by default, the cluster runs under
an environment's included. If the serve runs with
`--steps-require-explicit-grant`, also grant `run` on the behaviors each
workflow calls (`behavior:aster-revisions`, `behavior:cluster-*`, the provider
behaviors, and for create `behavior:aster-cluster-template`) to the groups that
run it. Add `--server <url>` to each command to act on a serve.

## Source layout

The manifest uses swamp's typed directories, so the app stays where swamp loads
apps from: the behavior types (and the themes) are in `extensions/models/aster`,
the report in `extensions/reports/aster`, the workflows in
`extensions/workflows/aster` and the app in `extensions/apps/aster`.

## Tests

```sh
deno task check:aster
deno task test:aster:setup    # setup's and the revisions' decisions, swamp faked, and the themes
deno task acceptance:aster    # builds the app, then the fresh-swamp acceptance
                              # and the revisions acceptance
```

`acceptance:aster` runs `check_setup.ts` in the bubblewrap harness of the
provider contract, offline, with the pinned swamp CLI: a fresh repo gets this
package, its dependencies, `@ehazlett/aster/provider/ssh`, the contract's
fixture provider and `@swamp/ssh` from a local extension source; `aster-setup`
runs through its serve; the test sets `federation.role: hub` and restarts the
serve; `swamp app approve @ehazlett/aster`; the app's cluster query returns no
records. The first run also writes the themes, and the serve's theme index
(`/dashboard-theme`) lists all ten with no error and no default. A second
`aster-setup` then changes no behavior, data, vault or theme and finds nothing
missing. A secret audit reads every file, the serve log and every line printed
for the admin token and a vault value.

`acceptance:aster` also runs `check_revisions.ts`
(`revisions_acceptance_test.ts`) in the cluster package's sandboxes: a
standalone and a distributed spec on each simulated provider rig and in the
cluster's live mode (a real Hub serve runs the workflows): the catalog refusal,
plan and apply recorded by revision, refresh leaving desired state record for
record as it was, and a second revision (refused at `revise` for a resize,
planned with every machine reused for a label). `nox: environment` runs the
environment workflows over two clusters, one of which cannot reach its Hub. The
lifecycle rows (`check_lifecycle.ts`) run every operation through these
workflows, each with a refusal and most with a failure part way and its retry:
`nox: lifecycle` (scale, repair, the fleet's refresh, the destroy's refusals),
`live: upgrade` and `live: data` (backup, restore, rotation, the final backup).
`ASTER_SCENARIOS` picks rows, such as `nox: standalone`.

`check_environment.ts` (`environment_acceptance_test.ts`) runs
`aster-environment-apply` on three clusters of a serve and two workers each,
over one provider: stopped (or killed) with five of the nine machines made and
retried, one cluster failing, machines that do not match, two applies at once
and a repeat. It is part of the swamp package suite
(`deno task test:swamp:full`; `deno task test:swamp` runs only the plan of the
nine machines), and `ENVIRONMENT_SCENARIOS` picks rows.

## Building the app

The app lives in `extensions/apps/aster` (bun, pinned in its `mise.toml`):

```sh
cd extensions/apps/aster
bun install
bun test             # the views' data, members and reattach against the SDK's mock host
bunx tsc --noEmit
swamp app build      # writes dist/, which a push ships
```

Run `swamp app build` before `swamp extension push`: `dist/` is not in git.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
