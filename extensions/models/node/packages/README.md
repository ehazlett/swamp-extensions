# @ehazlett/node/packages

Survey and apply package updates with one set of methods, whichever package
manager the node runs: **apt** (Debian, Ubuntu), **dnf** (Fedora, RHEL, Rocky,
Alma), or **Homebrew** (macOS). Each method writes one record shape for all
three, so a mixed fleet can be checked and patched the same way.

- `upgrade` installs nothing without `confirm: true`; without it, it records
  what it would install.
- An upgrade records what it set out to install, what the manager would not
  install now (held, kept back, phased), and what was left afterwards, so "the
  step succeeded" is never mistaken for "the host is patched".
- A survey whose index could not be refreshed says so (`refreshed: false`),
  rather than passing a stale "no updates" off as a current host.
- Reads run as the worker. Changes run as root through `sudo -n`; a missing
  sudoers rule fails at once with the exact line to add (see
  [Privilege](#privilege)).

## Install

```sh
swamp extension pull @ehazlett/node/packages
```

## Use

```sh
swamp model create @ehazlett/node/packages host-packages
swamp model method run host-packages check_updates
swamp model method run host-packages upgrade                  # simulate
swamp model method run host-packages upgrade --input confirm=true
swamp data query 'modelName == "host-packages"' --select content
```

In a workflow, pin each step to the host it acts on, and put an approval gate
between the survey and a confirmed upgrade.

## Methods

| Method           | Does                                                            | Writes      |
| ---------------- | --------------------------------------------------------------- | ----------- |
| `check_updates`  | Refreshes the index (unless `refresh: false`) and lists updates | `updates`   |
| `list_installed` | Lists every installed package and version                       | `installed` |
| `upgrade`        | Installs every update with `confirm: true`; otherwise simulates | `upgrade`   |

| Argument  | Methods                    | Default | Meaning                                        |
| --------- | -------------------------- | ------- | ---------------------------------------------- |
| `refresh` | `check_updates`, `upgrade` | `true`  | Refresh the package index first                |
| `confirm` | `upgrade`                  | `false` | Must be `true` to install; otherwise simulates |

## Configuration

| Argument           | Default   | Meaning                         |
| ------------------ | --------- | ------------------------------- |
| `commandTimeoutMs` | `60000`   | Upper bound on each read        |
| `refreshTimeoutMs` | `300000`  | Upper bound on an index refresh |
| `upgradeTimeoutMs` | `3600000` | Upper bound on an upgrade       |

## Output

Records are named after the host, with the resource as a suffix:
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

When the refresh fails — including an `apt-get update` that exits 0 after a
mirror failed to download — `refreshed` is `false` and `refreshError` says why —
for a missing sudoers rule, the rule to grant. `count` is then a lower bound: an
index that was not refreshed cannot know about updates published since.

**`installed`** (`ehazlett.node.packages-installed/v1`): `count` and `packages`,
each `{name, version, arch?, kind?}`. Held packages and packages in an
in-between dpkg state are included; Homebrew entries carry `kind` (`formula` or
`cask`), since the two share names.

**`upgrade`** (`ehazlett.node.package-upgrade/v1`):

| Field          | Meaning                                                                              |
| -------------- | ------------------------------------------------------------------------------------ |
| `applied`      | `true` when the upgrade ran; `false` for a simulation without `confirm`              |
| `refreshed`    | Whether the index was refreshed first                                                |
| `requested`    | Names of the packages the upgrade set out to update                                  |
| `pending`      | Their updates: what the manager would install now                                    |
| `deferred`     | Updates it would not install now: held, kept back, or phased (apt). Not a failure    |
| `remaining`    | Of `pending`, what still has an update afterwards: it failed. Empty for a simulation |
| `error`        | Why the upgrade command failed, when it did                                          |
| `stillRunning` | The upgrade timed out and was left running (see below)                               |

On apt, `pending` comes from a simulation (`apt-get -s upgrade`), so a held
package or an update Ubuntu is phasing in is `deferred`, not a failure that
recurs on every run. `remaining` means the manager was asked and did not
deliver.

An upgrade survives the method. Its output goes to the package manager's own log
rather than back to swamp, and one that outlives `upgradeTimeoutMs` is **not
killed**: a package transaction that is killed, or whose next write fails
because swamp has gone, stops half-configured, and through sudo a kill would not
reach the root process anyway. The method stops waiting, records
`stillRunning: true` and an error, and fails; the upgrade carries on and
finishes on its own. Check the host before running it again, since the package
manager may still hold its lock.

## Package managers

| Host                     | Manager  | Reads                                                          | Changes                                             |
| ------------------------ | -------- | -------------------------------------------------------------- | --------------------------------------------------- |
| Linux with `apt-get`     | apt      | `apt list --upgradable`, `apt-get -s upgrade`, `dpkg-query -W` | `apt-get update`, `apt-get upgrade --with-new-pkgs` |
| Linux with `dnf`, no apt | dnf      | `dnf makecache --refresh`, `dnf -C check-update`, `rpm -qa`    | `dnf --refresh upgrade`                             |
| macOS with Homebrew      | Homebrew | `brew update`, `brew outdated --json=v2`, `brew list`          | `brew upgrade`                                      |

- **apt** upgrades with `--with-new-pkgs`: an update may pull in a new
  dependency, but nothing is ever removed, so an update that needs a removal is
  kept back (and listed as deferred). dpkg's conffile questions are answered by
  argument (`--force-confdef --force-confold` keeps your configuration files),
  and apt waits up to five minutes for a dpkg lock another run holds. When the
  worker runs as root, `DEBIAN_FRONTEND=noninteractive` and `NEEDRESTART_MODE=l`
  are set too; through sudo they are stripped, so a debconf or ucf question
  falls back to its default as stdin is closed, and Ubuntu's needrestart may
  restart services after a library update.
- **dnf** refreshes into the worker's own metadata cache, which needs no root,
  and the upgrade refreshes root's. An unprivileged survey reads that cache
  without `-C`, since dnf 4's `-C` reads the system cache whatever the user; as
  root it reads with `-C`. dnf 4 and dnf 5 are both supported. `-y` also accepts
  the GPG key of a repository that has not been used before.
- **Homebrew** refuses to run as root, so it is never escalated: run the worker
  as the account that owns the Homebrew install. `brew upgrade` upgrades
  formulae and casks; a cask whose installer needs a password fails and is
  listed as remaining. If one cask comes from an untrusted or broken tap, the
  others are still listed.

Linux binaries are taken from the system directories only (`/usr/local/sbin`,
`/usr/local/bin`, `/usr/sbin`, `/usr/bin`, `/sbin`, `/bin`, sudo's default
`secure_path`) and must be root-owned and writable by no one else; the worker's
own PATH is never consulted. Every command runs without a shell, with fixed
arguments, under the `C.UTF-8` locale (`C` on macOS) with message translation
off, and is killed after its timeout — except an upgrade, which is left running
(see Output).

## Privilege

Reads are never escalated, so a host without a grant can still be surveyed — its
records say `refreshed: false`, and `refreshError` names what to grant. Changes
run as root with `sudo -n`, which never prompts. Without a grant, a confirmed
`upgrade` with anything to install fails at once and records nothing.

### Through cap-gate (preferred)

cap-gate is a root-owned helper at `/usr/local/libexec/cap-gate` that runs
named, argument-checked commands from a root-owned policy. The worker is granted
cap-gate alone in sudoers, and each operation as a capability:

```
swamp-worker ALL=(root) NOPASSWD: /usr/local/libexec/cap-gate
```

| Capability             | Runs                                                           |
| ---------------------- | -------------------------------------------------------------- |
| `packages.apt.refresh` | `apt-get update`, waiting `lockWait` seconds for the dpkg lock |
| `packages.apt.upgrade` | `apt-get upgrade --with-new-pkgs`, keeping local config files  |
| `packages.dnf.upgrade` | `dnf upgrade --refresh`                                        |

Their definitions, in cap-gate's policy format, are in
[`capabilities.json`](capabilities.json); a host's policy includes the ones it
is granted. The package asks `cap-gate --list` before each privileged step and
uses the capability when it is granted. Otherwise it falls back to the sudoers
rules below, so hosts already set up that way keep working; a refusal names the
capability first.

`packages.apt.upgrade` is still root in effect — installing packages runs their
maintainer scripts. What cap-gate adds is that the grant is named and its
arguments fixed, rather than `apt-get` with anything.

### Through sudoers rules

**Any arguments** — simple, and equivalent to root
(`apt-get -o
APT::Update::Pre-Invoke::=…` runs any command):

```
swamp-worker ALL=(root) NOPASSWD: /usr/bin/apt-get
swamp-worker ALL=(root) NOPASSWD: /usr/bin/dnf
```

**Exactly the commands this package runs** — the refresh and the upgrade, with
the default timeouts (the lock wait is derived from them), sudoers-escaped:

```
# apt
swamp-worker ALL=(root) NOPASSWD: /usr/bin/apt-get -q -o DPkg\:\:Lock\:\:Timeout\=270 update
swamp-worker ALL=(root) NOPASSWD: /usr/bin/apt-get -y -q -o Dpkg\:\:Options\:\:\=--force-confdef -o Dpkg\:\:Options\:\:\=--force-confold -o Dpkg\:\:Use-Pty\=0 -o DPkg\:\:Lock\:\:Timeout\=300 upgrade --with-new-pkgs
# dnf (its refresh needs no root)
swamp-worker ALL=(root) NOPASSWD: /usr/bin/dnf -y -q --refresh upgrade
```

Changing `refreshTimeoutMs` or `upgradeTimeoutMs` below their defaults, or a
later version changing the arguments, needs these lines updated; the error
always prints the exact line for the command it was refused. Grant either only
to workers that should patch their hosts. A worker already running as root runs
commands directly.

An upgrade's own output is not captured (see Output), so its permission is
checked with `sudo -n -l` before it runs (so a sudoers that sets
`Defaults
listpw=always` refuses it even where the rule allows it, and a
`NOEXEC:` tag, which apt's download methods cannot run under, shows only as a
failed upgrade), and a failed upgrade's error points at the package manager's
log: `/var/log/apt/term.log`, `/var/log/dnf.log` (or `dnf5.log`), or Homebrew's
logs.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
