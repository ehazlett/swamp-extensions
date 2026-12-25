# @ehazlett/tart

**Create, run and delete [Tart](https://tart.run) virtual machines on Apple
silicon Macs from swamp.**

## Overview

Tart runs macOS and Linux virtual machines (VMs) on Apple silicon using Apple's
Virtualization.framework. This package drives it from swamp. Each VM is one
behavior: the behavior's name is the VM's name, and its global arguments are the
VM's specification (image, CPUs, memory, disk). Methods clone the VM from an OCI
image (a container-registry image, such as the Cirrus Labs macOS and Linux
images), start and stop it, find its IP address, run commands in it, and delete
it.

A started VM keeps running after the method returns: each one runs under its own
launchd job, `dev.ehazlett.tart.<vm>`. Methods that interrupt or destroy a VM
refuse to run without `confirm: true`. Every method reads the VM first and skips
what is already done, so re-running one is safe.

VMs run on a Mac: either the Mac running swamp, or a Mac joined to your swamp
serve as a **worker**. The packaged workflows send each step to the Mac named by
their `host` input, and run locally when `host` is empty. Only macOS on Apple
silicon (`darwin-aarch64`) can be a Tart host; guests can be macOS or Linux.

The package can also make a VM a swamp worker of its own, so one large Mac can
offer both macOS and Linux workers, and several projects can share one VM, each
as its own guest user.

## At a glance

| Type or workflow                    | Purpose                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------ |
| `@ehazlett/tart/vm`                 | One VM: create, start, stop, exec, bootstrap, guest workers, delete            |
| `@ehazlett/tart/host`               | One Mac: check it is ready, install Tart, run a project's worker on the Mac    |
| `@ehazlett/tart/image`              | One Mac's image cache: pull, list, delete, prune                               |
| `@ehazlett/tart/create-vm`          | Check the Mac, pull the image, create, start, bootstrap, optionally add worker |
| `@ehazlett/tart/vm-action`          | Run `start`, `stop`, `restart`, `suspend`, `sync` or `ip` on a VM              |
| `@ehazlett/tart/delete-vm`          | Take down the VM's guest workers and delete the VM (needs `confirm=true`)      |
| `@ehazlett/tart/attach-worker`      | Add one project's swamp worker to a running VM, as its own guest user          |
| `@ehazlett/tart/detach-worker`      | Remove one guest worker by id (needs `confirm=true`)                           |
| `@ehazlett/tart/attach-host-worker` | Run one project's swamp worker on the Mac itself                               |
| `@ehazlett/tart/detach-host-worker` | Remove that worker (needs `confirm=true`)                                      |

## Before you start

On each Mac that will run VMs:

1. Install Tart from the `openai/tools` tap (or run the host behavior's
   `install` method, which does the same):

   ```sh
   brew trust --formula openai/tools/tart
   brew install openai/tools/tart
   ```

2. For a remote Mac, join it to your serve as a worker. Mint a token on the
   serve with `swamp worker token create mac-a`, then on the Mac:

   ```sh
   swamp worker connect https://swamp.example.com \
     --token-file ~/.swamp-worker-token \
     --label tart=host --label os=macos \
     --cache-dir ~/Library/Caches/swamp-worker
   ```

   `swamp worker daemon enable` installs the same thing as a launchd service.

VMs run as the user swamp (or the worker) runs as, in that user's launchd
domain. Guests are most reliable in a logged-in GUI session, so on a dedicated
Mac turn on automatic login for that user.

`exec`, `bootstrap` and the worker methods need the
[Tart Guest Agent](https://github.com/cirruslabs/tart-guest-agent) in the guest.
Cirrus Labs images have it, except the "vanilla" ones.

## Quick start

Run this on the Mac itself.

```sh
# Install the extension
swamp extension pull @ehazlett/tart

# Check the Mac is ready (Tart installed, data directory usable)
swamp behavior create @ehazlett/tart/host mac-local
swamp behavior run mac-local sync

# Describe a VM: a macOS image with 4 vCPUs and 8 GiB of memory
swamp behavior create @ehazlett/tart/vm my-vm \
  --global-arg image=ghcr.io/cirruslabs/macos-tahoe-base:latest \
  --global-arg cpu=4 --global-arg memoryMb=8192

# Clone it (pulls the image the first time, which can take a while), start it,
# and wait for its address
swamp behavior run my-vm create
swamp behavior run my-vm start
swamp behavior run my-vm ip

# Run a command in the guest
swamp behavior run my-vm exec --input '{"command":["sw_vers"]}'

# Read back the VM's state and address
swamp data query 'behavior("my-vm")' --select content

# Shut it down, then delete it and its disk
swamp behavior run my-vm stop --input confirm=true
swamp behavior run my-vm delete --input confirm=true
```

## Examples

### Create a VM on a remote Mac

Run `create-vm` through the serve the Mac's worker is connected to. With `host`,
every step runs on that worker, and the VM records the worker so later workflows
find it without `host`:

```sh
swamp workflow run @ehazlett/tart/create-vm \
  --input name=build-01 --input host=mac-a \
  --input image=ghcr.io/cirruslabs/ubuntu:latest --input cpu=4

swamp workflow run @ehazlett/tart/vm-action --input name=build-01 --input action=restart
swamp workflow run @ehazlett/tart/delete-vm --input name=build-01 --input confirm=true
```

### Bootstrap a guest with steps

`bootstrap` runs a list of scripts in the guest, in order. A step whose `unless`
check exits 0 is skipped, so a second run only does what is left:

```sh
swamp behavior create @ehazlett/tart/vm dev-01 \
  --global-arg image=ghcr.io/cirruslabs/ubuntu:latest \
  --global-arg 'bootstrap=[{"name":"git","run":"sudo apt-get install -y git","unless":"command -v git"}]'

swamp behavior run dev-01 create
swamp behavior run dev-01 start
swamp behavior run dev-01 bootstrap
```

`create-vm` takes the same list as its `bootstrap` input and runs it after the
VM is up.

### Manage the image cache

Pull images ahead of time so `create` doesn't wait, and prune the rest. `prune`
without `confirm=true` only records what it would delete:

```sh
swamp behavior create @ehazlett/tart/image mac-images
swamp behavior run mac-images pull --input image=ghcr.io/cirruslabs/macos-tahoe-base:latest
swamp behavior run mac-images prune --input '{"keep":["ghcr.io/cirruslabs/macos-tahoe-base:latest"]}'
swamp behavior run mac-images prune \
  --input '{"keep":["ghcr.io/cirruslabs/macos-tahoe-base:latest"],"confirm":true}'
```

### Resize a stopped VM

Change `cpu`, `memoryMb`, `diskGb` or `display` in the behavior's arguments,
then apply them with `update` while the VM is stopped. A disk can grow but never
shrink:

```sh
swamp behavior edit my-vm          # e.g. set diskGb: 120
swamp behavior run my-vm stop --input confirm=true
swamp behavior run my-vm update
swamp behavior run my-vm start
```

### Make a VM a swamp worker

Put an enrollment token minted for the VM in a vault, then let `create-vm`
connect the worker as its last step:

```sh
swamp vault put default BUILD_01_WORKER_TOKEN < build-01.token
swamp workflow run @ehazlett/tart/create-vm \
  --input name=build-01 --input host=mac-a \
  --input workerUrl=wss://swamp.example.com/ \
  --input vault=default --input tokenKey=BUILD_01_WORKER_TOKEN
```

## Reference

### VM methods (`@ehazlett/tart/vm`)

| Method              | What it does                                                                               | Confirm |
| ------------------- | ------------------------------------------------------------------------------------------ | ------- |
| `create`            | Clone from `image` (pulling if needed), apply cpu, memory, disk, display. Doesn't start it |         |
| `update`            | Apply changed cpu, memory, disk, display to a stopped VM                                   |         |
| `start`             | Run the VM under its launchd job and wait until Tart reports it running                    |         |
| `stop`              | Ask the guest to shut down; force it off after `stopTimeoutSeconds`                        | yes     |
| `restart`           | Stop if running, then start; applies changed launch settings                               | yes     |
| `suspend`           | Save memory to disk and stop (needs `suspendable: true`); `start` resumes                  | yes     |
| `ip`                | Wait up to `waitSeconds` (default 120) for the guest's address and record it               |         |
| `exec`              | Run one command or script in the guest                                                     |         |
| `bootstrap`         | Run the `bootstrap` steps (or the method's `steps` input) in the guest                     |         |
| `connectWorker`     | Install swamp in the guest and run a swamp worker there as a service                       |         |
| `disconnectWorker`  | Stop one guest worker by `id` and remove its service and tokens                            | yes     |
| `disconnectWorkers` | Stop every guest worker; guest users are left                                              | yes     |
| `listWorkers`       | Record every worker service found in the guest; changes nothing                            |         |
| `sync`              | Record the VM's state and launchd job; changes nothing                                     |         |
| `delete`            | Stop the VM if it runs, remove its launchd job, delete the VM and its disk                 | yes     |

`create` leaves an existing VM as it is and only warns if it differs from the
arguments. A failed `create` leaves nothing behind: the VM is built under a
staging name and renamed when ready.

### VM arguments

| Argument             | Default                  | Meaning                                                            |
| -------------------- | ------------------------ | ------------------------------------------------------------------ |
| `image`              | required                 | OCI image or local VM to clone                                     |
| `worker`             | unset                    | The Mac's worker name, recorded for workflows to target            |
| `cpu`                | the image's              | vCPUs (1–64)                                                       |
| `memoryMb`           | the image's              | Memory in MiB (at least 1024)                                      |
| `diskGb`             | the image's              | Disk size in GB (at least 10); can only grow                       |
| `display`            | the image's              | `WIDTHxHEIGHT`                                                     |
| `autostart`          | `false`                  | Start the VM when the user logs in (GUI domain only)               |
| `graphics`           | `false`                  | Open a window for the VM (needs a GUI session)                     |
| `suspendable`        | `false`                  | Run with `--suspendable`, so `suspend` works                       |
| `stopTimeoutSeconds` | `60`                     | Grace period before a stopping guest is forced off                 |
| `tartPath`           | `/opt/homebrew/bin/tart` | The tart binary; launchd jobs have no Homebrew `PATH`              |
| `tartHome`           | `~/.tart`                | Tart's data directory (`TART_HOME`); must exist                    |
| `launchdDomain`      | `auto`                   | `auto`, `gui/<uid>` or `user/<uid>`                                |
| `commandTimeoutMs`   | `30000`                  | Upper bound on each tart or launchctl read                         |
| `cloneTimeoutMs`     | `10800000` (3 h)         | Upper bound on a clone, which may pull tens of GB                  |
| `startTimeoutMs`     | `120000`                 | How long a started VM has to report running                        |
| `agentTimeoutMs`     | `300000`                 | How long `exec`, `bootstrap` and worker methods wait for the agent |
| `ipResolver`         | `dhcp`                   | `dhcp` (Tart's NAT network), `arp`, or `agent` (any network)       |
| `bootstrap`          | `[]`                     | Steps `bootstrap` runs                                             |

`cpu`, `memoryMb`, `diskGb` and `display` change only through `update`, on a
stopped VM. `graphics`, `suspendable`, `tartPath` and `tartHome` apply at the
next `start` or `restart`.

### launchd jobs and stopping

- `start` writes a job `dev.ehazlett.tart.<vm>` that runs
  `tart run <vm> --no-graphics` (plus `--suspendable` when set), logging to
  `~/Library/Application Support/dev.ehazlett.tart/logs/<vm>.log`.
- launchd restarts `tart run` if it fails, but not after a clean exit: a guest
  that shuts itself down, `stop` and `suspend` all leave the VM down.
- `stop` removes the job's plist, except for an `autostart` VM, whose plist
  stays in `~/Library/LaunchAgents` so it starts at the next login. Other plists
  live in `~/Library/Application Support/dev.ehazlett.tart/launchd/`, which
  launchd never loads on its own.
- `launchdDomain: auto` picks the user's GUI session (`gui/<uid>`) when logged
  in, else its background domain (`user/<uid>`).
- `stop` sends the job `SIGUSR2`, which Tart passes to the guest as a power
  button press; Linux guests shut down on it. A macOS guest is also told
  `sudo -n /sbin/shutdown -h now` through its agent, which needs password-less
  `sudo` (Cirrus Labs images have it). The request repeats every 5 seconds. A
  guest still up after `stopTimeoutSeconds` is forced off with `tart stop`, like
  pulling the plug.

### Tart data directory (`tartHome`)

`tartHome` moves Tart's data, for example to a larger external volume. It is
passed as `TART_HOME` to every tart call and to the VM's job. Methods refuse to
run if the directory is missing, since that usually means its volume isn't
mounted. On APFS, clones are copy-on-write; other file systems copy the whole
disk.

macOS privacy protection blocks launchd jobs from `/Volumes`, and a blocked
`tart run` hangs silently. Before using a `tartHome` there, add
`/opt/homebrew/opt/tart/libexec/tart.app` under **System Settings → Privacy &
Security → Full Disk Access**, plus the `swamp` binary if the worker runs as a
launchd service. Testing over SSH proves nothing: sshd has its own access.

### Running commands in the guest

Commands run as the guest agent's user (`admin` in Cirrus Labs images, with
password-less `sudo`). Both methods first wait up to `agentTimeoutMs` for the
agent, so they can follow `start` straight away.

`exec` takes `command` (an argv, no shell) or `script` (run with `shell -c`,
default `/bin/sh`), plus `env`, `timeoutSeconds` (default 600) and
`allowFailure`. It fails on a non-zero exit unless `allowFailure: true`.

**Don't put secrets in `env`.** Variable names are recorded, values are not, but
values are passed to `tart exec` as arguments and show in the process list on
the Mac and in the guest.

Each `bootstrap` step has:

| Field            | Default   | Meaning                             |
| ---------------- | --------- | ----------------------------------- |
| `name`           | required  | Unique in the list                  |
| `run`            | required  | Script, run with `shell -c`         |
| `unless`         | unset     | Check script; exit 0 skips the step |
| `env`            | `{}`      | Variables for both scripts          |
| `shell`          | `/bin/sh` | Shell for both scripts              |
| `timeoutSeconds` | `1800`    | Upper bound on the step             |

The first step that fails or times out stops the rest. A command that times out
is recorded as such, but `tart exec` can't kill it: it may still be running in
the guest.

### Guest workers

`connectWorker` installs swamp in the guest's `~/.local/bin` (unless present),
writes the tokens to `~/.swamp-worker/` (mode 600, sent over standard input,
never as arguments), runs `swamp worker connect` as a service that restarts with
the VM, and waits for it to enroll. A token the serve refuses fails the method
at once and leaves the service stopped.

| Argument                | Default  | Meaning                                                   |
| ----------------------- | -------- | --------------------------------------------------------- |
| `url`                   | required | The serve's worker address                                |
| `token`                 | required | Enrollment token (sensitive); the worker takes its name   |
| `serverToken`           | unset    | Server access token, when the serve or a proxy needs one  |
| `caCert`                | `""`     | CA certificates (PEM) to trust, for a private one         |
| `labels`                | `{}`     | Extra labels, or overrides of the defaults                |
| `id`                    | `""`     | Which worker, when a VM has several; empty = the original |
| `user`                  | `""`     | Guest user to run as, created if missing (needs `id`)     |
| `allowAgentUser`        | `false`  | Allow `user` to be the agent's own user                   |
| `swampVersion`          | `stable` | Release to install; `stable` keeps what is installed      |
| `installTimeoutSeconds` | `900`    | Upper bound on installing swamp                           |
| `enrollTimeoutSeconds`  | `90`     | How long the worker has to enroll                         |

- Default labels: `tart=guest`, `os=macos` or `os=linux`, `tart-host=<worker>`
  (when the VM's `worker` is set), `tart-vm=<vm>`, and `tart-worker=<id>` for an
  `id`.
- A serve that only its VMs reach, such as one on the Mac itself, usually has a
  certificate no public CA signed. Pass its CA as `caCert` (for a workflow,
  `--input caCert="$(cat ca.crt)"`); the worker keeps it in `ca.crt` beside its
  tokens and trusts it besides the system's.
- Services: macOS `dev.ehazlett.tart.guest-worker[.<id>]` (a LaunchAgent, or a
  LaunchDaemon for a `user`); Linux `swamp-worker[-<id>].service` (systemd, set
  up with `sudo`).
- Re-running with the same arguments changes nothing; a new token, label or URL
  restarts that worker only.
- **Revoke tokens on the serve.** `disconnectWorker`, `delete` and `delete-vm`
  never revoke the enrollment token.
- Mint one token per worker. A token named the same as a VM behavior clashes
  with it, so name worker tokens apart from their VMs.

**Several projects on one VM.** macOS runs at most two macOS VMs per Mac, so a
large macOS VM is worth sharing. Give each project an `id` and a `user` (with
`attach-worker`); each gets its own service, files under `~/.swamp-worker/<id>/`
in its user's home, and a `worker-<id>` record.

```sh
swamp workflow run @ehazlett/tart/attach-worker \
  --input name=macos-worker --input id=project-a --input user=project-a \
  --input workerUrl=wss://project-a.example.com/ \
  --input vault=default --input tokenKey=PROJECT_A_WORKER_TOKEN
swamp workflow run @ehazlett/tart/detach-worker \
  --input name=macos-worker --input id=project-a --input removeUser=true --input confirm=true
```

- An `id` is lower-case letters, digits and `-`; `token`, `server-token` and
  `cache` are refused.
- A created user is a standard account (no admin, no `sudo`, no password) with
  its own group, a never-reused uid, and a home only it can read. Connecting one
  also closes the agent user's home to others.
- An existing local user may be used (with a warning) but is never changed or
  removed. System accounts, `root`, `daemon`, `nobody`, directory-service (LDAP,
  AD, sssd) users, and the agent's user (unless `allowAgentUser`) are refused.
- `disconnectWorker` with `removeUser: true` deletes the user, its group and
  home, but only a user `connectWorker` created and no other worker runs as.
  Pass `user` when the service is already gone.
- **What it does not isolate:** the agent's user is an admin and can read every
  home, so its original (no-`id`) worker is not isolated: don't run project jobs
  on it in a shared VM. Files a project puts outside its home (`/tmp`,
  `/Users/Shared`) are shared too.
- A LaunchDaemon worker has no login session: the login keychain is locked and
  there is no GUI. Signing jobs should create and unlock their own keychain.
  Whether the Simulator boots without a GUI session is untested; give such a
  project its own VM.
- Linux guest users are covered by unit tests only, not yet by a live VM.
- The guest keeps the highest uid handed out in `/var/db/swamp-tart-worker-uid`
  (macOS) or `/var/lib/swamp-tart-worker-uid` (Linux), and on Linux the groups
  it made in `/var/lib/swamp-tart-worker-groups`. Don't delete them.

### Host behavior (`@ehazlett/tart/host`)

One behavior per Mac, with `worker`, `tartPath`, `tartHome`, `brewPath`,
`launchdDomain` and `commandTimeoutMs` arguments.

- `sync` records macOS, CPU, memory, Tart's version, the data directory's volume
  and free space, the launchd domain, and the VMs' running totals. `problems`
  lists whatever would stop VMs: Tart missing, an unmounted volume, a non-APFS
  file system, or a volume launchd may not use. For a `tartHome` under
  `/Volumes` it runs `tart list` once as a launchd job to test access
  (`checkVolumeAccess: false` skips this).
- `install` installs Tart from `openai/tools/tart`, or upgrades it with
  `upgrade: true`. It refuses if Tart came from another tap.
- `connectWorker` / `disconnectWorker` (`confirm: true`) run a project's own
  worker on the Mac itself; see below.

### A project's worker on the Mac itself

For work a guest can't do, such as booting VMs (a macOS guest can't nest them),
`attach-host-worker` runs a project's worker directly on the Mac, beside the
Mac's own worker. It runs on the worker the host behavior's record names (from
`sync`), or locally if none:

```sh
swamp workflow run @ehazlett/tart/attach-host-worker \
  --input host=mac-a --input id=project-b \
  --input workerUrl=wss://swamp.example.com/ \
  --input vault=default --input tokenKey=PROJECT_B_WORKER_TOKEN \
  --input concurrency=2
swamp workflow run @ehazlett/tart/detach-host-worker \
  --input host=mac-a --input id=project-b --input confirm=true
```

- **Not isolated.** It runs as the Mac worker's user with that user's full
  rights: its home, keychains, every VM, and other workers' tokens. Use it only
  for projects you trust as much as the Mac's own serve; otherwise use a VM with
  `attach-worker` and a `user`.
- Service: LaunchAgent `dev.ehazlett.tart._host-worker.<id>`. Files:
  `~/.swamp-worker/<id>/`, marked with `.tart-host-worker`; a directory without
  the mark is never touched. Record: `worker-<id>` on the host behavior.
- Labels: `tart=host-worker`, `os=macos`, `tart-host=<worker>`,
  `tart-host-worker=<id>`, then `workerLabels`.
- Inputs besides those above: `serverTokenKey`, `workerLabels`, `concurrency` (a
  positive integer or `auto`; empty = 1) and `path` (the jobs' `PATH`; empty =
  `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`).
- It uses the swamp at `~/.local/bin/swamp` (or `swampPath`); nothing is
  installed for you.
- In the GUI domain the plist goes in `~/Library/LaunchAgents` and returns at
  login. In the background domain it does not survive a reboot: run
  `attach-host-worker` again.
- A worker that doesn't enroll is stopped and its LaunchAgent removed; its
  directory stays for a retry with a good token.
- `disconnectWorker` removes the job and `~/.swamp-worker/<id>/`, never another
  id's or the Mac's own worker. The token stays valid: revoke it on the serve.

### Image behavior (`@ehazlett/tart/image`)

One behavior per Mac's cache, with the same `worker`, `tartPath` and `tartHome`
as its VMs (plus `pullTimeoutMs`, default 3 h). Tart lists an image under both
tag and digest; here it is one image.

- `pull` fetches an image; does nothing if cached.
- `delete` (`confirm: true`) removes one image by tag or digest.
- `prune` removes every image not in `keep`, or with `olderThanDays` only those
  unused that long. Without `confirm: true` it only records what it would remove
  (`dryRun: true`).
- `sync` records the cache.

Deleting a cached image never affects VMs cloned from it. Tart also prunes its
cache itself when short of space, unless `TART_NO_AUTO_PRUNE` is set in the
worker's environment.

### Workflows and `host`

- **`host` given:** every step runs on that Mac's worker. Run the workflow
  through the serve that worker is connected to.
- **`host` empty:** `create-vm` runs locally and leaves the VM's `worker` unset.
  The other VM workflows use the worker the VM's record names, or run locally.
  `create-vm` without `host` stops if the VM is recorded on another Mac, rather
  than cloning it again here.
- A local run through a serve runs on the serve's machine; a remote-only serve
  refuses it.

`create-vm` records the Mac as `tart-host-<host>` (`tart-host-local` without
`host`) and stops on any problem it finds, pulls the image into
`tart-images-<host>`, then runs `create`, `start`, `ip`, `bootstrap` (when there
are steps) and `connectWorker` (when `workerUrl` is set; tokens come from
`vault` / `tokenKey` / `serverTokenKey`, never from inputs). `cpu`, `memoryMb`,
`diskGb` of `0` and empty `display` / `tartHome` keep the image's or Tart's
defaults. Set `pull=false` to clone a local VM.

Re-running `create-vm` converges, but it resets VM arguments it has no input for
(`suspendable`, `graphics`, `stopTimeoutSeconds`, …) to their defaults. Set
those afterwards with `swamp behavior edit`, or create such VMs directly.

`vm-action` passes `confirm` for you: choosing the action is the confirmation.
`delete-vm` needs `confirm=true`; it takes down guest workers first and deletes
the VM even if the guest can't be reached.

### Data

| Record                  | Schema                         | Written by                                      |
| ----------------------- | ------------------------------ | ----------------------------------------------- |
| `vm`                    | `ehazlett.tart.vm/v1`          | lifecycle methods (`create` … `delete`, `sync`) |
| `exec`                  | `ehazlett.tart.exec/v1`        | `exec`                                          |
| `bootstrap`             | `ehazlett.tart.bootstrap/v1`   | `bootstrap`                                     |
| `worker`, `worker-<id>` | `ehazlett.tart.worker/v1`      | `connectWorker`, `disconnectWorker`             |
| `workers`               | `ehazlett.tart.workers/v1`     | `listWorkers`, `disconnectWorkers`              |
| `host`                  | `ehazlett.tart.host/v1`        | host `sync`, `install`                          |
| `worker-<id>` (host)    | `ehazlett.tart.host-worker/v1` | host `connectWorker`, `disconnectWorker`        |
| `images`                | `ehazlett.tart.images/v1`      | every image method                              |

- `vm`: `state` (`absent`, `stopped`, `running`, `suspended`), `os`, `cpu`,
  `memoryMb`, `diskGb`, `display`, `ip`, `worker`, `tartHome`, `supervisor`
  (launchd label, domain, plist, pid, last exit) and `changed`.
- `exec`: `exitCode` (`null` on timeout), `timedOut`, the last 16384 characters
  of `stdout` and `stderr` with `stdoutTruncated` / `stderrTruncated`, and
  `envNames` (never values).
- `bootstrap`: `ok`, and per step a status (`ran`, `skipped`, `failed`,
  `timedOut`, `notRun`), exit code and output.
- Worker records keep the token's name, never the token.

Read one with `swamp data query 'behavior("my-vm")' --select content`, or wire
it into a workflow with `data.latest("my-vm", "vm").attributes.ip`.

### Commands run

On the Mac, as the worker's user (nothing runs as root): `tart`,
`/bin/launchctl` in the user's own domains, `id`; for the host type also `df`,
`mount`, `sysctl`, `sw_vers` and `brew`. In the guest, commands run as the
agent's user through `tart exec`; worker setup uses `sudo` for systemd units,
LaunchDaemons and creating or removing project users.

## License

AGPL-3.0-only. See [LICENSE.md](LICENSE.md).
