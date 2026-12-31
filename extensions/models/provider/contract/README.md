# Provider contract

The shared module of the machine providers. It is not a package: providers, and
the packages that use their machines, import its files by relative path, and
each package's bundle carries its own copy.

| File                                       | Holds                                                                            |
| ------------------------------------------ | -------------------------------------------------------------------------------- |
| `contract.ts`                              | The contract: method arguments, records, the SSH target, and the helpers below   |
| `conformance.ts`                           | `checkProvider`, a test helper that runs a provider `model` through the contract |
| `ssh_session.ts`                           | `ssh` itself, with no record: a key in an agent, an answer in memory, one login  |
| `ssh_harness.ts`                           | The offline SSH harness: sandbox, sshd, scratch swamp repo, key audit            |
| `check_ssh.ts`, `check_ssh.sh`             | The offline SSH check, as a script                                               |
| `fixture_provider.ts`, `fixture_caller.ts` | Test behaviors the check and the tests use                                       |

Nothing here imports a provider, Aster or Nox.

## The contract

Every provider behavior has the same thirteen methods. `methodArguments` holds
their argument schemas, and a provider uses them as they are. Provider settings
(API address, credentials, project) are global arguments of the provider's
definition, never method arguments.

| Method                                         | Arguments                             | Writes                                                                |
| ---------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------- |
| `capabilities`                                 | none                                  | `capabilities`: images, size classes, limits, networks, features      |
| `ensureMachine`                                | `machine`, `size`, `image`, `network` | `machine`                                                             |
| `inspectMachine`                               | `machine`                             | `machine`                                                             |
| `inspectOperation`                             | `operation`                           | `operation`: pending, succeeded or failed, with a one-line diagnostic |
| `startMachine`, `stopMachine`, `deleteMachine` | `machine`                             | `machine`                                                             |
| `rotateKey`                                    | `machine`, `rotation`                 | `machine`, with a `rotate-key` operation while it is under way        |
| `setNetworkPaths`                              | `cluster`, `network`, `paths`         | `networkPaths`: set, unchanged or unmanaged                           |
| `inspectNetworkPaths`                          | `cluster`, `network`, `paths`         | `networkPaths`: unchanged, differs or unmanaged. Reads only           |
| `ensurePublicAddress`                          | `cluster`, `network`, `to`, `port`    | `publicAddress`: pending, running or failed                           |
| `inspectPublicAddress`                         | `cluster`                             | `publicAddress`. Reads only                                           |
| `deletePublicAddress`                          | `cluster`                             | `publicAddress`: pending or absent                                    |

- `machine` is the logical identity: `environment`, `cluster`, `role` (`serve`
  or `worker`), `pool` and `ordinal`. `machineName(identity)` is its stable
  name, used for the machine record and its fleet host.
- A `machine` record holds `state` (`absent`, `pending`, `running`, `stopped`,
  `failed`), the provider's id, addresses, observed `resources` (CPU, memory,
  disk) and, once it can be reached, the SSH target in `ssh`.
- A method that cannot finish at once sets `operation` on the record it writes.
  The caller polls `inspectOperation` with that handle, then reads the machine
  again. A method that finishes at once writes the end state and no `operation`.
  The caller never branches on the provider.
- A machine that does not exist is `absent`. It is not an error.
- `rotateKey` gives a machine another SSH key under the same target: its vault
  reference stays and holds the new key at the end. The old key goes only after
  a login with the new one worked, and is then shown to be refused, so a
  rotation cut off anywhere leaves a key that opens the machine. `rotation` is
  the caller's id for it: the same one again goes on, or answers with the
  finished one. A provider that can lists the `rotate-key` feature. One whose
  keys are not its own does not, and refuses the call.
- `ensurePublicAddress` gives a cluster one address on the internet, for a
  provider that lists the `public-address` feature; any other refuses. The
  provider picks the `hostname`, ends HTTPS with a certificate of its own and
  forwards plain HTTP to `port` of the machine `to`, which may be made later.
  `source` is where those connections come from, so the machine can refuse
  everything else. `pending` means: call the same method again. `running` says
  the address is up, not that the machine behind it answers. Putting a sign-in
  in front of what is published is the caller's job.
- `setNetworkPaths` takes every path one cluster needs, each `from` a machine
  `to` a machine of that cluster on one TCP `port`, and replaces what it set for
  that cluster before. No paths removes it. A provider that manages a network
  keeps each cluster's paths apart (`clusterName` is a unique name for them), so
  it never touches another cluster's or a person's rules, and answers `set` or
  `unchanged`. A path may name a machine that is not made yet. A provider that
  manages no network changes nothing and answers `unmanaged`: the operator has
  to let the paths through.
- Top-level argument objects are not strict, because swamp validates a method's
  arguments together with the definition's global arguments. A strict top level
  refuses every run from the CLI or a workflow step.

Spread `resources` into the provider model and use `methodArguments` for each
method:

```ts
import { methodArguments, resources } from "../contract/contract.ts";

export const model = {
  type: "@ehazlett/aster/provider/example",
  resources: { ...resources },
  methods: {
    ensureMachine: {
      description: "Return the machine, or start making it",
      arguments: methodArguments.ensureMachine,
      execute,
    },
  },
};
```

## The SSH target

```ts
{
  address, port, user,
  hostKey,             // the public key line the machine must present
  hostKeyFingerprint,  // SHA256:... of hostKey
  key: { vault, key }, // where the private key is. Never the key.
  fleet, host,         // the @swamp/ssh definition and host that reach it
  jump?: {             // optional: a jump host in front of the machine
    address, port, user,
    hostKey, hostKeyFingerprint,
    identityFile,      // a private key file on the runner (a path)
  },
}
```

Serve and worker take an SSH target and know nothing about providers.
`sshRun(context, target, method, args)` runs one `@swamp/ssh` method on the
target's machine through `context.runModel`.

The target carries the host's public key as well as its fingerprint:
`@swamp/ssh` pins a host with `hostKeys`, which takes key lines, and a
fingerprint cannot be turned back into one.

### Through a jump host

Some machines are reachable only through a jump host that relays the connection
to their sshd and nothing else (`ssh -W`). Nox's edge is one: its
`GET /api/v1/ssh` gives the host, port, user and host key. Such a target carries
`jump`.

- `jumpProxyCommand(jump)` is the `ProxyCommand` for it. It runs `ssh` with
  `-F /dev/null`, the jump host's key pinned inline (`KnownHostsCommand`, so no
  file), only `identityFile` offered (`IdentityAgent=none`) and no agent
  forwarding, port forwarding or connection sharing.
- The fleet's host entry for the machine gets that text as `proxyCommand`:
  `writeSshHost(context, fleet, host, jump)` writes it, and returns the target
  with its `jump`. `@swamp/ssh` passes it as given and reports it only as
  `proxyDigest`, which `proxyCommandDigest(command)` computes. Serve compares
  the two before its first command. `-J` (`proxyJump`) would not do: OpenSSH
  applies no command-line option, so no pinned key, to the jump hop.
- The machine's own key stays in the vault and in the per-call agent. The jump
  host never sees it: it only relays the bytes, and the machine checks the key.
  The jump host's key is a different one, a file on the runner, because ssh runs
  the `ProxyCommand` without the per-call agent.

## How a run-time target reaches `@swamp/ssh`

Settled in swamp-extens-35 and proven by `check_ssh.ts`. `@swamp/ssh` takes its
hosts only from its definition's `globalArguments.hosts`, a `runModel` call
cannot change them or pass a `vault.get`, and a definition that `runModel`
creates stores expressions as text. A machine made at run time still reaches it,
with its own key, like this:

1. **One host record per machine.** When a machine becomes reachable, the
   provider writes an `sshHost` record named `sshHost-<host>`. It is one
   `@swamp/ssh` host entry: name, address, tags, and a transport with the user,
   port, pinned `hostKeys` and the machine's private key in `identityContent`.
   That field is marked sensitive, so swamp stores the key in a vault and the
   record holds only a `vault.get` reference. `writeSshHost` does this and
   returns the SSH target, whose `key` is the vault and key of that reference.
2. **One fleet definition per provider behavior.** Its `hosts` is an expression
   over those records, `fleetHosts(<provider behavior>)`:

   ```sh
   swamp behavior create @swamp/ssh lab-provider-ssh \
     --global-arg name=lab-provider-ssh \
     --global-arg identityContentMode=agent \
     --global-arg 'transport:json={"kind":"ssh"}' \
     --global-arg 'hosts=${{ data.findBySpec("lab-provider", "sshHost").map(r, r.attributes) }}'
   ```

   swamp resolves the expression, and each record's key, every time the fleet
   runs, also when it runs through `runModel`. The provider's global arguments
   name this fleet, and every target it yields carries that name.
3. **Callers select the machine by name.** `sshRun` calls the target's `fleet`
   with `hosts: "name:<host>"`.
4. **Delete removes the record.** `deleteMachine` deletes `sshHost-<host>`, so
   the machine leaves the fleet. swamp does not delete the vault key with the
   record; the provider's delete has to do that where the key must not stay.

What holds:

- A private key is only ever in the vault and in the memory of the method that
  made it and of the `@swamp/ssh` run that uses it. With
  `identityContentMode: agent` it never touches disk.
- The data holds a reference per machine. Nothing a workflow passes on is a key:
  steps hand over the `ssh` target from the provider's `machine` record.
- A method that needs the key itself, such as serve's `deliverSecret` that
  streams over SSH stdin, reads it inside the method with
  `context.vaultService.get(<target>.key.vault, <target>.key.key)`. The key is
  then never an argument. This works where the method runs on the serve or in a
  local run, not on a remote worker.

Limits to know:

- `@swamp/ssh` wants at least one host. A fleet whose provider has no machine
  yet fails `swamp behavior validate` and cannot run. Create the definition at
  setup and validate it after the first machine exists.
- Every run on a fleet takes that definition's lock. SSH work on many machines
  of one provider queues. Pass several hosts to one call where the work is the
  same, or create more fleet definitions over the same records (one per cluster:
  add a `.filter` on the cluster tag) so each has its own lock.
- The fleet reads the latest version of each record. After a `rotateKey` it
  still names the same vault key, which then holds the new private key: the next
  run uses that.
- A provider for hosts that already exist (bring your own) writes no host
  records. Its targets name the fleet and host the operator already has.

## Saying what a provider needs

A provider `<type>` can come with a second behavior type, `<type>/setup`, so
that a caller such as Aster can set it up without knowing it (`setup.ts`). It
has three methods and no settings:

| Method          | Writes                                                                                                        |
| --------------- | ------------------------------------------------------------------------------------------------------------- |
| `setupForm`     | `form`: what to ask for, field by field, which are secret, and what a person does first                       |
| `setupCheck`    | `checked`: the problems with what was given so far, by field, and what there is to choose from. It only reads |
| `setupSettings` | `made`: the provider behavior's global arguments, and its entry for a cluster's operator configuration        |

No method gets a secret. The caller stores it in a vault and passes
`secrets: {<field>: {vault, key}}`; the settings name the same key. A problem's
message is a fixed line, never the other side's answer. `answerProblems` refuses
a secret among the answers without repeating it. `../nox/setup.ts` is an
example.

## Conformance

```ts
import { checkProvider } from "../contract/conformance.ts";
import { model } from "./example.ts";

Deno.test("the provider conforms to the contract", async () => {
  await checkProvider(model, { globalArgs, request });
});
```

`checkProvider` takes one machine through its life (absent, ensured, ensured
again, stopped and started when `capabilities` lists the `stop` feature, deleted
twice) with a recording context in place of swamp. It fails when a method is
missing, takes other arguments, writes a record that does not match the
contract, puts key material in a record, a result or a log line, makes a second
machine on a repeated `ensure`, or leaves a host record after delete. `settle`
lets a fake backend advance between polls.

## The offline SSH harness

`sandbox(script)` runs a Deno script under bubblewrap with no network, its own
PID namespace, a read-only host and one writable directory that is gone
afterwards. The directory is a tmpfs, because swamp syncs every write and those
syncs are slow on most disks; `SSH_HARNESS_DISK=1` keeps it on disk, for a host
with little memory. Nothing runs as root. Inside it:

- `Sshd.start(dir)` starts an sshd on the sandbox's `127.0.0.1` with a throwaway
  host key. `authorize()` makes a key pair that may log in. `accepted()` lists
  the fingerprints of the keys that did.
- `Repo.init(dir)` makes a real swamp repo. `installSsh()` adds the pinned
  `@swamp/ssh` from the checkout's pulled copy, `addFiles()` adds local
  behaviors, `define()` writes a definition with its expressions, `putSecret()`
  stores a vault secret over stdin, and `audit()` fails when a private key is in
  any file.

Both refuse to start outside the sandbox. `check_ssh.ts` is the worked example:
copy its shape for a package's own check.

`@swamp/ssh` is pinned to 2026.11.26.1 in
`extensions/models/upstream_extensions.json`. The harness copies it from
`.swamp/pulled-extensions`, in this checkout or the main one, so pull it once
while online:

```sh
swamp extension pull @swamp/ssh@2026.11.26.1
```

Run the check with `./check_ssh.sh`, or `deno task test:provider`. It needs
`bwrap`, `sshd`, `ssh`, `ssh-agent`, `deno` and `swamp`.
