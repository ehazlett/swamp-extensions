<!-- BEGIN swamp managed section - DO NOT EDIT -->

# Swamp

This repository is managed with [swamp](https://github.com/swamp-club/swamp).

## Rules

1. **Search before you build.** To use a behavior the repo already has, run it —
   `swamp behavior list <keyword> --json` shows its methods and arguments. When
   building new automation for AWS, APIs, or any external service: (a) search
   community extensions with `swamp extension search <query>` — prefer
   `@swamp/*` official extensions first, (b) search local/installed types with
   `swamp behavior type search <query>`, (c) if a community extension exists,
   install it with `swamp extension pull <package>` instead of building from
   scratch, (d) extend an existing type if it covers the domain but lacks the
   method you need, (e) only create a custom extension behavior in
   `extensions/models/` as a last resort. Use the `swamp` skill for guidance.
   The `command/shell` behavior is ONLY for ad-hoc one-off shell commands, NEVER
   for wrapping CLI tools or building integrations.
2. **Extend, don't be clever.** When a behavior covers the domain but lacks the
   method you need, extend it with `export const extension` — don't bypass it
   with shell scripts, CLI tools, or multi-step hacks. One method, one purpose.
   Use `swamp behavior type describe <type> --json` to check available methods.
3. **Use the data model.** Once data exists in a behavior (via `lookup`,
   `start`, `sync`, etc.), reference it with CEL expressions. Don't re-fetch
   data that's already available.
4. **CEL expressions everywhere.** Wire behaviors together with CEL expressions.
   Always prefer `data.latest("<name>", "<dataName>").attributes.<field>` over
   the deprecated `model.<name>.resource.<spec>.<instance>.attributes.<field>`
   pattern.
5. **Verify before destructive operations.** Always
   `swamp behavior get <name> --json` and verify resource IDs before running
   delete/stop/destroy methods.
6. **Prefer fan-out methods over loops.** When operating on multiple targets,
   use a single method that handles all targets internally (factory pattern)
   rather than looping N separate `swamp behavior run` calls against the same
   behavior. Multiple parallel calls against the same behavior contend on the
   per-behavior lock, causing timeouts. A single fan-out method acquires the
   lock once and produces all outputs in one execution. Check
   `swamp behavior type describe` for methods that accept filters or produce
   multiple outputs.
7. **Extension npm deps are bundled; pin them.** Swamp's bundler inlines all npm
   packages (except zod) into extension bundles at bundle time. When the
   extension has a `deno.json`, the `deno.lock` beside it decides which versions
   are bundled; otherwise the registry's current release does. Always pin
   explicit versions in `npm:` and `jsr:` import specifiers (e.g.,
   `npm:lodash-es@4.17.21`) — `swamp extension push` warns on unpinned and range
   specifiers.
8. **Reports for reusable data pipelines.** When the task involves building a
   repeatable pipeline to transform, aggregate, or analyze behavior output
   (security reports, cost analysis, compliance checks, summaries), create a
   report extension. Use the `swamp` skill for guidance.
9. **"Workflow" means a swamp workflow.** In this repository the word "workflow"
   (and "create/run/execute/validate/debug workflow", "automate", "orchestrate",
   "automated/nightly job") refers to a swamp workflow — a declarative YAML DAG
   of behavior-method steps authored via `swamp workflow create`. Load and
   follow the `swamp` skill for these requests. Do NOT interpret these as a
   request to build an agent task list, spin up worktrees, or schedule a
   cron/remote agent. Only use those orchestration mechanisms when the user
   explicitly names one (e.g. "task list", "subagent", "worktree", "cron",
   "remote agent") or explicitly asks you to do the work yourself step by step
   rather than author a swamp workflow.
10. **Use swamp, don't bypass it.** Always work through swamp commands — don't
    go around them with raw shell tools. Use `swamp data query` to find data,
    not `grep`/`find` on `.swamp/` files. Use behavior methods to interact with
    resources, not `curl`/`aws`/`gcloud`/`kubectl` when a behavior type already
    wraps that API — check with `swamp behavior type search`. Learn a behavior's
    methods and arguments from `swamp behavior list <keyword> --json` or
    `swamp behavior type describe <type> --compact --json`; use `swamp help` for
    a flag you have not seen or when a command is rejected, not guesswork.
    Composing with swamp output is fine (e.g. piping `--json` through `jq`) —
    the anti-pattern is bypassing swamp entirely.
11. **Inspect reports after failures.** When a behavior method or workflow run
    fails, inspect its generated reports before retrying or changing
    definitions. Reports run even on failure and capture structured diagnostics
    — error messages, execution status, arguments, and data output pointers. Use
    `swamp report get @swamp/method-summary --model <model> --json` for method
    failures or
    `swamp report get @swamp/workflow-summary --workflow <workflow> --json` for
    workflow failures. Run `swamp help report get` to confirm current retrieval
    syntax.

## Skills

**IMPORTANT:** Always load swamp skills, even when in plan mode. The skills
provide essential context for working with this repository.

- `swamp` - Swamp CLI — behaviors, workflows, data, vaults, extensions,
  publishing, repos, reports, issues, and troubleshooting
- `swamp-getting-started` - Interactive onboarding for new swamp users

## Getting Started

If you were asked to read a task brief under `tasks/` (a file whose first line
is `<!-- swamp start brief v1 -->`), read that brief, then invoke the
`swamp-getting-started` skill and follow it from its brief entry point.

If the user is new to swamp or asks to get started, or a swamp command you run
shows this repository has no behaviors yet, invoke the `swamp-getting-started`
skill. It checks for existing behaviors itself and walks new users through an
interactive onboarding tutorial.

Otherwise, use the `swamp` skill to work with swamp behaviors.

## Commands

Use `swamp --help` to see available commands. For a machine-readable JSON schema
of the CLI (commands, options, arguments) intended for agent consumption, run
`swamp help [<command>...]` — e.g. `swamp help` returns the full tree, and
`swamp help behavior run` scopes to a subtree.

Behaviors (formerly models) are managed with `swamp behavior` — e.g.
`swamp behavior run <name> <method>` (or
`swamp behavior run @<type> <method> <name>` to run against a type directly).
Every `swamp model …` spelling remains supported.

<!-- END swamp managed section -->

## Design docs and live-run notes

This repository is public. Design docs, plans, decisions and live-run evidence
go on the project tracker, never in a commit on any branch: a later commit does
not take them out of the history. What users of a package need goes in its
README. In code, tests, examples and commit messages use generic names and
documentation values (`example.com`, `192.0.2.x`), never a real host, address,
VM or member ID. Read the staged diff for them before each commit.

`deno task check:private` refuses private information, and runs last in
`verify` and `test:all`. Run `deno task hooks` once per clone: git then checks
the files and the message of every commit. Never skip it with `--no-verify`.
Private names to look for go in `.git/info/private-names`, never in the
repository; add one there when you find it missing.

## End-to-end tests (nox and its future packages)

The e2e suites are swamp workflows in `extensions/models/e2e/workflows/`, all
named `@ehazlett/e2e/<name>` and shipped by `@ehazlett/e2e`, which depends on
the packages it tests (never the other way round: no package depends on e2e).
`extensions/models/e2e/README.md` lists them. Every change to nox or a package
split from it re-runs them. To run them:

1. Run `swamp worker list --json` and keep the workers whose labels have
   `e2e: vm`. Never pass any other worker: the suites change the host (VMs,
   bridges, nftables, units).
2. Pass the matches as host inputs: `host` for the one-host suites
   (`@ehazlett/e2e/vm-lifecycle`, `@ehazlett/e2e/volume-strata`,
   `@ehazlett/e2e/gateway`, `@ehazlett/e2e/lb`, `@ehazlett/e2e/vm-delete`,
   `@ehazlett/e2e/qos`), `hostA` and `hostB` for `@ehazlett/e2e/two-host`. With
   one match, two-host is skipped and says why.
3. If there are none, run locally (`host: local` and `local: true`; an empty
   host is refused), but only with a local swamp (never through a serve: `local`
   runs on the orchestrator), only on Linux with `/dev/kvm` and nested KVM, and
   only after the person agrees. Local mode changes this machine: a bridge, an
   nftables table and systemd units under the run's `e2e-` prefix, removed by
   the run's teardown. Records are named with `local` (`host-local`,
   `<network>-local`), and every workflow maps the host `local` to no placement
   (`nox/local_target_test.ts` holds every `target:` to that). It needs swamp to
   run as root, as a worker does. Don't run it on a machine that runs other
   services: a guest there can starve them of memory. Use a nested-KVM worker VM
   instead (e2e-host-03 is one).

The standalone suites (`@ehazlett/e2e/vm`,
`@ehazlett/e2e/volume-strata-standalone`, `@ehazlett/e2e/lb-standalone`) need a
host that can't reach nox: pass the nox UIs the test hosts could reach as
`noxUrls` with `isolate: true` (e2e-host-01 is a VM on Nox and reaches its UI).
With two `e2e: vm` workers, `hostB` adds the live and offline migrations; the
suite first upgrades both hosts to the newest cloud-hypervisor their kernels
run, since migration needs matched versions. On a small disk, lower each suite's
`minDiskGb` (default 20). The in-place upgrade (`@ehazlett/e2e/upgrade-setup`,
then `@ehazlett/e2e/upgrade`) needs the serve's repo switched between two
releases: `scripts/e2e-upgrade.sh` (see its header).

nox's `@ehazlett/e2e/two-host` migrates over nox's `migrate-vm`, which reads
`migrate-signal-<vm>` from the `nox-providers` vault even without volumes (swamp
resolves vault references before the CEL that would skip them; Nox's UI writes
an `unused` placeholder for that reason). Before a run, pick its `prefix` and
put the placeholder in the serve's repo:
`echo unused | swamp vault put nox-providers migrate-signal-<prefix>-a` (with a
local swamp in that repo), then reload the serve.

The suites need the family's vaults in the serve's repo: `vm-keys`, `gateway`
and `providers` (renamed from `nox-vm-keys`, `nox-gateway`, `nox-providers` in
swamp-extens-14; the workflows still allow the old names for older records).
`scripts/vault-rename.sh` (with a local swamp in that repo) creates them and
copies the old keys. Then the serve has to be restarted: a serve reads vault
configs only when it starts (`swamp serve reload` doesn't), so a vault created
locally afterwards is "not found" in its runs. The same goes for the
`nox-providers` placeholder below when that vault is new.

After a cancelled or crashed run, run `@ehazlett/e2e/sweep`. When a suite fails,
read its `@swamp/workflow-summary` report before re-running; `keep: true` leaves
the run's resources for debugging, and `@ehazlett/e2e/teardown` with the run's
prefix removes them.

## Swamp package tests (extensions/models/swamp)

- `deno task test:swamp` is the dev loop: every unit and offline test, plus a
  fast set of one cheap sandboxed scenario per suite (controller, acceptance,
  serve simulation). It leaves out the live acceptance rows, the real members,
  the worker sandbox and the real Hub serve checks.
- `deno task test:swamp:full` runs everything, before merge (`test:all` and
  `acceptance` use it). Test files run side by side (`--parallel`; `DENO_JOBS`
  caps them), and each rig's scenarios are spread over `SWAMP_TEST_SHARDS`
  sandboxes (default 4, by recorded cost). `SWAMP_TEST_SANDBOXES` caps the
  sandboxes running at once across all files (default: 1.5 times the CPU count).
- Each sandbox keeps its files on a tmpfs of its own: on disk, the syncs of
  swamp's writes took most of the suite's time. `SSH_HARNESS_DISK=1` puts them
  on disk again, for a host with little memory (a live row with worker pools
  takes over 1 GB).
- `scripts/swamp-test-hosts.sh run USER@HOST...` runs the full suite over
  several test hosts, each with its part (`SWAMP_TEST_PART=<i>/<n>`), and puts
  the results together: the fastest full run. Its header says what a host needs;
  `setup` makes one like a host that is ready. The hosts are shared with the VM
  e2e suites, so check that none are running or about to.
- While iterating, run only what covers the change:
  - one file:
    `SWAMP_TESTS=fast deno test --allow-read --allow-write
    --allow-env --allow-run --allow-net=127.0.0.1 <file>`
    (leave out `SWAMP_TESTS=fast` for all of that file's scenarios);
  - scenario filters, in either task: `CLUSTER_SCENARIOS`,
    `ACCEPTANCE_SCENARIOS` (offline and `live:` rows), `SERVE_SCENARIOS`,
    `HUB_SCENARIOS` (comma-separated names, a `nox:`/`ssh:` prefix for one
    provider);
  - switches, `0` off or `1` on in either task: `SERVE_MEMBER`,
    `WORKER_SANDBOX`, `ACCEPTANCE_LIVE`, `HUB_SERVE`.
- `extensions/models/swamp/test_plan.ts` holds these rules and the cost table
  (`SWAMP_TEST_TIMES=<file>` records what each scenario takes). The sandboxed
  suites need bubblewrap (with the AppArmor userns profile on Ubuntu 24.04),
  sshd, the pinned swamp and `@swamp/ssh`, and a cached swamp sign-in.
