# @ehazlett/vm

**Run virtual machines on your own Linux KVM hosts, driven by swamp workflows.**

## Overview

`vm` turns a Linux machine with KVM into a VM host you manage from swamp. It
prepares the host, downloads base images, clones sparse disks, gives each VM an
address on a NAT bridge network, and boots it with
[cloud-hypervisor](https://github.com/cloud-hypervisor/cloud-hypervisor). It can
also resize VMs, copy images between hosts, and move VMs from one host to
another, live or while stopped.

The work happens on the hypervisor host itself. Each host runs a swamp worker,
and every workflow takes the worker's name as its `host` input and places its
steps there. VMs run as systemd units (`vm@<vm>.service`), so they keep running
and come back after a reboot without swamp.

Most people use the workflows, such as `create-vm`, `vm-action` and `delete-vm`.
They chain the lower-level behaviors in the right order. The host, image, disk
and network types don't depend on a hypervisor; cloud-hypervisor is the first VM
type.

`vm` stands alone: it needs no other package and no server besides swamp. Other
packages can bring their own networks and volumes through a few workflow inputs
(see [Network and volume providers](#network-and-volume-providers)).
[`@ehazlett/nox`](../nox/README.md) builds a fleet on it that way.

## At a glance

| Type                            | What it manages                                                               |
| ------------------------------- | ----------------------------------------------------------------------------- |
| `@ehazlett/vm/host`             | One host: setup, pinned cloud-hypervisor, firmware and helpers, facts, health |
| `@ehazlett/vm/image`            | A base image as a sparse raw file with its digest, and copies between hosts   |
| `@ehazlett/vm/disk`             | A VM disk as a sparse raw file, cloned from an image or blank                 |
| `@ehazlett/vm/network`          | A NAT bridge network (default bridge `vm0`) and its per-VM IP/MAC leases      |
| `@ehazlett/vm/cloud-hypervisor` | One VM: config, cloud-init seed, supervised VMM process, keys, migration      |
| `@ehazlett/vm/ssh-key`          | A library of SSH public keys, kept on the serve                               |

| Workflow                                                | What it does                                                                       |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `@ehazlett/vm/create-vm`                                | Prepare the host, get the image, lease a NAT address, clone the root disk, boot    |
| `@ehazlett/vm/delete-vm`                                | Delete the VM and its root disk, release its lease, forget its console key         |
| `@ehazlett/vm/vm-action`                                | `start`, `stop`, `restart`, `reboot`, `pause`, `resume`, `sync` or `console`       |
| `@ehazlett/vm/vm-resize`                                | Change vCPUs, memory, root disk size or nested virtualization, then restart        |
| `@ehazlett/vm/rename-vm`                                | Rename a stopped VM: unit, directory, root disk and lease take the new name        |
| `@ehazlett/vm/vm-keys`                                  | Add or remove a labelled SSH key on a VM's default user, or re-sync its keys       |
| `@ehazlett/vm/migrate-vm-nat`, `migrate-vm-nat-offline` | Move a VM on a NAT network to another host, live or while stopped                  |
| `@ehazlett/vm/image-import`, `image-distribute`         | Pull an image once per architecture, then copy it to other hosts                   |
| `@ehazlett/vm/image-delete`                             | Delete an image's file from hosts                                                  |
| `@ehazlett/vm/nat-network-apply`                        | Re-apply a host's NAT network (bridge, gateway, NAT, unit) from its saved settings |
| `@ehazlett/vm/host-configure`, `host-upgrade`           | Set storage path and oversubscription; upgrade cloud-hypervisor, firmware, helpers |
| `@ehazlett/vm/ssh-key`                                  | Save, share or delete a key in the SSH key library (on the serve)                  |
| `@ehazlett/vm/e2e*`                                     | Test suites for dedicated test hosts (see [End-to-end suites](#end-to-end-suites)) |

## Before you start

- **A swamp serve and workers** recent enough to support
  `export const behavior`.
- **A hypervisor host**: Linux on x86_64 or aarch64 with `/dev/kvm`, running a
  swamp worker as root. To connect one, mint a token on the serve and connect
  the host with it. The token's name becomes the worker's name, which is what
  you pass as `host`:

  ```sh
  # On the serve
  swamp worker token create host-a
  # On the host, as root
  swamp worker connect https://swamp.example.com --token-file /root/.swamp-worker-token
  ```

  `swamp worker daemon enable` installs the worker as a systemd service.
  `create-vm` installs everything else the host needs (see [Hosts](#hosts)).
- **The `vm-keys` vault**, once per repository. Each VM's console SSH key and
  the one-time tokens for image copies and migrations are kept there:

  ```sh
  swamp vault create local_encryption vm-keys
  ```

Only trusted operators should run workers on these hosts or set host paths and
helper sources: the methods run host tools such as `systemctl`, `ip`, `nft` and
`qemu-img` as root.

## Quick start

```sh
# Install the extension
swamp extension pull @ehazlett/vm

# host-a is a worker on the hypervisor host (see "Before you start")

# Create a VM on host-a: 2 vCPUs, 2 GiB, 20 GiB disk, Ubuntu 24.04,
# on the host's NAT network "lan" (10.210.0.0/24)
swamp workflow run @ehazlett/vm/create-vm \
  --input name=my-vm --input host=host-a \
  --input 'sshAuthorizedKeys=["ssh-ed25519 AAAA... you@example.com"]'

# See its state and address
swamp data query 'behavior("my-vm")' --select content
swamp data query 'behavior("lan-host-a")' --select content

# Stop it, then delete it with its disk and lease
swamp workflow run @ehazlett/vm/vm-action \
  --input name=my-vm --input host=host-a --input action=stop
swamp workflow run @ehazlett/vm/delete-vm --input name=my-vm --input host=host-a
```

The VM is reachable from the host at its leased address, and reaches out through
the host's NAT.

## Examples

### Create a bigger VM with nested virtualization

The host's KVM must have nested virtualization on (x86_64 only); `create-vm`
stops before making anything if it doesn't:

```sh
swamp workflow run @ehazlett/vm/create-vm \
  --input name=build-01 --input host=host-a \
  --input vcpus=8 --input memoryMb=16384 --input diskGb=100 --input nested=true \
  --input 'sshAuthorizedKeys=["ssh-ed25519 AAAA..."]'
```

### Stop and start a VM

`stop` asks the guest to shut down (ACPI) and hard-stops it after a timeout.
`force=true` skips the shutdown:

```sh
swamp workflow run @ehazlett/vm/vm-action --input name=my-vm --input host=host-a --input action=stop
swamp workflow run @ehazlett/vm/vm-action --input name=my-vm --input host=host-a --input action=start
```

### Resize a VM

`0` leaves a value as it is. The disk can only grow, and the guest grows its
root filesystem on the next boot. The VM restarts unless `restart=false`:

```sh
swamp workflow run @ehazlett/vm/vm-resize \
  --input name=my-vm --input host=host-a --input vcpus=4 --input memoryMb=8192 --input diskGb=40
```

### Move a VM to another host

Live migration keeps the VM running, but its network connections reset: it gets
a lease on the target's network (the same address when it is free there). Both
hosts need matching cloud-hypervisor versions; run `host-upgrade` on both first.
Use `migrate-vm-nat-offline` for a stopped VM:

```sh
swamp workflow run @ehazlett/vm/migrate-vm-nat \
  --input name=my-vm --input from=host-a --input to=host-b --input natNetwork=lan
```

### Distribute an image to several hosts

Pull once per architecture on a seed host and copy from there, so every host
runs the same bytes. Then point `create-vm` at it with `image` (and
`imageDigest` to insist on that copy):

```sh
swamp workflow run @ehazlett/vm/image-import \
  --input image=ubuntu-24-04 \
  --input 'urls={"x86_64":"https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img"}' \
  --input 'seeds=[{"host":"host-a","to":["host-b","host-c"]}]'
```

## Reference

### Names and records

- A workflow's `host` (and `from`, `to`) is a swamp worker name.
- Per-host records are named after the host: `host-<host>`, `<image>-<host>`,
  `<network>-<host>`. A VM's records are `<name>` and its root disk
  `<name>-root`.
- **`local`** is reserved for the machine running swamp. Records are named with
  it (`host-local`, `lan-local`) and the steps run unplaced, on this machine.
  Use it only from a local swamp: through a serve, unplaced steps run on the
  serve itself. A worker named `local` can't be placed on.

### `create-vm` inputs

Required: `name` (lowercase, digits, `-`) and `host`.

| Input               | Default                   | Meaning                                                                         |
| ------------------- | ------------------------- | ------------------------------------------------------------------------------- |
| `vcpus`, `memoryMb` | `2`, `2048`               | Size                                                                            |
| `diskGb`            | `20`                      | Root disk size                                                                  |
| `image`             | `ubuntu-24-04`            | Image name (stored per host)                                                    |
| `imageUrls`         | Ubuntu 24.04 cloud images | URL per architecture (`x86_64`, `aarch64`)                                      |
| `sha256s`           | `{}`                      | Expected SHA-256 of each download                                               |
| `imageDigest`       | `""`                      | The host's image must have this raw-file digest (a copy without it is replaced) |
| `imageSource`       | `""`                      | Copy the image from this host instead of pulling it, when missing               |
| `network`           | `lan`                     | NAT network name; `""` means another provider supplies `nic`                    |
| `bridge`, `subnet`  | `vm0`, `10.210.0.0/24`    | The NAT network's bridge and subnet, when it is created                         |
| `ip`                | `""`                      | Ask for a specific address (default: next free)                                 |
| `nic`               | `{}`                      | With `network: ""`, the NIC a provider leased (`mac`, `ip`, `bridge`, ...)      |
| `nested`            | `false`                   | Nested virtualization                                                           |
| `loginUser`         | `""`                      | The image's default user (default: found on first key sync)                     |
| `sshAuthorizedKeys` | `[]`                      | Public keys for the default user                                                |

Other workflows' inputs are in their YAML under `workflows/`; most take `name`
and `host`. `delete-vm` takes `keepVolume: true` to keep the root disk.

### Methods

Workflows call these; run them by hand only when you know the order.

- `host`: `install`, `upgrade`, `configure`, `sync`, `check`, `prune`
- `image`: `pull`, `sync`, `delete`; for copies `copyExport`, `copyIn`,
  `copyOut`, `copyFinish`, `copyAbort`, `forgetTransfer`
- `disk`: `create`, `resize` (grow only), `compact` (VM stopped), `sync`,
  `forget`, `delete` (refused while a VM has it open)
- `network`: `ensure`, `allocate`, `release`, `rename`, `sync`, `delete`
  (refused while leases exist unless `force`)
- `cloud-hypervisor`: `create`, `update`, `reapply`, `resize`, `start`, `stop`,
  `restart`, `reboot`, `pause`, `resume`, `sync`, `console`, `addKey`,
  `removeKey`, `syncKeys`, `attachVolume`, `detachVolume`, `delete`, `forget`,
  plus the `migrate*`, `rename*` and volume-mapping steps the workflows use
- `ssh-key`: `save`, `share`, `delete`

To list every method with its arguments:

```sh
swamp behavior type describe @ehazlett/vm/cloud-hypervisor --compact --json
```

`update` re-applies a VM's saved definition; `resize` changes vCPUs, memory or
nested and keeps disks, NICs and cloud-init from the spec saved on the host
(`spec.json`). A running VM picks up either on `restart`. A workflow step's
`globalArgs` replace a behavior's saved arguments as a whole.

### Hosts

`install` (which `create-vm` runs) is idempotent. It creates the data
directories, installs missing OS packages, and puts in place cloud-hypervisor,
firmware and the helpers pinned for the host's architecture. `upgrade` (the
`host-upgrade` workflow) moves to the newest cloud-hypervisor the kernel can
run, never an older one; `reapply` and a restart move a VM onto it, and `prune`
removes versions nothing uses.

Layout, under `dataDir` (default `/var/lib/vm`) and `/opt/vm`:

```text
/var/lib/vm/
  images/<image>.raw    sparse base images
  volumes/<disk>.raw    sparse VM disks
  networks/<net>/       NAT settings and rules
  vms/<vm>/             config, cloud-init seed, spec.json, API socket, logs
/opt/vm/                cloud-hypervisor, firmware, helpers
```

`host-configure` sets `storageDir` (where new disks and images go; existing VMs
stay put) and CPU and memory oversubscription ratios. Disks need a filesystem
with sparse files.

`sync` reports the host's facts: capacity, storage, tools,
`capabilities.nested`, each VM's recorded against observed state, and orphaned
VM units or directories.

### Host helpers

vm runs three small Go programs on each host, built from nox's source and
installed under `/opt/vm` (for example `/opt/vm/nox-host/nox-host`):

| Helper        | Used for                                                       | Needed             |
| ------------- | -------------------------------------------------------------- | ------------------ |
| `nox-host`    | Starting and stopping each VM's cloud-hypervisor, NAT networks | Yes                |
| `nox-migrate` | Live and cold migration, image copies between hosts            | To move VMs/images |
| `nox-agent`   | The in-guest agent: SSH key sync, address changes, reboots     | For key sync       |

By default they come from this repository's `vm-helpers-<version>` releases,
built reproducibly from a pinned nox commit. Every file is checked against a
pinned SHA-256 before it replaces the old one; a mismatch is refused and the
host keeps what it had. `install` and `upgrade` take these arguments, saved in
the host's `host.json` for later runs:

- `helperSource`: `default`, or a URL template with `{version}`, `{helper}`,
  `{kind}` (`host`, `migrate`, `guest`) and `{arch}` (`x86_64`, `aarch64`), for
  example
  `https://mirror.example.com/vm-helpers/{version}/{helper}-linux-{arch}`.
- `helperChecksums`: for your own builds, the SHA-256 of each file, keyed
  `<helper>-linux-<arch>`. Without them, files must match vm's pins.
- `helperVersion`: the release. One vm doesn't pin needs `helperChecksums`.
- `helperCaCert`: PEM of a private CA that signs your mirror's certificate.

The host's data shows the state under `components.helpers`: release, source, and
each file as `pinned`, `other` or `missing`.

### Networks

Each NAT network is a Linux bridge with a gateway address and NAT, run as
`vm-net@<net>.service` so it survives reboots. Its rules live in an nftables
table of its own (`vm_<net>`), leaving other rulesets alone. `allocate` gives a
VM an IP and MAC lease (the same one if it already has one).

### Network and volume providers

Another package can supply a VM's address and storage:

- `create-vm` with `network: ""` takes the VM's NIC as `nic`.
- `delete-vm` and `rename-vm` with `network: ""` leave the address to the
  caller.
- `rename-vm` with `cleanup: false` keeps the old name's data until the caller
  runs `renameCleanup`, then `forget` on the serve.
- `vm-action` maps `volumes` in on a start and lets go of them on a stop. Each
  device's path is in its `vol-<name>` behavior's `volume` data; starting and
  stopping the devices is the provider's job.
- `migrate-vm-nat` takes `endpoint`, an address of the target the source can
  reach, when the default route isn't the right one.

### Images

An image is pulled once per architecture on a seed host and copied from there,
because a URL like Ubuntu's `noble/current/` changes under you. `pull` records
`rawSha256`, the digest of the converted raw file, as the image's identity.
`pull` downloads only over https or http and refuses files bigger than
`maxDownloadBytes` (20 GiB by default).

`image-distribute` skips targets that already have the digest. Each copy is
checked against the digest before it is put in place; a copy that didn't arrive
whole is removed and fails only its own host.

### Nested virtualization

`nested: true` launches the VM with `--cpus nested=on`, so the guest gets
`/dev/kvm`. The host must be x86_64 with nested on in `kvm_intel` or `kvm_amd`;
the VM's methods refuse to turn it on elsewhere, and aarch64 is refused for now.
cloud-hypervisor before v54 passes vmx/svm through by default, so on those
builds a VM with `nested: false` still sees them.

### Vault and console keys

Each VM gets a console SSH key (root on the guest), which the host uses when the
guest agent can't do a job. Its private half goes in the `vm-keys` vault. To use
another vault, set it in the VM's behavior definition, or in a workflow step's
`dataOutputOverrides`:

```yaml
resources:
  consoleKey:
    vaultName: my-vault
```

The workflows that use the vault list `vm-keys` in their `vaults:`; another
vault name needs adding there too.

Only the serve can delete a vault key. So a VM's `delete` and `renameCleanup`,
which run on the host, leave the key record behind, and `forget` deletes the key
on the serve. `delete-vm` and `rename-vm` run it for you, in a job of its own
with no placement. Call them from a step with no placement (`target`, `labels`
or `platform` on the step, its job or its workflow): a nested workflow takes its
caller's placement, and on some swamp versions that sends `forget` to the host,
where it is refused. For a VM deleted by hand, run
`swamp behavior run my-vm forget` on the serve; it is refused while the VM's
record still exists.

### Using with nox

[`@ehazlett/nox`](../nox/README.md) adds overlay networks, Strata volumes, a
gateway and load balancers on top of vm, through the provider inputs above. Its
`create-vm`, `delete-vm`, `rename-vm` and `vm-action` wrap vm's. On a host nox
manages, `install` and `upgrade` leave the helpers to nox-bootstrap unless you
give a `helperSource` (`components.helpers.managedBy` says so), and
`helperSource: nox:<nox UI URL>` installs them from a nox UI's mirror. The host
methods `installConsoleAgent`, `bootstrapUpdate` and `bootstrapLeave` apply only
with nox.

### End-to-end suites

These workflows drive vm against real hosts. **They change the host (VMs,
bridges, nftables, units), so run them only on dedicated test hosts, never on a
host that runs real VMs**, and through a serve that doesn't manage production
hosts.

| Workflow                     | Covers                                                              | Hosts |
| ---------------------------- | ------------------------------------------------------------------- | ----- |
| `@ehazlett/vm/e2e-preflight` | The host is fit: `/dev/kvm`, nested KVM, memory, disk, tools        | 1     |
| `@ehazlett/vm/e2e-lifecycle` | Image import, create, resize, stop, start, delete                   | 1     |
| `@ehazlett/vm/e2e-helpers`   | Helper install and upgrade; a checksum mismatch is refused          | 1     |
| `@ehazlett/vm/e2e`           | All of vm, including live and offline migration with `hostB`        | 1–2   |
| `@ehazlett/vm/e2e-nonox`     | The hosts can't reach nox (with `isolate: true`, blocks them first) | 1–2   |
| `@ehazlett/vm/e2e-teardown`  | Deletes the vm family's resources under a name prefix               | -     |

A test host is a Linux KVM host with nested KVM, running a worker labelled
`e2e: vm`. The suites never create one. Bind the label to the worker's token and
reserve it on the serve (`reserved-worker-labels: [e2e]` in `serve.yaml`, then
restart), so no other worker can take test work:

```sh
swamp worker token create e2e-1 --duration 720h --label e2e=vm
swamp worker list --json   # pass only workers labelled e2e: vm
swamp workflow run @ehazlett/vm/e2e --input host=e2e-1 --input hostB=e2e-2
```

- Every suite runs `e2e-preflight` first. On a small disk, lower `minDiskGb`
  (default 20). `hostB` must have the same architecture; without it migrations
  are skipped.
- Resources are named `e2e-<first 8 characters of the run id>-...` (or the
  `prefix` input). The last job tears them down even after a failure.
  `keep: true` skips it. A cancelled or crashed run leaves them: clean up with
  `e2e-teardown` and the prefix (or `prefix: e2e-` with `olderThanHours`).
- One run per host at a time: the NAT subnets have fixed defaults.
- Local mode (`host: local`, `local: true`) runs the steps on this machine. Only
  from a local swamp, as root, on Linux with `/dev/kvm` and nested KVM, and only
  on a machine you are happy to change.
- `noxUrls` lists nox servers the hosts must not reach; with `isolate: true` the
  suite blocks them with an nft table and removes it afterwards.

The suites need [`@ehazlett/e2e`](../e2e/README.md). When one fails, read
`swamp report get @swamp/workflow-summary --workflow '@ehazlett/vm/e2e' --json`
before re-running.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
