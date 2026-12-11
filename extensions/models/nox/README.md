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
| `@ehazlett/vm/network`          | A Linux bridge (default `nox0`, `10.210.0.0/24`) with gateway and NAT, plus per-VM IP/MAC leases                                           | `ensure`, `allocate`, `release`, `sync`, `delete`                                                                  |
| `@ehazlett/vm/cloud-hypervisor` | One cloud-hypervisor VM: config, cloud-init seed, supervised VMM process                                                                   | `create`, `update`, `resize`, `start`, `stop`, `restart`, `reboot`, `pause`, `resume`, `sync`, `console`, `delete` |

Durable volumes on Strata come from `@ehazlett/volume/strata` and the gateway's
certificates from `@ehazlett/pki`, both dependencies of nox.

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

## End-to-end tests

The e2e suites are swamp workflows that drive nox's own workflows against real
hosts and assert on the data they leave. They never create their test hosts.

| Workflow                      | What it covers                                                                                               | Hosts                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------- |
| `@ehazlett/vm/e2e-preflight`  | One host is fit: `vm/host sync`, `/dev/kvm`, nested KVM, memory, disk, tools, nox-host                       | 1                      |
| `@ehazlett/vm/e2e-lifecycle`  | Image import, create on a NAT network, resize, stop, start, delete                                           | 1                      |
| `@ehazlett/e2e/volume-strata` | Strata volume create, attach, detach, delete (skipped without `strata.url`)                                  | 1                      |
| `@ehazlett/e2e/gateway`       | A CA, an edge on test ports, an http route with a CA-issued certificate, removal                             | 1                      |
| `@ehazlett/e2e/lb`            | An overlay network, two backend VMs, an LB in front of them, both backends healthy                           | 1                      |
| `@ehazlett/e2e/two-host`      | Image copy between hosts, overlay VMs on both, live and offline migration                                    | 2 (skipped with fewer) |
| `@ehazlett/vm/e2e-teardown`   | Deletes the vm family's resources under a prefix (VMs, NAT networks, images)                                 | -                      |
| `@ehazlett/e2e/teardown`      | Deletes every package's resources under a prefix (LBs, Strata volumes, routes, overlays, then the vm family) | -                      |
| `@ehazlett/e2e/sweep`         | Teardown of every `e2e-` resource untouched for `olderThanHours` (6), then orphan check on test hosts        | -                      |

The names are final: the suites of one package ship with it after the split
(`@ehazlett/vm/...`), the ones that cross packages go to a test-only
`@ehazlett/e2e` package, so production packages don't depend on gateway, lb or
overlay. Until then all of them ship here, in `workflows/e2e/`.

### Test hosts: the `e2e: vm` label

A test host is a nox host (nox-host, nox-migrate and nox-gateway come with
nox-bootstrap) with nested KVM, running a swamp worker labelled `e2e=vm`.
Someone brings it up out of band, for example as a big VM on Nox. The operator
binds the label to the worker's token and reserves the key on the serve, so only
such a token can carry it:

```sh
swamp worker token create e2e-1 --duration 720h --label e2e=vm --server <serve>
# serve.yaml: reserved-worker-labels: [e2e]   (needs a serve restart)
```

- **Fleet hosts never get test work.** Every step a suite places itself requires
  `e2e: vm` along with the host's name, so a fleet host (which can't carry the
  reserved label) can't take it: the preflight fails within its `queueTimeout`
  instead. The nested nox workflows then run only on hosts that passed it.
- **Test workers never get fleet work.** Run the suites through a serve that
  doesn't run the nox fleet (for this repo, glyph's project serve). nox's
  scheduled `check-hosts` and `gateway-status` work through every host and edge
  record on their serve, and `gateway-apply` pushes routes to every edge, so a
  test host must not share a serve with fleet hosts. `@ehazlett/e2e/gateway`
  refuses to run when the serve has an edge that isn't a connected `e2e=vm`
  worker.

### Running

1. `swamp worker list --json`, and keep the workers whose labels have `e2e: vm`.
2. Pass them as the suites' host inputs: `host` for one-host suites, `hostA` and
   `hostB` for `two-host`. Every suite runs `e2e-preflight` first, so an unfit
   host fails in seconds.
3. With none, run locally: an empty host input means no placement, so the steps
   run on this machine (swamp's rule for an unplaced step). Only from a local
   swamp (never through a serve: there an empty host runs on the orchestrator),
   only on Linux with `/dev/kvm` and nested KVM, with `local: true`. Local mode
   changes the machine: it creates a bridge (`e2<8 characters>`), an nftables
   table, `nox-vm@e2e-*` / `nox-net@e2e-*` units and files under nox's data
   directory, all named after the run's prefix and removed by its teardown. The
   machine must be a nox host itself (preflight checks for nox-host).

```sh
swamp workflow run '@ehazlett/vm/e2e-lifecycle' --input host=e2e-1
swamp workflow run '@ehazlett/e2e/two-host' --input hostA=e2e-1 --input hostB=e2e-2
swamp workflow run '@ehazlett/vm/e2e-lifecycle' --input local=true   # local swamp only
```

### Isolation and cleanup

Every resource a run makes is named `<prefix>-...`, with prefix
`e2e-<first 8 characters of the run id>` (or the `prefix` input). Each suite's
last job, `teardown`, depends on the job before it with `condition: always`, so
it runs after a failure too (swamp runs an `always` dependent whatever the
earlier jobs did, and the run still reports the failure). It finds the prefix's
resources from their data and deletes only those. A cancelled run
(`swamp workflow cancel`, `--timeout`) stops without its teardown, and so does a
crashed orchestrator: `@ehazlett/e2e/sweep` removes what such runs left.
`keep: true` skips the teardown for debugging; delete the run's resources later
with `@ehazlett/e2e/teardown` and its prefix.

Left in place by design: the gateway suite's CA and certificate (data on serve,
no delete method) and the LB's Alpine image (`alpine-3-23`, removed by the lb
suite's own teardown, not by the sweep). The sweep's orphan check reports an
`e2e-` VM unit or directory a host has without VM data; remove those by hand.

The suites take one run per host at a time: the NAT and overlay subnets and the
WireGuard ports are inputs with fixed defaults.

## Development

From the repository root:

```sh
deno task check:nox
deno task test:nox
```

nox is splitting into `@ehazlett/pki`, `@ehazlett/volume/strata`,
`@ehazlett/vm`, `@ehazlett/gateway`, `@ehazlett/lb` and a thin `@ehazlett/nox`.
pki (`extensions/models/pki/`) and volume/strata
(`extensions/models/volume/strata/`) are their own packages already; nox
declares them as dependencies. `package_boundaries_test.ts` lists each file's
package and fails when a file imports from a package its own doesn't depend on.
Host-side helpers they all need live in `extensions/models/_lib/host/`. A new
file goes in the test's table.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
