# @ehazlett/swamp/cluster

## Standalone cluster validation

Use `planCluster(desired, operator)` to propose one local serve with no workers.
Pass plain decoded data, rejecting duplicate keys during decoding and retaining
unknown fields for validation. Supply trusted operator configuration separately.
The request can select a configured provider by name and the stable profile.
Only the operator can pin the exact Swamp build or set a target.

The public plan includes `resolvedVersion`, a deterministic VM name and a digest
covering the selected target and limits. The digest detects drift. It grants no
permission to write. The current catalog supports Debian 13 and Nox sizes
including the 40 GiB preset. The HTTP loopback configuration is for simulation.

Inside **each** mutating method, including retries, hold the current exclusive
claim and invoke the guard before any infrastructure write.

```ts
await withValidatedCluster(
  desired,
  operator,
  suppliedPlan,
  async (plan, target) => {
    // Recheck claim ownership, authoritative revision, live authorization,
    // inventory and provider identity before writing. Keep target private.
    return await ensureUnderClaim(plan, target);
  },
);
```

Pass `undefined` for a fresh plan. A supplied plan must match the recomputed one
in full. Use only the arguments passed to the callback for dispatch. Never log
or return the private target. The guard does no I/O, credential resolution,
claim handling or live authorization.

## Offline checks

From the extension checkout, set `ASTER_ROOT` to the Aster checkout. Set
`OPERATOR_FILE` only if the operator fixture lives in another checkout.

```sh
export PATH="$HOME/.swamp/deno:$PATH"
pkg=extensions/models/swamp/cluster
deno fmt --check "$pkg"
deno lint "$pkg"
deno check "$pkg"
deno test "$pkg/validation_test.ts"
config=${OPERATOR_FILE:-"$ASTER_ROOT/config/operator.example.json"}
deno test --allow-read="$ASTER_ROOT/examples,$config" "$pkg/validation_test.ts" -- "$ASTER_ROOT" "$config"
```

The first suite uses in-memory data. The second adds three required Aster file
tests covering standalone, distributed and multi-cluster YAML with the operator
example. Missing files fail that run. Both use a counting callback and need no
infrastructure access.

## Apply one simulated member

Use a trusted Linux controller with one isolated management repo. This package
can only operate against direct HTTP loopback simulators. Keep the controller
state, installed code and both repos private, with one writer and no remote
workers or untrusted behavior grants. Require global VM name exclusion, fresh
inventory, immutable machine identity and dedicated Hub name authority for the
entire operation. Do not point this package at a live provider or shared Hub.

1. Verify Aster's `config/extensions.lock.json` against the extension checkout.
   Each package lists the SHA-256 of every file, relative to the package path.
   Hash the compact UTF-8 JSON array of sorted [path, hex digest] pairs to check
   the package hash. Check both member payloads individually. Keep the original
   directory structure under `extensions/models` for relative imports.
2. Initialize an absent absolute directory under a trusted private parent on
   durable local storage. Call `initializeSimulation(root, settings, payloads)`
   from setup.ts exactly once. Supply decoded desired and operator documents
   (reject duplicate keys before decoding), the provider policy from
   provider/nox/README.md, a separate loopback hub origin, hubName, member,
   serviceRevision and the two payload hashes workflowHash and behaviorHash.
   Payloads are the exact workflow and behavior bytes as Uint8Arrays. See
   Fixture.open in fixture.ts for a disposable example. The initializer uses the
   synthetic archive and binary in pins() and generates fresh private simulation
   credentials at use.
3. Install the cluster, serve and provider code and the cluster-apply YAML in
   the management repo. Only the smoke payloads belong on the guest. In an
   isolated local management shell with no inherited serve settings, use the
   pinned CLI and the initialized directory. Keep provider and Hub simulations
   running on the same ports across retries.

```sh
set -eu
swamp behavior create @ehazlett/swamp/cluster aster-cluster --global-arg "stateDir=$root" --json
swamp behavior run aster-cluster plan --json
swamp workflow validate cluster-apply --json
swamp workflow run cluster-apply --json
```

The plan is read-only except for the Swamp observation. Optionally pass
`--input fingerprint="$fingerprint"` to run with the current plan's fingerprint.
A stale value blocks dispatch. For another apply, validate again and start a new
run. The claim and all phases check their own state. A failed-step resume cannot
use a released claim. To inspect one apply, use
`swamp workflow history get "$run_id" --json`. Check the main job's finalize
outputs and final verdict. Each phase writes an apply resource. A verified
result requires the guest, serve, enrollment, visibility, smoke and placement
checks. Missing IDs are null. Unchecked phases never count as successes. The
simulated and synthetic fields remain true even with real CLI execution.

The controller rechecks Hub visibility before each member command. A Hub outage
or pending check-in during smoke verification leaves the apply and visibility
pending. Smoke stays unchecked before submission. Once a run ID is recorded, the
result retains it and marks smoke pending until a fresh apply verifies
execution.

## Recovery

Do not recreate missing state, change lock inodes, edit journals or reclaim by
age. A mismatched name, pin, member or VM requires investigation. Keep a single
0700 directory per environment, cluster, serve and ordinal with its 0600 files.
All operator changes must exclude running applies. The lock protects each
transition. The saved owner and generation span separate workflow steps.

A busy controller may be processing a request. If interrupted, stop all
executors and retries for this root and independently establish that the owner
has terminated. Reconcile pending effects against the provider run, guest,
native join state and Hub. If termination or ownership is uncertain, leave the
claim intact. Only after reconciliation may an operator call the private
`releaseReconciled(root, runId, generation)` in state.ts for the exact recorded
owner. It preserves resource checkpoints. Start a new validated apply. A lost
create response, incomplete serve initialization or ambiguous token issuance can
still require manual reconciliation. Never delete a VM or member as part of
retry.

## Simulation and repeatable checks

The Hub adapter posts the typed serve HubRequest to /federation and expects
{hub, data} with the configured name. Return 503 for unavailability. The
provider uses the loopback protocol in provider/nox. No credentials, raw helper
output or transport callbacks are workflow inputs.

swamp/serve reaches its member over SSH at a target a provider hands over. This
package has no such provider yet, so `guest_adapter.ts` fills serve's transport
and its secret seam with the simulated Nox guest agent's file and exec protocol,
under a placeholder target. `guest_fixture.ts` simulates that agent and the
member helper behind it (`/usr/local/libexec/swamp-serve-helper`, files under
`/var/lib/swamp-serve` owned by `swamp`), including an independent measurement.
Both go when the cluster selects a provider and uses its SSH target
(swamp-extens-40).

From the extension root, with the bundled Deno and dependencies cached, run:

```sh
deno test --allow-read --allow-write --allow-net=127.0.0.1 extensions/models/swamp/cluster
bash extensions/models/swamp/cluster/check_cli.sh
```

The first command needs no account. The integration fixture also exports
`apply(f, fingerprint?)` for credential-free method tests with a simulated
history envelope and the real measurement method. Grant that driver read, write,
loopback access and `--allow-run=/usr/bin/cat` for boot identity.

The separate CLI check needs Linux bubblewrap, the exact Swamp build, cached
dependencies and a valid cached Swamp account sign-in. It mounts the account
proof read-only in disposable config, isolates HOME and the network, and clears
inherited server settings. The test validates the actual workflows and runs each
with a fresh process. The simulated guest runs the member CLI locally,
synthesizes the detached acknowledgement and reads real run history. It also
tries an invalid DAG, stale plan and an old resume during contention. This
proves orchestration and evidence checks in simulation. Physical guest
isolation, live TLS and federation, and live Nox authority need separate tests.
