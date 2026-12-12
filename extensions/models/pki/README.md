# @ehazlett/pki

Certificates kept in swamp: a private CA, server certificates it signs, and
certificates from an ACME server (Let's Encrypt) through HTTP-01. Keys are made
in swamp and kept in a vault. `@ehazlett/gateway` uses these types for its
edges' certificates; pki depends on nothing else in the family.

| Type                        | One per                                  | Methods                     |
| --------------------------- | ---------------------------------------- | --------------------------- |
| `@ehazlett/pki/ca`          | CA (behavior `ca-<name>`, e.g. `ca-int`) | `create`, `delete`, `adopt` |
| `@ehazlett/pki/certificate` | server certificate (`cert-<name>`)       | `issue`, `delete`, `adopt`  |
| `@ehazlett/pki/acme`        | ACME certificate (`host-<slug>`)         | `run`, `delete`, `adopt`    |

- **`ca` `create`** makes the CA: ECDSA P-256, path length 0. It is refused when
  the CA exists, unless `replace` is set. Clients trust its certificate.
- **`certificate` `issue`** signs the certificate with a CA. A rerun renews it
  only when it is due (a third of its lifetime left), its names changed or the
  CA changed; otherwise it leaves it.
- **`acme` `run`** issues the certificate from the ACME server, or renews it
  when it is due, with [lego](https://go-acme.github.io/lego/) answering the
  HTTP-01 challenge on serve (`--http.address`). Whatever serves the names must
  forward `/.well-known/acme-challenge/` there. swamp keeps all of lego's state
  (its ACME account and the certificate): each run restores it into a fresh
  temporary directory, runs lego, saves what changed and deletes the directory.
  `delete` forgets the certificate and its lego account.
- **`delete`** (all three) deletes the vault keys the record names, in every
  version still kept, then the data. swamp's own resource delete leaves the
  vault alone, so this is what keeps keys from piling up. A key copied by
  `scripts/vault-rename.sh` into the other of `gateway` and `nox-gateway` goes
  too. A key already gone is fine; any other vault error stops before the data
  is touched, so the delete can be run again. **`ca` `delete`** is refused while
  a certificate it issued exists (delete those first), unless `force`. Delete a
  route or domain before the certificate it uses. Method reports (kept 30 days)
  and the behavior's definition are left to swamp's retention, which removes the
  definition once it has no data.
- **`adopt`** writes another behavior's latest data as this one's, for a type
  migration (for example from the `@ehazlett/nox/*` types these replaced).

All three are data only: their methods run on serve, never on a host.

## Vault

Keys, and lego's account and files, are stored in the `gateway` vault (named for
`@ehazlett/gateway`, which keeps its own secrets there too). Create it before
the first run:

```sh
swamp vault create local_encryption gateway
```

The vault is the resources' `vaultName` (`ca` on `ca`, `certificate` on
`certificate` and `acme`). To keep a behavior's keys in another vault, use
swamp's per-behavior override in its definition
(`resources: { ca: { vaultName: <name> } }`) or a workflow step's
`dataOutputOverrides: [{ specName: ca, vaultName: <name> }]`. A workflow that
names its vaults (`vaults:`) has to list that vault too.

**Upgrading from `nox-gateway`:** before 2026.12.12.1 keys went to the
`nox-gateway` vault. Records written then name that vault and keep resolving, so
keep it. New keys go to `gateway`, which has to exist: `scripts/vault-rename.sh`
from this repository creates it and copies the old keys.

## Running the e2e suites

pki has no suite of its own. `@ehazlett/lb/e2e` exercises it (a CA and the
certificates the gateway and the load balancer use) on a test host that can't
reach nox. See lb's README, "Running the e2e suites", for test hosts (swamp
workers labelled `e2e: vm`) and the local fallback.

## Requirements

`acme` runs the `lego` binary on serve. `@zts/lego-certificate` (a dependency)
covers DNS-01 certificates, which this package doesn't.

## Development

From the repository root:

```sh
deno task check:pki
deno task test:pki
```

The package's files are listed in `nox/package_boundaries_test.ts`, which fails
when one imports anything outside this package and the shared host helpers in
`extensions/models/_lib/host/`.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
