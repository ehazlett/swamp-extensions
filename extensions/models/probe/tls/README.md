# @ehazlett/probe/tls

**Check your TLS certificates: how many days each has left, and whether it still
verifies.**

## Overview

`probe/tls` answers "which of my certificates is about to expire, or already
broken?" Its one method, `sample`, connects to every endpoint you list, with the
right SNI name, and reads the certificate the server actually presents. For each
endpoint it records:

- **days until expiry** (`tls.cert.days_left`, fractional, negative once
  expired);
- **whether the handshake worked** (`tls.handshake`);
- **whether the certificate verifies** (`tls.cert.verify`): the chain must
  validate against the trusted CAs (see [Trusted CAs](#trusted-cas)), and the
  name you asked for must be one of the certificate's names.

The probe is read-only: it opens a TLS connection, reads the certificate from
the handshake and closes it again. It runs entirely inside swamp, so there is
nothing else to install: no `openssl`, no subprocess.

Samples use the shared `ehazlett.probe.sample/v1` format, so the usual pipeline
applies: probe, check the samples with
[`@ehazlett/alert/rules`](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/alert/rules/README.md),
and deliver alerts with
[`@ehazlett/notify/pushover`](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/notify/pushover/README.md)
or
[`@ehazlett/notify/webhook`](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/notify/webhook/README.md).

## Quick start

```sh
# Install the extension
swamp extension pull @ehazlett/probe/tls

# Create a behavior listing the endpoints to watch
swamp behavior create @ehazlett/probe/tls certs \
  --global-arg 'targets=[{"host":"example.com"},{"host":"mail.example.com","port":465}]'

# Check them
swamp behavior run certs sample

# Read the results
swamp data query 'behavior("certs")' --select content
```

## Examples

### Alert two weeks before expiry, page at one week

Rules in `@ehazlett/alert/rules` compare `tls.cert.days_left` with `op` `<=`
(`warn` must then be at or above `crit`). A status rule turns a certificate that
no longer verifies into a critical alert:

```sh
swamp behavior create @ehazlett/alert/rules cert-alerts \
  --global-arg 'sources=["certs"]' \
  --global-arg 'rules=[
    {"name":"cert-expiring","metric":"tls.cert.days_left","op":"<=","warn":14,"crit":7},
    {"name":"cert-invalid","status":"tls.cert.verify","unknownAs":"ignore"},
    {"name":"cert-unreachable","status":"tls.handshake"}
  ]' \
  --global-arg 'routes=[{"notify":["pushover-certs"]}]'
```

Then run `certs sample`, `cert-alerts evaluate` and the notifier from a daily
scheduled workflow; the
[`alert/rules` README](https://github.com/ehazlett/swamp-extensions/blob/main/extensions/models/alert/rules/README.md#run-the-whole-pipeline-on-a-schedule)
has the full probe → evaluate → notify workflow.

### Check one backend behind a load balancer

`connect` sends the connection to a specific address while still asking for, and
checking, the public name:

```sh
swamp behavior create @ehazlett/probe/tls backend-certs \
  --global-arg 'targets=[
    {"host":"www.example.com","connect":"192.0.2.11","name":"www-backend-1"},
    {"host":"www.example.com","connect":"192.0.2.12","name":"www-backend-2"}
  ]'
```

### A service on another port, under a different name

```sh
swamp behavior create @ehazlett/probe/tls internal-certs \
  --global-arg 'targets=[{"host":"node-5.internal.example","port":8443,"servername":"api.example.com"}]'
```

## Reference

### Arguments

| Argument      | Default | Meaning                                                                   |
| ------------- | ------- | ------------------------------------------------------------------------- |
| `targets`     |         | Endpoints to check; at least one. Fields below                            |
| `timeoutMs`   | `10000` | Longest the lookup, connect and handshake may take together, per endpoint |
| `concurrency` | `4`     | Endpoints checked at once (1–16)                                          |

Each target:

| Field        | Default        | Meaning                                                                 |
| ------------ | -------------- | ----------------------------------------------------------------------- |
| `host`       |                | DNS name of the endpoint; also the SNI and the name the cert must carry |
| `port`       | `443`          | TCP port                                                                |
| `servername` | `host`         | SNI and expected certificate name, when they differ from `host`         |
| `connect`    | resolve `host` | Address to connect to instead (name, IPv4 or IPv6), e.g. one backend    |
| `name`       | server name    | The sample's target name (`:port` is appended when the port isn't 443)  |

`sample` takes no inputs. Two targets that would be stored under the same name
are refused before anything is probed; give one a distinct `name`.

### Output

One sample per endpoint, stored as a `sample` instance named after the target
(characters outside `A-Za-z0-9._-` become `-`):

```json
{
  "schema": "ehazlett.probe.sample/v1",
  "probe": "@ehazlett/probe/tls",
  "target": "r.example.com",
  "collectedAt": "2026-12-21T19:30:02.118Z",
  "metrics": [
    {
      "name": "tls.cert.days_left",
      "value": 89.95,
      "unit": "d",
      "labels": { "servername": "r.example.com", "port": "443" }
    }
  ],
  "status": [
    {
      "name": "tls.handshake",
      "state": "ok",
      "labels": { "servername": "r.example.com", "port": "443" }
    },
    {
      "name": "tls.cert.verify",
      "state": "ok",
      "detail": "expires 2027-03-21T18:17:22.000Z, issuer YE1",
      "labels": { "servername": "r.example.com", "port": "443" }
    }
  ]
}
```

| Name                 | Kind   | Meaning                                                                                    |
| -------------------- | ------ | ------------------------------------------------------------------------------------------ |
| `tls.cert.days_left` | metric | Days until `notAfter`, to two decimals; negative once expired                              |
| `tls.handshake`      | status | `ok`, or `crit` when no certificate came back (refused, timed out, not TLS)                |
| `tls.cert.verify`    | status | `ok`; `crit` when the chain fails or the name isn't covered; `unknown` with no certificate |

When an endpoint can't be reached, its sample has no metrics, `tls.handshake` is
`crit`, and `errors` says why. That is a result, not a failure: `sample` fails
only for bad arguments or a write error.

### Trusted CAs

Chains are checked against the Mozilla root certificates bundled with swamp's
Deno runtime, not the operating system's store. Publicly trusted certificates
need no setup. An endpoint using a private CA reports `tls.cert.verify` as
`crit`, though its days until expiry are still recorded. To trust the operating
system's CAs instead, set `DENO_TLS_CA_STORE=system` in the environment swamp
(or `swamp serve`) runs in.

### Protocol support

The endpoint must speak TLS 1.2 or 1.3. One that only offers TLS 1.0 or 1.1
reports `tls.handshake` as `crit`.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
