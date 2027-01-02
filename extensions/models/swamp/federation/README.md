# @ehazlett/swamp/federation

The Hub side of swamp serve federation. One behavior runs swamp's own
`swamp serve member …` commands on the Hub to:

- mint, list and revoke member join tokens
  (`swamp serve member token create|list|revoke`)
- remove members (`swamp serve member remove`)
- read member status (`swamp serve member list|get`)

Everything runs on the Hub, locally or through the Hub's own serve. Nothing
reaches a member. Putting a token on a member is a separate step, such as
`@ehazlett/swamp/serve`'s `deliverSecret` (see
[With @ehazlett/swamp/serve](#with-ehazlettswampserve)).

The package is generic: any swamp whose `serve.yaml` makes it a Hub can use it.
Serve federation is a preview feature of swamp. This package is tested against
swamp `20261213.225510.0-sha.9320de7f`.

**Offline tested only.** The tests run a real Hub serve and a real member serve
on the loopback of a bubblewrap sandbox with no network, and the cluster's live
acceptance rows run it inside a real Hub serve. No live Hub has run it yet.

## The join token never leaves the vault

`swamp serve member token create` prints the plaintext token once. `mintToken`
reads that output in memory and writes the token straight into the vault key you
name. The token is not put in data, logs, method output, errors or workflow
inputs. The `token` record holds only:

- the member name, the token's state, creation time and expiry
- the vault reference (`vault`, `key`)
- the SHA-256 digest of the token, in hex

If the vault write fails, the method revokes the new token, so no unused token
is left with nobody holding it. It then fails and says whether the revoke
worked. When `token create` fails, only swamp's error code is reported, never
its output.

A second mint for the same member replaces the unused token, which is swamp's
own rule. It also overwrites the vault key.

## Setup

1. Make the swamp a Hub: `version: 2` and `federation.role: hub` in
   `.swamp/serve.yaml`, then restart its serve.
2. Create a vault for join tokens (for example
   `swamp vault create local_encryption joins`).
3. Create the behavior:

   ```sh
   swamp behavior create @ehazlett/swamp/federation hub-federation \
     --global-arg server=https://127.0.0.1:9443 \
     --global-arg tokenFile=/var/lib/swamp-hub/admin-token \
     --global-arg caCert=/var/lib/swamp-hub/ca.pem
   ```

### Where the commands run

A running serve holds the writer lease of its repository's datastore. While it
runs, swamp refuses a local `swamp serve member remove` in that repository. So
the methods run their commands through the Hub serve's own API when `server` is
set.

| Global argument | Meaning                                                                                                                                      |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `server`        | The Hub serve's own address (`http(s)://` or `ws(s)://`, no path). Set it whenever the Hub serve runs.                                       |
| `tokenFile`     | A file on the Hub holding a server token with admin rights on that serve. It is passed as `--token-file`, so the token is never an argument. |
| `caCert`        | A PEM file of the CA that the serve's TLS certificate chains to.                                                                             |
| `config`        | Without `server` only: the serve config that makes the repository a Hub (default `.swamp/serve.yaml`).                                       |
| `swamp`         | The swamp program (default `swamp`). Give an absolute path when the serve's `PATH` does not have it.                                         |
| `timeoutSec`    | How long one command may take (default 60).                                                                                                  |

Without `server` the commands run on the repository directly
(`--repo-dir <repo>`). That works only while no serve holds the repository.

Commands run with a clean environment: no `SWAMP_SERVE_*`, `SWAMP_SERVER_*` or
`SWAMP_REPO_DIR` is passed on, so only the arguments above decide where they
run.

Run the methods where the vault is: on the Hub serve
(`swamp behavior run … --server <hub>`) or in a local run on the Hub. A remote
worker cannot write the Hub's vault.

## Methods

| Method         | Arguments                                                          | Writes                                                                                                                         |
| -------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `mintToken`    | `member`, `vault`, `key`, `duration` (default `1h`, at most `30d`) | `token-<member>`: state, expiry, vault reference, SHA-256                                                                      |
| `listTokens`   | none                                                               | `tokens`: every join token's state and times, with no plaintext                                                                |
| `revokeToken`  | `member`, `keepVaultKey` (default `false`)                         | `token-<member>`: the revoked state, and whether the vault key was deleted                                                     |
| `removeMember` | `member`                                                           | `member-<member>`: the member, now `removed`                                                                                   |
| `forgetMember` | `member`                                                           | `member-<member>`: null. Deletes the Hub's record of a member that is `removed`, so it is listed no more; any other is refused |
| `forgetToken`  | `member`                                                           | `token-<member>`: the token's state, and that its vault key was deleted                                                        |
| `getMember`    | `member`                                                           | `member-<member>`: its status at the Hub's time, or `member: null`                                                             |
| `listMembers`  | none                                                               | `members`: every member, the Hub's own included                                                                                |

Each record is named for its spec (`token-<member>`, `member-<member>`,
`tokens`, `members`): swamp names a behavior's data by name alone, whatever the
spec.

A member name is what swamp allows: letters, digits, `-` and `_`, at most 64
characters. A leading `-` is refused too. Durations are minutes, hours or days
(`30m`, `1h`, `7d`).

`revokeToken` revokes an unused token only. That is swamp's rule, so a used or
revoked token fails with `token_not_unused`. It deletes the vault key that
`mintToken` wrote, but only when:

- the key still holds the token that was minted (same SHA-256), and
- swamp's token is that same mint (same creation time).

A key that was rewritten since, or a token minted some other way, is left alone.

`removeMember` is swamp's remove: the member's credential stops checking in and
its record is marked `removed`. Repeating it is a no-op. The Hub itself cannot
be removed.

Member status is recorded as swamp shows it: `status`, `joinedAt`, `removedAt`,
the last check-in, each live instance (`startedAt`, `ready`) and the
fingerprint. The fingerprint is swamp's allowlist of facts a serve reports about
itself.

```sh
swamp behavior run hub-federation mintToken --server https://127.0.0.1:9443 \
  --input member=build-01 --input vault=joins --input key=join-build-01 \
  --input duration=10m
swamp data get hub-federation token-build-01 --server https://127.0.0.1:9443
```

## With @ehazlett/swamp/serve

The token goes from the Hub's vault to the member with no step between them that
reads it:

1. `mintToken` (this package) writes the token to `joins/join-<member>`.
2. `@ehazlett/swamp/serve`'s `deliverSecret` takes
   `source: {kind: vault, vault: joins, key: join-<member>}` and streams it over
   SSH standard input into the member's join token file.
3. On the member, `swamp serve hub join <hub> --token-file <that file>`, then
   start the serve. It joins once and the token becomes `used`.
4. `getMember` reads the first check-in. `revokeToken` cleans up a token that
   was never used.

### The join token path in the cluster

swamp-extens-42 made serve ask the Hub itself, so no cluster code receives a
token. In the simulation serve's loopback transport still returns the token to
serve, which hands it to the member.

The cluster's live mode (swamp-extens-49) takes the route above, with this
package as the Hub:

- serve calls this behavior through `context.runModel`, where the bootstrap
  runs: on the Hub, which runs `cluster-apply` with no placement;
- `mintToken` puts the token into `<vault>/join-<member>`, and serve's delivery
  reads it from there, inside the bootstrap method;
- serve reads the member with `getMember` (at the Hub's own time) and the
  member's unused tokens with `listTokens`, and the Hub's name with
  `listMembers`;
- a delivery that certainly left nothing on the member calls `revokeToken`;
- once the Hub has confirmed the member, `forgetToken` deletes the key of the
  used token.

See the cluster README, "Live mode".

`forgetToken` (`member`) deletes the vault key a mint here wrote once swamp's
token for that mint is no longer unused (used, revoked or expired), and only
while the key still holds that token (same SHA-256). An unused token is refused
(`token_unused`): revoke it instead. Repeating it is a no-op. It writes the
`token-<member>` record with `vaultKeyDeleted`.

A command that cannot reach the Hub serve at all fails with the code
`unavailable` (swamp prints no code for it).

## Tests

From the repository root:

```sh
deno task check:swamp
deno task test:swamp:full
```

(`deno task test:swamp`, the fast loop, leaves out `hub_test.ts` below;
`HUB_SERVE=1` puts it back.)

- `federation_test.ts`: unit tests with a fake `swamp`. They cover the exact
  commands, the vault write that fails (and the revoke after it), output that is
  not swamp's (refused, never echoed), refused arguments, settings, and when
  revoke deletes a vault key.
- `hub_test.ts` runs `check_hub.ts` in the phase-0 sandbox
  (`../../provider/contract/ssh_harness.ts`). It starts a Hub serve of the
  pinned swamp (`serve.yaml` version 2, `federation.role: hub`, token auth,
  loopback) and runs every method through it. A second serve joins with the
  token that `mintToken` put in the vault. Then the secret audit
  (`../cluster/audit.ts`) looks for every minted token and the Hub's admin
  token. It reads every file both repos hold, the vault's store included, both
  serves' logs and every line any command printed. It must find nothing, and it
  must find a copy planted on purpose.

The sandbox needs bubblewrap, the pinned swamp build and a cached swamp sign-in.
