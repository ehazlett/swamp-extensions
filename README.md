# swamp-extensions

Swamp extensions published under the `@ehazlett` collective. One package per
directory; each is versioned, scored, and published on its own.

| Package                  | What it does                                                |
| ------------------------ | ----------------------------------------------------------- |
| `@ehazlett/probe/system` | Read-only host probe: CPU, load, memory, swap, disk by path |

## Families

- **`probe/*`** — read a system and write one normalized sample
  (`ehazlett.probe.sample/v1`). A probe never changes what it observes.
- **`alert/*`** — evaluate samples against rules and track alert state.
- **`notify/*`** — deliver one message (Pushover, webhooks, …).

## Layout

```
extensions/models/
  _lib/sample.ts         the sample contract, bundled into every probe
  probe/system/          one package: manifest.yaml, source, tests, README
```

Each package sets `paths.base: manifest`. Shared modules under `_lib/` are
imported relatively and packed into each package's archive by
`swamp extension push`.

## Develop

This directory is a swamp repo, so packages load as local types:

```sh
deno task check      # type-check every package
deno task test       # run every package's tests
swamp extension fmt extensions/models/probe/system/manifest.yaml
swamp extension quality extensions/models/probe/system/manifest.yaml --isolated
```

## Quality bar

Every package must score grade A on `swamp extension quality --isolated`, carry
sibling `_test.ts` files covering success and failure paths, and have a recorded
adversarial review before it is pushed.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING`.
