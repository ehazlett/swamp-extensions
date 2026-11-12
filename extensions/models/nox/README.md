# @ehazlett/nox

Swamp behaviors for provisioning VMs on Linux KVM hosts. Host, image, volume
and network types don't depend on any hypervisor. Each hypervisor gets its own
VM type; [cloud-hypervisor](https://github.com/cloud-hypervisor/cloud-hypervisor)
is the first.

Methods are meant to run on the hypervisor host itself, as workflow steps placed
on a `swamp worker` running there. Anything that touches the host refuses to run
anywhere else.

| Type | Owns | Methods |
| --- | --- | --- |
| `@ehazlett/nox/host` | One host: data dirs, capacity, storage, tools, capabilities, placed VMs and health (recorded vs observed VM state, orphaned VM units/dirs) | `install`, `sync` |
| `@ehazlett/nox/image` | A base image converted to a sparse raw file | `pull`, `sync`, `delete` |
| `@ehazlett/nox/volume/local` | A VM disk as a sparse raw file, cloned from an image or blank | `create`, `resize`, `compact`, `sync`, `delete` |
| `@ehazlett/nox/volume/strata` | A durable volume on Strata, attached to a VM on any host it reaches | `create`, `resize`, `attach`, `bind`, `unbind`, `sync`, `snapshot`, `deleteSnapshot`, `clone`, `delete` |
| `@ehazlett/nox/network` | A Linux bridge (default `nox0`, `10.210.0.0/24`) with gateway and NAT, plus per-VM IP/MAC leases | `ensure`, `allocate`, `release`, `sync`, `delete` |
| `@ehazlett/nox/cloud-hypervisor` | One cloud-hypervisor VM: config, cloud-init seed, supervised VMM process | `create`, `update`, `resize`, `start`, `stop`, `restart`, `reboot`, `pause`, `resume`, `sync`, `console`, `delete` |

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

VMs run as `nox-vm@<vm>.service` and networks as `nox-net@<net>.service`, so
both survive host reboots without swamp. NAT rules go in a separate nftables
table per network (`nox_<net>`), so other rulesets are left alone.

## Wiring with CEL

Volumes and NICs come into a VM from other behaviors' data. A network lease
can be passed straight in as a NIC:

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
