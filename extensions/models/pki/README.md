# @ehazlett/pki

Certificates kept in swamp: a private CA, server certificates it signs, and
certificates from an ACME server (Let's Encrypt) through HTTP-01. Keys are made
in swamp and kept in a vault. `@ehazlett/gateway` uses these types for its
edges' certificates; pki depends on neither it nor nox.

| Type                        | One per                                  | Methods                  |
| --------------------------- | ---------------------------------------- | ------------------------ |
| `@ehazlett/pki/ca`          | CA (behavior `ca-<name>`, e.g. `ca-nox`) | `create`, `adopt`        |
| `@ehazlett/pki/certificate` | server certificate (`cert-<name>`)       | `issue`, `adopt`         |
| `@ehazlett/pki/acme`        | ACME certificate (`host-<slug>`)         | `run`, `delete`, `adopt` |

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
- **`adopt`** writes another behavior's latest data as this one's, for a type
  migration (nox's `type-migrate` workflow calls it).

All three are data only: their methods run on serve, never on a host.

## Vault

Keys, and lego's account and files, are stored in the `nox-gateway` vault (the
name is kept from nox, so existing data loads unchanged). Create it before the
first run:

```sh
swamp vault create local_encryption nox-gateway
```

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
