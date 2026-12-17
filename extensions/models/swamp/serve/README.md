# @ehazlett/swamp/serve

Bootstrap one swamp serve on a Linux x86-64 machine reached over SSH, and enroll
it as a federation member of a Hub. The caller hands over an SSH target. The
package verifies release and member payloads, grants, TLS settings, native
enrollment and a fresh Hub check-in. It knows no provider and has no machine
lifecycle methods.

**Offline tested only.** The tests run against an sshd in a bubblewrap sandbox
with no network. No live member has been bootstrapped with this package, and it
does not ship the member helper (see [Member helper](#member-helper)).

## The SSH transport

Serve takes an SSH target, the type of the provider contract
(`../../provider/contract`): address, port, user, the host's public key and its
fingerprint, a vault reference to the private key, and the `@swamp/ssh` fleet
and host that reach the machine. It never holds a key.

Everything on the member goes through one of three calls (`remote.ts`):

| Call        | Does                                                                                        | Through                                      |
| ----------- | ------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `exec`      | Runs the member helper with fixed arguments and reads its JSON reply                        | `@swamp/ssh` `exec` (`argv`)                 |
| `put`       | Puts a file that holds no secret: release pieces, the smoke behavior and workflow, the unit | `@swamp/ssh` `copy`, `atomic: true`          |
| `putSecret` | Puts a secret file: `club`, `signin`, `key`, `cert`, `ca`, `join`                           | the `deliverSecret` seam, never `@swamp/ssh` |

- `copy` sets `mode: 0600`, `owner` and `verifySha256`, so the member compares
  the digest before the file is renamed into place.
- `@swamp/ssh` records arguments and output verbatim in data. No secret is in
  either: the helper's replies hold no secret, and the access token is made and
  kept on the member (`mint`, then `deliver`).
- **Host key.** Before the first command of every run, serve calls the fleet's
  `resolve` (no connection) and refuses the target unless the fleet reaches that
  host at the target's address, port and user with `hostKeyPolicy: pinned`, and
  the target's fingerprint is its host key's. The pinned key itself is in the
  fleet's host entry, which the provider writes from the same key as the target
  (`writeSshHost`). A fleet that pins another key fails at the first command.
  `resolve` does not report the pinned keys, so serve cannot compare them with
  the target itself.
- **Login user.** `@swamp/ssh` copies as the login user and has no privilege
  step, so the target's user must be `root` or the service account. Settings
  with any other user are refused.
- **Call budget.** swamp allows 100 `runModel` calls in one method execution. A
  first bootstrap makes 52 `@swamp/ssh` calls with a one-piece test release (two
  more for the second piece of the real one), and a repeat about 20. The tests
  fail above 60. Do not run two bootstraps, or a bootstrap and a long poll
  through `boundMember`, in one execution.
- A claim guard runs before every dispatch, and one absolute deadline covers the
  whole run (default 120 s, at most 900 s). A command that outlives the deadline
  is not a result.

### The secret seam

`deliverSecret(target, file, data, timeoutMs)` in the runtime is the only way
secret bytes reach the member. It must stream `data` to `file.path` on the
target, leave the file in place atomically with mode 0600 and the given owner,
and record nothing of the content. After it returns, serve checks the file's
owner, mode, link count and directory through the helper. This package has no
implementation yet: swamp-extens-37 adds `deliverSecret`. The tests fill the
seam with the harness: `ssh` with the harness key, the bytes on standard input.

## Names on the member

| Name                                    | Is                                          |
| --------------------------------------- | ------------------------------------------- |
| `/var/lib/swamp-serve`                  | The serve's private directory, mode 0700    |
| `swamp`                                 | The service account that owns it            |
| `/usr/local/libexec/swamp-serve-helper` | The member helper                           |
| `swamp-serve.service`                   | The systemd unit                            |
| `serve-probe`, `user:serve-probe`       | The local client and its principal          |
| `@ehazlett/swamp/serve-smoke`           | The smoke workflow                          |
| `serve-measure`                         | The definition of `@ehazlett/swamp/measure` |

The first three are the default `layout` (`defaultLayout` in `state.ts`) and can
be set per member: `root` and `helper` are absolute paths, `owner` an account
name. The layout is part of the settings, so it is bound into the journal's
scope like the target. They were `/var/lib/aster-member`, `aster`,
`/usr/local/libexec/aster-guest`, `aster-member.service`, `aster-probe`,
`aster-smoke` and `aster-measure`.

## Application integration

Import from `serve.ts` in the applying behavior. The binding and the target come
from its validated plan and the provider's `machine` record. Never accept a
runtime, endpoint, digest override, secret or path from workflow inputs.

```ts
const request = { planDigest, providerBinding, machineId, target };
const withVerifiedTarget = targetGuard(config, underClaim);
const runtime = {
  dir,
  config, // Settings: target, layout, hub, pins, ...
  withVerifiedTarget,
  remote: sshRemote(context), // @swamp/ssh through context.runModel
  deliverSecret,
  sources,
  hub,
};
const outcome = await bootstrap(request, runtime);
if (outcome.status === "ready") {
  const member = boundMember(request, runtime);
  // Pass this capability privately to the smoke verifier.
}
```

- `sshRemote(context)` needs `context.runModel` and `context.readModelData`, so
  it works in a method that runs locally, not on a remote worker. List
  `@swamp/ssh` in the caller's manifest `dependencies` too.
- The controller owns one authoritative directory per logical member under a
  private parent on durable Linux storage. Call
  `initializeSimulation(dir, config)` once after binding a new machine. Preserve
  the directory, 0600 lock inode and checkpoint through retries. A missing,
  corrupt or conflicting journal requires reconciliation. The checksum detects
  corruption. The operator must prevent tampering and rollback.
- Use `Settings` from `state.ts`. Set `simulated: true`, the expected binding,
  the SSH `target`, the `layout`, member, hubName and the Hub's canonical
  loopback origin `http://127.0.0.1:<port>`. Pin the trusted workflow and
  behavior SHA-256 values. Bind serviceRevision to the approved nonsecret
  configuration revision including trust, grants and credential references. No
  secret values or hashes of secrets belong in it. The journal's scope is the
  digest of the settings: another target, even the same machine through another
  fleet, is another scope.
- `underClaim(fn)` holds the current run claim, name exclusion and Hub name
  authority through completion. Each time, revalidate the authoritative inputs
  and call fn with planDigest, the current `target`, an `inspect` callback that
  returns the provider's fresh view of the machine, and `current()` to recheck
  ownership immediately before dispatch. The guard requires `status: "owned"`,
  `state: "running"`, the exact machine UUID, provider binding and plan digest,
  and `ssh` equal to the bound target in every field. Apply the same rules on
  resumed steps. Never cache authorization.
- The private sources return archive, behavior and workflow bytes and fresh
  club, signin, key, cert and ca bytes at use. The release defaults to the
  archive and executable digests in `release`. The 100059537-byte archive goes
  as 52428800 and 47630737 byte copies. Only a test operator may supply a
  synthetic pair of pins for small disposable payloads. Both routes require the
  same exact version. All results say simulated, with synthetic flagged
  separately.
- Use the direct function or compose `serveModel(runtime)` privately in the
  applying code. Its `bootstrap` method takes the binding and the `target`, and
  refuses a target other than the one its runtime is bound to. With no `remote`
  in the runtime it uses `sshRemote(context)`. The registered model without a
  runtime fails closed. Only publish the sanitized outcome. An observation with
  status pending or blocked must stop downstream steps even when written
  successfully. A confirmed member can have pending visibility during a Hub
  outage.

## Hub boundary

The application supplies a private Hub callback receiving the configured origin,
a typed `HubRequest` and AbortSignal. Use the pinned federation member get,
token list and token create operations, with separate read and admin authority.
Return `{ hub, data }` with the expected Hub name and the matching payload.
Include authoritative null for an absent member, Hub now and per-instance live
detail for a member, and unused token metadata for the target. Return token
bytes only inside the private issuance response. Throw `Unavailable` for
transient outages and honor cancellation. Reads retry within the deadline.
Issuance never retries automatically.

## Member helper

Every command is the helper at `layout.helper`, called as
`<helper> <scope digest> <operation> [fixed arguments]`. It prints one JSON
value, nothing on standard error, and exits 0. Anything else blocks the run.
`member_fixture.ts` is the executable contract, as a test double.

- Inspect the bound installation and native link without disclosing secrets.
  Create only a fresh private root. `stat` returns metadata for a regular,
  singly linked, 0600 file under the owned 0700 directory. Check parents and
  refuse symlinks or foreign state.
- Assemble ordered pieces, extract only swamp from the verified archive, return
  measurements, activate atomically and preserve the initialized repo. Install
  the two verified payloads for `@ehazlett/swamp/serve-smoke` and
  `serve-measure`. Configure v2 and install the supplied service unit.
- Run local commands privately with the daemon's protected settings. Suppress
  raw diagnostics, keep token mint and reveal on the member, and deliver the
  client file atomically. Preserve the native control-plane vault, pending link
  and join ID. Never print access or daemon credentials: every reply is recorded
  by `@swamp/ssh`. Start only after native join configuration.
- Probe authenticated TLS and return the current process identity and native
  link. A fresh online check-in must match the current instance, start time,
  version, local execution, token auth, TLS and zero workers. Remove the staged
  join file only after both sides confirm success.

After an interruption, invoke bootstrap again under the current claim. Uncertain
issuance without a recoverable file requires operator reconciliation. Do not
delete the machine, overwrite a link, reset state or mint a replacement. The Hub
may have accepted a join whose reply was lost. Allow native replay.

The private bound member capability validates the workflow, submits a 16–128
character URL-safe challenge, reads history by full run UUID, and requests the
independent machine and boot measurement. Each call is four `@swamp/ssh` calls.
Keep responses private. The caller must validate before submission and verify
the exact run, challenge, machine identity and local placement independently of
Hub membership. Instance ID alone cannot prove placement.

## Checks

From the checkout, with `deno` and `swamp` on PATH:

```sh
pkg=extensions/models/swamp/serve
deno fmt --check "$pkg"
deno lint "$pkg"
deno check "$pkg"
deno task test:swamp
swamp extension push "$pkg/manifest.yaml" --dry-run
```

The tests need what the SSH harness needs (`bwrap`, `sshd`, `ssh`, `ssh-agent`)
and the pinned `@swamp/ssh` pulled once: see
`../../provider/contract/README.md`. They take about four minutes.

| File                          | Holds                                                                               |
| ----------------------------- | ----------------------------------------------------------------------------------- |
| `simulation_test.ts`          | One test per scenario, one for the secret scan. It runs `check_serve.ts` once       |
| `check_serve.ts`              | Inside the sandbox: sshd, scratch swamp repo, three fleets, the scenarios, the scan |
| `scenarios.ts`                | The scenarios                                                                       |
| `lab.ts`                      | One member, its Hub and the runtime; the harness seam for secrets                   |
| `relay.ts`, `lab_behavior.ts` | Make each SSH call inside swamp with `sshRemote(context)`                           |
| `member_fixture.ts`           | The member helper's test double                                                     |

- Every command reaches the sshd through the real `@swamp/ssh` and
  `context.runModel`. The scenarios run in the sandbox process and a `relay`
  method inside swamp makes each call, because one execution may make only 100
  of them. One scenario runs the composed behavior with nothing but its swamp
  context, in a single execution.
- The member's files are real, so wrong modes, failed copies, non-zero exits,
  output on standard error, killed and stalled commands are real too. tar,
  systemd and the swamp CLI on the member are simulated by the fixture.
- Three fleets reach the one sshd: one pins its host key, one pins another key,
  one pins none. The last two must be refused.
- The secrets are sentinels made at run time. After the scenarios, the check
  reads every file the run left (swamp's data with every command `@swamp/ssh`
  recorded, logs, reports, journals) and everything swamp printed, and fails if
  a sentinel or a private key is in any of it. The members' private directories
  and the sshd's key files are the only exceptions.
- `SERVE_SCENARIOS='<name>,<name>' deno task test:swamp` runs only those
  scenarios.

Live deployment remains blocked on `deliverSecret`, a member helper, a provider
that yields SSH targets, an approved Hub and disposable target, real CA and
grants, service isolation, a verified smoke package and authorized cleanup.
Verify native replay, real payload execution and end-to-end secret handling
independently before use.

## Smoke payload

Install only the reviewed bytes of measure.ts and workflows/serve-smoke.yaml in
the member repo. Create the definition with
`swamp behavior create @ehazlett/swamp/measure serve-measure --json`. The
unplaced main/measure step takes a fresh URL-safe challenge, reads the machine
ID and invokes /usr/bin/cat with fixed arguments and an empty environment to
read the Linux boot ID. Direct procfs access is restricted in the Swamp Deno
runtime. The measurement resource contains only the marker and SHA-256 digest of
the trimmed machine ID, newline and trimmed boot ID. The controller validates
`@ehazlett/swamp/serve-smoke` in the member repo before submitting it and checks
the exact run against an independent measurement on the machine. See the cluster
README for the isolated CLI check.
