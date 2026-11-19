# @ehazlett/tart

Run [Tart](https://tart.run) VMs on an Apple silicon Mac from swamp. The Mac
joins your swamp server as a **worker**; workflows send VM methods to it by
worker name. Each VM is one behavior: its name is the VM's name and its global
arguments are the VM's specification.

- `create` clones the VM from an OCI image (pulling it if needed) or a local VM,
  and applies cpu, memory, disk, and display. It does not start the VM.
- `start` runs `tart run` under a launchd job of its own,
  `com.ehazlett.tart.<vm>`, so the VM keeps running after the method returns,
  and waits for Tart to report it running.
- `stop`, `restart`, `suspend`, and `delete` interrupt or destroy a VM, so they
  refuse to run without `confirm: true`.
- Every method reads the VM first and does nothing that is already done, so
  re-running one is safe. Each records the VM afterwards as
  `ehazlett.tart.vm/v1` data.

Guests can be macOS or Linux, whatever the image is.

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
swamp behavior run build-01 stop --input confirm=true
```

## Arguments

| Argument             | Default                  | Meaning                                                         |
| -------------------- | ------------------------ | --------------------------------------------------------------- |
| `image`              | required                 | OCI image or local VM to clone                                  |
| `worker`             | unset                    | The Mac's worker name, recorded for workflows to target         |
| `cpu`                | the image's              | vCPUs                                                           |
| `memoryMb`           | the image's              | Memory in MiB                                                   |
| `diskGb`             | the image's              | Disk size in GB; can only grow                                  |
| `display`            | the image's              | `WIDTHxHEIGHT`                                                  |
| `autostart`          | `false`                  | Start the VM when the worker user logs in                       |
| `graphics`           | `false`                  | Open a window for the VM (needs a GUI session)                  |
| `suspendable`        | `false`                  | Run with `--suspendable`, so `suspend` works                    |
| `stopTimeoutSeconds` | `60`                     | Grace period before a shutting-down guest is forced off         |
| `tartPath`           | `/opt/homebrew/bin/tart` | The tart binary; launchd jobs have no Homebrew `PATH`           |
| `tartHome`           | Tart's (`~/.tart`)       | Tart's data directory (`TART_HOME`), e.g. on an external volume |
| `launchdDomain`      | `auto`                   | `auto`, `gui/<uid>`, or `user/<uid>` of the worker user         |
| `commandTimeoutMs`   | `30000`                  | Upper bound on each tart or launchctl read                      |
| `cloneTimeoutMs`     | `10800000`               | Upper bound on a clone, which may pull tens of GB               |
| `startTimeoutMs`     | `120000`                 | How long a started VM has to report running                     |

Changes to `cpu`, `memoryMb`, `diskGb`, and `display` after `create` are not
applied yet; `create` warns when the VM differs from them. Changes to
`graphics`, `suspendable`, `tartPath`, and `tartHome` apply at the next `start`
or `restart`.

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
`~/Library/Application Support/com.ehazlett.tart/logs/<vm>.log`. launchd
restarts `tart run` if it fails, but not after it exits cleanly: a guest that
shuts itself down, a `stop`, and a `suspend` all leave the VM down.

The job's property list is written by `start` and removed by `stop`, except for
an `autostart` VM, whose job stays in `~/Library/LaunchAgents` so it starts
again at the next login. Others live in
`~/Library/Application Support/com.ehazlett.tart/launchd/`, which launchd never
loads on its own.

## Commands run

`tart` (`--version`, `list`, `get`, `clone`, `set`, `stop`, `suspend`,
`delete`), `/bin/launchctl` (`print`, `bootstrap`, `bootout`) in the worker
user's own domain, and `id -u`. Nothing runs as root.

## Testing

```sh
deno task check:tart
deno task test:tart
```

The tests drive every method against a fake Mac (an in-memory tart and launchd),
so they run anywhere.

## License

AGPL-3.0-only. See [LICENSE.md](LICENSE.md).
