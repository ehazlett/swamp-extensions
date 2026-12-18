# @ehazlett/aster

Aster turns a swamp serve into a cluster-manager Hub. It provisions swamp
serves, and later their workers, through `@ehazlett/swamp/cluster`, and lists
them in the Aster app.

**This build is a skeleton.** It ships the app with one read-only view: the list
of clusters this swamp manages. There is no setup workflow yet, and the app
starts no workflow and runs no method. The plan is in `docs/aster-plan.md` of
the source repository.

## What it depends on

- `@ehazlett/swamp/cluster`: plans and applies a cluster. The app reads its
  data.
- `@ehazlett/swamp/serve`: installs and enrolls the serve a cluster runs.

Providers are not dependencies. Pull the one you use (for example
`@ehazlett/provider/ssh` for hosts you already have) and create its behavior as
its README says. The cluster finds it by name, and Aster finds clusters by type.
Nothing in this package names a provider, a Hub or a host.

## Install

```sh
swamp extension pull @ehazlett/aster
swamp app approve @ehazlett/aster   # needs admin on access:swamp/app-approval
```

Approving shows the app's grant: `data:read` only. Add `--server <url>` to
approve it on a serve, where one approval covers every instance.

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
```

**Apply**: plan and apply clusters. Today that is running the cluster's apply
workflow; the app's buttons for it come in a later build.

```sh
swamp access grant create --subject group:aster-apply --allow run \
  --on 'workflow:@ehazlett/swamp/cluster-apply'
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
