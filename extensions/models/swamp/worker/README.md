# @ehazlett/swamp/worker

Install, enroll, run and update one swamp worker on a Linux machine (x86-64 or
aarch64) reached over SSH, and keep the workers of a serve on its release. It
also updates workers that something else installed, on Linux and macOS
([Adopt a worker](#adopt-a-worker-that-something-else-installed)). The worker
enrolls with a swamp serve, the **member**, which is reached over SSH too. The
package takes two SSH targets, in the shape of the provider contract
(`../../provider/contract`), and knows no provider. It works without Aster: any
machine you can SSH into can be a worker of any serve you can SSH into.

**Little live use yet.** The tests run a real member serve (TLS, token auth) and
a real `swamp worker connect` in a bubblewrap sandbox with no network (see
[Checks](#checks)). Updates of adopted workers were also run by hand against a
real serve, with systemd on aarch64 Linux and launchd on macOS. Try one worker
before a whole fleet.

## Install

```sh
swamp extension pull @ehazlett/swamp/worker
```

`@swamp/ssh` comes with it.

## Use

One definition per worker. Its settings are the global arguments, so they are
reviewed and versioned with the definition and never passed as workflow inputs:

```sh
swamp behavior create @ehazlett/swamp/worker build-1 \
  --global-arg 'target:json={...the worker machine SSH target...}' \
  --global-arg name=build-1 \
  --global-arg 'labels:json={"pool":"build"}' \
  --global-arg url=wss://192.0.2.17:9443 \
  --global-arg 'ca:json={"vault":"aster","key":"cluster-ca"}' \
  --global-arg 'member:json={"target":{...the member SSH target...},"sudo":true}'
swamp behavior run build-1 install
swamp behavior run build-1 deliverToken
swamp behavior run build-1 connect
swamp behavior run build-1 health
```

### Update a worker

```sh
swamp behavior run build-1 update --input version=stable
```

That is the newest swamp. An exact version works too, such as
`--input version=20261223.042051.0-sha.880b5727`. Its download address, sizes
and checksums are looked up in swamp's artifact store and checked: there is
nothing to fetch by hand. A release this package does not know yet is downloaded
once (about 100 MB) where the method runs, to check it, and then by the worker's
machine.

The release is kept for this worker, so `install`, `connect`, `health` and an
`update` without a `version` use it from then on. Changing `release` in the
definition takes over from it.

An older swamp never replaces a newer one unasked: `update` stops, says which
versions they are, and goes on with `--input allowDowngrade=true`. Work in
progress is finished before the restart.

Update the member's serve before its workers. `--input version=member` is the
release the serve has, and a release newer than it is refused before anything
changes, `stable` included. So is any update while the serve still runs a binary
that was replaced since: restart the serve first.

On aarch64 the same version's own archive is looked up, checked and kept, in
place of the x86-64 one the definition's `release` names.

### Adopt a worker that something else installed

With `adopt`, `update` replaces the worker's binary and nothing else. Its unit
or plist, its tokens, its cache and the user it runs as stay as they are:

```sh
swamp behavior create @ehazlett/swamp/worker build-2 \
  --global-arg 'target:json={...its SSH target...}' \
  --global-arg name=build-2 \
  --global-arg url=wss://swamp.example.com \
  --global-arg 'adopt:json={"unit":"swamp-worker-example","dir":"/root/.swamp-worker/main"}' \
  --global-arg 'member:json={...the serve...}'
swamp behavior run build-2 health
swamp behavior run build-2 update
```

| `adopt`           | Is                                                                                                                                                 |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manager`         | `systemd` (the default), or `launchd` for a job in the login user's `gui/<uid>` domain                                                             |
| `unit`            | The unit without `.service`, or the job's label                                                                                                    |
| `unitFile`        | Default `/etc/systemd/system/<unit>.service` or `~/Library/LaunchAgents/<unit>.plist`. Only its digest is read                                     |
| `dir`             | The base of the paths below                                                                                                                        |
| `binary`          | Default `<dir>/bin/swamp`. The unit must run it directly, not through a wrapper, and its directory must belong to the user that the update runs as |
| `tokenFile`       | Default `<dir>/token`. Only looked for, never read                                                                                                 |
| `serverTokenFile` | Default `<dir>/server-token`. The same                                                                                                             |
| `cache`           | Default `<dir>/cache`: its `--cache-dir`, with the machine id                                                                                      |
| `sudo`            | `sudo -n` for a systemd unit when the login user is not root. A launchd job never uses it                                                          |

- **Which release.** Without a `version`, `update` follows the member's serve.
  `release`, `layout` and `ca` are not used. A record's `release` is the version
  the worker's binary says it is, or `unknown` after `revoke`, which does not
  ask the worker.
- **The restart.** The new binary is checked beside the running one and renamed
  into place. Then the worker's main process gets one SIGTERM, finishes its
  steps and ends, and its service manager starts it on the new binary. systemd's
  own stop is not used: with the default `KillMode` it would signal the running
  steps too. A drain that outlasts `drainTimeoutSec` ends the method with
  `still-draining`, and the worker goes on by itself with its service manager's
  `Restart=` or `KeepAlive`. The same call again checks it, and sends no second
  signal while the serve lists it as draining.
- **Checked after it:** a new connection at the serve, the process runs the new
  binary (`not-restarted`), the unit's digest (`unit-changed`), the token bound
  to the same machine id (`not-bound`).
- **Labels** are compared with the token's only when the definition names some.
- **Methods:** `health`, `drain`, `update` and `revoke`. The others would write
  the worker's files, and refuse.
- On macOS the job's user must be logged in at the screen, and nothing needs
  root.

### Update all workers of a serve

`@ehazlett/swamp/worker/fleet` holds the serve and its workers in one definition
and updates them one at a time, in that order:

```sh
swamp behavior create @ehazlett/swamp/worker/fleet workers \
  --global-arg url=wss://swamp.example.com \
  --global-arg 'member:json={...the serve...}' \
  --global-arg 'workers:json=[
    {"name":"build-1","target":{...},"adopt":{"unit":"swamp-worker-example","dir":"/root/.swamp-worker/main"}},
    {"name":"mac-1","target":{...},"adopt":{"manager":"launchd","unit":"com.example.swamp-worker","dir":"/Users/build/.swamp-worker/main"}}
  ]'
swamp behavior run workers rollout --input skipDisconnected=true
```

A worker takes `name`, `target`, `adopt`, `layout`, `labels`, `concurrency` and
`drainTimeoutSec`, as above; workers this package installed also need the
fleet's `ca`. A rollout does not change a worker's own `@ehazlett/swamp/worker`
definition: one that has both is updated there with `version=member` afterwards,
so that its `health` looks for the new release.

| Input              | Default  | Is                                                                                         |
| ------------------ | -------- | ------------------------------------------------------------------------------------------ |
| `version`          | `member` | As for `update`. Settled, and refused when newer than the serve's, before the first worker |
| `skipDisconnected` | `false`  | A worker that is not connected is left as it is. Otherwise it fails the rollout            |
| `skipBusy`         | `false`  | A worker that runs a step is left as it is. Otherwise it finishes its steps first          |

The first failure ends the rollout and the workers after it are not touched.
Each run writes two records, and then fails if the rollout did:

- `rollout`: `ok`, `version`, `failed` (`worker`, `host`, `reason`) and each
  worker's `outcome`: `updated`, `unchanged`, `skipped`, `failed` or
  `not-reached`.
- `sample`: the same as an `ehazlett.probe.sample/v1`, for
  [`@ehazlett/alert/rules`](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/alert/rules/README.md).
  The status `swamp.worker.rollout` is `crit` with the host and the reason, and
  `swamp.worker.update` has one status per worker. Skipped and not reached
  workers are `unknown`, so give a rule on that one `"unknownAs":"ignore"`.

```json
[
  { "name": "worker-upgrade", "status": "swamp.worker.rollout" },
  {
    "name": "worker-upgrade-stale",
    "probe": "@ehazlett/swamp/worker/fleet",
    "staleAfter": "26h"
  }
]
```

In a workflow, run `evaluate` and the notifier also when `rollout` failed
(`condition: { type: completed }` on their `dependsOn`).

It reaches every machine over `ssh` itself, with the target's pinned host key
and the key from its vault, and not through `@swamp/ssh`: swamp limits a run to
100 calls of other behaviors, which a few workers use up. `target.fleet` is not
used.

### Where a step with these methods runs

Give the step no placement (`target`, `labels`, `platform`), and clear one it
would inherit with `labels: {}`. It then runs on the serve, no worker holds it,
and every worker can be drained, the one on the serve's own machine too. Do not
place it on a worker: one that is updated from a step it runs waits for that
step to end, and the step waits for it. A serve with `--remote-only` runs no
step itself, so these methods do not work in its workflows: run them from
another checkout.

| Setting           | Is                                                                                                                                            |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `target`          | The worker machine's SSH target. Its user is `root`, or any user with `layout.sudo` (the account itself only where it may write, as in tests) |
| `name`            | The worker's name: its enrollment token's, and its server token's principal `worker:<name>`                                                   |
| `labels`          | Scheduling labels, at most 16. They are bound into the token: the worker cannot offer other values, and a change needs `remove` first         |
| `url`             | The member's serve as the worker dials it: `wss://<address>[:<port>]`. The serve's certificate must name that address                         |
| `ca`              | The CA of the member serve's certificate, `{ "pem": "..." }` or a vault key `{ "vault", "key" }`. It is not a secret. Not for `adopt`         |
| `adopt`           | For a worker that something else installed: see above                                                                                         |
| `release`         | The swamp release: archive URL and the pins of archive and binary. Default: the pinned release from `artifacts.swamp-club.com`                |
| `layout`          | `root` `/var/lib/swamp-worker`, `owner` `swamp-worker`, `binary` `/usr/local/bin/swamp`, `unit` `swamp-worker`, `unitDir`, `sudo`             |
| `member`          | The member: its SSH `target`, `sudo`, the `account` swamp runs as there (`swamp`), its `root` (`/var/lib/swamp-serve`) and paths, `server`    |
| `tokenDuration`   | Lifetime of both tokens, default `30d`. For the enrollment token it is a hard deadline: swamp disconnects the worker when it ends             |
| `drainTimeoutSec` | How long a drain may take before systemd kills the worker (`TimeoutStopSec`), default 900                                                     |
| `concurrency`     | Dispatch slots, default 1                                                                                                                     |

`member` paths default to `@ehazlett/swamp/serve`'s member layout under `root`:
`binary` `<root>/swamp`, `home` `<root>`, `swampHome` `<root>/home`, `configDir`
`<root>/config`, `clubFile` `<root>/club`, `signinFile` `<root>/signin`,
`tokenFile` `<root>/admin` and `caCert` `<root>/ca`. `server` is the member's
own serve from the member, `https://localhost:9443` by default; a loopback HTTPS
URL or one with the DNS name of the serve's certificate is accepted. Set any of
them for another layout, `clubFile` or `signinFile` to `false` for none, and
`caCert` to `false` for a publicly trusted certificate. `envFile` takes the
place of `clubFile` and `signinFile`: an env file with `SWAMP_API_KEY=` and, if
there is one, `SWAMP_SIGNIN_TOKEN=`, which may be readable by root only. Values
are plain or in double quotes.

### A serve that this package's tools did not set up

With `"server": false` swamp is run on the serve's own repository, as the
serve's account, the way an operator on that machine does. No admin token is
needed, and none has to be made:

```json
{
  "target": {},
  "account": "swamp-serve",
  "server": false,
  "repo": "/srv/swamp/repo",
  "binary": "/usr/local/bin/swamp",
  "home": "/srv/swamp/home",
  "swampHome": "/srv/swamp/swamp",
  "configDir": "/srv/swamp/swamp/config",
  "envFile": "/srv/swamp/etc/api.key"
}
```

`health`, `update` and `rollout` only read there. Methods that make or revoke
tokens write, and can wait for as long as the serve runs: give those a `server`
and a `tokenFile`. That token's principal has to be one of the serve's
`--admins`.

### What the member needs

- A local admin token file (`tokenFile`): a server token of a principal in the
  serve's `--admins`. swamp lets only an admin make worker and server tokens.
  `@ehazlett/swamp/serve` makes `<root>/admin` for `user:serve-admin` on the
  member when its serve listens for workers. It never leaves the member.
- swamp runs there as `account` with only its daemon environment: `env -i`,
  `HOME`, `SWAMP_HOME`, `SWAMP_CONFIG_DIR`, the Swamp Club key file and the
  sign-in token read from `signinFile` (the bare token, or the
  `SWAMP_SIGNIN_TOKEN=<token>` line serve writes for its unit). As root (or with
  `member.sudo`) it runs as `account` through `runuser`.
- **A serve that is online on its own Swamp Club key.** A worker has no sign-in
  of its own: the serve vouches for the workers it enrolls. A serve that passed
  its gate offline, or on a sign-in token alone, cannot, and the worker stops
  with `auth gate blocked`.
- The member's serve rate-limits bursts of connections from one address. Every
  member command is tried again after 2, 5 and 10 s when it fails for any reason
  but rights or sign-in.

## Methods

| Method         | Does                                                                                                                                                                             | Repeat run                   |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `install`      | The pinned binary (digest-checked), the account and its 0700 `home`, `cache`, `secrets`, the CA, the unit. Starts nothing                                                        | Changes nothing              |
| `deliverToken` | Makes both tokens on the member and streams them into `secrets/token` and `secrets/server-token` on the worker                                                                   | Mints and delivers nothing   |
| `connect`      | Starts the unit (restarts it when the binary, unit or CA changed), waits for the member to list the worker, checks binding                                                       | Restarts nothing             |
| `health`       | Reads the unit's state, whether its files are as installed (`installed`, `tokenFiles`) and, on the member, the worker's status and labels, its token's state, expiry and binding | Reads only                   |
| `drain`        | `systemctl stop`: one SIGTERM to the worker (`KillMode=mixed`), on which swamp finishes in-flight dispatches. Waits the stop                                                     | A stopped worker: `inactive` |
| `update`       | Brings a worker to the release asked for and the definition's settings: replaces what differs, drains it, starts it and checks it is back on the same identity                   | Restarts nothing             |
| `rotate`       | Replaces both tokens over a drained restart, revokes the old ones and shows that the serve refuses them                                                                          | Rotates again                |
| `remove`       | Drains, disables and deletes the unit and token files, revokes the enrollment token and the server tokens                                                                        | Nothing left: succeeds as is |
| `revoke`       | Revokes both kinds of token on the member and asks nothing of the worker's machine: for one that is gone. Nothing is drained                                                     | Nothing left: succeeds as is |

Every method writes one `worker` record, named by its phase (`installed`,
`token`, `connected`, `health`, `drained`, `updated`, `rotated`, `removed`,
`revoked`) and the machine's fleet host (`health-<host>`), so workers of one
name in different clusters can share a definition: each step's reply, the files'
paths and digests, the delivered tokens' paths, digests and how they were made
(`minted`, `revealed`, `rotated`), the worker's machine id and a summary. A
method that ends short of its goal (`not-bound`, `still-draining`) writes its
record with `ok: false` and the reason, then fails.

- **`deliverToken`.** The enrollment token is
  `swamp worker token create <name> --max-enrollments 1 --label k=v ... --duration <tokenDuration>`,
  run on the member against its own serve. One that exists, unused or enrolled,
  is revealed (`swamp worker token reveal`) and compared, by digest, with the
  worker's file: the same credential is kept, and a missing file or another
  credential (after a restore) gets the current one. Only a missing, revoked or
  expired token is minted. Labels that differ from the token's refuse the run
  (`labels-changed`).
- **A restored member.** A member put back to a backup knows its tokens as they
  were then. Both files are compared, the current credentials are sent where
  they differ, and a running worker that read the old ones is drained, for
  `connect` to start it again.
- **The server token.** A serve in token auth mode admits no WebSocket without a
  server token, workers included. `deliverToken` mints one for the principal
  `worker:<name>`, which holds no grants (it cannot read or run anything), as
  `<name>-c<time>` with the same lifetime, and the unit passes it as
  `--server-token-file`.
- **Identity.** The unit runs `swamp worker connect` with
  `--cache-dir <root>/cache`, where swamp keeps the machine id the token binds
  to. A restart re-enrolls on the same token; `connect` and `health` check that
  the member's binding is the worker's machine id (`bound`).
- **A worker that does not connect** within 90 s fails `connect`. From the
  worker's machine a plain TCP connection to the serve is tried then: when it
  does not open, the reason is
  `worker machine cannot reach the serve at
  <host>:<port>` with `timeout` (a
  firewall or a network rule drops it) or `refused`, else `not-connected`.
- **`update`** first checks what could keep the worker from coming back: that it
  is installed (`not-installed`, `no-token`), that its enrollment token works
  (`state-expired`, `state-revoked`, `state-absent`; `rotate` makes new ones),
  that the labels are the token's (`labels-changed`) and that it has a server
  token (`no-server-token`). A refusal there changes nothing. The new files go
  in beside the running worker, so a failed download leaves it running. Then it
  is drained and started, on the same tokens. `changed` says whether anything
  differed, `previousBinary` is the digest of the binary before. A worker that
  was stopped is started. There is no rollback: when the new release does not
  connect, name the one before (`previousVersion` in the summary) with
  `allowDowngrade`.
- **`rotate`** drains the worker, revokes its enrollment token and makes it
  again under the same name, mints another server token, delivers both and
  starts the worker. Then the older server tokens are revoked. swamp's own
  `worker token rotate` is not used: it leaves the old token valid until its
  date. It works the same with a token that has ended. The worker's machine then
  asks the serve with the server token it had: `oldServerToken` is `refused`
  (`none` when it had no other), `newServerToken` is `accepted`, or the method
  fails (`old-token-accepted`, `tokens-unclear`). Stopped anywhere, the same
  call makes both anew. It needs `curl` and `cp` on the worker's machine.
- **`revoke`** is for a worker whose machine is gone or cannot be reached. One
  that still runs loses its connection and the step it had: use `remove` for it.
- **`remove`** leaves the account, the binary and the cache. The member's record
  of the disconnected worker stays until swamp's own worker GC drops it (24 h by
  default): `swamp worker prune` acts on the whole pool, not on one worker.
- **As root**, files in the account's directory (the machine id, the `.applied`
  stamp) are read and written as the account (`runuser`), and a symlink there is
  refused, so a dispatched step cannot point root at another file.
- **The unit** runs as the account, `UMask=0077`, `NoNewPrivileges`,
  `PrivateTmp`, `ProtectSystem=strict` with only `root` writable,
  `Restart=on-failure`. Dispatched steps run under the same limits.

Each method logs what it is doing as it goes, and never a token.

## Secrets

`@swamp/ssh` records arguments and output verbatim in data, so no token goes
through it:

- The commands that print a token (`create`, `reveal`, `mint-server`,
  `reveal-server` in `member_script.ts`) run on the member over `ssh` itself, as
  the `member` source of serve's secret delivery (`../serve/deliver.ts`
  `capture`): their standard output is the token, read into memory and never
  logged. The script goes as one base64 argument, because `capture` takes
  one-line arguments.
- The token goes to the worker over SSH standard input with serve's `deliver`: a
  0600 file in the 0700 `secrets` directory, owned by the account, renamed into
  place after both sides agreed on its SHA-256. See serve's README,
  [How it delivers](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/swamp/serve/README.md#how-it-delivers).
- `rotate` makes and delivers its tokens the same way. The old server token
  stays on the worker's machine, 0600 in `secrets`, until the serve refused it,
  and `curl` reads it from standard input: only the answer's status is printed.
- Each target's private key is read from the vault it names, inside the method.
  The method runs on the serve or in a local run, not on a remote worker.

## Checks

From the checkout, with `deno` and `swamp` on PATH:

```sh
pkg=extensions/models/swamp/worker
deno fmt --check "$pkg"
deno lint "$pkg"
deno check "$pkg"
deno test --allow-read --allow-write --allow-env --allow-run \
  --allow-net=127.0.0.1 "$pkg"
swamp extension push "$pkg/manifest.yaml" --dry-run
```

The tests need the SSH harness (`bwrap`, `sshd`, `ssh`, `ssh-agent`, `ssh-add`,
and the pinned `@swamp/ssh` pulled once: see
`../../provider/contract/README.md`), `openssl`, and the pinned release archive,
downloaded once into `~/.cache/swamp-serve` and checked by digest. They take
about a minute and a half. `WORKER_SANDBOX=0` runs only the tests without the
sandbox, as the fast `deno task test:swamp` does unless `WORKER_SANDBOX=1`.

| File               | Holds                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------- |
| `worker.ts`        | The behavior: settings, unit, methods, runtime                                          |
| `fleet.ts`         | The fleet behavior: rollouts, their records, and `ssh` without `@swamp/ssh`             |
| `adopt_script.ts`  | The operations run on an adopted worker, for Linux and macOS                            |
| `release.ts`       | Looks a release up by name in swamp's artifact store, and checks it                     |
| `worker_script.ts` | The operations run on the worker (serve-hub's `binary` installs the release)            |
| `member_script.ts` | The operations run on the member: metadata through `@swamp/ssh`, tokens through capture |
| `check_worker.ts`  | Inside the sandbox: the member, the worker machine, the scenarios, the secret scan      |
| `fleet_test.ts`    | Adopted workers and rollouts, and `adopt_script.ts` against stand-in service managers   |
| `worker_test.ts`   | One test per scenario, the scan, and tests of settings, unit and scripts                |

In the sandbox:

- The member is a real swamp serve (the pinned build) with TLS from its own CA,
  token auth and `user:serve-admin` as admin, in serve's member layout, with its
  Swamp Club key and sign-in token files, behind its own sshd. The worker
  machine is another sshd. Every command goes through the pinned `@swamp/ssh`
  and every token through serve's delivery, as in a real run.
- The worker gets the real pinned archive through a fake `curl`, and its unit
  runs the real `swamp worker connect` against the member serve.
- Stand-ins: `systemctl` is a fake that starts the unit's ExecStart with its
  environment and stops it with one SIGTERM, as `KillMode=mixed` does; each
  login is the service account (no root, no `runuser` or `useradd`); and the
  member serve is offline, so it cannot vouch for the worker: the worker gets
  the sandbox's cached sign-in in its config directory instead.
- Scenarios: install, a repeat that changes nothing, both tokens minted with
  their lifetime and labels, a repeat that mints nothing, a lost or stale token
  file revealed again, connect bound to the machine id, a repeat that restarts
  nothing, health, a restart that keeps the identity on the same token, drain by
  one SIGTERM, rotate of both tokens with the old ones refused, rotate of an
  enrollment token that had ended, update of a changed worker and a repeat that
  restarts nothing, changed labels refused, remove, a repeat remove, other
  labels after it, and revoke.
- The scan looks for every token, the member's admin token, its Swamp Club key
  and sign-in token and the TLS key (raw, by line and base64 encoded) in
  everything swamp printed and every file the run left, except the worker's
  `secrets`, the member's private directory and the harness's keys.
- **Not in the sandbox:** a dispatch in flight during a drain. An offline serve
  sends the worker no dispatch. It was checked by hand against an online member
  serve of the same build (the dispatch finished, then the worker stopped), and
  the live run covers it.
