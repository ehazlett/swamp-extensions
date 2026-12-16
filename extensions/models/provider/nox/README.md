# @ehazlett/provider/nox

Inspect, plan and ensure one standalone serve VM on a loopback Nox simulator.
All observations carry `simulated: true`. Live Nox has no confirmed immutable VM
identifier or global name reservation. Its snapshots can be stale, and
submitting a create can change project membership before the run succeeds. This
provider has no live mode and sends no credentials.

## Operator setup

Use one private local Linux state directory per logical serve. Start an isolated
fake on a dedicated `http://127.0.0.1:<port>` origin. Set this origin in the
trusted cluster operator config before validating. Keep the same port and
directory on restart. For a **new** simulation only, initialize an absent
directory under a trusted parent using the callback values from the cluster
validator. This is separate from planning.

```ts
import { ensure, initializeSimulation, inspect, plan } from "./nox.ts";

await withValidatedCluster(
  desired,
  operator,
  undefined,
  async (proposal, target) => {
    await initializeSimulation(stateDir, {
      plan: proposal,
      target,
      policy: {
        simulation: true,
        globalExclusion: true,
        freshInventory: true,
        immutableIdentity: true,
        worker: "node-1",
        keyId: "key-42",
        fingerprint: "SHA256:" + "A".repeat(43),
        deadlineMs: 5000,
      },
    });
  },
);
```

Use only the test key mapping from the private simulator. The target includes a
synthetic vault reference. No credentials are read. The directory (0700) holds
`operator.json`, `lock` and `checkpoint.json` (0600). The checkpoint stores
digests, logical identity, shape, phase and any established run and machine IDs.
The checksum detects corruption. Protect the files against tampering and
rollback. Never replace the lock inode, reinitialize a missing journal or create
a second directory for the same serve. Reconcile lost or inconsistent state
manually.

## Methods

Set `stateDir` as an absolute path in the fixed, trusted Swamp behavior
configuration. The only method argument is `planDigest`, the current validated
cluster plan digest. The behavior writes a sanitized `machine` observation. The
same functions are available from `nox.ts` as `inspect(stateDir, planDigest)`,
`plan(stateDir, planDigest)` and `ensure(stateDir, planDigest)`.

| Method  | Result                                                                                                                                              |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| inspect | Fresh `absent`, `intent`, `submitted` or `owned` observation. Unowned names raise a collision.                                                      |
| plan    | One observation and action (`create`, `resume` or `reuse`). Like inspect, uses only GETs and never changes the checkpoint.                          |
| ensure  | Saves intent before a single POST, saves the returned run ID before polling and binds only after successful attribution. Reuses a verified binding. |

A dropped response leaves intent and raises `ambiguous create`. Stop for
operator reconciliation even if a matching VM appears. A saved run can be polled
again after a deadline. No path retries a create, changes a guest, repairs drift
or deletes a resource. The deadline covers HTTP and polling within one call. A
concurrent call returns `provider busy`.

The caller must hold the current cluster claim and name exclusion, revalidate
the desired revision with `withValidatedCluster` on every retry, and check Hub
preconditions before ensure. For every guest operation call inspect again under
that claim. Require `status === "owned"`, `running`, `agentReady` and exact
matches for `planDigest`, opaque `providerBinding` and immutable `machineId`.
Recheck claim ownership immediately before dispatch and hold exclusion through
completion. A provider file lock only lasts for one provider call.

## Fake endpoint contract

See `nox_test.ts` for a working HTTP fake. Use the Nox `/api/v1` routes and
response shapes for global VM list, exact VM (404 with `error: unknown_vm` when
absent), hosts, network, images, key library, create (202 with `runId`) and run
detail by UUID with `wait`. Support preset dimensions independently. The worker
must be online and ready with capacity, network membership and a ready image.
Create takes an unused key library ID, with its fingerprint verified before and
after creation.

The following evidence is **simulation-only**. The controlled fake must enforce
these guarantees throughout the operation.

- Both VM reads, including the absence response, require headers
  `X-Aster-Inventory: complete-fresh`, `X-Aster-Exclusion: global` and
  `X-Aster-Identity: immutable`.
- The successful `create-vm` run with matching `inputs.name` and both VM
  representations must agree on the same unique `simMachineId` UUID.
- Project, name and SSH or console fingerprints alone cannot establish
  ownership. A replaced or renamed VM blocks further use.

## Offline checks

From the extension repository with the bundled Deno on PATH and inherited Swamp
server settings cleared, run the following commands. The proxy check launches a
separate Deno process with a counting loopback proxy.

```sh
pkg=extensions/models/provider/nox
deno fmt --check "$pkg"
deno lint "$pkg"
deno check "$pkg"
deno test --allow-read --allow-write --allow-net=127.0.0.1 "$pkg"
deno run --allow-read --allow-run=deno --allow-net=127.0.0.1 "$pkg/check_proxy.ts"
swamp extension fmt "$pkg/manifest.yaml" --check --json
swamp behavior type describe @ehazlett/provider/nox --compact --json
```
