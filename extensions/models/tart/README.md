# @ehazlett/tart

Run [Tart](https://tart.run) VMs on an Apple silicon Mac from swamp, either on
the Mac running swamp or on a Mac that joins your swamp server as a **worker**:
workflows send VM methods to it by worker name when given `host`, and run them
locally when not. Each VM is one behavior: its name is the VM's name and its
global arguments are the VM's specification.

- `create` clones the VM from an OCI image (pulling it if needed) or a local VM,
  and applies cpu, memory, disk, and display. It does not start the VM.
- `update` applies changed cpu, memory, disk, and display to a stopped VM.
- `start` runs `tart run` under a launchd job of its own,
  `dev.ehazlett.tart.<vm>`, so the VM keeps running after the method returns,
  and waits for Tart to report it running.
- `ip` waits for the running guest's address and records it.
- `exec` runs one command or script in the guest; `bootstrap` runs a list of
  steps there (installing tools, writing configuration), skipping those already
  done. Both go through the Tart Guest Agent (`tart exec`).
- `stop`, `restart`, `suspend`, and `delete` interrupt or destroy a VM, so they
  refuse to run without `confirm: true`. `stop` asks the guest to shut down and
  forces it off only if it has not after `stopTimeoutSeconds`.
- Every method reads the VM first and does nothing that is already done, so
  re-running one is safe. Each records the VM afterwards as
  `ehazlett.tart.vm/v1` data.

Guests can be macOS or Linux, whatever the image is.

Two more types look after the Mac itself: `@ehazlett/tart/host` checks and
installs Tart, and `@ehazlett/tart/image` manages the cache of OCI images VMs
are cloned from. Workflows tie them together: see [Workflows](#workflows).

## Install

```sh
swamp extension pull @ehazlett/tart
```

## Setting up the Mac

1. Install Tart from the `openai/tools` tap:

   ```sh
   brew trust --formula openai/tools/tart   # Homebrew refuses untrusted taps
   brew install openai/tools/tart
   ```
2. On the swamp server, mint an enrollment token:
   `swamp worker token create mac-mini`.
3. On the Mac, connect it as a worker, with labels that say what it is and a
   cache directory that survives restarts:

   ```sh
   swamp worker connect https://swamp.example.com \
     --token-file ~/.swamp-worker-token \
     --label tart=host --label os=macos \
     --cache-dir ~/Library/Caches/swamp-worker
   ```

   `swamp worker daemon enable` installs the same thing as a launchd service.

VMs run as the worker's user, in that user's launchd domain. With
`launchdDomain: auto` (the default) that is the user's GUI session (`gui/<uid>`)
when the user is logged in, else its background domain (`user/<uid>`).
Virtualization.framework guests are most reliable in a GUI session, so on a
dedicated Mac turn on automatic login for the worker user.

## Example

```yaml
# A macOS VM with 8 vCPUs and 16 GiB on the Mac worker "mac-mini".
type: "@ehazlett/tart/vm"
name: build-01
globalArguments:
  image: ghcr.io/cirruslabs/macos-sequoia-base:latest
  worker: mac-mini
  cpu: 8
  memoryMb: 16384
  diskGb: 100
```

```sh
swamp behavior run build-01 create
swamp behavior run build-01 start
swamp behavior run build-01 ip
swamp behavior run build-01 exec --input 'command:json=["sw_vers"]'
swamp behavior run build-01 stop --input confirm=true
```

## Running commands in the guest

`exec` and `bootstrap` need the Tart Guest Agent in the guest. Cirrus Labs
images other than the vanilla ones have it; for others, install
[tart-guest-agent](https://github.com/cirruslabs/tart-guest-agent). Commands run
as the agent's user (`admin` in Cirrus Labs images, which has password-less
`sudo`). Both methods first wait up to `agentTimeoutMs` for the agent to answer,
so they can run straight after `start`.

`exec` takes either `command`, an argv run without a shell, or `script`, run
with `shell -c` (`/bin/sh` unless set). `env` sets variables for it. It records
the exit code and the last 16384 characters of each output stream as
`ehazlett.tart.exec/v1` (`stdoutTruncated` and `stderrTruncated` say whether one
was cut), and fails on a non-zero exit unless `allowFailure: true`. The names of
`env` variables are recorded; their values are not. Values are passed to
`tart exec` as arguments, though, so anyone on the Mac or in the guest can see
them in the process list while the command runs: don't put secrets in `env`.

```sh
swamp behavior run build-01 exec \
  --input script='brew --version' --input shell=/bin/zsh
```

`bootstrap` runs the behavior's `bootstrap` steps, or the method's `steps`
instead when given, in order. Each step is a script, with:

| Field            | Default   | Meaning                                              |
| ---------------- | --------- | ---------------------------------------------------- |
| `name`           | required  | Unique within the list; names the step in the record |
| `run`            | required  | Script, run with `shell -c`                          |
| `unless`         | unset     | Check script; when it exits 0 the step is skipped    |
| `env`            | `{}`      | Variables for both scripts                           |
| `shell`          | `/bin/sh` | Shell for both scripts                               |
| `timeoutSeconds` | `1800`    | Upper bound on the step                              |

The first step that fails or times out stops the rest. Each run records every
step's status (`ran`, `skipped`, `failed`, `timedOut`, `notRun`), exit code, and
output as `ehazlett.tart.bootstrap/v1`. With `unless` checks, running
`bootstrap` again only does what is not done yet.

```yaml
globalArguments:
  image: ghcr.io/cirruslabs/macos-tahoe-base:latest
  bootstrap:
    - name: xcodes
      unless: command -v xcodes
      shell: /bin/zsh
      run: |
        eval "$(/opt/homebrew/bin/brew shellenv)"
        brew install xcodesorg/made/xcodes
    - name: hostname
      run: sudo scutil --set HostName build-01
```

A command that outlives its timeout is recorded as `timedOut`, but `tart exec`
cannot stop it in the guest: it may still be running there.

## A swamp worker in the guest

`connectWorker` makes the VM a swamp worker of its own, so one large Mac can
offer both macOS and Linux workers. In the running guest it:

1. installs swamp in `~/.local/bin` with swamp's installer, unless it is there
   (or is not `swampVersion`, when that names a release);
2. writes the enrollment token, and the server token when given, to
   `~/.swamp-worker/` readable by the guest user only. Tokens travel on
   `tart exec`'s standard input, never as arguments, and records keep only the
   token's name;
3. runs `swamp worker connect` as a service: a LaunchAgent
   (`dev.ehazlett.tart.guest-worker`) in a macOS guest, a systemd unit
   (`swamp-worker.service`, as the agent's user, with `sudo`) in a Linux one. It
   starts again when the VM boots;
4. waits for the worker to enroll, and records its name, labels, and service as
   `ehazlett.tart.worker/v1`.

The worker is named after its enrollment token, so mint one per VM, named after
it. A token the serve refuses (revoked, expired, or out of machines) fails the
method at once, saying so, and leaves the service stopped.

Its labels are `tart=guest`, `os=macos` or `os=linux`, `tart-host=<worker>` (the
Mac's worker name, when the behavior's `worker` is set), and `tart-vm=<vm>`,
under any `labels` given.

```sh
swamp behavior run build-01 connectWorker \
  --input url=wss://swamp.example.com/ \
  --input token='${{ vault.get(default, BUILD_01_WORKER_TOKEN) }}'
```

| Argument                | Default  | Meaning                                                         |
| ----------------------- | -------- | --------------------------------------------------------------- |
| `url`                   | required | The serve's worker address, or a proxy's in front of it         |
| `token`                 | required | Enrollment token (sensitive)                                    |
| `serverToken`           | unset    | Server access token, when the serve or proxy asks for one       |
| `labels`                | `{}`     | More labels, or overrides of the defaults                       |
| `id`                    | `""`     | The worker's id, one of several in the VM; empty = the original |
| `user`                  | `""`     | Guest user to run it as, created if missing (needs `id`)        |
| `allowAgentUser`        | `false`  | Let `user` name the agent's own user, which isolates nothing    |
| `swampVersion`          | `stable` | Release to install; `stable` keeps whatever is installed        |
| `installTimeoutSeconds` | `900`    | Upper bound on installing swamp                                 |
| `enrollTimeoutSeconds`  | `90`     | How long the worker has to enroll                               |

Running it again with the same arguments changes nothing; changed tokens,
labels, or URL restart the worker. `disconnectWorker` (with `confirm: true`)
stops it and removes its service and tokens. Neither it nor `delete` can revoke
the token: revoke it on the serve, so it cannot enroll again.

Without `id`, everything above is the VM's one original worker, exactly as it
always was. With an `id`, a VM runs several workers, each connected to its own
serve; see
[A shared VM with several projects](#a-shared-vm-with-several-projects).

## A shared VM with several projects

macOS lets a Mac run only two macOS VMs at once, so one large macOS VM is better
shared: each project attaches its own worker, connected to its own serve, and
runs its jobs as its own guest user.

```sh
# In each project: mint an enrollment token on its own serve, named apart from
# the VM (a token's name is the worker's name, and a VM behavior of the same
# name would clash with the token's definition), and put it in a vault.
swamp workflow run @ehazlett/tart/attach-worker \
  --input name=macos-worker --input id=vmac --input user=vmac \
  --input workerUrl=wss://vmac.example.com/ \
  --input vault=default --input tokenKey=VAELIS_WORKER_TOKEN
```

Each `id` has its own of everything, and changing one never touches another:

| What    | The original worker (no `id`)          | Worker `<id>`                                                 |
| ------- | -------------------------------------- | ------------------------------------------------------------- |
| Service | `dev.ehazlett.tart.guest-worker`       | `dev.ehazlett.tart.guest-worker.<id>`                         |
|         | `swamp-worker.service`                 | `swamp-worker-<id>.service`                                   |
| Files   | `~/.swamp-worker/{token,…,worker.log}` | `~/.swamp-worker/<id>/…`, in its user's home                  |
| Record  | `worker`                               | `worker-<id>` (both `ehazlett.tart.worker/v1`, with `id`)     |
| Label   | (none)                                 | `tart-worker=<id>`, beside `tart=guest`, `os`, `tart-host`, … |
| Runs as | the Tart Guest Agent's user            | `user`, or the agent's user when `user` is empty              |

An id is lower-case letters, digits and `-`; `token`, `server-token` and `cache`
are refused, since an id's directory sits beside the original worker's files.

**A project's guest user.** With `user`, `connectWorker` creates the user if it
is missing: a standard account (not an admin, no `sudo`, no password, hidden
from the login window) with a group of its own, a uid never given out before
(the highest given out is kept in the guest, so a removed project's leftovers in
`/tmp` or `/Users/Shared` never pass to a new one), and a home only it can read
(`/Users/<user>` or `/home/<user>`, mode 700). It is marked as this extension's
(`swamp tart worker` in its comment field). swamp is installed in that user's
`~/.local/bin`, and the worker's tokens, cache and log are written as that user,
mode 600; tokens still travel only on standard input. On macOS the worker is a
LaunchDaemon (`/Library/LaunchDaemons/…`, `UserName` set to the user), so it
starts at boot with no one logged in; on Linux, a systemd unit with `User=`. An
existing user may run a worker too, unless it is a system account (uid below 500
on macOS, 1000 on Linux), but it is never changed or removed, and
`connectWorker` warns about it: its groups (an admin, say) and the modes of its
home stay as they are, so it is only as isolated as they make it. For isolation,
let `connectWorker` create the user. A user that only a directory service knows
(LDAP or Active Directory on macOS; LDAP or sssd on Linux, a user
`getent passwd` finds but `/etc/passwd` does not list) is refused, never used or
removed. A worker an earlier version attached as such a Linux user can no longer
be attached again, but `disconnectWorker` without `removeUser` still removes its
service and files. `root`, `daemon` and `nobody` are always refused, and so is
the agent's own user unless `allowAgentUser: true`. Connecting a project user
also closes the agent's home to other users (`chmod go-rwx`): every local macOS
account is in group `staff`, which owns homes, so a group of one's own is not
enough.

**What a user isolates.** Each project's home is closed to the others, and with
it everything kept there: its keychains (`~/Library/Keychains`), Xcode's
DerivedData, signing certificates and provisioning profiles, App Store Connect
keys, caches and checkouts. One project's jobs cannot read another's. Xcode in
`/Applications` and a Homebrew prefix stay readable by all. What it does **not**
isolate:

- the agent's user (`admin` in Cirrus Labs images). It is an admin with
  password-less `sudo`, so it can read every home. Its own worker, the original
  one, is in no way isolated: a project that needs isolation must use an `id`
  and a `user`, and no project's jobs should run on the original worker of a
  shared VM;
- anything a project puts outside its home on purpose (`/tmp`, `/Users/Shared`).

A LaunchDaemon has no login session: the user's login keychain is not unlocked,
and there is no GUI session. A signing job makes its own keychain in its home
and unlocks it with a password it holds:

```sh
security create-keychain -p "$KC_PASS" build.keychain
security unlock-keychain -p "$KC_PASS" build.keychain
security import cert.p12 -k build.keychain -P "$P12_PASS" -T /usr/bin/codesign
security list-keychains -d user -s build.keychain
```

Whether the Simulator boots without a GUI session has not been checked on a live
VM yet. If UI tests or `simctl boot` need one, give that project a macOS VM of
its own and run them on its original worker there; on a shared VM, no project's
jobs belong on the original worker.

**Seeing and detaching.** `listWorkers` records every worker service in the
guest as `ehazlett.tart.workers/v1`: id, user, url, labels, whether it runs, and
what its log says it enrolled as, read from the services themselves rather than
from records. A service file that names an id or user this extension would not
write is listed under `skipped` and left alone. To detach one project:

```sh
swamp workflow run @ehazlett/tart/detach-worker \
  --input name=macos-worker --input id=vmac --input confirm=true
```

`disconnectWorker` (which `detach-worker` runs) takes `id`, and with
`removeUser: true` also deletes the worker's user, its group and its home, after
killing its processes. It refuses a user it did not create, a user whose home is
not `/Users/<user>` or `/home/<user>`, the agent's user, and a user another
worker still runs as, all before changing anything. Once the service is gone,
name the user to remove with `user`. `disconnectWorkers` (`confirm: true`) takes
every worker down in one call and leaves the users; `delete-vm` runs it. None of
them revokes tokens: revoke each on its serve.

Linux guests' project users (`useradd`, `User=`, `userdel`) are covered by the
unit tests only; they have not run on a live VM yet.

## A project's worker on the Mac itself

Some work cannot run in a Tart guest at all: a macOS guest cannot run VMs of its
own, so a project that boots Linux VMs through Virtualization.framework (a
microVM runner's macOS tests, say) needs a worker on the bare-metal Mac. Such a
project gets a worker of its own on the Mac, enrolled with its own serve and
kept apart from the Mac's existing worker. For anything a guest can do, use
`attach-worker` instead: a guest user isolates a project, and this does not.

```sh
# In the project: mint an enrollment token on its own serve and put it in a
# vault the Mac's serve can read. Run through the serve the Mac's worker is
# connected to, naming the Mac's host behavior.
swamp workflow run @ehazlett/tart/attach-host-worker \
  --input host=mac-mini --input id=microvm \
  --input workerUrl=wss://swamp.example.com/ \
  --input vault=default --input tokenKey=MICROVM_WORKER_TOKEN \
  --input concurrency=2 \
  --input path=/Users/runner/.cargo/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
```

The workflow's `check` job asserts that `id` is set, then `connectWorker` runs
on the Mac the host record names (`worker` in the host behavior's arguments,
recorded by `sync`; `affinity: true`), or locally when the record names no
worker. Its inputs are `host`, `id`, `workerUrl`, `vault`, `tokenKey`,
`serverTokenKey` (when the serve or its proxy asks for a server access token),
`workerLabels`, `concurrency` (a positive integer or `auto`; empty keeps
swamp's 1) and `path` (the jobs' `PATH`, for toolchains in the user's home such
as `~/.cargo/bin`; empty keeps
`/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`).

| What    | Worker `<id>` on the Mac                                                                            |
| ------- | --------------------------------------------------------------------------------------------------- |
| Service | LaunchAgent `dev.ehazlett.tart._host-worker.<id>`, in the Mac worker user's launchd domain          |
| Files   | `~/.swamp-worker/<id>/` (700): `token`, `server-token`, `cache`, `worker.log` (600), and its marker |
| Record  | `worker-<id>` on the host behavior (`ehazlett.tart.host-worker/v1`)                                 |
| Labels  | `tart=host-worker`, `os=macos`, `tart-host=<Mac worker>`, `tart-host-worker=<id>`, then yours       |
| Runs    | `~/.local/bin/swamp` (or `swampPath`), the swamp the Mac's worker has; it is not installed for you  |

**Runs as the Mac worker's user, in its GUI session.** No macOS user is created:
the worker is a LaunchAgent of the user the Mac's own worker runs as, in the
domain the host behavior's `launchdDomain` gives (`auto` takes `gui/<uid>` when
that user is logged in). That is on purpose: the GUI session is where
Virtualization.framework guests run most reliably, and where a person can answer
macOS permission prompts (Local Network, Full Disk Access) the first time a job
needs them. In `gui/<uid>` its plist is in `~/Library/LaunchAgents`, so it
starts again at login. In the background `user/<uid>` domain (no one logged in)
the plist sits in the id's own directory, so a later login never loads a second
copy, and the worker does not come back after a reboot by itself: run
`attach-host-worker` again. A run in either domain first stops the worker in
both.

**What it can reach.** The worker runs with the Mac user's full rights, the same
as the Mac's own worker: its home, its keychains, every Tart VM, and the other
workers on the Mac. Several projects' host workers are not isolated from each
other: a job from one can read another's tokens in `~/.swamp-worker/`, and the
Mac's own worker's token, and enroll with them. Give a host worker only to
projects you trust as much as the Mac's own serve; a project that needs
isolation belongs in a VM, with `attach-worker` and its own guest user.

**Never another worker's.** The Mac's own worker was installed by hand, perhaps
in `~/.swamp-worker/global`. `connectWorker` writes into an id's directory only
when it made it, which it marks with a `.tart-host-worker` file: a directory
without the mark is refused, and left as it is, by both methods. The id is
required; `token`, `server-token` and `cache` are refused, as for guest workers.
The directory and its mark are made in one step, and a disconnect renames the
directory away before deleting it, so a run cut off part way never leaves the id
unusable.

Re-running with the same inputs changes nothing; a new token, label, concurrency
or path rewrites the files and plist and restarts only this worker. A worker the
run started that does not enroll (a refused token, or no enrollment within
`enrollTimeoutSeconds`) is stopped and its LaunchAgent removed, so no login
starts it again with that token; its directory stays, and `attach-host-worker`
with a good token brings it back. A swamp at `swampPath` whose `--version` fails
is still used, its release recorded as `null` with a warning. Tokens are written
from standard input and never appear in a command line or a log. To detach it:

```sh
swamp workflow run @ehazlett/tart/detach-host-worker \
  --input host=mac-mini --input id=microvm --input confirm=true
```

`disconnectWorker` stops the job in both domains and removes its plist and
`~/.swamp-worker/<id>/`, never another id's or the Mac's own worker. **The
enrollment token stays valid**: revoke it on the project's serve, or anyone
holding it can enroll a worker there again.

## The Mac: `@ehazlett/tart/host`

One behavior per Mac, on its worker.

- `sync` records the Mac (macOS release, CPU, memory), Tart's version, the data
  directory's volume (mount point, file system, free space), the launchd domain
  VMs run in, and what the VMs take (how many run, their vCPUs and memory).
  `problems` lists in words whatever would stop VMs from running: Tart missing,
  an unmounted volume, a file system other than APFS (clones copy the whole
  disk), or a volume launchd jobs may not use. For a data directory under
  `/Volumes`, `sync` runs `tart list` once as a launchd job to see whether macOS
  lets it in (`checkVolumeAccess: false` skips this).
- `install` installs Tart from `openai/tools/tart` (trusting the tap first), or
  with `upgrade: true` upgrades it. It refuses when Tart is installed from
  another tap; uninstall that first.
- `connectWorker` and `disconnectWorker` (`confirm: true`) run a project's own
  swamp worker on the Mac itself; see
  [A project's worker on the Mac itself](#a-projects-worker-on-the-mac-itself).

```yaml
type: "@ehazlett/tart/host"
name: mac-mini
globalArguments:
  worker: mac-mini
  tartHome: /Volumes/VMs/tart
```

## Cached images: `@ehazlett/tart/image`

One behavior per Mac's cache, with the same `worker`, `tartPath`, and `tartHome`
as its VMs. Tart lists a pulled image twice, by tag and by digest; they are one
copy on disk and one image here.

- `pull` fetches an image ahead of the VMs that clone it, so `create` does not
  wait on it. Nothing to do if it is cached.
- `delete` (with `confirm: true`) removes one image, by tag or digest.
- `prune` removes every image not in `keep`, or with `olderThanDays` only those
  Tart has not used for that long. Without `confirm: true` it only records what
  it would delete (`dryRun: true`, `removed`), so run it once without to see.
- `sync` records the cache as `ehazlett.tart.images/v1`.

Deleting a cached image never touches a VM cloned from it: a clone is a copy.
Only a later `create` from that image is slower, pulling it again. Tart also
prunes its cache on its own when a pull or clone runs short of space (unless
`TART_NO_AUTO_PRUNE` is set in the worker's environment).

```sh
swamp behavior run mac-mini-images pull \
  --input image=ghcr.io/cirruslabs/macos-tahoe-base:latest
swamp behavior run mac-mini-images prune \
  --input 'keep:json=["ghcr.io/cirruslabs/macos-tahoe-base:latest"]'
```

## Workflows

Three workflows do the common jobs end to end. Where their steps run depends on
`host`:

- **`host` given**: every step runs on the Mac with that worker name, so run the
  workflow through the serve the Mac's worker is connected to.
- **`host` empty** (the default): `create-vm` runs every step locally, on the
  machine running the workflow, and leaves the VM's `worker` unset. The others
  run on the worker the VM's record names, or locally when it names none.

A local run through a serve runs on the serve's own machine, and a serve in
remote-only mode refuses it: pass `host` there. `create-vm` without `host` stops
before changing anything when the VM's record names a worker, so a VM on another
Mac is never cloned again locally; pass that `host`.

```sh
# On the Mac itself, no worker needed:
swamp workflow run @ehazlett/tart/create-vm --input name=dev-01
swamp workflow run @ehazlett/tart/vm-action --input name=dev-01 --input action=stop
```

`@ehazlett/tart/create-vm` takes a VM from nothing to running:

1. `host`: records the Mac as behavior `tart-host-<host>` (`tart-host-local`
   without `host`; skipped while its last record shows no problems), then stops
   the run if it has one, such as Tart missing or `tartHome` on an unmounted
   volume;
2. `image`: pulls the image into `tart-images-<host>`'s cache
   (`tart-images-local` without `host`; skipped when it is cached, or with
   `pull=false` for a local VM);
3. `create`, `start`, and `ip`: clones the VM as behavior `<name>`, starts it,
   and waits for its address;
4. `bootstrap`: runs `bootstrap` steps in the guest, when there are any;
5. `worker`: makes the VM a swamp worker, when `workerUrl` is set. Its tokens
   come from a vault by key name (`vault`, `tokenKey`, and `serverTokenKey` when
   the serve asks for one), so they never pass through the run's inputs. This is
   the VM's original worker; more attach with `attach-worker`.

```sh
swamp vault put default BUILD_01_WORKER_TOKEN < build-01.token  # the token minted for build-01

swamp workflow run @ehazlett/tart/create-vm \
  --input name=build-01 --input host=mac-mini \
  --input image=ghcr.io/cirruslabs/ubuntu:latest --input cpu=4 \
  --input 'bootstrap:json=[{"name":"git","run":"sudo apt-get install -y git","unless":"command -v git"}]' \
  --input workerUrl=wss://swamp.example.com/ \
  --input vault=default --input tokenKey=BUILD_01_WORKER_TOKEN
```

`cpu`, `memoryMb`, and `diskGb` of `0`, and `display` and `tartHome` left empty,
keep the image's (or Tart's) own. Running it again converges: steps already done
do nothing, and a VM that exists is left as it is, with a warning if its
arguments changed (`update` applies them). A create that fails part way leaves
no VM behind: it is built under a staging name and renamed when it is ready.

The workflow sets the VM behavior's arguments to its inputs, and arguments it
has no input for go back to their defaults: re-running it on a VM you gave
`suspendable`, `graphics`, or `stopTimeoutSeconds` by hand resets them. Set
those again with `swamp behavior edit` afterwards, or create such VMs with
`swamp behavior run` directly.

`@ehazlett/tart/vm-action` runs one of `start`, `stop`, `restart`, `suspend`,
`sync`, or `ip` on a VM. `@ehazlett/tart/delete-vm` takes every worker in the VM
down, found in the guest itself, and deletes the VM; it needs `confirm=true`,
and a guest it cannot reach (no agent within 30 seconds) is deleted anyway.
`@ehazlett/tart/attach-worker` attaches one project's worker (`id`, `user`,
`workerUrl`, `vault`, `tokenKey`, `serverTokenKey`, `workerLabels`) to a running
VM, and `@ehazlett/tart/detach-worker` (`id`, `removeUser`, `confirm`) detaches
it; see [A shared VM with several projects](#a-shared-vm-with-several-projects).
All four take `host`, or find the Mac from the VM's record, and run locally when
neither names one. `@ehazlett/tart/attach-host-worker` and
`@ehazlett/tart/detach-host-worker` do the same for a project's worker on the
Mac itself, taking the host behavior's name as `host` and running on the worker
its record names (locally when none); see
[A project's worker on the Mac itself](#a-projects-worker-on-the-mac-itself).

```sh
swamp workflow run @ehazlett/tart/vm-action --input name=build-01 --input action=restart
swamp workflow run @ehazlett/tart/delete-vm --input name=build-01 --input confirm=true
```

Deleting a VM leaves its worker's enrollment token valid: revoke it on the
serve.

## VM arguments

| Argument             | Default                  | Meaning                                                         |
| -------------------- | ------------------------ | --------------------------------------------------------------- |
| `image`              | required                 | OCI image or local VM to clone                                  |
| `worker`             | unset                    | The Mac's worker name, for workflows to target; unset = local   |
| `cpu`                | the image's              | vCPUs                                                           |
| `memoryMb`           | the image's              | Memory in MiB                                                   |
| `diskGb`             | the image's              | Disk size in GB; can only grow                                  |
| `display`            | the image's              | `WIDTHxHEIGHT`                                                  |
| `autostart`          | `false`                  | Start the VM when the worker user logs in                       |
| `graphics`           | `false`                  | Open a window for the VM (needs a GUI session)                  |
| `suspendable`        | `false`                  | Run with `--suspendable`, so `suspend` works                    |
| `stopTimeoutSeconds` | `60`                     | How long the guest has to shut down before it is forced off     |
| `tartPath`           | `/opt/homebrew/bin/tart` | The tart binary; launchd jobs have no Homebrew `PATH`           |
| `tartHome`           | Tart's (`~/.tart`)       | Tart's data directory (`TART_HOME`), e.g. on an external volume |
| `launchdDomain`      | `auto`                   | `auto`, `gui/<uid>`, or `user/<uid>` of the worker user         |
| `commandTimeoutMs`   | `30000`                  | Upper bound on each tart or launchctl read                      |
| `cloneTimeoutMs`     | `10800000`               | Upper bound on a clone, which may pull tens of GB               |
| `startTimeoutMs`     | `120000`                 | How long a started VM has to report running                     |
| `agentTimeoutMs`     | `300000`                 | How long `exec` and `bootstrap` wait for the guest agent        |
| `ipResolver`         | `dhcp`                   | `dhcp` (Tart's NAT network), `arp`, or `agent` (any network)    |
| `bootstrap`          | `[]`                     | Steps `bootstrap` runs in the guest                             |

Changes to `cpu`, `memoryMb`, `diskGb`, and `display` after `create` are applied
by `update`, to a stopped VM; `create` only warns when the VM differs from them.
A disk can grow, never shrink. Changes to `graphics`, `suspendable`, `tartPath`,
and `tartHome` apply at the next `start` or `restart`.

### Tart data directory

`tartHome` points Tart at another data directory, such as a larger external
volume. It is passed as `TART_HOME` to every tart call and to the VM's launchd
job. The directory must exist: a missing one usually means its volume is not
mounted, and Tart would quietly create an empty one in its place, so methods
refuse to run instead. APFS volumes clone VMs copy-on-write; other file systems
copy the whole disk.

macOS privacy protection keeps launchd jobs off external volumes (anything under
`/Volumes`) until you allow them, and a refused `tart run` waits silently
instead of failing. Before using a `tartHome` there, open **System Settings →
Privacy & Security → Full Disk Access** on the Mac and add
`/opt/homebrew/opt/tart/libexec/tart.app`. If the swamp worker itself runs as a
launchd service, add the `swamp` binary too, since its `tart` calls read the
same directory. Commands run over SSH are not a test of this: sshd has its own
access.

## launchd jobs

Each VM's job runs `tart run <vm> --no-graphics` (plus `--suspendable` when set)
with its output in
`~/Library/Application Support/dev.ehazlett.tart/logs/<vm>.log`. launchd
restarts `tart run` if it fails, but not after it exits cleanly: a guest that
shuts itself down, a `stop`, and a `suspend` all leave the VM down.

`stop` asks the guest to shut itself down and waits for it. It sends the job
`SIGUSR2`, which `tart run` passes on to the guest as a press of its power
button; Linux guests shut down on that. macOS asks the logged-in user what to do
instead, so a macOS guest is also told to shut down through its agent
(`sudo -n /sbin/shutdown -h now`, which needs password-less `sudo`, as Cirrus
Labs images have). A guest still booting misses the request, so it is asked
again every 5 seconds. Only a guest still up after `stopTimeoutSeconds` is
forced off with `tart stop`, which stops the VM at once, like pulling its plug.

The job's property list is written by `start` and removed by `stop`, except for
an `autostart` VM, whose job stays in `~/Library/LaunchAgents` so it starts
again at the next login. Others live in
`~/Library/Application Support/dev.ehazlett.tart/launchd/`, which launchd never
loads on its own.

### Upgrading from `com.ehazlett.tart`

Earlier versions named everything `com.ehazlett.tart`: each VM's job
(`com.ehazlett.tart.<vm>`, with its plist in `~/Library/LaunchAgents` or in
`~/Library/Application Support/com.ehazlett.tart/launchd/`), its log in
`~/Library/Application Support/com.ehazlett.tart/logs/`, and the guest workers'
services (`com.ehazlett.tart.guest-worker[.<id>]`) in macOS guests. Nothing
needs doing by hand:

- Every VM method finds a job under either label, in either launchd domain, and
  acts on the one that runs the VM. `stop` and `suspend` stop it and keep an
  autostart VM's LaunchAgent under whichever name it has; `delete` removes its
  job, plists and log under both names.
- A VM moves to the new names when a method next launches it: `restart` for a
  running VM, `start` for a stopped or suspended one. `start` leaves a VM that
  is already running as it is.
- `listWorkers`, `disconnectWorker` and `disconnectWorkers` see and remove a
  guest worker under either label. `connectWorker` for that `id` moves it to the
  new label, keeping its tokens and cache.

The old `~/Library/Application Support/com.ehazlett.tart` directory is left in
place. An old autostart LaunchAgent that a login loads still logs there, so
remove the directory only once nothing uses the old names: no
`com.ehazlett.tart.*` plist is left in `~/Library/LaunchAgents` or in its
`launchd/` directory, and neither of the worker user's launchd domains has such
a job: `launchctl print gui/$(id -u) | grep com.ehazlett.tart` and
`launchctl print user/$(id -u) | grep com.ehazlett.tart` print nothing. A
`restart` (or `start`) of each such VM gets it there.

## Commands run

`tart` (`--version`, `list`, `get`, `pull`, `clone`, `set`, `ip`, `exec`,
`stop`, `suspend`, `delete`), `/bin/launchctl` (`print`, `bootstrap`, `kill`,
`bootout`) in the worker user's own domain, and `id -u`; for `host`, also `df`,
`mount`, `sysctl`, `sw_vers`, and `brew` (`list`, `trust`, `install`,
`upgrade`). For a host worker, `connectWorker` and `disconnectWorker` run
`/bin/sh -c` scripts with a fixed `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`) as
the Mac worker's user: `printf`/`id` to read the user, `<swampPath> --version`,
`mkdir`, `chmod`, `cat`, `cmp`, `mv`, `rm` and `tail` on that worker's own
files, and `launchctl` (`print`, `bootout` in both of the user's domains,
`bootstrap`). Nothing runs as root on the Mac. In the guest, commands run as the
guest agent's user, and `connectWorker` uses `sudo` there for a Linux guest's
systemd unit. For a worker with a `user`, it also uses `sudo` for `dscl`,
`createhomedir`, `launchctl` in the system domain and LaunchDaemon files
(macOS), or `useradd`, `userdel` and `groupdel` (Linux), and `chmod` on the
agent's home. Everything in that user's home is done as the user, with
`sudo -n -u <user> -H`, and each such script starts with a `cd` into the user's
home (the one the guest's user lookup gave): `tart exec` starts in the agent's
home, which is closed to other users. When that home cannot be entered, the
script does not run and the error says so; removing a worker then finds no files
to remove.

**Guest state files.** Three files in the guest, all written with `sudo` and
read by every user lookup:

- `/var/db/swamp-tart-worker-uid` (macOS) and `/var/lib/swamp-tart-worker-uid`
  (Linux) hold the highest uid ever given to a created user, so none is given
  twice. `connectWorker` writes it after creating a user; nothing removes it.
- `/var/lib/swamp-tart-worker-groups` (Linux) lists, one per line, the groups
  this extension made, since a Linux group has no comment to mark it. A group
  counts as this extension's only while its name is listed. `connectWorker`
  lists the name before `useradd` creates the group. The list is rewritten, to
  the names whose group still exists, at the start of each create, after a
  failed `useradd`, and after each removal (`disconnectWorker` with
  `removeUser`), so a group someone makes later under a removed name is never
  used or removed. A name goes only when `getent group` says the group is not
  there, never on a lookup error. Known limit: a run cut off between a
  `groupdel` and the rewrite, or a name an earlier version left listed, stays
  listed with no group until the guest's next create or removal; a group made
  under that name in between would count as this extension's. A user created by
  a version from before the list (before 2026-11-22) has its group unlisted, so
  a full removal leaves that group if `userdel` keeps it, and the name is then
  refused until a person removes the group.

## Testing

```sh
deno task check:tart
deno task test:tart
```

The tests drive every method against a fake Mac (an in-memory tart and launchd),
so they run anywhere. Its guest keeps users and who owns each file, and refuses
a script that touches another user's home.

## License

AGPL-3.0-only. See [LICENSE.md](LICENSE.md).
