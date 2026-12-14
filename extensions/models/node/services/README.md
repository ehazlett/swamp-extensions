# @ehazlett/node/services

**Check, start, stop, restart, enable and disable a machine's services, the same
way on systemd, OpenRC and launchd.**

## Overview

`node/services` gives you one set of methods for a host's services, whichever
service manager it runs: systemd (most Linux), OpenRC (Alpine, Gentoo) or
launchd (macOS). Each method writes the service's state afterwards in one record
shape, so you can check and drive a mixed fleet of Linux and Mac hosts the same
way.

It is built to be safe to run:

- **Disruptive methods need `confirm=true`.** `stop`, `restart` and `disable`
  interrupt or retire a running service, so they refuse to run without it.
- **Re-running is harmless.** Every method reads the service first and does
  nothing if it is already in the state you asked for.
- **It checks the result.** After a change it reads the service again and fails
  if the change didn't take effect.
- **It refuses units that could take the host down**, such as `poweroff.target`
  or `systemd-reboot.service`.

The behavior runs on the host whose services it manages, through that host's
swamp worker. Reads (`status`) run as the worker's own user. Changes need root,
which the worker gets through `sudo -n`; see
[Before you start](#before-you-start). Records are filed under the same host
name that [`@ehazlett/node/inventory`](../inventory/README.md) uses. For package
updates, see [`@ehazlett/node/packages`](../packages/README.md).

## Before you start

`status` needs nothing. Every other method changes the host, so on a worker that
doesn't run as root, it runs the service manager with `sudo -n`. The `-n` means
sudo never prompts for a password: if the worker isn't allowed, the method fails
at once with an error naming the exact sudoers line to add, instead of hanging.

Grant only what each host needs. Either:

- **Through cap-gate** (preferred on systemd and OpenRC): grant the worker the
  cap-gate helper alone, and list the actions it may take in cap-gate's policy.
  This lets a host allow restarts without allowing services to be disabled. See
  [Privilege](#privilege).
- **Through a sudoers rule** for the service manager itself. Add it with
  `visudo -f /etc/sudoers.d/swamp-worker`:

  ```
  swamp-worker ALL=(root) NOPASSWD: /usr/bin/systemctl
  ```

  This lets the worker run `systemctl` as root with any arguments, which on most
  hosts is as good as root. Give it only to workers that should manage services.

A worker already running as root needs no grant. On macOS, changes in the
worker's own `gui/<uid>` or `user/<uid>` launchd domain need no privilege
either.

## Quick start

```sh
# Install the extension
swamp extension pull @ehazlett/node/services

# Create a behavior. It needs no arguments
swamp behavior create @ehazlett/node/services host-services

# Read a service's state (changes nothing)
swamp behavior run host-services status --input name=ssh

# Read it back
swamp data query 'behavior("host-services")' --select content
```

## Examples

### Restart a service

`restart` interrupts the service, so it needs `confirm=true`. Without it the
method fails before touching anything:

```sh
swamp behavior run host-services restart --input name=nginx --input confirm=true
```

### Start a service

`start` doesn't interrupt anything, so it needs no confirmation. It does nothing
if the service is already running:

```sh
swamp behavior run host-services start --input name=nginx
```

### Stop a service and keep it from starting at boot

`stop` and `disable` are separate steps, and both need `confirm=true`. `disable`
alone doesn't stop the service now; `stop` alone doesn't change what happens at
boot:

```sh
swamp behavior run host-services stop --input name=cups --input confirm=true
swamp behavior run host-services disable --input name=cups --input confirm=true
```

### Manage a macOS launchd job

On macOS, `name` is the job's label. Pick the launchd domain with `domain`
(`system` by default). A job in the worker's own `gui/<uid>` domain needs no
sudo:

```sh
swamp behavior run host-services restart \
  --input name=com.example.agent --input domain=gui/501 --input confirm=true
```

### Restart a service from a workflow

Pin the step to the host it acts on with `target`, so it runs on that host's
worker. `writes: true` makes swamp fail the run, rather than run the step again,
if the worker drops mid-restart:

```yaml
- name: restart-nginx
  target: ${{ inputs.workerName }}
  writes: true
  task:
    type: behavior
    behavior: host-services
    methodName: restart
    inputs:
      name: nginx
      confirm: true
```

## Reference

### Methods

| Method    | Does                                                     | Needs `confirm` |
| --------- | -------------------------------------------------------- | --------------- |
| `status`  | Reads the run state and boot setting; changes nothing    | no              |
| `start`   | Starts the service unless it is running                  | no              |
| `stop`    | Stops the service unless it is stopped                   | **yes**         |
| `restart` | Restarts the service, running or not                     | **yes**         |
| `enable`  | Makes it start at boot from now on; doesn't start it now | no              |
| `disable` | Stops it starting at boot; doesn't stop it now           | **yes**         |

Method inputs:

| Input     | Default  | Meaning                                                                                              |
| --------- | -------- | ---------------------------------------------------------------------------------------------------- |
| `name`    | required | systemd unit (`nginx`, `getty@tty1.service`), OpenRC service, or launchd label (`com.example.agent`) |
| `domain`  | `system` | launchd domain: `system`, `gui/<uid>` or `user/<uid>`. Ignored on Linux                              |
| `confirm` | `false`  | `stop`, `restart` and `disable` only: must be `true`                                                 |

Names may use letters, digits and `. _ - @ :`, and may not start with `-`, so a
name can never be read as an option.

### Arguments

| Argument           | Default  | Meaning                                                                              |
| ------------------ | -------- | ------------------------------------------------------------------------------------ |
| `commandTimeoutMs` | `10000`  | Longest any one read may run                                                         |
| `actionTimeoutMs`  | `240000` | Longest any one change may run; systemd may take 90s to stop and 90s to start a unit |

### What each method checks

- **On systemd** the name is resolved to the unit's full id (`sshd` becomes
  `ssh.service`), which is what is acted on and recorded. Only service, socket,
  timer and path units are managed.
- **Units that could take the host down are refused**, whatever they are called:
  any unit with a `SuccessAction`, `FailureAction`, `JobTimeoutAction` or
  `StartLimitAction` other than `none`, or that requires or wants a shutdown,
  reboot or sleep target. So `start poweroff.target`,
  `start systemd-reboot.service` and `start systemd-exit.service` are all
  refused.
- **`enable` and `disable` of a static systemd unit** (one with no boot setting)
  are refused rather than reported as changes.
- **The service must exist.** On systemd and OpenRC every method fails for an
  unknown service. On launchd, `start`, `stop` and `restart` need the job loaded
  in the domain; loading one (`launchctl bootstrap`) needs its plist and is left
  to you. `enable` and `disable` work whether or not the job is loaded.
- **After a change**, the service is read again until it settles (up to 30
  seconds). The method fails if the change didn't take effect: a service that
  isn't running after `start`, say, or a launchd `KeepAlive` job that launchd
  respawned after `stop` (disable it first). A oneshot unit, or a launchd job
  that ran and exited successfully, counts as started.
- **A crash-looping unit** (restarting through `Restart=`) reads as `failed`,
  and `stop` still acts on it, since stopping is what ends the loop.

### Output

Each method writes a `service` record, one per host, launchd domain and service.
Records are named `<host>--[<domain>-]<name>-<hash>`; the hash keeps names
unique even where host and service names run together.

```json
{
  "schema": "ehazlett.node.service/v1",
  "hostname": "web-01",
  "manager": "systemd",
  "name": "nginx.service",
  "domain": null,
  "exists": true,
  "state": "running",
  "detail": "active (running)",
  "enabled": true,
  "pid": 812,
  "action": "restart",
  "changed": true,
  "at": "2026-11-12T03:00:00.000Z"
}
```

| Field      | Meaning                                                                                                        |
| ---------- | -------------------------------------------------------------------------------------------------------------- |
| `hostname` | The host: the kernel host name on Linux; on macOS the `HostName`, else `LocalHostName.local`                   |
| `manager`  | `systemd`, `openrc` or `launchd`                                                                               |
| `domain`   | The launchd domain; `null` on Linux                                                                            |
| `exists`   | The manager knows the service. For launchd: the job is loaded in `domain`                                      |
| `state`    | `running`, `stopped`, `failed`, `starting`, `stopping` or `unknown`                                            |
| `detail`   | The manager's own words: `active (running)`, `crashed`, `waiting`                                              |
| `enabled`  | Starts at boot. `null` where the manager has no setting: a static systemd unit, a launchd job with no override |
| `pid`      | Main process while running, where the manager reports one (systemd, launchd)                                   |
| `action`   | The method that wrote the record                                                                               |
| `changed`  | Whether the method changed anything                                                                            |

The record is written even when a change fails, so the state it left behind is
on record. After a failed command, `changed` says whether anything about the
service actually differs.

### Service managers

The manager is detected on every run. Anything else is refused by name, because
acting through a manager that isn't in charge would report success while
changing nothing.

| Host                                  | Manager | Reads                                                                  | Changes                                                                                                     |
| ------------------------------------- | ------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Linux, PID 1 is `systemd`             | systemd | `systemctl show`                                                       | `systemctl start\|stop\|restart\|enable\|disable -- <name>`                                                 |
| Linux, `/run/openrc/softlevel` exists | OpenRC  | `rc-service --exists`, `rc-service <name> status`, `rc-update show -v` | `rc-service <name> start\|stop\|restart`, `rc-update add <name> default`, `rc-update del <name> <runlevel>` |
| macOS                                 | launchd | `launchctl print`, `launchctl print-disabled`                          | `launchctl kickstart [-k]`, `kill SIGTERM`, `enable`, `disable`                                             |

On OpenRC a service counts as enabled when it is in the `sysinit`, `boot` or
`default` runlevel. `enable` adds it to `default`; `disable` removes it from
each of those it is in.

On Linux, binaries come only from the system directories (`/usr/local/sbin`,
`/usr/local/bin`, `/usr/sbin`, `/usr/bin`, `/sbin`, `/bin`), and each must be
owned by root and writable by no one else. The worker's own `PATH` is never
used, so a sudoers rule can't be pointed at a file the worker could replace.
Every command runs without a shell, with fixed arguments, under the `C.UTF-8`
locale (`C` on macOS), and is killed after its timeout.

### Privilege

A worker shouldn't run as root: if it is compromised, it should expose only the
work sent to it, not the whole host. So reads are never escalated, and changes
run as root through `sudo -n`, which never prompts.

#### Through cap-gate (preferred, systemd and OpenRC)

cap-gate is a root-owned helper at `/usr/local/libexec/cap-gate` that runs
named, argument-checked commands ("capabilities") listed in a root-owned policy
(`/etc/cap-gate/policy.json`). Grant the worker cap-gate alone in sudoers:

```
swamp-worker ALL=(root) NOPASSWD: /usr/local/libexec/cap-gate
```

then grant each action as a capability in the policy:

| Capability                                                           | Runs                                                                     |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `services.systemd.start` / `stop` / `restart` / `enable` / `disable` | `systemctl <verb> -- <unit>`                                             |
| `services.openrc.start` / `stop` / `restart`                         | `rc-service <service> <verb>`                                            |
| `services.openrc.enable`                                             | `rc-update add <service> default`                                        |
| `services.openrc.disable`                                            | `rc-update del <service> <runlevel>`, for `sysinit`, `boot` or `default` |

A systemd unit must be given as a full unit name (`nginx.service`,
`apt-daily.timer`); an OpenRC service as a plain name. The definitions, in
cap-gate's policy format, are in [`capabilities.json`](capabilities.json). A
host's policy can narrow the patterns, for example to a fixed list of units.

Before each change the behavior asks `cap-gate --list` and uses the capability
if it is granted. Otherwise it falls back to the sudoers rules below; a refusal
names the capability first. launchd isn't covered by cap-gate yet and always
uses the sudoers rules.

#### Through sudoers rules

Without a grant, a change fails at once with a message like:

```
swamp-worker may not run /usr/bin/systemctl as root without a password. Grant it in a sudoers drop-in (visudo -f /etc/sudoers.d/swamp-worker): swamp-worker ALL=(root) NOPASSWD: /usr/bin/systemctl (or, for exactly this command only: ...)
```

Grant the binaries your workers need, with
`visudo -f /etc/sudoers.d/swamp-worker`:

```
swamp-worker ALL=(root) NOPASSWD: /usr/bin/systemctl
swamp-worker ALL=(root) NOPASSWD: /sbin/rc-service, /sbin/rc-update
swamp-worker ALL=(root) NOPASSWD: /bin/launchctl
```

Each binary is named by its full path in a system directory. Such a rule lets
the worker run that binary as root with any arguments, which on most hosts is
equivalent to root, so grant it only to workers that should manage services.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
