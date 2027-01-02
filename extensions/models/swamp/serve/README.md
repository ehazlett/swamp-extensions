# @ehazlett/swamp/serve

Bootstrap one swamp serve on a Linux x86-64 machine reached over SSH, and enroll
it as a federation member of a Hub. The caller hands over an SSH target. The
package verifies release and member payloads, grants, TLS settings, native
enrollment and a fresh Hub check-in. It knows no provider and has no machine
lifecycle methods. Its `deliverSecret` method puts one secret on a machine over
SSH standard input (see [deliverSecret](#deliversecret)).

The package also has `@ehazlett/swamp/serve-hub`, which installs one pinned
serve as a federation Hub, or as a plain serve, on a machine reached over SSH
(see [serve-hub](#serve-hub)).

**Offline tested only.** The tests run against an sshd in a bubblewrap sandbox
with no network. One of them bootstraps a real member there: the package's own
member helper, the pinned swamp release, a real member serve with TLS and token
auth, joined to a real Hub serve over HTTPS (see
[The real member check](#the-real-member-check)). No live member has been
bootstrapped with this package yet.

## The SSH transport

Serve takes an SSH target, the type of the provider contract
(`../../provider/contract`): address, port, user, the host's public key and its
fingerprint, a vault reference to the private key, and the `@swamp/ssh` fleet
and host that reach the machine. It never holds a key.

Everything on the member goes through one of three calls (`remote.ts`):

| Call        | Does                                                                                        | Through                                         |
| ----------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `exec`      | Runs the member helper with fixed arguments and reads its JSON reply                        | `@swamp/ssh` `exec` (`argv`)                    |
| `put`       | Puts a file that holds no secret: release pieces, the smoke behavior and workflow, the unit | `@swamp/ssh` `copy`, `atomic: true`             |
| `putSecret` | Puts a secret file: `club`, `signin`, `key`, `cert`, `ca`, `join`                           | `ssh` itself (`deliver.ts`), never `@swamp/ssh` |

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
- **Login user.** `@swamp/ssh` copies as the login user, so the target's user
  must be `root` or the service account, or the layout sets `sudo: true`.
  Settings with any other user are refused. With `sudo`, for a cloud image's
  default user with passwordless sudo (Nox's `debian`), every helper command
  runs under `sudo -n`, the helper goes in place through a root shell with its
  bytes on standard input (it is code, never a secret), and every file, secret
  or not, goes through the delivery below started with `sudo -n`. The service
  account stays the owner: the serve never runs as the login user.
- **Call budget.** swamp allows 100 `runModel` calls in one method execution. A
  first bootstrap makes 52 `@swamp/ssh` calls with a one-piece test release (two
  more for the second piece of the real one), and a repeat about 20. The tests
  fail above 60. Do not run two bootstraps, or a bootstrap and a long poll
  through `boundMember`, in one execution.
- A claim guard runs before every dispatch, and one absolute deadline covers the
  whole run (default 120 s, at most 900 s). A command that outlives the deadline
  is not a result.

### Secret files

Every secret file serve installs (`club`, `signin`, `key`, `cert`, `ca`, `join`)
goes to the member through `sshDeliverSecret` in `deliver.ts`, the same code as
the [`deliverSecret`](#deliversecret) method. It needs the target's private key:

- `sshKey` in the runtime returns it at use, or
- with neither `sshKey` nor `deliverSecret` in the runtime, the composed
  `bootstrap` method reads it from the vault the target names
  (`target.key.vault`, `target.key.key`) with `context.vaultService`.

A `deliverSecret(target, file, data, timeoutMs)` function in the runtime
replaces this. It is for tests that inject faults around the real delivery.

`vaultSecrets(context, files)` gives a caller both by reference:
`sshKey(target)` for the runtime, and a `secret` source that reads each of the
five files from the vault and key the caller names. The caller passes names and
never holds a value (`@ehazlett/swamp/cluster` composes its runtime this way).
After a delivery, serve checks the file's owner, mode, link count and directory
through the helper.

## deliverSecret

```sh
swamp behavior create @ehazlett/swamp/serve serve
swamp behavior run serve deliverSecret \
  --input 'target:json={"address":"192.0.2.7","port":22,"user":"swamp","hostKey":"ssh-ed25519 AAAA...","hostKeyFingerprint":"SHA256:...","key":{"vault":"default","key":"member-key"},"fleet":"members","host":"member"}' \
  --input path=/var/lib/swamp-serve/join \
  --input owner=swamp \
  --input 'source:json={"kind":"hub","argv":["/usr/local/bin/print-join-token","demo"]}'
```

It streams one secret over SSH standard input into `path` on `target`: a 0600
file in a 0700 directory, both owned by `owner`. In a workflow, `target` is the
`ssh` field of the provider's `machine` record.

| Argument     | Is                                                                      |
| ------------ | ----------------------------------------------------------------------- |
| `target`     | The SSH target that receives the secret                                 |
| `path`       | The file to write, absolute. Its directory must already exist           |
| `owner`      | The service account. The target's user must be this account or `root`   |
| `source`     | Where the secret comes from: one of the three below                     |
| `timeoutSec` | One deadline for the source and the delivery, 1 to 900, 60 when not set |

### The three sources

| `source`                                                 | The secret is                                                                |
| -------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `{ "kind": "vault", "vault": "...", "key": "..." }`      | A vault value, read inside the method                                        |
| `{ "kind": "hub", "argv": ["..."] }`                     | What a command prints, run where the method runs: on the Hub. No shell       |
| `{ "kind": "member", "target": {...}, "argv": ["..."] }` | What a command prints on another member, run there over SSH with its own key |

- `hub` is for a member join token, `member` for a worker token made on a member
  (`swamp worker token create ...` against its local serve).
- The command's standard output is the secret, byte for byte, at most 65536
  bytes: a trailing newline is delivered too. A command that prints more than
  the secret needs a wrapper that prints only it. Standard error is dropped.
- A command that exits non-zero, prints nothing or prints too much delivers
  nothing (`source-failed`).
- `argv` is an argument, so swamp records it. Never put a secret in it.
- The secret is never a workflow input or a method argument, and it is in no
  result, record, log line or error.
- `hub` runs any command the caller names, as the user swamp runs as. Give the
  right to run this method only to those who may run commands on the Hub.

### What it records

One `delivery` record per target host and path, and nothing else:

```json
{
  "path": "/var/lib/swamp-serve/join",
  "sha256": "9f2c...",
  "outcome": "delivered"
}
```

- `sha256` is the digest of the delivered bytes, which both sides computed. It
  is `null` unless the outcome is `delivered`. A digest lets anyone who can read
  the record test a guess, so do not deliver a secret that can be guessed.
- `outcome` is `delivered` or why not: `invalid`, `key`, `source-failed`,
  `host-key`, `auth`, `unreachable`, `refused-user`, `refused-directory`,
  `refused-file`, `digest-mismatch`, `timeout`, `failed`.
- The record is written first, then a failed delivery fails the method with
  `secret delivery failed: <outcome>`. No error holds the secret, the key or
  anything the machine or a command printed.

### How it delivers

- **`ssh` itself, never `@swamp/ssh`.** `-F /dev/null`, so neither the runner's
  nor the system's ssh_config applies. `StrictHostKeyChecking=yes` against a
  per-call known_hosts file that holds only the target's `hostKey`, whose
  fingerprint must be `hostKeyFingerprint`. No agent, X11 or port forwarding, no
  connection sharing, an emptied environment.
- **The private key** is read from the vault the target names, inside the
  method, and loaded over standard input into an `ssh-agent` started for the
  call. It never touches disk and is in no argument or environment. The agent
  and its directory are removed when the call ends, and the agent drops the key
  after 16 minutes in any case.
- **Checks first.** On the machine a fixed script (`remoteScript` in
  `deliver.ts`) refuses a directory that is missing, reached through a symlink,
  not `owner`'s or not 0700, and an existing file that is a symlink, not a
  regular file, not `owner`'s, not 0600 or linked twice. Only after it answers
  `ready`, on a session with the pinned host key, does a secret byte leave the
  method.
- **Atomic.** The bytes go into a temporary file in the same directory. The
  machine reports its SHA-256, the method compares it with its own, and only
  then tells the machine to rename the file into place. On a mismatch, a timeout
  or a lost connection the temporary file is removed and the old file is
  untouched.
- **As root.** When the target's user is `root` and `owner` is another account,
  the script runs itself as `owner` with `runuser`, so no file is opened with
  more rights than the service account has.
- The machine needs `sh`, `stat`, `mktemp`, `head`, `sha256sum` and `mv -T`
  (coreutils or busybox), and `runuser` for the root case. The runner needs
  `ssh`, `ssh-agent` and `ssh-add`.
- It needs `context.vaultService`, so it runs on the serve or in a local run,
  not on a remote worker. A workflow with a `vaults:` list must name the vaults
  of the key and of a `vault` source.

Not tested against a real machine: the root case and a foreign owner, which the
sandbox cannot make. `deliver_test.ts` runs the script for them with `id`,
`stat` and `runuser` replaced.

## serve-hub

`@ehazlett/swamp/serve-hub` installs one pinned swamp serve on a Linux x86-64
machine reached over SSH, and keeps it up to date. There is no member helper and
no Hub to join, because this serve is the Hub (or a plain serve, without
`federation`). Create one definition per machine. The settings are its global
arguments, so they are reviewed and versioned with the definition and never
passed as workflow inputs:

```sh
swamp behavior create @ehazlett/swamp/serve-hub aster-hub \
  --global-arg 'target:json={...an SSH target, user root...}' \
  --global-arg 'serve:json={"federation":{"role":"hub","name":"aster"},"oauth":{"clientId":"...","admins":["ehazlett"],"allowedUsers":["ehazlett"]},"trustedHosts":["hub.example.com"]}' \
  --global-arg 'secrets:json={"clubApiKey":{"vault":"aster-hub","key":"club-api-key"},"oauthClientSecret":{"vault":"aster-hub","key":"oauth-client-secret"}}' \
  --global-arg 'proxy:json={"listen":"192.0.2.17","port":9090,"allow":["192.0.2.18"]}'
swamp behavior run aster-hub inspect     # reads, changes nothing
swamp behavior run aster-hub install     # installs or updates
swamp behavior run aster-hub sources --input archive=/abs/sources.tar.gz --input sha256=...
```

| Setting   | Is                                                                                                                                                                                  |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target`  | The SSH target, with its `jump` when there is one. The user is `root` (or the service account, which can install only where it may write).                                          |
| `release` | The archive URL and the pins of archive and binary. Default: the pinned release from `artifacts.swamp-club.com`.                                                                    |
| `layout`  | `root` `/var/lib/swamp-hub`, `owner` `swamp-hub`, `binary` `/usr/local/bin/swamp`, `unit` `swamp-hub`, `unitDir` `/etc/systemd/system`, `proxyConfig` `/etc/haproxy/swamp-hub.cfg`. |
| `serve`   | The loopback `port` (9091), `federation` (`role: hub`, `name`), `oauth` (provider, client ID, admins or a first-run `claim`, allowed users and collectives) and `trustedHosts`.     |
| `secrets` | Vault keys of the Swamp Club API key and the OAuth client's secret. They are read inside the method and never echoed.                                                               |
| `proxy`   | Optional HAProxy in front: listen address and port, and the only peers it accepts.                                                                                                  |

What `install` does, in order. Each step is one fixed script operation
(`hub_script.ts`) through `@swamp/ssh` `exec`, with arguments checked against
strict patterns:

1. `probe` checks the architecture and that the login is the expected user.
2. `binary` downloads the release on the machine over HTTPS only. It checks the
   archive's size and digest, then that the archive holds only `swamp`, then the
   binary's size, digest and `--version`, and installs it atomically. With the
   right binary already there, it does nothing.
3. `account` creates the system account and its 0700 directories (`repo`,
   `home`, `config`, `secrets`, `sources`).
4. `repo` runs `swamp repo init` once, as the account.
5. `serve.yaml`, version 2, goes through `@swamp/ssh` `copy` (0600, digest
   checked). It sets `auth.mode: oauth` with the client ID, `schedule`,
   `dispatch-env-allow: []`, `trusted-hosts`, and `trust-proxy` when there is a
   proxy.
6. The two secret files go through serve's secret delivery from their vault keys
   (see [deliverSecret](#deliversecret)), into `secrets/`, owned by the account.
7. `check` runs `swamp serve check-config` with the real settings and files (it
   must pass and say `wouldStart`), and `swamp serve fingerprint`, whose
   federation role must be the configured one.
8. The systemd unit: loopback only, `User=` the account, the secret files by
   path (`SWAMP_API_KEY_FILE`, `SWAMP_OAUTH_CLIENT_SECRET_FILE`),
   `ProtectSystem=strict` and `NoNewPrivileges`. With `proxy`,
   `apt-get
   install haproxy` (its own unit left disabled) and a second unit
   with the proxy config: one bind, `tcp-request connection reject` for any
   other peer, WebSocket tunnels kept for up to an hour.
9. `activate` restarts the units only when the binary, a file or a secret
   changed (a digest of all three, kept in `<root>/.applied`). An unchanged run
   restarts nothing.
10. `ready` waits for the loopback `/ready` and records the `instanceId`.
    Anonymous `/api/v1/health` must be refused (401 or 403).

**Dashboard.** `serve.dashboard: true` serves the web dashboard, and the apps
approved on the serve, at `/dashboard`, behind the same OAuth sign-in. It is off
by default. With a `proxy`, a browser opening the address (`GET /` asking for
HTML, no WebSocket upgrade) is sent to `/dashboard/`. The CLI's WebSocket and
JSON clients at `/` are unchanged. While the dashboard is off, the proxy answers
such a browser, and any `/dashboard` request, with a 503 page saying how to turn
it on.

**Schedules.** `serve.schedule: true` lets the serve run the schedules of the
workflows in its repo and packages. It is off by default, and turning it on or
off restarts the serve at the next `install`. Look at which workflows have a
schedule first: all of them run.

**The account's own sign-in.** swamp runs no command, `serve` included, without
a Swamp Club sign-in. Give the account one before `install`: either
`secrets.clubApiKey`, or a `swamp auth login` run once as the account, with
`HOME`, `SWAMP_HOME` and `SWAMP_CONFIG_DIR` set as in its unit, under a terminal
for the device code. Without one, `install` stops at `repo` with
`not-signed-in`.

**Device sign-in.** Leave out `oauth.clientId` and `secrets.oauthClientSecret`
(they go together), and `secrets.clubApiKey` if you have none. The serve then
registers its own OAuth client at first start, through Swamp Club's device
sign-in. It logs `First-time OAuth setup — visit

<address> and verify code: <code>` and waits. An admin approves it in a
browser, and the serve keeps the client, and the sign-in it uses to look up
`admins` and `allowedUsers`, in its own vault. In this mode `check` skips
`check-config`, because nothing can look the names up before the sign-in.
`install` ends with `signIn: "pending"` while the serve waits. Read the code
from the journal on the machine (`journalctl -u <unit>`): it is never in a
record. Run `install` again once the sign-in is approved; it then finds the
serve ready.

**First-run claim.** Instead of `oauth.admins`, set `oauth.claim`
(`{"code":{"vault":"aster-hub","key":"claim-code"},"windowMinutes":60,"port":9093}`;
`windowMinutes` 5 to 1440, default 60). The Hub then belongs to whoever claims
it first at its own address. Claim mode needs `proxy`, and allows no other
`allowedUsers` or `allowedCollectives`: the claimer is the only admin and
admitted user.

- `install` on an unclaimed Hub skips `repo` and `check`, which need the
  account's own sign-in (the claim provides it). It writes the serve's config as
  a template (`<root>/claim/serve.yaml.in`), the claim page (`claim_service.ts`:
  stdlib Python 3.11+, run as the account on loopback with `script` from
  util-linux), its config, and three units. The serve unit has
  `ConditionPathExists=<root>/claim/claimed.json`, so it cannot start before the
  claim. `<unit>.path` starts it once the claim is done. `<unit>-claim` runs the
  page. HAProxy sends everything to the page until the serve answers `/ready`.
- The claim code: the vault key's value, or a new code (`XXXX-XXXX-XXXX-XXXX`)
  that `install` puts there when the key is empty (`codeMade: true`). Read it
  with `swamp vault read-secret <vault> <key>`. Only its SHA-256 goes to the
  Hub, and no record holds it. Empty the key to get a new code.
- Each `install` before the claim reopens the window for `windowMinutes` and
  restarts the page. The record says `claim: {state: open, windowEnds}`.
- At the address: enter the code and press **Claim this Hub with Swamp Club**.
  The page runs the account's `swamp auth login` for that attempt and shows the
  Swamp Club code and link. The first attempt to be approved takes the claim
  lock (an exclusive create of `<root>/claim/lock`). Its sign-in becomes the
  account's, its user goes into `serve.yaml`, and `claimed.json` (0600: user,
  time, address, window) starts the serve. The page then shows the serve's own
  device sign-in (read from the journal) to the claimer only. Once the serve is
  ready, it sends them to the dashboard and stops for good
  (`<root>/claim/done`).
- Refusals: a claim after the window; any claim once the lock exists; a wrong
  code (5 per address in 15 minutes, 100 in all, then locked); more than 4
  sign-ins at once or two from one address. `install` refuses claim mode on a
  Hub whose `serve.yaml` names admins without a claim (`admin-exists`), and
  never reopens a claim. While the page holds the lock but is still finishing,
  `install` ends with `claim: {state: claiming}` and changes nothing. After the
  claim, it records `claim: {state: claimed, by, at}` and restarts nothing.
  `inspect` reports the same.

`sources` copies a tar.gz of extension sources (digest checked, at most 50 MiB)
to `<root>/sources/<sha256>.tar.gz` and extracts it beside the archive. It makes
that tree the repo's one entry in `.swamp-sources.yaml` and restarts the serve
when that changed. `aster/stage_source.ts` builds such a tree for
`@ehazlett/aster` from a checkout, with no registry involved.

The record (`hub`, named `inspect`, `installed` or `sources`) holds each step's
reply, the files' paths and digests, and the secret files' paths, digests and
outcomes. It never holds a secret.

Tests (`hub_test.ts`, part of `deno task test:swamp:full`; `HUB_SERVE=0` skips
them) put a jump sshd in front of the machine's sshd in the sandbox and run the
real behavior through the swamp CLI: inspect, install, a repeat that restarts
nothing, a changed setting that restarts the serve, sources, a target whose jump
is not the fleet's, a jump host with another key, a wrong login user, claim mode
(the window opened with the code only in the vault, a repeat that keeps the
code, the record after a claim, the refusal over an owned Hub), and the secret
scan. `claim_service_test.ts` runs the claim page itself with python3 against a
fake Swamp Club, signing in with the real pinned `swamp auth login`: one claim
through to the serve's sign-in, two attempts racing, a closed window, an owned
Hub, wrong codes, and a step that fails after the lock and is finished after a
restart. The machine's systemctl, curl, useradd, apt-get and haproxy are fakes
that log, and the release is a synthetic archive. Everything else is real:
files, modes, digests, routes and host keys.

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
name. `sudo: true` is the fourth setting (see **Login user**); it is left out
otherwise. The layout is part of the settings, so it is bound into the journal's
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
  sshKey, // () => Promise<string>: the target's private key, read at use
  sources,
  // No Hub callback: serve makes every Hub request itself, to config.hub.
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
- Use `Settings` from `state.ts`. Set `simulated`, the expected binding, the SSH
  `target`, the `layout`, member, hubName and the Hub's origin (see
  [Simulated and live](#simulated-and-live)). Pin the trusted workflow and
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
- `lookAtMember(request, runtime)` reads a member that was confirmed once and
  says everything that is wrong with it: files gone or changed, state lost, not
  running, not answering. `mendMember(request, runtime, { reinstall })` stops
  its serve and, with `reinstall`, puts its files back. It never makes a repo or
  joins the Hub. Run `bootstrap` after it: that starts and verifies the serve.

## Simulated and live

`simulated` in the settings chooses one of two modes. The scope digest covers
it, so a journal is one or the other.

|               | `simulated: true`                                                                 | `simulated: false` (the live setting)                               |
| ------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Hub origin    | Loopback only: `http://127.0.0.1:<port>`                                          | `https://<host>[:<port>]`, no path                                  |
| Release       | The pinned release, or synthetic pins for small test payloads                     | The pinned release only: synthetic pins are refused                 |
| Member helper | Whatever the test put at `layout.helper` (`member_fixture.ts`, the cluster's one) | The package's own (`member_helper.ts`), installed by bootstrap      |
| Hub requests  | Serve's loopback transport (`hubTransport`)                                       | The Hub's federation behavior (`federation`, `hubAccess`)           |
| Join token    | The simulated Hub returns it; serve hands it to the member                        | Minted into a Hub vault key, delivered from there (`sources.join`)  |
| Waiting       | None: the simulation answers at once                                              | The first check-in, every 5 s, at most 8 times, within the deadline |
| Outcome       | `simulated: true`                                                                 | `simulated: false`                                                  |

Under the live setting the member joins the Hub at `hub` with
`swamp serve hub join`, and its serve reaches it over HTTPS: the system's CA
store, plus the member's `ca` file (the serve's `--ca-cert`).

The live setting needs `federation` in the settings: `{ behavior, vault, key }`,
the Hub's `@ehazlett/swamp/federation` behavior and the vault key it mints the
member's join token into. The runtime then needs `hubAccess`
(`federationHub(context, config.federation)`) and `sources.join` (for example
`vaultSecrets(context, files).join(ref)`). The simulation has neither.

## Workers and remote-only

Three settings change how a member's serve runs. They are not part of the
journal's scope (`reconfigurable` in `state.ts`), so a member keeps its identity
when they are added, changed or taken away, and a member set up without them has
the scope it always had:

| Setting      | Does                                                                                                                                                                                                                                                                                                        |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `listen`     | The member's IPv4 address on the provider network, where workers reach its serve. The unit binds every address (`--host 0.0.0.0`) and trusts this one as a Host (`--trusted-hosts <listen>`). Loopback works as before                                                                                      |
| `remoteOnly` | `true`: the unit adds `--remote-only`. Every step needs a placement and runs on a worker; swamp refuses an unplaced step. Needs `listen` and `smoke.pool`                                                                                                                                                   |
| `smoke`      | The placed smoke: `workflowHash`, serve-smoke-placed.yaml's digest; `pool`, the worker label `pool` its step goes to. With `pool` it is installed in place of the local smoke (`workflowHash` at the top, part of the identity); without, the local one goes back. `pool` needs `listen` and `workflowHash` |
| `schedules`  | `true`: the unit leaves out `--no-schedule`, and `serve.yaml` says `schedule: true`: the serve runs its workflows' schedules                                                                                                                                                                                |
| `activity`   | `true`: `serve.yaml` gets an audit log of 30 days in the serve's repo (`audit.stores`), which the dashboard shows as Activity. One that the serve's users set up there themselves stays as it is, also when this is left out                                                                                |

swamp's `--host` takes one address, so a serve that has to answer both
`https://localhost:9443` (the Hub-side commands over SSH) and the network
address binds `0.0.0.0`, as swamp's own help shows for workers. Every port is
TLS with token auth; the anonymous API is refused on either address. The
member's certificate has to name the address (`IP:<listen>`, see the cluster
README's openssl recipe), since workers connect to `wss://<listen>:9443`.

With `listen`, the member also gets the serve's admin token: `serve-admin`, for
`user:serve-admin`, minted with a local command while the serve is stopped and
revealed into the 0600 `admin` file on the member, never over SSH. Worker
enrollment tokens are made through the serve by an admin only
(`swamp worker token create … --server https://localhost:9443 --token-file
<root>/admin`);
`@ehazlett/swamp/worker`'s `deliverToken` uses it.

**In place.** Bootstrap compares what the member has with the settings after the
install step: the smoke workflow (same workflow ID, new bytes), the unit (by
digest, among the loopback, configured and installed listener variants, local or
remote-only) and the admin file. When something differs it puts the new smoke
and unit in place (`reconfigure`); with a new unit it also delivers `key`,
`cert` and `ca` again from their sources (a certificate that names the new
address goes with it). A running serve restarts with them; when the admin token
is missing it stops the serve for the mint first, and `start` brings it up.
`serve.yaml`, with the Hub link in it, is left alone. The Hub then sees a new
instance of the same member: `confirm` waits for its check-in with the new
fingerprint (`remoteOnly` as set) and ignores an instance the Hub last saw
before this one started. Run again, nothing differs and nothing is touched. A
member whose installed listener names another address than `listen` is not
recognized and ends `blocked`.

Two smoke workflows ship, with the same ID and name: `serve-smoke.yaml`, whose
step has no placement (the member runs it; under remote-only swamp refuses it),
unchanged since 2026.12.19.1; and `serve-smoke-placed.yaml`, whose step is
placed by `labels: { pool: <input pool> }`. The pinned swamp takes a literal
record for `labels` (an expression for the whole record fails its schema), so
the label key is fixed: a pool's workers carry `pool=<name>`. A remote-only
member has the placed one installed (`smoke.workflowHash` with `smoke.pool`);
dropping `pool` (keeping `workflowHash`, so the installed placed smoke is
recognized) puts the local one back. Any other installed smoke is not ours:
`blocked`. `boundMember(...).submit` passes `--input pool=<smoke.pool>`, and
`placement()` returns `{ pool }`, so the verifier knows the step ran on a worker
of that pool. `boundMember(request, runtime, pool)` runs the same placed smoke
for another pool of the member's (a name like `smoke.pool`, on a member with a
placed smoke): `@ehazlett/swamp/cluster` runs it once per worker pool, and holds
the digest each step measured to its own SSH measurement of that pool's workers.

## A public member

`public` in the settings puts a member behind an address on the internet, where
people sign in with Swamp Club (`publish.ts`). It is `reconfigurable` like the
three above: left out, the unit is the one it always was.

| Field         | Is                                                                    |
| ------------- | --------------------------------------------------------------------- |
| `hostname`    | The address's name, the only Host the member answers to there         |
| `source`      | The IPv4 address the load balancer connects from, the only one let in |
| `admins`      | 1 to 16 Swamp Club usernames with every right on this serve           |
| `collectives` | Up to 16 collectives whose people may sign in and read                |

`publicBefore` lists every `public` a member may still run with after a change:
without it a unit with other people in it is not recognized.

- `publishMember` stops the serve, grants what is missing (`user:serve-admin`
  keeps `admin`, since `--admins` takes only usernames in OAuth mode; a
  collective gets `read` on workflows, behaviors and data), installs HAProxy
  from the distribution when there is none, puts its settings and both units in
  place, and starts the serve with
  `--auth-mode oauth --trust-proxy
  --dashboard`. Tokens made before go on
  working.
- `publishMember` also puts the Hub's key and sign-in token of now (`club`,
  `signin`) on the member. The key has to have the scopes `serve:*` and
  `oauth:manage`: at its first start the serve registers its sign-in client with
  it, and asks nobody. It is then kept in the member's state, and a restart
  needs nothing more.
- `publishMember` and `awaitSignIn`, which waits up to 45 seconds a call, say
  `ready`, `waiting`, `starting` or `stopped`. `waiting` has an address and a
  code for a person to open: swamp asks that of a serve that registers without a
  key's help.
- 2026.12.30.1 gave a public member its key as a login (`config/auth.json`), and
  its serve refused to start with a collective's key. Such a member gets the
  right unit the next time it is published or taken back.
- With `say` in the runtime, `bootstrap` and `publishMember` tell it what they
  are doing, a line for a person before each part that takes a while.
- A serve that `stopped` says why in a word: `key-scope`, `people` (Swamp Club
  could not look them up), `not-signed-in` or `unknown`. Its log stays on the
  member.
- `unpublishMember`, with `public` left out, takes the proxy away first, then
  puts the old unit back.

HAProxy listens on port 9080 with plain HTTP: the load balancer ends TLS. It
drops connections from any other machine, refuses any other Host, sends a
browser from `/` to `/dashboard/`, and checks the serve's certificate against
the member's own CA. `swamp-serve-proxy.service` stops and starts with the
serve. While a member is public its serve logs to the journal.

`publish_test.ts` runs this against the real helper with stand-ins for swamp,
systemd and HAProxy. No test signs in at Swamp Club.

## Hub boundary

Serve makes every Hub request itself, through its own transport (`hubTransport`
in `federation.ts`), to the origin and Hub name in `config`. The application
passes no Hub callback, so the join token that token creation returns reaches no
caller's code: serve hands it straight to the member over SSH standard input.
The transport posts a typed `HubRequest` (the pinned federation member get,
token list and token create operations) to `<origin>/federation` and expects
`{ hub, data }` with the expected Hub name: authoritative null for an absent
member, Hub now and per-instance live detail for a member, and unused token
metadata for the target. A 503 or a broken connection is `Unavailable`. Reads
retry within the deadline. Issuance never retries automatically. This phase's
transport (`hubTransport`) is the loopback simulation's: it refuses any origin
but `http://127.0.0.1:<port>`.

Under the live setting serve asks the Hub through `hubAccess`, the Hub's own
`@ehazlett/swamp/federation` behavior run through `context.runModel` where the
bootstrap runs, on the Hub (`federationHub`, federation.ts). It reads with
`listMembers` (the Hub's name, once), `getMember` (the member, at the Hub's
time) and `listTokens` (the member's unused tokens). It never asks for a token:

1. `mintToken` puts a single-use, 10-minute token into the vault key of
   `federation`. Its record holds the vault reference and the SHA-256.
2. `sources.join` reads that key at delivery, and the token goes over SSH
   standard input into the member's 0600 `join` file, as every secret file does.
3. A delivery that certainly left nothing on the member (`DeliveryError` with
   nothing sent, or any outcome but `timeout` and `failed`) revokes the token
   (`revokeToken`, which deletes its key). A delivery whose end is unknown
   revokes nothing.
4. In `issuing` with no join file on the member, bootstrap delivers again: the
   Hub's one unused token, still in the vault, or a new mint when there is none
   (and no member).
5. A token that expired before the member joined (the Hub out of the member's
   reach for longer than the token's 10 minutes) is replaced, never once the Hub
   knows the member: bootstrap stops the member's serve (`stop`), mints again (a
   mint replaces the member's token at the Hub, expired or not, and rewrites the
   vault key), delivers the new token over the join file, and keeps the
   journal's phase with the new expiry. `configure` then starts the serve, which
   reads the token at start.
6. After the Hub confirms the member, `forgetToken` deletes the key of the used
   token, before the journal says `confirmed`.

A federation command that cannot reach the Hub serve (`unavailable`, `timeout`)
is `Unavailable`, as a 503 is in the simulation.

An application that needs to look at the Hub itself calls
`readHub(origin, hubName, op, name, signal)`, which allows only the member get
and token list reads and returns the reply's `data`.

A cluster's destroy calls `writeHub(origin, hubName, op, name, signal, live?)`,
which allows only two writes: `federation.token.revoke` (the member's unused
join token) and `federation.member.remove`. In the simulation it posts them
through serve's transport and checks the Hub's name; live it runs the Hub's
federation behavior's `revokeToken` and `removeMember` through `hubAccess`. It
returns nothing, so no Hub reply reaches the caller. It never creates a token.

`Runtime.hubTransport` replaces serve's transport for simulation tests that
inject faults (`lab.ts`). An application leaves it out.

## Member helper

Every command is the helper at `layout.helper`, called as
`<helper> <scope digest> <operation> [fixed arguments]`. It prints one JSON
value on standard output, nothing on standard error, and exits 0. A refusal
prints `{"error": "<word>"}` and exits 1. Anything else blocks the run.

`member_helper.ts` is the helper: one POSIX sh script, made for the layout
(`memberHelper(layout)`), with the private directory, the service account and
the unit directory written into it. Under the live setting bootstrap puts it in
place before its first command: a small probe through `@swamp/ssh` reads the
SHA-256 of whatever is at `layout.helper` (and makes its directory, 0755, when
there is none). A missing helper is copied there, 0700, owned by the login user
(with `sudo`, root's, through a root shell that checks its SHA-256 before the
rename), and read again. A helper with any other content is someone else's: the
run ends `foreign-installation` and nothing is written over it, with one
exception: the helpers earlier releases shipped for this layout (2026.12.19.1,
2026.12.20.1 to 2026.12.21.2, 2026.12.22.1 and .2, and 2026.12.23.2 to .7;
`member_helper_previous.ts`, frozen byte for byte) are ours and are replaced
(with `sudo`, only after the root shell has checked the old file's SHA-256). A
change to `member_helper.ts` adds the helper it replaces there.

### Your own workflows on a member

The member's repo is yours to add to: workflows, definitions and extensions of
your own stay as they are through every bootstrap, repair and restore, and a
backup has them. Three files in it are the serve's own, and only those are
verified:

| File in the repo                                               | Held to                                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `workflows/workflow-a8268400-ba69-4cb8-9b6f-985f8a536561.yaml` | The digest of the smoke the settings pin (`workflowHash`, `smoke.workflowHash`) |
| `extensions/models/serve/measure.ts`                           | The digest `behaviorHash`                                                       |
| `models/@ehazlett/swamp/measure/serve-measure.yaml`            | What swamp writes for it; its ID and `typeVersion` may be any                   |

One that is missing or changed blocks the bootstrap (`unverified`), and
`mendMember` puts it back. So does a file of yours that takes the place of one
of them, since swamp may then run yours: a workflow with the name
`@ehazlett/swamp/serve-smoke` or that ID, a definition named `serve-measure`, or
an extension of the type `@ehazlett/swamp/measure`. `lookAtMember` names that
file (`shadow`), and nothing removes it for you. When you copy the smoke as a
start for your own workflow, give the copy a name and an ID of its own.

`userContent` in the outcome and in `lookAtMember` counts your workflows and
definitions. It is never a reason to stop.

`member_fixture.ts` is a test double of the same contract. The simulation
scenarios use it for faults a real member cannot make on demand (lost replies,
patched probes, foreign owners).

| Operation                                              | Does                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inspect`                                              | The installation, without a secret and without writing: scope, binary and version, repo, smoke payloads, unit, client, join file, configured Hub, running, link state, the unit's listener address, the admin file, how many workflows and definitions are the users' own, a user's file in the place of one of the serve's |
| `prepare <owner> 0700`                                 | Only where nothing is: the account (as root, `useradd --system`), the private directory, `home`, `config`, `tmp`, the scope                                                                                                                                                                                                 |
| `stat <file>`                                          | Owner, mode, links of one file directly in the private directory, and of the directory                                                                                                                                                                                                                                      |
| `assemble`, `extract`, `version`, `activate`           | The archive from its pieces in order; only `swamp` out of it (the archive must hold nothing else); its version; the checked binary into place                                                                                                                                                                               |
| `repo`                                                 | `swamp repo init` as the account. Without a Swamp Club sign-in: `not-signed-in`                                                                                                                                                                                                                                             |
| `install workflow\|behavior <sha>`                     | The smoke workflow as `workflows/workflow-<id>.yaml`, `measure.ts` as a local extension and the `serve-measure` definition                                                                                                                                                                                                  |
| `configure "version: 2" swamp-serve.service <sha>`     | `serve.yaml` version 2 (`schedule: false`, `dispatch-env-allow: []`), then the unit: read as the account, checked against the digest, put into the unit directory, `daemon-reload`. With `schedules` or `activity`, which the unit names, `serve.yaml` gets `schedule: true` or an audit log of 30 days in the repo         |
| `access serve-probe`                                   | swamp's grant and token listings (no token is in either) and whether the client file is there                                                                                                                                                                                                                               |
| `grant`, `mint`                                        | The four grants of `user:serve-probe`, then its server token, with local commands before the serve starts                                                                                                                                                                                                                   |
| `deliver`                                              | `swamp access token reveal` on the member: the token goes from its output into the 0600 `access` file. It is never printed                                                                                                                                                                                                  |
| `join`                                                 | `swamp serve hub join <hub> --token-file <root>/join`: the federation block in `serve.yaml`. swamp reads the token only when the serve starts                                                                                                                                                                               |
| `start`                                                | `systemctl enable --now`, then waits up to 90 s for `/ready` over TLS with the member's CA                                                                                                                                                                                                                                  |
| `stop`                                                 | `systemctl stop`: before a replacement join token, which swamp reads only at start, and before the admin token's local mint                                                                                                                                                                                                 |
| `admin swamp access token mint serve-admin …`          | With the serve stopped: the admin token of `user:serve-admin` (minted unless it exists), revealed into the 0600 `admin` file on the member. It is never printed                                                                                                                                                             |
| `reconfigure swamp-serve.service <sha>`                | An installed unit replaced (checked against the digest), `daemon-reload`, and a running serve restarted and waited for (`/ready`, 90 s). `serve.yaml` is left as it is                                                                                                                                                      |
| `probe <flags> serve hub`                              | TLS (`/ready` with the member's CA), anonymous `/api/v1/health` refused, `swamp serve hub` with the access token through `https://localhost:9443`: the instance, its start, the link                                                                                                                                        |
| `remove-join`                                          | The join file, once both sides confirmed the join                                                                                                                                                                                                                                                                           |
| `member <flags> workflow validate\|run\|history get …` | The smoke workflow through the member's own serve, with the access token. Only these words, the smoke workflow, a URL-safe challenge (and for the placed smoke `--input pool=<pool>`), or a run UUID                                                                                                                        |
| `measure`                                              | SHA-256 of `<machine-id>\n<boot_id>`, measured by the helper, as the smoke behavior does                                                                                                                                                                                                                                    |

Backup and restore (see [Backup and restore](#backup-and-restore)) add
operations of their own. They answer a refusal with exit 0, so that the word
that says why gets back, and take a lock on the private directory:

| Operation                        | Does                                                                                                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot`                       | Room checked first, then the serve stopped, the state in one archive in `.backup`, the serve started again and `/ready` waited for. Replies with sizes and a digest |
| `resume`                         | Starts a serve that one of these operations stopped and did not get to start again                                                                                  |
| `send`                           | The archive on standard output. Only `ssh` itself runs it, never `@swamp/ssh`                                                                                       |
| `clear`                          | Deletes what a backup or a settled restore left                                                                                                                     |
| `receive <size> <size> <sha256>` | An archive from standard input into `.incoming`: room and digest checked, only the state's own names in it, unpacked. Only `ssh` itself runs it                     |
| `swap <run>`                     | The serve stopped, its state and unit moved to `.replaced` under the run's ID, the received state in its place                                                      |
| `revert <run>`                   | The state in `.replaced` back in place, and started. Repeatable, also after a swap that stopped half way                                                            |
| `accept <run>`                   | `.replaced` deleted                                                                                                                                                 |

How it runs:

- **As root** it does what needs root itself (the account, the unit,
  `systemctl`) and everything in the private directory as the service account
  (`runuser`): every file there is opened with the account's rights, digests
  included. Logged in as the account (the sandbox), it can do only what the
  account may, so the unit directory must be writable for it. With the layout's
  `sudo` it is started by `sudo -n` and runs as root.
- **swamp runs as the account with the daemon's settings only**: `env -i`,
  `HOME`, `SWAMP_HOME`, `SWAMP_CONFIG_DIR` and `TMPDIR` under the private
  directory, `SWAMP_API_KEY_FILE` (`club`) and `SWAMP_SIGNIN_TOKEN` read from
  `signin` by the account's own shell. The unit sets the same.
- **The member serve**: loopback `127.0.0.1:9443`, `--auth-mode token`,
  `--admins user:serve-admin`, TLS with the delivered `cert` and `key`,
  `--ca-cert ca`, `--no-schedule` unless `schedules`, local execution. With
  `listen`, every address with `--trusted-hosts <listen>`, and a member-local
  admin token in `admin`; with `remoteOnly`, `--remote-only` (see
  [Workers and remote-only](#workers-and-remote-only)).
- **The probe principal** `user:serve-probe` gets
  `read access:swamp/federation`,
  `run,read workflow:@ehazlett/swamp/serve-smoke`, `run behavior:serve-measure`
  and `read data:serve-measure`. The last one makes the run's history carry the
  proof's attributes: through a serve, `workflow history get` has no step
  outputs.
- **Needs on the member**: sh, coreutils, findutils, diffutils, grep, tar, gzip,
  flock, awk, sed, curl, systemd; as root `runuser` and `useradd`. swamp bundles
  the smoke behavior the first time it loads it, and `deno bundle` downloads
  esbuild from npm once for that: the member needs outbound HTTPS to
  `registry.npmjs.org` at install.
- Replies never hold a secret: `@swamp/ssh` records every argument and every
  reply.

A machine whose helper reports an installation of another scope is someone
else's member. `bootstrap` reads that with its first command (`inspect`) and
ends `blocked` at phase `guest` with reason `foreign-installation`, before it
writes anything there or asks the Hub for a token.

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

## Backup and restore

`backup.ts` copies a member's state to the Hub and back over SSH, whatever the
provider. The cluster package wraps it in `cluster-backup` and
`cluster-restore`; its README says what a restore does to the member's
federation membership and its workers.

```ts
takeBackup(input, runtime, { id, path, secret, about }); // -> manifest, running, down
restoreMember(input, runtime, { path, secret, run, unfinished, replacing });
acceptRestore(input, runtime, run); // the replaced state is deleted
revertRestore(input, runtime, run); // or put back, and started
```

`input` and `runtime` are what `bootstrap` takes, under the caller's claim. Only
a confirmed member can be backed up.

- **What is in it**: the repo with its datastore and vaults, the configuration
  (`serve.yaml` with the Hub link), `home`, the secret files and the access and
  admin tokens. Not the swamp binary (its version and digest are recorded) nor
  what swamp downloads again (`deno`, `deno-cache`, `cache` and `source` under
  `home`).
- **One consistent copy**: the serve is stopped while the archive is written on
  its own disk, and only then. The helper starts it again by itself, after a
  failed copy, a full disk or a lost connection too, before a byte goes to the
  Hub. A helper killed outright leaves a mark, and the next backup, `resume` or
  revert starts the serve. The member's disk needs room for the state twice.
- **The bytes** hold every secret of the member. They go through `ssh` itself,
  with the pinned host key and a private agent, as secret files do. `@swamp/ssh`
  sees fixed arguments, sizes, digests and one-word refusals.
- **The file** (`seal.ts`) is one line of manifest in the clear, with no secret
  in it, then the archive in 1 MiB frames under AES-256-GCM. Each file has a key
  of its own, derived from the caller's key, a salt and the manifest, so a
  changed manifest, a changed, moved or missing frame, or another key opens
  nothing. A file counts once it was synced, read back and proved.
- **A restore** proves the whole file and that it is this member's, of this
  swamp build, before it touches the member. The archive is received and
  unpacked beside the running serve; then it takes the state's place and the
  serve is left stopped. `club`, `signin`, `key`, `cert` and `ca` are delivered
  from the Hub's vaults as they are now, not as they were. `bootstrap` then
  starts and verifies the member. What was replaced stays in `.replaced` until
  `acceptRestore` or `revertRestore`.
- **On a new machine** the same call prepares the directory and installs the
  pinned release and the unit first, and binds the journal to the machine.

### Another swamp build

`state.ts` lists the builds a member can run (`builds`), each with its sizes and
digests. The setting `build` says which one this member has; without it, the
first. It is no part of the journal's scope, so it can change.

```ts
switchBuild(input, runtime, from, switching); // runtime.config.build is the new one
switchBack(input, runtime); // the old one again; false when none was kept
discardBuild(input, runtime); // the kept binary is deleted
```

`switchBuild` puts the new binary beside the running one and checks it, calls
`switching` (the caller's backup and record), stops the serve and exchanges the
two. The old one stays as `swamp.old`. Both calls leave the serve stopped, can
be repeated, and `bootstrap` then starts and verifies the member. A new build
changes swamp's databases at its first start, so going back after one also needs
the backup from before it. The cluster's `cluster-upgrade` does all of this.

`backup_test.ts` runs all of it against the real helper with shims for `ssh`,
`systemctl`, `df` and `tar`; the cluster's live rows run it with a real member.

### New credentials

`exchange.ts` replaces a member's credentials with the ones the Hub's vault has
now, and its probe and admin tokens with new ones:

```ts
compareMember(input, runtime); // which files differ, when the certificate ends
checkCertificate(secret, listen); // the vault's: key, CA, names, clock
exchangeFiles(input, runtime, { run, files, tokens }); // one restart
exchangeBack(input, runtime, run); // the old files again
exchangeDone(input, runtime, run); // "refused": the old tokens are
```

The new files are delivered beside the old ones with the serve running. The
helper then stops the serve, exchanges them, makes the new tokens, revokes the
old ones and starts it. A serve that does not come up gets its old files back in
the same call; the new tokens stay. What was replaced waits in `.previous`,
under the rotation's `run`, until `exchangeDone`; a backup is refused until then
(`unfinished`). Every call can be repeated. The comparison's digests and the
tokens' check go over `ssh` itself, in no record. The cluster's `cluster-rotate`
does all of this, and `check_member.ts` runs it with a real member.

## Checks

From the checkout, with `deno` and `swamp` on PATH:

```sh
pkg=extensions/models/swamp/serve
deno fmt --check "$pkg"
deno lint "$pkg"
deno check "$pkg"
deno task test:swamp:full
swamp extension push "$pkg/manifest.yaml" --dry-run
```

The tests need what the SSH harness needs (`bwrap`, `sshd`, `ssh`, `ssh-agent`,
`ssh-add`) and the pinned `@swamp/ssh` pulled once: see
`../../provider/contract/README.md`. They take about five minutes.

| File                          | Holds                                                                               |
| ----------------------------- | ----------------------------------------------------------------------------------- |
| `simulation_test.ts`          | One test per scenario, one for the secret scan. It runs `check_serve.ts` once       |
| `check_serve.ts`              | Inside the sandbox: sshd, scratch swamp repo, three fleets, the scenarios, the scan |
| `scenarios.ts`                | The bootstrap scenarios                                                             |
| `deliver_scenarios.ts`        | The `deliverSecret` scenarios, against the same sshd                                |
| `backup_test.ts`              | Backup and restore: the file, and the real helper with shims, run locally           |
| `exchange_test.ts`            | New credentials: what a certificate is held to                                      |
| `deliver_test.ts`             | The script a delivery runs on the machine, run locally with no SSH                  |
| `lab.ts`                      | One member, its Hub and the runtime, with the real delivery                         |
| `relay.ts`, `lab_behavior.ts` | Make each SSH call inside swamp with `sshRemote(context)`                           |
| `member_fixture.ts`           | The member helper's test double                                                     |
| `member_test.ts`              | Runs `check_member.ts`: the real helper against a real swamp                        |
| `check_member.ts`             | Inside the sandbox: a real member, a real Hub over HTTPS, the smoke readback, audit |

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
- The bootstrap scenarios deliver their secret files with the real delivery and
  the harness key. The composed one reads the key from the vault, as a real run
  does.
- The delivery scenarios run the `deliverSecret` method of the registered
  behavior inside swamp for each of the three sources, and check the file's and
  the directory's mode and owner and the record. They call the function under it
  where `ssh` has to be replaced to inject a fault: an atomic replace, a
  symlink, a wide mode, a second link, a wrong host key with nothing sent, a key
  the machine refuses, a digest mismatch, a stalled source and a stalled
  machine, a failing source command, and what `ssh`, `ssh-agent` and `ssh-add`
  get as arguments and environment.
- The secrets are sentinels made at run time. After each delivery scenario and
  after the last scenario, the check reads every file the run left (swamp's data
  with every command `@swamp/ssh` recorded, logs, reports, journals) and
  everything swamp printed, and fails if a sentinel or a private key is in any
  of it. The members' private directories and the sshd's key files are the only
  exceptions.
- `SERVE_SCENARIOS='<name>,<name>' deno task test:swamp` runs only those
  scenarios. The full run spreads them over `SWAMP_TEST_SHARDS` sandboxes; the
  fast one (`deno task test:swamp`) runs two cheap ones.

The acceptance suite of `@ehazlett/swamp/cluster` (`deno task acceptance`, see
its README) runs this package through the real `cluster-apply` workflow against
two providers, with a secret audit of everything the runs leave.

### The real member check

`member_test.ts` runs `check_member.ts` in the same sandbox, under the live
setting, with nothing simulated on the member but systemd and root:

- The release is the real pinned archive. The test downloads it once from
  swamp's artifact store into `~/.cache/swamp-serve/` and checks its size and
  digest; everything after that runs with no network. `SERVE_MEMBER=0` skips the
  tests and `SERVE_MEMBER=1` runs them in the fast `deno task test:swamp`, which
  otherwise leaves them out. The three members run side by side.
- A real Hub serve (`federation.role: hub`, token auth) listens on
  `https://localhost:18471` with a CA of the test's own. The Hub side of the
  bootstrap is the live route: the federation package's own methods
  (`mintToken`, `getMember`, `listTokens`, `forgetToken`, …) run against that
  serve with its admin token, a vault of the test's holds the token between the
  mint and the delivery, and the check asks that one token was minted and its
  key was deleted after the join. The sudo run also stops the Hub right after
  the first mint (a 1-minute token), waits until it has expired, starts the Hub
  again, and asks that bootstrap replaced the token (two mints) and joined.
- The member is the sshd's login user. Bootstrap installs the helper, copies the
  release in two pieces, and the member runs the real swamp from it: repo, smoke
  payloads (the behavior bundled by swamp), grants, the access token, the join,
  its serve with TLS and token auth, and the probe.
- `systemctl` is a fake on the login user's `PATH`: it starts the unit's
  `ExecStart` with only the unit's `Environment=` and `EnvironmentFile=`. The
  member's one esbuild download is copied from the local deno cache into its
  `SWAMP_HOME` before the behavior is installed.
- The Hub then shows the member online with `tls: true`, `authMode: token`,
  `remoteOnly: false` and no workers. The cluster's own smoke verifier
  (`cluster/smoke.ts`) runs the smoke workflow on the member, reads it back by
  run ID through `swamp … --server https://localhost:9443`, and compares an
  independent measurement. A second bootstrap copies nothing and asks systemd
  for nothing. A helper that is not this package's is refused before anything is
  written.
- The secret audit looks for the join token, the access token, the Swamp Club
  key, the sign-in token, the member's TLS key and the Hub's admin token, in
  every form `../cluster/audit.ts` knows. It reads every file the run left (both
  repos, the member's repo and config, the journal, logs) but the secret files
  themselves, and every line printed. It must find nothing, and it must find a
  copy planted on purpose.
- The remote run (`{ remote: true }`) sets the member up as 2026.12.19.1 did
  (its smoke, then its frozen helper put back), then switches it in place to
  `remoteOnly` with `listen: 127.0.0.2` (the sandbox has only loopback; the
  certificate names it) and the placed smoke (`pool: smoke`): the helper is
  replaced, the admin token minted with one stop and start, the unit and smoke
  switched, `serve.yaml`'s Hub link kept. It checks TLS on both addresses, then
  a real `swamp worker connect` over `wss://127.0.0.2:9443` with an enrollment
  token made through the serve with the admin token (label `pool=smoke`) and a
  worker access token; the Hub's fingerprint says `remoteOnly: true` with one
  worker; the cluster's verifier runs the placed smoke and reads it back by run
  ID; an unplaced step (the measure method run through the serve with no
  placement) is refused with swamp's remote-only error; a repeat bootstrap
  changes nothing. The audit adds the admin token and both worker tokens.
- The last line is the evidence: the resolved version, member and instance IDs,
  the smoke run ID, the Hub's view of TLS and auth, the number of SSH calls (58
  for a first bootstrap, 16 for a repeat) and what the audit looked for.

It needs the harness's tools, `openssl`, `curl`, `setsid`, the pinned swamp
build and a cached swamp sign-in, whose key and sign-in token become the
member's `club` and `signin` files.

`@ehazlett/swamp/cluster`'s live mode runs the same route with the federation
behavior through `runModel`, from a real Hub serve (its acceptance suite's live
rows). A live member still needs an approved Hub and disposable target, and
authorized cleanup: the live run is the next step.

## Smoke payload

Install only the reviewed bytes of measure.ts and workflows/serve-smoke.yaml in
the member repo. Create the definition with
`swamp behavior create @ehazlett/swamp/measure serve-measure --json`. The
main/measure step (placed by `pool` in serve-smoke-placed.yaml) takes a fresh
URL-safe challenge, reads the machine ID and invokes /usr/bin/cat with fixed
arguments and an empty environment to read the Linux boot ID. Direct procfs
access is restricted in the Swamp Deno runtime. The measurement resource
contains only the marker and SHA-256 digest of the trimmed machine ID, newline
and trimmed boot ID. The controller validates `@ehazlett/swamp/serve-smoke` in
the member repo before submitting it and checks the exact run against an
independent measurement on the machine. A placed run measures a worker, and the
pinned swamp's history names no worker: the verifier holds the run's `pool`
input to the placement instead, on a serve whose remote-only setting `confirm`
has checked at the Hub, where swamp refuses a step no worker with that label
takes. See the cluster README for the isolated CLI check.
