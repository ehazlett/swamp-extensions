# @ehazlett/node/packages

**See which package updates a machine needs, and install them, the same way on
apt, dnf and Homebrew.**

## Overview

`node/packages` gives you one set of methods for a host's packages, whichever
package manager it uses: apt (Debian, Ubuntu), dnf (Fedora, RHEL, Rocky, Alma)
or Homebrew (macOS). `check_updates` lists what has updates, `list_installed`
lists everything installed, and `upgrade` installs every update. Each writes one
record shape for all three managers, so you can check and patch a mixed fleet
the same way.

It is built so a report never looks better than the host really is:

- **`upgrade` installs nothing without `confirm=true`.** Without it, it records
  what it would install, so you can review first.
- **An upgrade records what it left behind**: what it set out to install, what
  the manager held back, and what still needs an update afterwards. "The step
  succeeded" is never mistaken for "the host is patched".
- **A stale survey says so.** If the package index couldn't be refreshed, the
  record says `refreshed: false` and why, rather than passing an old "no
  updates" off as current.

The behavior runs on the host it patches, through that host's swamp worker.
Reads run as the worker's own user. Refreshing the index and installing updates
need root on Linux, which the worker gets through `sudo -n`; see
[Before you start](#before-you-start). Records are filed under the same host
name that [`@ehazlett/node/inventory`](../inventory/README.md) uses. To restart
services after an update, see
[`@ehazlett/node/services`](../services/README.md).

## Before you start

`list_installed` needs nothing. On Linux, refreshing the apt index and
installing any update run as root with `sudo -n`. The `-n` means sudo never
prompts for a password: if the worker isn't allowed, it fails at once with an
error naming the exact sudoers line to add, instead of hanging.

- **A survey still works without a grant.** `check_updates` records
  `refreshed: false`, and `refreshError` names what to grant.
- **A confirmed upgrade does not.** With anything to install, it fails at once
  and installs and records nothing.

Grant it in one of two ways (details in [Privilege](#privilege)):

- **Through cap-gate** (preferred): grant the worker the cap-gate helper alone,
  and name the allowed operations in cap-gate's policy.
- **Through a sudoers rule**, added with
  `visudo -f /etc/sudoers.d/swamp-worker`:

  ```
  swamp-worker ALL=(root) NOPASSWD: /usr/bin/apt-get
  ```

  This is simple, but equivalent to giving the worker root. Give it only to
  workers that should patch their hosts.

A worker already running as root needs no grant. Homebrew refuses to run as root
and is never escalated: run the worker as the account that owns the Homebrew
install.

## Quick start

```sh
# Install the extension
swamp extension pull @ehazlett/node/packages

# Create a behavior. It needs no arguments
swamp behavior create @ehazlett/node/packages host-packages

# List packages with updates (refreshes the index first)
swamp behavior run host-packages check_updates

# Read it back
swamp data query 'behavior("host-packages")' --select content
```

## Examples

### Preview an upgrade

Without `confirm`, `upgrade` installs nothing. It records what it would install
(`pending`) and what the manager is holding back (`deferred`), with
`applied: false`:

```sh
swamp behavior run host-packages upgrade
```

### Install every update

Add `confirm=true` to actually install. Check `remaining` in the record
afterwards: anything listed there still needs an update:

```sh
swamp behavior run host-packages upgrade --input confirm=true
```

### Survey without touching the index

Skip the refresh, for a host with no sudo grant or no network. The record says
`refreshed: false`, so its count is a lower bound:

```sh
swamp behavior run host-packages check_updates --input refresh=false
```

### List what is installed

```sh
swamp behavior run host-packages list_installed
swamp data query 'behavior("host-packages") && name == "web-01-installed"' --select content
```

### Patch a host from a workflow

Pin each step to the host it acts on with `target`, and put an approval gate
between the survey and a confirmed upgrade so a person reviews it first.
`writes: true` makes swamp fail the run, rather than run the upgrade again, if
the worker drops partway:

```yaml
- name: upgrade
  target: ${{ inputs.workerName }}
  writes: true
  task:
    type: behavior
    behavior: host-packages
    methodName: upgrade
    inputs:
      confirm: true
```

## Reference

### Methods

| Method           | Does                                                           | Writes      |
| ---------------- | -------------------------------------------------------------- | ----------- |
| `check_updates`  | Refreshes the index (unless `refresh=false`) and lists updates | `updates`   |
| `list_installed` | Lists every installed package and version                      | `installed` |
| `upgrade`        | Installs every update with `confirm=true`; otherwise simulates | `upgrade`   |

| Input     | Methods                    | Default | Meaning                                        |
| --------- | -------------------------- | ------- | ---------------------------------------------- |
| `refresh` | `check_updates`, `upgrade` | `true`  | Refresh the package index first                |
| `confirm` | `upgrade`                  | `false` | Must be `true` to install; otherwise simulates |

### Arguments

| Argument           | Default            | Meaning                            |
| ------------------ | ------------------ | ---------------------------------- |
| `commandTimeoutMs` | `60000` (1 min)    | Longest any one read may run       |
| `refreshTimeoutMs` | `300000` (5 min)   | Longest an index refresh may run   |
| `upgradeTimeoutMs` | `3600000` (1 hour) | Longest swamp waits for an upgrade |

### Output

Records are named after the host, with the record type as a suffix:
`<host>-updates`, `<host>-installed`, `<host>-upgrade`.

**`updates`** (`ehazlett.node.package-updates/v1`):

```json
{
  "schema": "ehazlett.node.package-updates/v1",
  "hostname": "web-01",
  "manager": "apt",
  "refreshed": true,
  "count": 1,
  "updates": [
    {
      "name": "openssl",
      "arch": "arm64",
      "currentVersion": "3.5.1-1",
      "availableVersion": "3.5.4-1"
    }
  ],
  "collectedAt": "2026-11-12T03:00:00.000Z"
}
```

When the refresh fails, `refreshed` is `false` and `refreshError` says why (for
a missing grant, what to grant). This includes an `apt-get update` that exits 0
after a mirror failed. `count` is then a lower bound: an index that wasn't
refreshed can't know about updates published since. Homebrew entries also carry
`kind` (`formula` or `cask`).

**`installed`** (`ehazlett.node.packages-installed/v1`): `count` and `packages`,
each `{name, version, arch?, kind?}`. Held packages and packages in an
in-between dpkg state are included. Homebrew entries carry `kind`, since a
formula and a cask can share a name.

**`upgrade`** (`ehazlett.node.package-upgrade/v1`):

| Field          | Meaning                                                                              |
| -------------- | ------------------------------------------------------------------------------------ |
| `applied`      | `true` when the upgrade ran; `false` for a preview without `confirm`                 |
| `refreshed`    | Whether the index was refreshed first (with `refreshError` if not)                   |
| `requested`    | Names of the packages the upgrade set out to update                                  |
| `pending`      | Their updates: what the manager would install now                                    |
| `deferred`     | Updates it won't install now: held, kept back, or phased (apt). Not a failure        |
| `remaining`    | Of `pending`, what still has an update afterwards: those failed. Empty for a preview |
| `error`        | Why the upgrade failed, when it did                                                  |
| `stillRunning` | The upgrade outlived `upgradeTimeoutMs` and was left running (see below)             |

On apt, `pending` comes from a simulation (`apt-get -s upgrade`), so a held
package, or an update Ubuntu is phasing in, shows as `deferred` rather than as a
failure that recurs every run.

### When an upgrade fails or runs long

- **A failed upgrade** still writes its record, with `error` and what
  `remaining` shows, then the method fails. The upgrade's own output goes to the
  package manager's log, not to swamp, and the error points there:
  `/var/log/apt/term.log`, `/var/log/dnf.log` (`dnf5.log` on dnf 5), or
  Homebrew's logs (`~/Library/Logs/Homebrew`).
- **An upgrade that outlives `upgradeTimeoutMs` is not killed.** Killing a
  package transaction leaves packages half-configured. The method stops waiting,
  records `stillRunning: true` and an error, and fails; the upgrade finishes on
  its own. **Check the host before running `upgrade` again**, since the package
  manager may still hold its lock.
- **If the upgrade can't be planned** (apt: unmet dependencies), the record
  lists what was on offer as `pending`, with the reason in `error`, and the
  method fails.

### Package managers

| Host                     | Manager  | Reads                                                          | Changes                                             |
| ------------------------ | -------- | -------------------------------------------------------------- | --------------------------------------------------- |
| Linux with `apt-get`     | apt      | `apt list --upgradable`, `apt-get -s upgrade`, `dpkg-query -W` | `apt-get update`, `apt-get upgrade --with-new-pkgs` |
| Linux with `dnf`, no apt | dnf      | `dnf makecache --refresh`, `dnf -C check-update`, `rpm -qa`    | `dnf --refresh upgrade`                             |
| macOS with Homebrew      | Homebrew | `brew update`, `brew outdated --json=v2`, `brew list`          | `brew upgrade`                                      |

- **apt** may install a new dependency an update needs, but never removes a
  package; an update that needs a removal is kept back and listed as `deferred`.
  Your changed configuration files are kept (`--force-confdef --force-confold`),
  and apt waits up to five minutes for a dpkg lock another run holds. When the
  worker runs as root or through cap-gate, `DEBIAN_FRONTEND=noninteractive` and
  `NEEDRESTART_MODE=l` are set. Through a plain sudoers rule, sudo strips them:
  a debconf question falls back to its default, and Ubuntu's needrestart may
  restart services after a library update.
- **dnf** refreshes into the worker's own metadata cache, which needs no root;
  the upgrade refreshes root's. dnf 4 and dnf 5 are both supported. `-y` also
  accepts the GPG key of a repository not used before.
- **Homebrew** is never run as root. `brew upgrade` upgrades formulae and casks;
  a cask whose installer needs a password fails and is listed in `remaining`.

On Linux, binaries come only from the system directories (`/usr/local/sbin`,
`/usr/local/bin`, `/usr/sbin`, `/usr/bin`, `/sbin`, `/bin`), and each must be
owned by root and writable by no one else. The worker's own `PATH` is never
used. Every command runs without a shell, with fixed arguments, under the
`C.UTF-8` locale (`C` on macOS), and is killed after its timeout, except an
upgrade (see above).

### Privilege

Reads are never escalated. Changes run as root through `sudo -n`, which never
prompts.

#### Through cap-gate (preferred)

cap-gate is a root-owned helper at `/usr/local/libexec/cap-gate` that runs
named, argument-checked commands ("capabilities") listed in a root-owned policy
(`/etc/cap-gate/policy.json`). Grant the worker cap-gate alone in sudoers:

```
swamp-worker ALL=(root) NOPASSWD: /usr/local/libexec/cap-gate
```

then grant each operation as a capability in the policy:

| Capability             | Runs                                                           |
| ---------------------- | -------------------------------------------------------------- |
| `packages.apt.refresh` | `apt-get update`, waiting `lockWait` seconds for the dpkg lock |
| `packages.apt.upgrade` | `apt-get upgrade --with-new-pkgs`, keeping local config files  |
| `packages.dnf.upgrade` | `dnf upgrade --refresh`                                        |

The definitions, in cap-gate's policy format, are in
[`capabilities.json`](capabilities.json). Before each privileged step the
behavior asks `cap-gate --list` and uses the capability if it is granted.
Otherwise it falls back to the sudoers rules below; a refusal names the
capability first.

`packages.apt.upgrade` is still root in effect, since installing packages runs
their maintainer scripts. What cap-gate adds is a named grant with fixed
arguments, rather than `apt-get` with anything.

#### Through sudoers rules

**Any arguments.** Simple, but equivalent to root (for example,
`apt-get -o APT::Update::Pre-Invoke::=…` runs any command):

```
swamp-worker ALL=(root) NOPASSWD: /usr/bin/apt-get
swamp-worker ALL=(root) NOPASSWD: /usr/bin/dnf
```

**Exactly the commands this package runs**, with the default timeouts (the lock
wait is derived from them), escaped for sudoers:

```
# apt
swamp-worker ALL=(root) NOPASSWD: /usr/bin/apt-get -q -o DPkg\:\:Lock\:\:Timeout\=270 update
swamp-worker ALL=(root) NOPASSWD: /usr/bin/apt-get -y -q -o Dpkg\:\:Options\:\:\=--force-confdef -o Dpkg\:\:Options\:\:\=--force-confold -o Dpkg\:\:Use-Pty\=0 -o DPkg\:\:Lock\:\:Timeout\=300 upgrade --with-new-pkgs
# dnf (its refresh needs no root)
swamp-worker ALL=(root) NOPASSWD: /usr/bin/dnf -y -q --refresh upgrade
```

Lowering `refreshTimeoutMs` or `upgradeTimeoutMs` changes the lock wait, so
these lines must change with it. The error always prints the exact line for the
command that was refused.

Because an upgrade's output isn't captured, its permission is checked first with
`sudo -n -l`. So a sudoers file with `Defaults listpw=always` refuses it even
where the rule allows it, and a `NOEXEC:` tag (which apt's download methods
can't run under) shows up only as a failed upgrade.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
