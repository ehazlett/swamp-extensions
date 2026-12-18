# @ehazlett/swamp/cluster

Plan and apply one standalone swamp serve on a machine that a provider hands
over as an SSH target. The cluster knows no provider: it calls the contract
methods (`../../provider/contract`) of the provider behavior its operator
configuration names, through `context.runModel`. Serve is installed over SSH by
`@ehazlett/swamp/serve`.

**Offline tested only.** The Hub is a loopback simulation, the release is a
synthetic pair of pins, and every result says `simulated` and `synthetic`.

## Selecting a provider

The cluster spec names a provider (`provider: lab`). The operator configuration
has one entry of that name under `providers`. The entry says which provider
behavior serves it: `behavior`, or the entry's own name when it has none.

```sh
swamp extension pull @ehazlett/swamp/cluster
# Any provider, pulled separately. The cluster does not depend on one.
swamp behavior create <provider type> lab ...
```

- Providers are not in this package's `dependencies`. Pull the one you use and
  create its behavior as its own README says. The cluster finds it by name.
- The cluster never reads a provider type. Every provider is called with the
  same four methods (`capabilities`, `ensureMachine`, `inspectMachine`,
  `inspectOperation`) and answers with the same records.
- A behavior that does not exist, whose type is not installed, or that does not
  answer `capabilities` stops the apply in `validate`, before the claim and
  before any other write. The reason is `provider: <one line>`.
- swamp lets an extension call a behavior type of another extension only when
  the two are in the same collective or the caller lists the other in its
  manifest `dependencies`. A provider outside `@ehazlett` therefore needs a
  build of this package that lists it.

An entry has one of two shapes, told apart by its fields:

| The provider            | Entry fields                                                           |
| ----------------------- | ---------------------------------------------------------------------- |
| makes machines          | `baseUrl`, `project`, `network`, `image`, `credentialRef`, `limits`    |
| hands over hosts it has | `hosts` (a host selector), `sizeClass`, `limits`. No image, no network |

```json
{
  "profiles": { "stable": "20261213.225510.0-sha.9320de7f" },
  "providers": {
    "lab": {
      "behavior": "lab-vms",
      "baseUrl": "http://127.0.0.1:18080",
      "project": "aster-test",
      "network": "demo-lab",
      "image": "debian-13",
      "credentialRef": "vault:aster-test/api",
      "limits": { "cpus": 4, "memoryMb": 8192, "diskGb": 64 }
    },
    "racks": {
      "hosts": "tag:small",
      "sizeClass": "small",
      "limits": { "cpus": 2, "memoryMb": 3800, "diskGb": 38 }
    }
  }
}
```

- The entry is the operator's statement of what the request may use. The
  provider's own settings (API address, credentials, fleet, size classes) are
  the global arguments of its behavior. Keep the two in step: the cluster checks
  the entry against what the provider's `capabilities` offers (image, network,
  limits, size class) on every apply, and refuses a request the provider does
  not offer.
- `hosts` is recorded in the plan digest, so a changed selector is a new plan.
  The provider's own size class holds the selector it acts on.
- A machine made from an image must have a catalog size (memory 512 to 16384 MB
  in powers of two, disk from the list in `validation.ts`) and the image's
  smallest disk. A host that exists is whatever size it is, up to `limits`. The
  cluster compares the resources the provider observed with the request and
  refuses a smaller machine.
- An entry with a `baseUrl` must name an HTTP origin on `127.0.0.1` to be
  applied: this package has no live mode.

## Standalone cluster validation

Use `planCluster(desired, operator)` to propose one local serve with no workers.
Pass plain decoded data, rejecting duplicate keys during decoding and retaining
unknown fields for validation. Supply trusted operator configuration separately.
The request can select a configured provider by name and the stable profile.
Only the operator can pin the exact Swamp build or set a target.

The public plan includes `resolvedVersion`, the machine's name (the contract's
`machineName` of the serve's logical identity, the same for every provider) and
a digest covering the selected entry and limits. The digest detects drift. It
grants no permission to write. An unknown provider and an entry of neither shape
are refused here, before anything is called.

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

## Apply one member

Use a trusted Linux controller with one isolated management repo. Keep the
controller state, installed code and both repos private, with one writer and no
untrusted behavior grants. The Hub must be a loopback simulation with dedicated
name authority for the entire operation. Do not point this package at a shared
Hub.

1. Verify Aster's `config/extensions.lock.json` against the extension checkout.
   Each package lists the SHA-256 of every file, relative to the package path.
   Hash the compact UTF-8 JSON array of sorted [path, hex digest] pairs to check
   the package hash. Check both member payloads individually. Keep the original
   directory structure under `extensions/models` for relative imports.
2. Create the provider behavior and its `@swamp/ssh` fleet as the provider's
   README says, and store the serve's five secret files (`club`, `signin`,
   `key`, `cert`, `ca`) in a vault.
3. Initialize an absent absolute directory under a trusted private parent on
   durable local storage. Call `initializeSimulation(root, settings, payloads)`
   from setup.ts exactly once. Supply decoded desired and operator documents
   (reject duplicate keys before decoding), a loopback hub origin, hubName,
   member, serviceRevision, the two payload hashes workflowHash and
   behaviorHash, and `sources`: the vault and key of each of the five files.
   `layout` says where the serve lives on the member (serve's default when
   absent). Payloads are the exact workflow and behavior bytes as Uint8Arrays.
   See `Fixture` in fixture.ts for a disposable example. The initializer uses
   the synthetic archive and binary in pins().
4. Install the cluster and serve code, `@swamp/ssh`, the provider and the
   cluster-apply YAML in the management repo. Only the smoke payloads belong on
   the member. In an isolated local management shell with no inherited serve
   settings, use the pinned CLI and the initialized directory. Keep the Hub
   simulation running on the same port across retries.

```sh
set -eu
swamp behavior create @ehazlett/swamp/cluster aster-cluster --global-arg "stateDir=$root" --json
swamp behavior run aster-cluster plan --json
swamp workflow validate @ehazlett/swamp/cluster-apply --json
swamp workflow run @ehazlett/swamp/cluster-apply --json
```

The workflow applies the behavior named `aster-cluster`. Pass
`--input cluster=<name>` for another one: a repo can hold a cluster per
provider.

The plan is read-only except for the Swamp observation and the records the
provider writes for `capabilities` and `inspectMachine`. Optionally pass
`--input fingerprint="$fingerprint"` to run with the current plan's fingerprint.
A stale value blocks dispatch. For another apply, validate again and start a new
run. The claim and all phases check their own state. A failed-step resume cannot
use a released claim. To inspect one apply, use
`swamp workflow history get "$run_id" --json`. Check the main job's finalize
outputs and final verdict. Each phase writes an apply resource. A verified
result requires the guest, serve, enrollment, visibility, smoke and placement
checks. Missing IDs are null. Unchecked phases never count as successes. The
simulated and synthetic fields remain true even with real CLI execution.

### What each phase does with the provider

| Phase       | Provider calls                                                                                            |
| ----------- | --------------------------------------------------------------------------------------------------------- |
| `validate`  | `capabilities`. Nothing is written                                                                        |
| `claim`     | `capabilities` again, then the claim                                                                      |
| `propose`   | `capabilities` and `inspectMachine`: `absent` is a create, a pending create a resume, anything else reuse |
| `ensure`    | The same reads, `ensureMachine`, `inspectOperation` while it has an operation, then SSH readiness         |
| `bootstrap` | `inspectMachine` before the first command and again when that answer is 30 seconds old                    |
| `smoke`     | The same                                                                                                  |

- **The operation handle is saved before its first poll.** A provider that
  cannot finish `ensureMachine` at once returns an operation. It is in the
  controller's journal before `inspectOperation` is called, at most 8 times in
  one `ensure`. A failed operation blocks with its diagnostic. One that is still
  pending leaves the apply pending, and the next apply resumes it.
- **Binding.** The provider's own id of the machine is `providerId`. The
  provider binding is a digest of the provider behavior, the machine's name and
  that id, and `machineId` is a UUID derived from it. A machine that reports
  another id, name or SSH target later is `machine binding changed` or
  `SSH target changed`, and nothing acts on it.
- **A failed machine the provider cannot identify is for an operator.** The
  apply stops with `machine failed` and calls no method that writes. This is a
  create whose reply was lost, and a host that does not answer.
- **SSH readiness** replaces the guest agent's readiness. The machine is ready
  when the provider says it runs and hands over its SSH target, the resources it
  observed cover the request, the target's fleet reaches it with a pinned host
  key, and a command runs there. `ensure` tries 4 times and otherwise leaves the
  apply pending with `SSH readiness pending`. The target is saved then, and
  serve gets that target and no other.
- **Secrets.** Serve reads the target's private key and the five secret files
  from the vault inside its own code (`vaultSecrets`), when it delivers each one
  over SSH standard input, the way its `deliverSecret` method does. The cluster
  passes vault and key names. It reads no vault and holds no secret value. The
  join token is the exception this phase leaves: the Hub simulation returns it
  to serve through the Hub callback in `hub.ts`, which passes the reply on
  unread.

### Call limits

swamp allows 100 `runModel` calls in one method execution, counting the calls a
provider makes itself, and `runModel` exists only where the method runs on the
orchestrator.

- Keep every step of the workflow without a placement. A step placed on a worker
  is refused with `provider calls need the orchestrator`.
- Each `runModel` call takes the lock of the behavior it calls. The cluster
  calls the provider and the fleet, a provider may call the fleet, and nothing
  calls the cluster. Never give a provider or a fleet a method that calls back.
- A first bootstrap makes 52 SSH calls, so the provider cannot be asked about
  the machine before every command. It is asked before the first command of
  `bootstrap` and of `smoke`, and again when that answer is 30 seconds old. The
  claim, the configuration and the payload hashes are read again before every
  command, as before.
- The smoke run's history is read at most 12 times.
- The scenarios fail when one method causes more than 90 calls.

The controller rechecks Hub visibility before each member command. A Hub outage
or pending check-in during smoke verification leaves the apply and visibility
pending. Smoke stays unchecked before submission. Once a run ID is recorded, the
result retains it and marks smoke pending until a fresh apply verifies
execution.

## Recovery

Do not recreate missing state, change lock inodes, edit journals or reclaim by
age. A mismatched name, pin, member or machine requires investigation. Keep a
single 0700 directory per environment, cluster, serve and ordinal with its 0600
files. All operator changes must exclude running applies. The lock protects each
transition. The saved owner and generation span separate workflow steps.

A busy controller may be processing a request. If interrupted, stop all
executors and retries for this root and independently establish that the owner
has terminated. Reconcile pending effects against the provider operation, the
machine, native join state and Hub. If termination or ownership is uncertain,
leave the claim intact. Only after reconciliation may an operator call the
private `releaseReconciled(root, runId, generation)` in state.ts for the exact
recorded owner. It preserves resource checkpoints. Start a new validated apply.
A lost create response, incomplete serve initialization or ambiguous token
issuance can still require manual reconciliation. Never delete a machine or
member as part of retry.

## Simulation and repeatable checks

The Hub adapter posts the typed serve HubRequest to /federation and expects
{hub, data} with the configured name. Return 503 for unavailability. No
credentials, raw helper output or transport callbacks are workflow inputs.

From the extension root, with the bundled Deno and dependencies cached, run:

```sh
deno task test:swamp
bash extensions/models/swamp/cluster/check_cli.sh
```

Both need what the SSH harness needs (`bwrap`, `sshd`, `ssh`, `ssh-agent`,
`ssh-add`, the pinned `@swamp/ssh` pulled once: see
`../../provider/contract/README.md`) and a cached swamp sign-in.

| File                            | Holds                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------- |
| `controller_test.ts`            | One test per scenario and provider. It runs `check_controller.ts` once        |
| `check_controller.ts`           | Inside the sandbox: the scenarios against each provider, then the secret scan |
| `scenarios.ts`                  | The scenarios. One body each, with no provider in it                          |
| `fixture.ts`                    | The sshd, the scratch swamp repo, the Hub, one member, one cluster            |
| `rigs.ts`                       | The two providers a cluster is tested over, behind one interface              |
| `relay.ts`, `relay_behavior.ts` | Make each call of the controller's swamp context inside swamp                 |
| `member_double.ts`              | The member's swamp CLI and measurement, made up or real                       |
| `check_cli.ts`, `check_cli.sh`  | The real workflow through the swamp CLI, against each provider                |

- **Both providers are real behaviors behind `runModel`.** One is the provider
  over the fake Nox API, whose VM answers SSH at the harness sshd with the key
  the provider made for it. The other is the bring-your-own provider over an
  operator's `@swamp/ssh` fleet whose one host is that sshd. The member is
  serve's helper double behind the sshd, so every command and every secret
  delivery is real SSH.
- **The scenarios** run the controller in the sandbox process and make each of
  its `runModel`, `readModelData` and vault calls inside a swamp method
  (`relay`), because the many applies of a scenario do not fit in 100 calls.
  Each controller method still has to stay under 90 calls of its own.
- **Four scenarios have no bring-your-own form**: a create run that fails, goes
  missing or is cancelled, and a create whose reply is lost. That provider
  claims a host that already exists. It starts no operation, so there is no run
  to fail and no reply to lose. `controller_test.ts` lists them as ignored tests
  with that reason, and swamp-extens-41 states what stands in their place.
- **`check_cli.sh`** runs `swamp workflow run` for each provider: every phase is
  its own execution of the registered cluster behavior, with swamp's real call
  limit, vault and data. The member runs the real swamp CLI in a member repo:
  only the detached acknowledgement is made up, and the run history and the
  measurement are real. It also tries a stale plan, an old resume during
  contention and an invalid DAG.
- **Secrets.** The join token and the member's secret files are sentinels made
  at run time. After the scenarios, and at the end of the CLI check, every file
  the runs left (swamp's data with every command `@swamp/ssh` recorded, logs,
  reports, plans, journals, provider state) and everything swamp printed is read
  for a sentinel or a private key. The members' private directories and the
  sshd's key files are the only exceptions.
- `CLUSTER_SCENARIOS='<name>,<name>' deno task test:swamp` runs only those
  scenarios, for both providers, or one with its `nox:` or `ssh:` prefix.

This proves orchestration and evidence checks in simulation. Physical machine
isolation, live TLS and federation, and a live provider need separate tests.
