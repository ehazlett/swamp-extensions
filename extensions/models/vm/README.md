# @ehazlett/vm

Swamp behaviors and workflows for running VMs on Linux KVM hosts: host setup and
facts, base images copied between hosts, sparse raw disks, NAT bridge networks
with IP leases, SSH keys, and VMs, with live and cold migration between hosts.
Host, image, disk and network types don't depend on any hypervisor. Each
hypervisor gets its own VM type;
[cloud-hypervisor](https://github.com/cloud-hypervisor/cloud-hypervisor) is the
first. vm stands alone: it depends on no other package, needs no server besides
swamp, and its workflows put VMs on a host's NAT network. Other packages can
bring their own networks and volumes through a few workflow inputs (see below);
see "Using with nox" for one that does.

Use a swamp client, serve and workers that support `export const behavior`. Both
vm and its test dependency `@ehazlett/e2e` use that spelling.

Methods are meant to run on the hypervisor host itself, as workflow steps placed
on a `swamp worker` running there. Anything that touches the host refuses to run
anywhere else.

| Type                            | Owns                                                                                                                                                                                      | Methods                                                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `@ehazlett/vm/host`             | One host: data dirs, pinned cloud-hypervisor, firmware and helpers, capacity, storage, tools, capabilities, placed VMs and health (recorded vs observed VM state, orphaned VM units/dirs) | `install`, `upgrade`, `configure`, `sync`                                                                                    |
| `@ehazlett/vm/image`            | A base image converted to a sparse raw file, with its digest; copies of it between hosts                                                                                                  | `pull`, `sync`, `delete`, `copyExport`, `copyIn`, `copyOut`, `copyFinish`, `copyAbort`, `forgetTransfer`                     |
| `@ehazlett/vm/disk`             | A VM disk as a sparse raw file, cloned from an image or blank                                                                                                                             | `create`, `resize`, `compact`, `sync`, `delete`                                                                              |
| `@ehazlett/vm/network`          | A Linux bridge (default `vm0`, configurable subnet) with gateway and NAT, plus per-VM IP/MAC leases                                                                                       | `ensure`, `allocate`, `release`, `sync`, `delete`                                                                            |
| `@ehazlett/vm/cloud-hypervisor` | One cloud-hypervisor VM: config, cloud-init seed, supervised VMM process                                                                                                                  | `create`, `update`, `resize`, `start`, `stop`, `restart`, `reboot`, `pause`, `resume`, `sync`, `console`, `delete`, `forget` |

`@ehazlett/vm/ssh-key` keeps the SSH key library (public keys) on serve; see the
`ssh-key` and `vm-keys` workflows.

## Workflows

| Workflow                                                | What it does                                                                                       |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `@ehazlett/vm/create-vm`                                | Prepare the host, get the image, lease an address on a NAT network, clone the root disk, boot      |
| `@ehazlett/vm/delete-vm`                                | Delete the VM and its root disk, release its NAT lease, delete its console key                     |
| `@ehazlett/vm/rename-vm`                                | Rename a stopped VM: unit, dir, root disk and NAT lease take the new name                          |
| `@ehazlett/vm/vm-action`                                | start, stop, restart, reboot, pause, resume, sync or console                                       |
| `@ehazlett/vm/vm-resize`                                | Change vCPUs, memory, the root disk's size or nested virtualization, then restart                  |
| `@ehazlett/vm/vm-keys`                                  | Add or remove a labelled SSH key on a VM's default user, or re-sync its keys                       |
| `@ehazlett/vm/migrate-vm-nat`, `migrate-vm-nat-offline` | Move a VM on a NAT network to another host, live or while stopped                                  |
| `@ehazlett/vm/image-import`, `image-distribute`         | Pull an image on a seed host per architecture, copy it to the others                               |
| `@ehazlett/vm/image-delete`                             | Delete an image's file from hosts                                                                  |
| `@ehazlett/vm/nat-network-apply`                        | Re-apply a host's NAT network (bridge, gateway, NAT, unit) from its recorded settings              |
| `@ehazlett/vm/ssh-key`                                  | Save, share/unshare or delete a key in the SSH key library (on serve)                              |
| `@ehazlett/vm/host-configure`, `host-upgrade`           | Set a host's storage path and oversubscription; upgrade its cloud-hypervisor, firmware and helpers |

A network or volume provider plugs in through two inputs: `create-vm` with
`network: ""` takes the VM's NIC as `nic` (the fields a lease has: `mac`, `ip`,
`bridge`, ...), and `delete-vm` and `rename-vm` with `network: ""` leave the
address to the caller. `rename-vm` with `cleanup: false` keeps the old name's
data until the caller runs `renameCleanup` (then `forget`, on the serve, for the
old name's console key). `vm-action` maps volumes in on a start and lets go of
them on a stop (`volumes`, each device in its `vol-<name>` behavior's `volume`
data); starting and stopping the devices is their provider's part.
`migrate-vm-nat` takes `endpoint`, an address of the target the source can
reach, when the route to the source isn't the one.

A workflow's `host` (and `from`, `to`) is the swamp worker it runs on. The name
`local` is reserved for the machine running swamp: its records are named with it
(`host-local`, `<network>-local`), and the steps run without placement, there.
Use it only from a local swamp: through a serve, those steps run on the
orchestrator. A worker named `local` can't be placed on.

Host methods run local tools such as `systemctl`, `ip` and `qemu-img` with
separate arguments. The migration helper streams progress on stdout and reads
transfer tokens from private files. Only trusted operators should configure host
paths, helper sources and programs on these workers.

## Host helpers

vm runs three small Go programs on each host. They come from nox's source: this
repository's `vm-helpers-<date>` releases are built reproducibly from a pinned
nox commit. The binaries keep the names they were built with and install under
`/opt/vm`, e.g. `/opt/vm/nox-host/nox-host`:

| Helper        | What vm uses it for                                                                | Needed             |
| ------------- | ---------------------------------------------------------------------------------- | ------------------ |
| `nox-host`    | The steps around every VM's cloud-hypervisor (systemd supervisor) and NAT networks | Yes                |
| `nox-migrate` | Live and cold migration, image copies between hosts                                | To move VMs/images |
| `nox-agent`   | The in-guest agent new VMs get at first boot: SSH key sync and the console key     | For key sync       |

(`nox-gateway` is `@ehazlett/gateway`'s: it ships in the same release from
2026.12.12.2, and the gateway and lb packages put it in place when they need it.
`nox-console-agent` is nox's optional web console agent. vm installs neither.)

`@ehazlett/vm/host` `install` puts the host's helper release in place, and
`upgrade` moves it to the newest release vm pins. They come pinned and
checksummed like cloud-hypervisor: every file is checked against a SHA-256
before it replaces the old one, a mismatch is refused, and the host keeps what
it had. No server besides the download is involved. By default they come from
this repository's releases (`vm-helpers-<version>`), built by
`scripts/release-vm-helpers.sh` from a pinned commit of nox's source; the builds
are reproducible, so the same commit built anywhere with the same Go toolchain
gives the same bytes.

Where they come from is up to the host (`install` / `upgrade` arguments, kept in
the host's `host.json` for later runs):

- `helperSource`: `default` (the public release), any URL template with
  `{version}`, `{helper}` (`nox-host`, ...), `{kind}` (`host`, `migrate`,
  `guest`) and `{arch}` (`x86_64`, `aarch64`), e.g.
  `https://mirror.lan/vm-helpers/{version}/{helper}-linux-{arch}`, or, with nox,
  `nox:<nox UI URL>` (see "Using with nox").
- `helperChecksums`: for builds of your own, the SHA-256 of each file, keyed
  `<helper>-linux-<arch>`. Without them, files must match vm's pins.
- `helperVersion`: the release (`{version}`); one vm doesn't pin needs
  `helperChecksums`.
- `helperCaCert`: the PEM of a private CA your mirror's certificate is signed
  by.

The host's facts show the state in `components.helpers`: the release, the
source, each file as `pinned`, `other` or `missing`, and `managedBy` when
something other than `install` and `upgrade` keeps them (see "Using with nox").

## Host layout

Everything lives under `dataDir` (default `/var/lib/vm`); cloud-hypervisor,
firmware and the helpers under `/opt/vm`:

```text
/var/lib/vm/
  images/<image>.raw          sparse base images
  volumes/<volume>.raw        sparse VM disks (TRIM punches holes)
  networks/<net>/             nat.json, nat.nft (nox-host nat up|down)
  vms/<vm>/                   launch.json (nox-host vm <step>), cloudinit.iso,
                              vm-config.json, spec.json, api.sock, console.log,
                              hypervisor.log
```

`spec.json` holds the VM's effective arguments, so `resize` can change vCPUs or
memory without restating disks, NICs and cloud-init. (A workflow step's
`globalArgs` replace a behavior's saved arguments as a whole.) Launch files,
seed ISOs and cloned disks are flushed to disk before they are renamed into
place, so a host crash never leaves them empty.

## Nested virtualization

`nested: true` (create-vm's `nested` input, or `resize` with `nested: "on"`)
launches the VM with `--cpus nested=on`, so the guest sees vmx/svm and has
`/dev/kvm` for its own VMs. It is kept in `spec.json` through `resize` and
`reapply`. The host must be x86_64 with kvm_intel/kvm_amd's `nested` parameter
on; `@ehazlett/vm/host` `sync` reports it as `capabilities.nested`. create-vm
stops before it makes anything on a host whose data lacks it. The VM's methods
also refuse to turn it on there (create, update, resize, migrateIn). aarch64 is
refused until its nested support is tested. cloud-hypervisor before v54 passes
vmx/svm through by default, so on those builds a VM with `nested: false` still
sees them when the host's KVM has nested on.

VMs run as `vm@<vm>.service` and networks as `vm-net@<net>.service`, so both
survive host reboots without swamp. NAT rules go in a separate nftables table
per network (`vm_<net>`), so other rulesets are left alone.

## Images across hosts

An image is pulled from its URL once per architecture, on a seed host, and
copied from there to the other hosts, so every host runs the same bytes (a URL
like Ubuntu's `noble/current/` changes under you). `pull` records `rawSha256`,
the SHA-256 of the converted raw file; that digest is the image's identity.

- `image-import`: each seed pulls the image (`seeds: [{host, to: [...]}]`, one
  per architecture), then copies it to its `to` hosts with `image-distribute`.
- `image-distribute`: `copyExport` on the source, `copyIn` on every target (it
  starts `nox-migrate receive -offline` into `images/.<image>.incoming`), one
  `copyOut` on the source that sends to all of them (a few at a time), then
  `copyFinish` on each target, which checks the file against the digest before
  it renames it into place. Targets that already have the digest are skipped; a
  copy that didn't arrive whole is removed and only fails its own host.
- `image-delete`: delete the image's file from hosts.
- `create-vm` takes `imageDigest` (the host's image must have it) and
  `imageSource` (copy the image from that host when this one doesn't have it,
  instead of pulling from `imageUrls`).

`pull` downloads only over https or http, and refuses files bigger than
`maxDownloadBytes` (20 GiB by default).

## Wiring with CEL

Volumes and NICs come into a VM from other behaviors' data. A network lease can
be passed straight in as a NIC:

```yaml
globalArguments:
  vcpus: 2
  memoryMb: 2048
  disks:
    - path: ${{ data.latest("web01-root", "volume").attributes.path }}
  nics:
    - ${{ data.latest("lan-hv01", "lease-web01").attributes }}
  cloudInit:
    sshAuthorizedKeys:
      - ssh-ed25519 AAAA...
```

## Supervisors

The VMM process is owned by a pluggable supervisor (`supervisor: systemd` is the
only one so far). The handle is stored in the VM's data, so a VM keeps the
supervisor it was created with even if the default changes.

## Vaults

vm keeps one kind of secret: each VM's console SSH private key (root on the
guest), which the host uses to log in when the guest agent can't do a job. It
goes in the vault `vm-keys`, as the `consoleKey` resource's `vaultName`. Create
it once per repository:

```sh
swamp vault create local_encryption vm-keys
```

To keep the keys in another vault, set swamp's per-behavior override in the VM's
behavior definition:

```yaml
resources:
  consoleKey:
    vaultName: <name>
```

or a workflow step's `dataOutputOverrides`:

```yaml
dataOutputOverrides:
  - { specName: consoleKey, vaultName: <name> }
```

The `transfer` and `migration` resources also use `vm-keys` for one-time
receiver tokens. Create the vault even when only copying images. Tokens expire
when the receiver exits. Older records keep their original storage. After
deletion the serve removes the tokens referenced by the retained records.
`image-delete` calls `forgetTransfer` for image copies. The VM's `forget` method
cleans up migration tokens along with the console key.

The workflows that declare the vaults they use (`delete-vm`, `rename-vm`,
`image-distribute`, `image-delete`, `migrate-vm-nat` and
`migrate-vm-nat-offline`, in `vaults:`) allow `vm-keys` and the old
`nox-vm-keys`; a third name needs adding there too.

### Deleting a VM's key

swamp's resource delete removes data, not the vault keys it names, and only the
serve can delete a vault key (a worker's vault service can't). So a VM's
`delete` and `renameCleanup`, which run on its host, forget its `consoleKey`
only when they run on the serve. Otherwise they leave the record, which still
names its keys, and `forget` finishes the job on the serve. It deletes the key
that every version of the record names, plus `scripts/vault-rename.sh`'s copy in
the other of `vm-keys`/`nox-vm-keys`, and then the record. It is refused while
the VM's `vm` record is still there. `delete-vm` and `rename-vm` run it for you
(a step with `target: ""`), and `e2e-teardown` runs it on any e2e console key
whose VM is gone. To forget a VM deleted by hand, run
`swamp behavior run <vm> forget` on the serve.

### Upgrading: the vault rename

The vault used to be `nox-vm-keys`. Keys stored before the rename stay there and
keep resolving (each stored secret is a reference naming its vault), so keep
that vault. New keys go to `vm-keys`, which must exist.
`scripts/vault-rename.sh` creates the new vaults (`local_encryption`) and copies
the old keys into them; it leaves the old vaults in place. A serve reads vault
configs when it starts: run the script through it (`-- --server <url>`), or
restart it after creating the vaults locally (`swamp serve reload` isn't
enough).

## Running the e2e suites

vm's own suites drive its workflows against real hosts and assert on the data
they leave. They never create their test hosts. Suites for the packages built on
vm live with those packages: `@ehazlett/volume/strata/e2e` and
`@ehazlett/lb/e2e` (pki, gateway and LB) have their own; the gateway, LB,
Strata, two-host and in-place upgrade suites under `@ehazlett/e2e/` (and
`@ehazlett/e2e/sweep` and `@ehazlett/e2e/teardown`) ship with nox for now.

| Workflow                     | What it covers                                                                                               | Hosts |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------ | ----- |
| `@ehazlett/vm/e2e-preflight` | One host is fit: `vm/host sync`, `/dev/kvm`, nested KVM, memory, disk, tools                                 | 1     |
| `@ehazlett/vm/e2e-lifecycle` | Image import, create on a NAT network, resize, stop, start, delete                                           | 1     |
| `@ehazlett/vm/e2e-helpers`   | Helpers: a checksum mismatch is refused, install, upgrade; with `noxMirror`, a nox UI mirror too             | 1     |
| `@ehazlett/vm/e2e-teardown`  | Deletes the vm family's resources under a prefix (VMs, NAT networks, images)                                 | -     |
| `@ehazlett/vm/e2e`           | vm alone: host install, import, create, resize, live and offline migration (with `hostB`), delete            | 1–2   |
| `@ehazlett/vm/e2e-nonox`     | The hosts can't reach nox (no nox-bootstrap or console agent, no `noxUrls` answering); `isolate` blocks them | 1–2   |

### Test hosts: the `e2e: vm` label

A test host is a Linux KVM host with nested KVM and vm's helpers
(`vm/host install` puts them in place; `e2e-helpers` does it too), running a
swamp worker labelled `e2e: vm`. Someone brings it up out of band (a big VM with
nested KVM works); the suites never create one. The operator binds the label to
the worker's token and reserves the key on the serve, so only such a token can
carry it:

```sh
swamp worker token create e2e-1 --duration 720h --label e2e=vm --server <serve>
# serve.yaml: reserved-worker-labels: [e2e]   (needs a serve restart)
```

- **Other workers never get test work.** The suites change the host (VMs,
  bridges, nftables, units). Every step a suite places itself requires `e2e: vm`
  along with the host's name, so a worker without the reserved label can't take
  it: the preflight fails within its `queueTimeout` instead.
- **Test workers never get production work.** Run the suites through a serve
  that doesn't manage production hosts: scheduled jobs that work through every
  host record on a serve would reach the test hosts too.

### Running

1. Run `swamp worker list --json` and keep the workers whose labels have
   `e2e: vm`. Never pass any other worker.
2. Pass the matches as the suites' host inputs: `host` for one-host suites, and
   `hostB` too for `@ehazlett/vm/e2e`'s migrations (a second worker of the same
   architecture; with one match they're skipped). Every suite runs
   `e2e-preflight` first, so an unfit host fails in seconds. On a small disk,
   lower each suite's `minDiskGb` (default 20).
3. With none, the fallback is local mode: `host: local` and `local: true` (an
   empty host is refused). `local` runs the steps without placement, on this
   machine (swamp's rule for an unplaced step). Only from a local swamp (never
   through a serve: there it runs on the orchestrator), run as root (as a worker
   is), only on Linux with `/dev/kvm` and nested KVM, and only with the
   operator's OK: it changes the machine (a bridge `e2<8 characters>`, an
   nftables table, `vm@e2e-*` / `vm-net@e2e-*` units and files under vm's data
   directory, all named after the run's prefix and removed by its teardown).

```sh
swamp workflow run '@ehazlett/vm/e2e-lifecycle' --input host=e2e-1
swamp workflow run '@ehazlett/vm/e2e' --input host=e2e-1 --input hostB=e2e-2
```

With `hostB`, `@ehazlett/vm/e2e` first upgrades both hosts to the newest
cloud-hypervisor their kernels run, since migration needs matched versions.

When a suite fails, read its `@swamp/workflow-summary` report before re-running:

```sh
swamp report get @swamp/workflow-summary --workflow '@ehazlett/vm/e2e' --json
```

### Hosts that must not reach nox: `e2e-nonox`

`@ehazlett/vm/e2e`, `@ehazlett/volume/strata/e2e` and `@ehazlett/lb/e2e` also
prove their packages run without nox. They call no `@ehazlett/nox/` workflow or
type at any depth (nox's `e2e_workflows_test.ts` checks it), and their first
step, `@ehazlett/vm/e2e-nonox`, checks on each test host (with
`@ehazlett/e2e/testhost noxCheck`) that nox-bootstrap and nox's console agent
are absent and that none of `noxUrls` accepts a connection. With no nox around,
leave `noxUrls` empty. A test host that could reach a nox server (e.g. a VM on a
nox fleet, which reaches its UI) can still run them with `isolate: true`: the
suite first blocks the host's traffic to `noxUrls`' addresses with an nft table
(`inet e2e_nonox`) and its teardown removes it.

```sh
swamp workflow run '@ehazlett/vm/e2e' --input host=e2e-1 --input hostB=e2e-2 \
  --input 'noxUrls=["https://nox.example.test:7444"]' --input isolate=true
```

### Isolation and cleanup

Every resource a run makes is named `<prefix>-...`, with prefix
`e2e-<first 8 characters of the run id>` (or the `prefix` input). Each suite's
last job, `teardown`, depends on the job before it with `condition: always`, so
it runs after a failure too (swamp runs an `always` dependent whatever the
earlier jobs did, and the run still reports the failure). It finds the prefix's
resources from their data and deletes only those. A cancelled run
(`swamp workflow cancel`, `--timeout`) stops without its teardown, and so does a
crashed orchestrator: after one, run `@ehazlett/e2e/sweep` (it ships with nox
for now; without it, `@ehazlett/vm/e2e-teardown` with `prefix: e2e-` and
`olderThanHours` sweeps vm's resources). `keep: true` skips the teardown for
debugging; delete the run's resources later with `@ehazlett/vm/e2e-teardown` (or
`@ehazlett/e2e/teardown`, across packages) and its prefix.

The sweep's orphan check reports an `e2e-` VM unit or directory a host has
without VM data; remove those by hand.

The suites take one run per host at a time: the NAT subnets are inputs with
fixed defaults.

## Upgrading: host-side names (2026.12.12.3)

Hosts used to carry the names vm had while it was part of `@ehazlett/nox`. They
now have vm's own:

| Before                       | Now                        |
| ---------------------------- | -------------------------- |
| `/var/lib/nox`               | `/var/lib/vm`              |
| `/opt/nox`                   | `/opt/vm`                  |
| `/etc/sysctl.d/90-nox.conf`  | `/etc/sysctl.d/90-vm.conf` |
| `nox-vm@<vm>.service`        | `vm@<vm>.service`          |
| `nox-net@<net>.service`      | `vm-net@<net>.service`     |
| bridge `nox0`                | bridge `vm0`               |
| nft table `nox_<net>`        | nft table `vm_<net>`       |
| console key `nox-console@vm` | `vm-console@vm` (new VMs)  |

The helpers (`nox-host`, `nox-migrate`, `nox-agent`) and the agent inside guests
keep their names.

After upgrading, run `@ehazlett/vm/host` `install` (or `upgrade`, or the
`host-upgrade` workflow) on each host. It moves the host in place, with its VMs
running:

- `/var/lib/nox` and `/opt/nox` are renamed, and each old path stays as a
  symlink to the new one, so whatever still names it (a behavior with an
  explicit `dataDir: /var/lib/nox`, a running VM's unit, and, on a host nox
  manages, its console agent and nox-bootstrap) still finds it. A data dir that
  is a mount point can't be renamed: it stays, and `/var/lib/vm` becomes a
  symlink to it.
- Each NAT network moves live: its bridge is renamed (the VMs' taps stay on it)
  and keeps `nox0` as an altname, its nft table is swapped for the new one in
  one transaction, and its unit is switched without running its stop (which
  would delete the bridge). A kernel without altnames (before Linux 5.5) keeps a
  network on its old names. `network` `ensure` does the same for its own
  network.
- A stopped VM moves to `vm@<vm>` at once. systemd can't rename a running unit,
  so a running VM stays on `nox-vm@<vm>` until it next starts (or the host
  reboots: its start at boot moves to `vm@<vm>` now). Every VM method finds it
  on either.
- A `storageDir` of `/var/lib/nox` in `host.json` becomes `/var/lib/vm`.

Each step is undone if it fails, and the next `install` carries on from there.
Until a host has moved, everything keeps working on its old names. The host's
data says which names it is on, from `sync` and `check`: `layout.names` (`vm`,
`nox` or `partial`), `layout.pending`, what `install` would still move, and
`layout.staged` (2026.12.12.4), the running VMs still on `nox-vm@` with `vm@`
ready to start them: `install` has nothing left to do for those, so they don't
count as pending, and a host whose only remaining moves are staged VMs is on
`vm`'s names. They move when they next start. `dataDir` defaults to
`/var/lib/vm` (`/var/lib/nox` on a host not moved yet); an explicit `dataDir` is
kept as given. A bridge configured as `nox0` (the old default, which `create-vm`
passed) means `vm0`. VM config hashes treat the old and new roots as one, so the
move marks no VM "restart required". VMs whose spec names `nox0` keep finding
the bridge through its altname.

## Upgrading from `@ehazlett/nox`

Before 2026.12.12.1 the workflows that came from nox (all but the NAT-only
`create-vm`, `delete-vm`, `rename-vm`, `vm-action` and the e2e suites) were
named `@ehazlett/nox/<name>`; they are now `@ehazlett/vm/<name>`, with the same
short name, inputs and outputs (`@ehazlett/nox/image-import` is now
`@ehazlett/vm/image-import`). Update whatever calls them by name:
`swamp workflow run`, a nested step's `workflowIdOrName`, scripts and UIs. Past
runs stay recorded under the old names. Behaviors, their types and their data
are unchanged.

## Using with nox

nox (`@ehazlett/nox`) builds its fleet on vm and adds overlay networks, Strata
volumes, the gateway and load balancers. vm doesn't need it. Where both are in
use:

- nox's workflows named like vm's NAT-only `create-vm`, `delete-vm`, `rename-vm`
  and `vm-action` wrap them: they lease the VM's address on an overlay network,
  or start and stop its Strata volumes, around one call to vm's (through the
  provider inputs above).
- On a host nox-bootstrap manages (it joined through a nox UI), `install` and
  `upgrade` leave the helpers to nox-bootstrap unless a `helperSource` is given;
  `components.helpers.managedBy` says `nox-bootstrap`. The host behavior's
  `bootstrapUpdate`, `bootstrapLeave` and `installConsoleAgent` methods only
  apply on such hosts.
- `helperSource: nox:<nox UI URL>` installs the helpers from a nox UI's mirror
  (`/api/v1/agent/download/<kind>/<arch>`), checked against the same pins. On a
  host running nox's console agent, that agent's CA is trusted without
  `helperCaCert`.

## Development

From the repository root:

```sh
deno task check:vm
deno task test:vm
```

Host-side helpers shared with the other packages live in
`extensions/models/_lib/host/`; `package_boundaries_test.ts` (under
`extensions/models/nox/`) lists each file's package.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
