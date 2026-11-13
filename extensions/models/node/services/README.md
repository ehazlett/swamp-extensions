# @ehazlett/node/services

Read and control a node's services with one set of methods, whichever service
manager the node runs: **systemd**, **OpenRC**, or **launchd**. Each method
records the service's state afterwards in one shape
(`ehazlett.node.service/v1`), so a fleet of Linux and macOS hosts can be checked
and driven the same way.

- `stop`, `restart`, and `disable` interrupt or retire a running service, so
  they refuse to run without `confirm: true`.
- Every action reads the service first and does nothing when it is already in
  the requested state, so re-running one is safe.
- Reads run as the worker. Changes run as root through `sudo -n`; a missing
  sudoers rule fails at once with the exact line to add (see
  [Privilege](#privilege)).

## Install

```sh
swamp extension pull @ehazlett/node/services
```

## Use

```sh
swamp model create @ehazlett/node/services host-services
swamp model method run host-services status --input name=ssh
swamp model method run host-services restart --input name=nginx --input confirm=true
swamp data query 'modelName == "host-services"' --select content
```

In a workflow, pin the step to the host it acts on:

```yaml
- name: restart-nginx
  target: ${{ inputs.workerName }}
  task:
    type: model_method
    modelIdOrName: host-services
    methodName: restart
    inputs:
      name: nginx
      confirm: true
```

## Methods

| Method    | Does                                                 | Needs `confirm` |
| --------- | ---------------------------------------------------- | --------------- |
| `status`  | Reads run state and boot setting; changes nothing    | no              |
| `start`   | Starts the service unless it is running              | no              |
| `stop`    | Stops the service unless it is stopped               | **yes**         |
| `restart` | Restarts the service, running or not                 | **yes**         |
| `enable`  | Starts it at boot from now on; does not start it now | no              |
| `disable` | Stops it starting at boot; does not stop it now      | **yes**         |

Every method takes:

| Argument  | Default  | Meaning                                                                                              |
| --------- | -------- | ---------------------------------------------------------------------------------------------------- |
| `name`    |          | systemd unit (`nginx`, `getty@tty1.service`), OpenRC service, or launchd label (`com.example.agent`) |
| `domain`  | `system` | launchd domain: `system`, `gui/<uid>`, or `user/<uid>`. Ignored on Linux                             |
| `confirm` | `false`  | `stop`, `restart`, and `disable` only: must be `true`                                                |

Names are letters, digits, and `. _ - @ :`, and may not start with `-`, so a
name can never be read as an option. On systemd the name is resolved to the
unit's canonical id (`sshd` → `ssh.service`), which is what is acted on and
recorded, and only service, socket, timer, and path units are managed. A unit
that could take the host down is refused whatever it is called: one with a
`SuccessAction`, `FailureAction`, `JobTimeoutAction`, or `StartLimitAction`
other than `none` (as `systemd-exit.service` has), or that requires or wants a
shutdown, reboot, or sleep target. So `start poweroff.target`,
`start systemd-reboot.service`, and `start systemd-exit.service` are all
refused. `enable` and `disable` of a unit with no boot setting (a static unit)
are refused rather than reported as changes, since systemctl would do nothing.

After a change the service is read again until it settles (up to 30 seconds),
and the method fails if the change did not take effect: a service that is not
running after `start`, say, or a launchd `KeepAlive` job that launchd respawned
after `stop` (disable it first). A oneshot unit, or a launchd job that ran and
exited successfully, counts as started. A unit crash-looping through `Restart=`
reads as `failed`, not `starting`, and `stop` still acts on it, since stopping
is what ends the loop. Whether the change succeeds or fails, the state it left
is recorded before the method returns; after a failed command, `changed` says
whether anything about the service actually differs.

## Configuration

| Argument           | Default  | Meaning                                                                          |
| ------------------ | -------- | -------------------------------------------------------------------------------- |
| `commandTimeoutMs` | `10000`  | Upper bound on each read                                                         |
| `actionTimeoutMs`  | `240000` | Upper bound on each change; systemd may take 90s to stop and 90s to start a unit |

## Output

Each method writes the `service` resource, one instance per host, launchd
domain, and service (`<host>--[<domain>-]<name>-<hash>`, unique even where host
and service names would run together):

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

| Field     | Meaning                                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------------------------- |
| `exists`  | The manager knows the service. For launchd: the job is loaded in `domain`                                             |
| `state`   | `running`, `stopped`, `failed`, `starting`, `stopping`, or `unknown`                                                  |
| `detail`  | The manager's own words: `active (running)`, `crashed`, `waiting`                                                     |
| `enabled` | Starts at boot. `null` where the manager has no setting for it: a static systemd unit, a launchd job with no override |
| `pid`     | Main process while running, where the manager reports one (systemd, launchd)                                          |
| `changed` | Whether the method changed anything                                                                                   |

`hostname` is the node's name: the kernel host name on Linux, and on macOS the
configured `HostName`, else `LocalHostName.local` — the same name
`@ehazlett/node/inventory` files a host under.

## Service managers

The manager is detected on every run, and anything else is refused by name,
because acting through a manager that is not in charge reports success while
changing nothing:

| Host                                  | Manager | Reads                                                                  | Changes                                                                                                     |
| ------------------------------------- | ------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Linux, PID 1 is `systemd`             | systemd | `systemctl show`                                                       | `systemctl start\|stop\|restart\|enable\|disable -- <name>`                                                 |
| Linux, `/run/openrc/softlevel` exists | OpenRC  | `rc-service --exists`, `rc-service <name> status`, `rc-update show -v` | `rc-service <name> start\|stop\|restart`, `rc-update add <name> default`, `rc-update del <name> <runlevel>` |
| macOS                                 | launchd | `launchctl print`, `launchctl print-disabled`                          | `launchctl kickstart [-k]`, `kill SIGTERM`, `enable`, `disable`                                             |

On OpenRC a service is enabled when it is in the `sysinit`, `boot`, or `default`
runlevel; `enable` adds it to `default`, and `disable` removes it from each of
those it is in.

Linux binaries are taken from the system directories only (`/usr/local/sbin`,
`/usr/local/bin`, `/usr/sbin`, `/usr/bin`, `/sbin`, `/bin`, sudo's default
`secure_path`) and must be root-owned and writable by no one else; the worker's
own PATH is never consulted for anything run as root, or for the service manager
itself. `/proc/1/comm` and `/run/openrc/softlevel` are read through `cat`. Every
command runs without a shell, with fixed arguments, under the `C.UTF-8` locale
(`C` on macOS) with message translation off, and is killed after its timeout.

launchd can only start, stop, or restart a job that is loaded in the domain;
loading one (`launchctl bootstrap`) needs its plist and is left to you. `enable`
and `disable` work whether or not the job is loaded.

## Privilege

A worker should not run as root: a compromised worker then exposes only what was
dispatched to it, not the whole host. So reads are never escalated, and changes
are run as root with `sudo -n`, which never prompts.

### Through cap-gate (preferred, systemd and OpenRC)

cap-gate is a root-owned helper at `/usr/local/libexec/cap-gate` that runs
named, argument-checked commands from a root-owned policy. The worker is granted
cap-gate alone in sudoers, and each action as a capability, so a host can allow
restarting services without allowing them to be disabled:

```
swamp-worker ALL=(root) NOPASSWD: /usr/local/libexec/cap-gate
```

| Capability                                                           | Runs                                                                     |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `services.systemd.start` / `stop` / `restart` / `enable` / `disable` | `systemctl <verb> -- <unit>`                                             |
| `services.openrc.start` / `stop` / `restart`                         | `rc-service <service> <verb>`                                            |
| `services.openrc.enable`                                             | `rc-update add <service> default`                                        |
| `services.openrc.disable`                                            | `rc-update del <service> <runlevel>`, for `sysinit`, `boot` or `default` |

A systemd unit must be a full unit name (`nginx.service`, `getty@tty1.service`,
`apt-daily.timer`); an OpenRC service a plain service name. Their definitions,
in cap-gate's policy format, are in [`capabilities.json`](capabilities.json); a
host's policy can narrow the patterns, for example to a fixed list of units.

The package asks `cap-gate --list` before each action and uses the capability
when it is granted. Otherwise it falls back to the sudoers rules below, so hosts
already set up that way keep working; a refusal names the capability first.
launchd is not yet covered and always uses the rules below.

### Through sudoers rules

Without cap-gate, the method fails at once without a rule:

```
swamp-worker may not run /usr/bin/systemctl as root without a password.
Grant it in a sudoers drop-in (visudo -f /etc/sudoers.d/swamp-worker):
swamp-worker ALL=(root) NOPASSWD: /usr/bin/systemctl
```

The binary is always named by its path in a system directory, so the line never
grants a file the worker could replace. Grant the binaries your workers need,
with `visudo -f /etc/sudoers.d/swamp-worker`:

```
swamp-worker ALL=(root) NOPASSWD: /usr/bin/systemctl
swamp-worker ALL=(root) NOPASSWD: /sbin/rc-service, /sbin/rc-update
swamp-worker ALL=(root) NOPASSWD: /bin/launchctl
```

Such a rule lets the worker run that binary as root with any arguments, which on
most hosts is equivalent to root. Grant it only to workers that should manage
services. A worker already running as root runs commands directly. On macOS,
changes in the worker's own `gui/<uid>` or `user/<uid>` domain need no
privilege.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
