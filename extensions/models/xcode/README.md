# @ehazlett/xcode

**Build and test macOS and iOS projects on a Mac that is a
[swamp](https://github.com/swamp-club/swamp) worker, such as a macOS VM.**

## Overview

The `build-test` workflow takes one pushed commit and, on the Mac you name:

1. checks the inputs and the free disk, and removes what crashed runs left;
2. checks the commit out;
3. waits for its turn on the Mac;
4. runs the unit tests (always), builds, and runs the end-to-end (e2e) tests you
   ask for;
5. removes its checkout, build, simulator and result bundles, also when it fails
   or is cancelled.

The results, the log and the tests' screenshots stay in swamp's data for 30
days. Several people or agents can start runs at the same time: they queue.

| Type or workflow             | Purpose                                                                |
| ---------------------------- | ---------------------------------------------------------------------- |
| `@ehazlett/xcode/build-test` | Everything above, for one commit                                       |
| `@ehazlett/xcode`            | The behavior it runs: `check`, `run`, `pictures`, `clean` and `status` |

## Before you start

You need a Mac with Xcode (and an iOS simulator runtime, for iOS), joined to
your swamp serve as a worker. The branch's code runs as the worker's user, so
use a macOS VM and a user with nothing else in reach.

[`@ehazlett/tart`](../tart/README.md) makes such a VM, and its `attach-worker`
workflow adds a worker for your project to a running one. Always give `user`: a
standard account is made for the project, so projects sharing the VM can't read
each other's files.

```sh
swamp extension pull @ehazlett/tart
swamp extension pull @ehazlett/xcode

swamp worker token create sample-mac      # prints the token
swamp vault put default SAMPLE_MAC_TOKEN  # paste it

swamp workflow run @ehazlett/tart/attach-worker --server https://swamp.example.com \
  --input name=build-01 --input id=sample --input user=sample \
  --input workerUrl=wss://swamp.example.com/ \
  --input vault=default --input tokenKey=SAMPLE_MAC_TOKEN
```

## Quick start

`worker` is the name of the worker's token. An iOS app with a Swift package in
`Kit`, a unit test target and a UI test target:

```sh
swamp workflow run @ehazlett/xcode/build-test --server https://swamp.example.com \
  --input worker=sample-mac --input project=sample \
  --input url=https://git.example.com/team/sample.git \
  --input branch=my-feature --input sha="$(git rev-parse HEAD)" \
  --input 'packages:json=["Kit"]' \
  --input xcodeproj=Sample.xcodeproj --input scheme=Sample \
  --input 'unitTests:json=["SampleTests"]' \
  --input 'e2eTargets:json=["SampleUITests"]' \
  --input e2e=targeted \
  --input 'e2eTests:json=["SampleUITests/LoginUITests"]'
```

Then read what it did. `<run-id>` is in the workflow's output. In the result,
each of `phases` has the number of `tests` that ran and, apart from them,
`skipped`:

```sh
swamp data query 'workflowRunId == "<run-id>" && name == "result"' --select content
swamp data query 'workflowRunId == "<run-id>" && name == "log"' --select content
```

A Swift package alone needs no scheme:

```sh
swamp workflow run @ehazlett/xcode/build-test --server https://swamp.example.com \
  --input worker=sample-mac --input project=kit \
  --input url=https://git.example.com/team/kit.git \
  --input branch=main --input sha="$(git rev-parse HEAD)" \
  --input 'packages:json=["."]'
```

For a macOS app, add `--input platform=macos` to the first example.

## Choosing the e2e level

| `e2e`      | Runs                        | Use it for                                                                                                                       |
| ---------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `none`     | unit tests                  | a change no user would see                                                                                                       |
| `targeted` | unit tests and `e2eTests`   | a feature or a fix: name the tests that cover it                                                                                 |
| `full`     | unit tests and `e2eTargets` | a change across features, shared code, storage, navigation, dependencies, entitlements or project settings; and before a release |

- Unit tests can't be turned off: a run that names none is refused.
- `targeted` with no tests is refused, and so is a name that matches no test.
- E2e tests are skipped when a unit test or the build failed.

## Saving the pictures of tests you run yourself

`build-test` keeps its tests' screenshots. When your tests need scripts of your
own, `pictures` saves the screenshots from the result bundles those leave on the
Mac. Put it in a workflow step after them, on the same worker:

```yaml
jobs:
  - name: pictures
    target: sample-mac
    steps:
      - name: pictures
        task:
          type: behavior
          behaviorType: "@ehazlett/xcode"
          behaviorName: sample-pictures-${{ run.id }}
          methodName: pictures
          inputs:
            bundles:
              - /Users/sample/out/ui.xcresult
              - /Users/sample/out/each
            since: "2026-01-31T09:00:00Z"
```

| Argument         | Default            | Meaning                                                              |
| ---------------- | ------------------ | -------------------------------------------------------------------- |
| `bundles`        | required           | Absolute paths, each one of the three below                          |
| `since`          |                    | Skip what was finished before this, such as an earlier run's bundles |
| `developerDir`   | the selected Xcode | `/Applications/<name>.app/Contents/Developer`                        |
| `timeoutMinutes` | `60`               | How long any one tool may run                                        |

A path in `bundles` is a result bundle (`.xcresult`), a directory that
`xcresulttool export attachments` wrote (with its `manifest.json`), or a
directory with either directly in it. A path with none of these is refused, and
then nothing is saved. A bundle without pictures is fine: its count is 0.

Pictures are saved as `run` saves them: full-size PNGs named
`picture-<attachment's name>`, with `-2`, `-3` and so on where names repeat, for
30 days, at most 200 a call. Attachments in other formats are ignored. The
`pictures` data says which bundle each came from, what was skipped, and how many
were left out (`picturesLeftOut`):

```sh
swamp data query 'workflowRunId == "<run-id>" && name == "pictures"' --select content
```

It changes nothing of yours and takes no session. **Screenshots are kept as they
are**, so they may show secrets: don't show one on screen in a test.

## Seeing what is running or queued

```sh
swamp worker queue --server https://swamp.example.com    # runs waiting for a worker
swamp run history --active --server https://swamp.example.com
```

Two things make runs take turns:

- **A worker does one step at a time**, so one project's runs queue for its
  worker, up to 3 hours a step (`queueTimeout` in the workflow).
- **Sessions are per machine.** Projects sharing a VM have workers of their own,
  so before it builds, a run takes one of the machine's `maxSessions` sessions
  (default 1). It waits up to `sessionWaitMinutes`, and its log names the
  project and run it waits for. A session ends with its process, so one that
  crashed never blocks the next.

Raise `maxSessions` when the Mac has the processors, memory and disk for more
than one build at once. Every project should give the same number: each run
follows its own. The `status` method records who has the sessions now.

A worker started with `--concurrency` above 1 can run a project's own runs side
by side too; `maxSessions` still limits them.

## Reference

### Workflow inputs

| Input                      | Default                               | Meaning                                                              |
| -------------------------- | ------------------------------------- | -------------------------------------------------------------------- |
| `worker`                   | required                              | The Mac's worker, by its token's name                                |
| `project`                  | required                              | Names the project's directory and simulators: `a-z 0-9 -`            |
| `url`, `branch`, `sha`     | required                              | The repository, a pushed branch, and the commit in it to test        |
| `packages`                 | `[]`                                  | Swift packages to test, as directories in the checkout               |
| `xcodeproj` or `workspace` |                                       | What to build, in the checkout                                       |
| `scheme`                   |                                       | The shared scheme to build and test                                  |
| `platform`                 | `ios-simulator`                       | Or `macos`                                                           |
| `unitTests`                | `[]`                                  | The scheme's unit test targets. These, `packages` or both are needed |
| `e2e`                      | `none`                                | `none`, `targeted` or `full`                                         |
| `e2eTargets`               | `[]`                                  | The scheme's e2e (UI) test targets                                   |
| `e2eTests`                 | `[]`                                  | For `targeted`: `Target/Suite` or `Target/Suite/test`                |
| `device`, `os`             | the newest                            | The simulator, such as `iPhone 17` and `26.5`                        |
| `testEnv`                  | `{}`                                  | Environment variables for the scheme's tests. They are recorded      |
| `vault`                    | `default`                             | The vault of the next two                                            |
| `gitTokenKey`              |                                       | A read-only git token, for a private `https` repository              |
| `secretEnvKey`             |                                       | Secret variables for the scheme's tests                              |
| `developerDir`             | the selected Xcode                    | `/Applications/<name>.app/Contents/Developer`                        |
| `root`                     | `~/Library/Caches/dev.ehazlett.xcode` | Where projects' directories go                                       |
| `minFreeGb`                | `40`                                  | Refuse to start with less free disk                                  |
| `maxSessions`              | `1`                                   | Sessions on the Mac at once, across projects (`0` = no limit)        |
| `sessionWaitMinutes`       | `180`                                 | How long to wait for one                                             |
| `timeoutMinutes`           | `60`                                  | How long any one tool may run                                        |

### Secret variables

Put a JSON object of strings in a vault and name its key:

```sh
swamp vault put default SAMPLE_TEST_ENV   # {"API_PASSWORD": "…"}
```

The tests read `API_PASSWORD` from their environment. Each value must be at
least 8 characters. Values, and values cut short to 8 characters or more, are
hidden in the log and the results. Screenshots are kept as they are, so don't
show a secret on screen.

### Methods

| Method     | What it does                                                                            |
| ---------- | --------------------------------------------------------------------------------------- |
| `check`    | Checks the inputs, sweeps, refuses when the disk is too full, makes the run's directory |
| `run`      | Waits for a session, tests, builds, tests, and removes everything it made               |
| `pictures` | Saves the screenshots of result bundles already on the Mac                              |
| `clean`    | Removes what runs that are over left, or one `runId`'s; with `caches`, the packages too |
| `status`   | Records free disk, the project's largest directories and the sessions                   |

### Disk and cleaning

- A run's files are in `<root>/<project>/runs/<run-id>`. Its simulator is
  `swamp-xcode-<project>-<run-id>`.
- Only downloaded packages are kept between runs, in `<root>/<project>/cache`.
  To remove them:
  `swamp behavior run @ehazlett/xcode clean <name> --input project=sample --input caches=true`,
  in a workflow step placed on the worker.
- When a worker is killed mid-run, the project's next `check` ends the tools
  still running and removes the run's files and simulator. It never touches a
  live run, another project, or other simulators.
- Files an app under test writes outside those places, such as a macOS app's own
  preferences, stay.

## Limits

- **Pushed commits only.** Push a branch, then test it. Git submodules and LFS
  files are not fetched.
- **macOS UI tests** need a logged-in session, and macOS asks an administrator
  to allow UI automation. Without that they fail with "The test runner failed to
  initialize for UI testing". An administrator of the VM can allow it once with
  `automationmodetool enable-automationmode-without-authentication`. A worker
  that runs as a guest user of its own has no session: use unit tests there, or
  give the project a VM of its own.
- Build plugins and macros of Swift packages run without Xcode's question about
  trusting them.
- Everything is signed to run locally. Entitlements that need a provisioning
  profile don't work.
- A build that changes files of the commit fails the run.
- Projects sharing a Mac share `/tmp` and `/Users/Shared`, and an administrator
  can read every home. Keep signing keys off it.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
