# @ehazlett/swamp/serve

Bootstrap one owned Linux x86-64 member under an exclusive simulated apply. The
controller verifies release and member payloads, grants, TLS settings, native
enrollment and a fresh Hub check-in. It has no VM lifecycle methods.

**Offline only.** The controller uses the Nox file and exec protocol over IPv4
loopback. The test supplies a trusted guest helper, private Hub adapter, clock
and credential source. It simulates the effects of tar, systemd and Swamp on the
guest. No guest binary, systemd unit or Hub is installed on the test host. This
package does not ship a live helper or enable a live endpoint.

## Application integration

Import from `serve.ts` in the applying behavior. Only the three binding fields
come from its validated plan and provider observation. Never accept a runtime,
endpoint, digest override, secret or path from workflow inputs.

```ts
const binding = { planDigest, providerBinding, machineId };
const withVerifiedGuest = guestGuard(config, underClaim);
const runtime = { dir, config, withVerifiedGuest, sources, hub };
const outcome = await bootstrap(binding, runtime);
if (outcome.status === "ready") {
  const member = boundMember(binding, runtime);
  // Pass this capability privately to the smoke verifier.
}
```

- The controller owns one authoritative directory per logical member under a
  private parent on durable Linux storage. Call
  `initializeSimulation(dir, config)` once after binding a new VM. Preserve the
  directory, 0600 lock inode and checkpoint through retries. A missing, corrupt
  or conflicting journal requires reconciliation. The checksum detects
  corruption. The operator must prevent tampering and rollback.
- Use `Settings` from `state.ts`. Set `simulated: true`, expected binding,
  validated vmName, member, hubName and distinct canonical loopback origins
  `http://127.0.0.1:<port>` for nox and hub. Pin the trusted workflow and
  behavior SHA-256 values. Bind serviceRevision to the approved nonsecret
  configuration revision including trust, grants and credential references. No
  secret values or hashes of secrets belong in it.
- `underClaim(fn)` holds the current run claim, name exclusion and Hub name
  authority through completion. Re-run withValidatedCluster on authoritative
  inputs each time and call fn with planDigest, vmName, nox, an inspect callback
  calling the provider's fresh inspect(stateDir, planDigest) and current() to
  recheck ownership immediately before dispatch. Enforce the operator pin there.
  The guard requires owned, simulated, running and agent-ready plus exact
  machine UUID, provider binding and plan digest. Apply the same rules on
  resumed steps. Never cache authorization.
- The private sources return archive, behavior and workflow bytes and fresh
  synthetic club, signin, key, cert and ca bytes at use. The release defaults to
  the archive and executable digests in `release` from Aster's
  docs/prerequisites.md. The 100059537-byte archive uses 52428800 and 47630737
  byte transfers. Only a test operator may supply a synthetic pair of pins for
  small disposable payloads. Both routes require the same exact version. All
  results say simulated, with synthetic flagged separately.
- Use the direct function or compose `serveModel(runtime)` privately in the
  applying code. The registered model without a controller fails closed. Only
  publish the sanitized outcome. An observation with status pending or blocked
  must stop downstream steps even when written successfully. A confirmed member
  can have pending visibility during a Hub outage.

## Simulation boundary

The application supplies a private Hub callback receiving the configured origin,
a typed `HubRequest` and AbortSignal. Use the pinned federation member get,
token list and token create operations, with separate read and admin authority.
Return `{ hub, data }` with the expected Hub name and the matching payload.
Include authoritative null for an absent member, Hub now and per-instance live
detail for a member, and unused token metadata for the target. Return token
bytes only inside the private issuance response. Throw `Unavailable` for
transient outages and honor cancellation. Reads retry within the deadline.
Issuance never retries automatically.

The simulated Nox endpoint must enforce and echo the machine UUID in
`x-aster-machine` before applying each request. This is an additional simulator
guarantee. It is absent from the deployed Nox contract. The fixed guest helper
at `/usr/local/libexec/aster-guest` accepts the scope digest followed by an
operation and fixed arguments. See `simulation_test.ts` for the executable
simulator contract.

- Inspect the bound installation and native link without disclosing secrets.
  Create only a fresh private root. Stat returns metadata for a regular, singly
  linked, private file under the owned 0700 directory. Check parents and refuse
  symlinks or foreign state. Stage transfers atomically.
- Assemble ordered pieces, extract only swamp from the verified archive, return
  measurements, activate atomically and preserve the initialized repo. Install
  the two verified payloads for `aster-smoke` and `aster-measure`. Configure v2
  and install the supplied service unit.
- Run local commands privately with the daemon's protected settings. Suppress
  raw diagnostics, keep token mint and reveal inside the guest, and deliver the
  client file atomically. Preserve the native control-plane vault, pending link
  and join ID. Never return access or daemon credentials through exec. Start
  only after native join configuration.
- Probe authenticated TLS and return the current process identity and native
  link. A fresh online check-in must match the current instance, start time,
  version, local execution, token auth, TLS and zero workers. Remove the staged
  file only after both sides confirm success.

After an interruption, invoke bootstrap again under the current claim. Uncertain
issuance without a recoverable file requires operator reconciliation. Do not
delete the VM, overwrite a link, reset state or mint a replacement. The Hub may
have accepted a join whose reply was lost. Allow native replay.

The private bound member capability validates the workflow, submits a 16–128
character URL-safe challenge, reads history by full run UUID, and requests the
independent machine and boot measurement. Keep responses private. The caller
must validate before submission and verify the exact run, challenge, guest
identity and local placement independently of Hub membership. Instance ID alone
cannot prove placement.

## Checks

From the extension checkout with Deno on PATH, run the following.

```sh
pkg=extensions/models/swamp/serve
deno fmt --check "$pkg"
deno lint "$pkg"
deno check "$pkg"
deno test --allow-read --allow-write --allow-net=127.0.0.1 "$pkg"
```

The tests generate private sentinels at runtime. They exercise the controller,
loopback HTTP, filesystem locking, retries and simulated client authorization.
The smoke DAG and end-to-end history checks belong to the integrating workflow.

Live deployment remains blocked on an approved dedicated Hub and disposable
target, immutable guest binding and exclusion, validated guest helper, private
transfer and audit guarantees, real CA and grants, service isolation, verified
smoke package and authorized cleanup. Verify native replay, real payload
execution and end-to-end secret handling independently before use.

## Smoke payload

Install only the reviewed bytes of measure.ts and workflows/aster-smoke.yaml in
the member repo. Create the definition with
`swamp behavior create @ehazlett/swamp/measure aster-measure --json`. The
unplaced main/measure step takes a fresh URL-safe challenge, reads the machine
ID and invokes /usr/bin/cat with fixed arguments and an empty environment to
read the Linux boot ID. Direct procfs access is restricted in the Swamp Deno
runtime. The measurement resource contains only the marker and SHA-256 digest of
the trimmed machine ID, newline and trimmed boot ID. The controller validates
aster-smoke in the member repo before submitting it and checks the exact run
against an independent guest measurement. See the cluster README for the
isolated CLI check.
