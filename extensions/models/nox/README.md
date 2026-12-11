# @ehazlett/nox

Swamp behaviors for provisioning VMs on Linux KVM hosts. Host, image, volume and
network types don't depend on any hypervisor. Each hypervisor gets its own VM
type; [cloud-hypervisor](https://github.com/cloud-hypervisor/cloud-hypervisor)
is the first.

Methods are meant to run on the hypervisor host itself, as workflow steps placed
on a `swamp worker` running there. Anything that touches the host refuses to run
anywhere else.

| Type                            | Owns                                                                                                                                       | Methods                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `@ehazlett/vm/host`             | One host: data dirs, capacity, storage, tools, capabilities, placed VMs and health (recorded vs observed VM state, orphaned VM units/dirs) | `install`, `sync`                                                                                                  |
| `@ehazlett/vm/image`            | A base image converted to a sparse raw file, with its digest; copies of it between hosts                                                   | `pull`, `sync`, `delete`, `copyExport`, `copyIn`, `copyOut`, `copyFinish`, `copyAbort`                             |
| `@ehazlett/vm/disk`             | A VM disk as a sparse raw file, cloned from an image or blank                                                                              | `create`, `resize`, `compact`, `sync`, `delete`                                                                    |
| `@ehazlett/volume/strata`       | A durable volume on Strata, attached to a VM on any host it reaches                                                                        | `create`, `resize`, `attach`, `bind`, `unbind`, `sync`, `snapshot`, `deleteSnapshot`, `clone`, `delete`            |
| `@ehazlett/vm/network`          | A Linux bridge (default `nox0`, `10.210.0.0/24`) with gateway and NAT, plus per-VM IP/MAC leases                                           | `ensure`, `allocate`, `release`, `sync`, `delete`                                                                  |
| `@ehazlett/vm/cloud-hypervisor` | One cloud-hypervisor VM: config, cloud-init seed, supervised VMM process                                                                   | `create`, `update`, `resize`, `start`, `stop`, `restart`, `reboot`, `pause`, `resume`, `sync`, `console`, `delete` |

## Host layout

Everything lives under `dataDir` (default `/var/lib/nox`):

```text
/var/lib/nox/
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

VMs run as `nox-vm@<vm>.service` and networks as `nox-net@<net>.service`, so
both survive host reboots without swamp. NAT rules go in a separate nftables
table per network (`nox_<net>`), so other rulesets are left alone.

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

## Development

From the repository root:

```sh
deno task check:nox
deno task test:nox
```

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
