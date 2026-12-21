# @ehazlett/aster

Aster turns a swamp serve into a cluster-manager Hub. It provisions swamp
serves, and later their workers, through `@ehazlett/swamp/cluster`, and lists
them in the Aster app.

This build ships the app with one read-only view, the list of clusters this
swamp manages, and the `@ehazlett/aster/aster-setup` workflow that turns a swamp
into a cluster manager. The app starts no workflow and runs no method. The plan
is in `docs/aster-plan.md` of the source repository.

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

Four steps on one behavior, `aster-setup` of type `@ehazlett/aster/setup`:

| Step     | Does                                                                                                                                                                                                          | Writes    |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `check`  | Reads the swamp build and the configured federation role (`swamp serve fingerprint`) and the app platform this build serves (what `swamp app init` writes, in a throwaway repo). The app needs platform 1.10. | `checks`  |
| `ensure` | Finds the installed provider types and creates the behaviors below. A behavior that exists is compared with what setup would create and left as it is.                                                        | `ensure`  |
| `themes` | Writes Aster's dashboard themes into this repo's `dashboard-themes/` (see [Dashboard themes](#dashboard-themes)). A theme someone else wrote or edited is kept.                                               | `themes`  |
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
- a vault that does not exist;
- a packaged theme that was `kept` (its id holds someone else's theme) or
  `skipped` (swamp serves at most 12 themes per repo), both optional;
- no `themes` record (the `themes` step never ran).

```sh
swamp report get @ehazlett/aster/setup-report --model aster-setup
swamp data query 'model("aster-setup") && name == "missing"' --select content
```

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

## Source layout

The manifest uses swamp's typed directories, so the app stays where swamp loads
apps from: the behavior types (and the themes) are in `extensions/models/aster`,
the report in `extensions/reports/aster`, the workflow in
`extensions/workflows/aster` and the app in `extensions/apps/aster`.

## Tests

```sh
deno task check:aster
deno task test:aster:setup    # setup's decisions and methods, swamp faked, and the themes
deno task acceptance:aster    # builds the app, then the fresh-swamp acceptance
```

`acceptance:aster` runs `check_setup.ts` in the bubblewrap harness of
`@ehazlett/provider/contract`, offline, with the pinned swamp CLI: a fresh repo
gets this package, its dependencies, `@ehazlett/provider/ssh`, the contract's
fixture provider and `@swamp/ssh` from a local extension source; `aster-setup`
runs through its serve; the test sets `federation.role: hub` and restarts the
serve; `swamp app approve @ehazlett/aster`; the app's cluster query returns no
records. The first run also writes the themes, and the serve's theme index
(`/dashboard-theme`) lists all ten with no error and no default. A second
`aster-setup` then changes no behavior, data, vault or theme and finds nothing
missing. A secret audit reads every file, the serve log and every line printed
for the admin token and a vault value.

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
