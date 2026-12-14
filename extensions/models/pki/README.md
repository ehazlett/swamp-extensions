# @ehazlett/pki

**Run a private certificate authority in swamp, issue server certificates from
it, and get certificates from Let's Encrypt, with every private key kept in a
vault.**

## Overview

`pki` gives you three kinds of certificate, each kept as swamp data. A **CA**
(certificate authority) is your own root that clients trust. A **certificate**
is a server certificate that CA signs for names you choose. An **ACME
certificate** comes from a public ACME server such as Let's Encrypt, proved with
the HTTP-01 challenge (the server fetches a token over plain HTTP from the names
being certified). Keys are made inside swamp and stored in the `gateway` vault,
so they never sit in a file or a definition.

Every method is data only: it touches no host. Run them where your vaults are:
on `swamp serve`, or in a local repository. A run on a worker can't delete vault
keys, so `delete` refuses there. Re-running is safe: a CA is never replaced by
accident, and a certificate is re-issued only when it is due.

`pki` is part of the VM fleet family but needs nothing else from it. The
[`@ehazlett/gateway`](../gateway/README.md) package uses it for its edges' TLS
certificates, and so, through the gateway, [`@ehazlett/lb`](../lb/README.md).
You can also use it on its own for any service that needs an internal CA.

## At a glance

| Type                        | Name it       | Methods                     | Purpose                                     |
| --------------------------- | ------------- | --------------------------- | ------------------------------------------- |
| `@ehazlett/pki/ca`          | `ca-<name>`   | `create`, `delete`, `adopt` | A private CA (ECDSA P-256)                  |
| `@ehazlett/pki/certificate` | `cert-<name>` | `issue`, `delete`, `adopt`  | A server certificate signed by one of them  |
| `@ehazlett/pki/acme`        | `host-<slug>` | `run`, `delete`, `adopt`    | A certificate from an ACME server (HTTP-01) |

A CA must be named `ca-<name>`: certificates refer to their issuer by that name.
The other prefixes are conventions the gateway follows.

## Before you start

Create the `gateway` vault the keys go into (it is named for
`@ehazlett/gateway`, which keeps its own secrets there too):

```sh
swamp vault create local_encryption gateway
```

`acme` also needs the [lego](https://go-acme.github.io/lego/) binary on the
machine that runs it (serve, or wherever your local swamp runs).

## Quick start

```sh
# Install the extension and create the vault for its keys
swamp extension pull @ehazlett/pki
swamp vault create local_encryption gateway

# Make a CA
swamp behavior create @ehazlett/pki/ca ca-int
swamp behavior run ca-int create --input 'commonName=Example Internal CA'

# Create a certificate behavior, then open its definition in your editor
swamp behavior create @ehazlett/pki/certificate cert-web
swamp behavior edit cert-web
```

In the definition, replace `methods: {}` with the certificate's names and the CA
to sign with. The `${{ }}` expressions read the CA's certificate and key from
its data each run; the key comes out of the vault only for that run:

```yaml
methods:
  issue:
    arguments:
      names: ["web.example.com", "www.example.com"]
      issuer: ca-int
      caCertificate: ${{ data.latest("ca-int", "ca").attributes.certificate }}
      caKey: ${{ data.latest("ca-int", "ca").attributes.key }}
```

Expressions are evaluated in definitions and workflows, not in `--input` values,
which is why these go in the definition. Then issue the certificate and read it
back:

```sh
swamp behavior run cert-web issue
swamp data query 'behavior("cert-web")' --select content
```

Run the same `issue` command again whenever you like (from a schedule, say). It
does nothing until the certificate has a third of its lifetime left, its names
change, or the CA changes.

## Examples

### Hand the CA certificate to clients

Clients trust your certificates once they trust the CA. Its public certificate
is in the CA's data:

```sh
swamp data query 'behavior("ca-int")' --select content
```

### Force a re-issue now

```sh
swamp behavior run cert-web issue --input force=true
```

### Get a Let's Encrypt certificate

lego listens for the HTTP-01 challenge on the port in `http01`. Whatever serves
`www.example.com` on port 80 must forward `/.well-known/acme-challenge/` to that
address (the gateway's edges do this for you). Re-run it to renew; lego renews
only when a third of the lifetime is left.

```sh
swamp behavior create @ehazlett/pki/acme host-www-example-com
swamp behavior run host-www-example-com run \
  --input 'names=["www.example.com"]' \
  --input email=admin@example.com \
  --input server=https://acme-v02.api.letsencrypt.org/directory \
  --input http01=10.0.0.5:8089
```

### Delete a certificate, then its CA

`delete` removes the vault keys first, then the data. A CA refuses to go while a
certificate it issued still exists.

```sh
swamp behavior run cert-web delete
swamp behavior run ca-int delete
```

## Reference

### `ca` `create`

Makes a self-signed CA: ECDSA P-256, path length 0 (it can sign server
certificates, not other CAs).

| Input          | Default      | Meaning                                                                   |
| -------------- | ------------ | ------------------------------------------------------------------------- |
| `commonName`   | `gateway CA` | The CA's name, 1–64 characters                                            |
| `validityDays` | `3650`       | 30–7300                                                                   |
| `replace`      | `false`      | Make a new CA even though one exists. Every certificate must be re-issued |

When the CA already exists and `replace` isn't set, `create` logs that and
changes nothing (it doesn't fail).

### `certificate` `issue`

| Input           | Default    | Meaning                                             |
| --------------- | ---------- | --------------------------------------------------- |
| `names`         | (required) | 1–50 lowercase DNS names; `*.` first for a wildcard |
| `issuer`        | (required) | The CA behavior's name, `ca-<name>`                 |
| `caCertificate` | (required) | The CA's certificate (its data's `certificate`)     |
| `caKey`         | (required) | The CA's key (its data's `key`, from the vault)     |
| `validityDays`  | `90`       | 1–825, never past the CA's own expiry               |
| `force`         | `false`    | Re-issue even when it isn't due                     |

It issues when the certificate is new, has less than a third of its lifetime
left, its names changed, or the CA's fingerprint changed. Otherwise it logs that
the certificate is current and writes nothing. The first name is the subject;
all names go in the subject alternative names. The key usage is server
authentication only.

### `acme` `run`

| Input            | Default    | Meaning                                                           |
| ---------------- | ---------- | ----------------------------------------------------------------- |
| `names`          | (required) | 1–10 host names                                                   |
| `email`          | (required) | The ACME account's email; also its account id                     |
| `server`         | (required) | The ACME directory URL                                            |
| `http01`         | (required) | `host:port` the challenge is forwarded to; lego listens on `port` |
| `force`          | `false`    | Renew now even when not due                                       |
| `timeoutSeconds` | `300`      | 30–900; lego is stopped after this                                |

swamp keeps all of lego's state (its ACME account and the certificate) in the
record, with the files in the vault. Each run restores them into a fresh private
temporary directory, runs lego, saves what changed and removes the directory.
lego gets only a small set of environment variables: `PATH`, `HOME`, `TMPDIR`,
`TZ`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `LEGO_CA_CERTIFICATES`,
`LEGO_CA_SERVER_NAME` and the proxy variables. Use `LEGO_CA_CERTIFICATES` to
trust a test ACME server.

`pki` does no DNS-01 challenges. Its dependency `@zts/lego-certificate` covers
those (wildcards from a public CA, for example).

### Data

Each behavior writes one record, kept forever (the last 5 versions):

| Type          | Record        | Main fields                                                                                |
| ------------- | ------------- | ------------------------------------------------------------------------------------------ |
| `ca`          | `ca`          | `commonName`, `certificate`, `fingerprint`, `notBefore`, `notAfter`, `key`                 |
| `certificate` | `certificate` | `dnsNames`, `issuer`, `chain` (leaf then CA), `serial`, `fingerprint`, `notAfter`, `key`   |
| `acme`        | `certificate` | `dnsNames`, `issuer`, `chain`, `serial`, `notAfter`, `server`, `email`, `key`, `legoFiles` |

Fields marked sensitive (`key`, `legoFiles`) are stored in the vault; the record
holds only a reference. Keys are PKCS#8 PEM.

### Vault

Keys go to the `gateway` vault. To use another vault for one behavior, override
the resource's vault in its definition (`resources.ca.vaultName`; the resource
is `certificate` for the other two types), or in a workflow step with
`dataOutputOverrides: [{ specName: ca, vaultName: <name> }]`. A workflow with a
`vaults:` list must name that vault too.

### Deleting

- `delete` (all three types) deletes every vault key that any kept version of
  the record names, then the data. swamp's own resource delete would leave the
  keys behind.
- A key already gone is fine. Any other vault error stops before the data is
  touched, so you can run the delete again.
- Run it where the vaults are (serve or a local repository). On a worker it
  refuses and keeps the record.
- `ca` `delete` refuses while a certificate it issued exists; delete those
  first, or pass `--input force=true` (they stay, and can't be renewed by it).
- Delete any gateway route or domain before the certificate it uses.
- `acme` `delete` also forgets lego's account for that certificate.

### Adopt

`adopt` writes another behavior's latest data as this one's, to move a record
from one behavior to another.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
