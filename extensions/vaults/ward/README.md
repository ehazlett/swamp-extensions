# @ehazlett/ward

**Read secrets from Ward in swamp, approved with Touch ID.**

Ward keeps variables on a Mac and hands them out only when you say so. This
vault provider lets swamp behaviors and workflows reference them with
`vault.get`. The vault's definition holds only a space and a set name, so it is
safe to commit.

## Quick start

You need a `ward` whose `ward get` has `--use-unlock`.

```sh
swamp extension pull @ehazlett/ward

# Add a variable to Ward; you type the value, hidden
ward set BUILD_TOKEN --global

# Point a vault at Ward's global space
swamp vault create @ehazlett/ward ward
swamp vault list-keys ward
```

Then reference it from a behavior or workflow:

```yaml
token: ${{ vault.get(ward, BUILD_TOKEN) }}
```

Ward says that "swamp" asks. To have it say what for, add that after a `#`,
which needs a `ward` whose `ward get` has `--as`:

```yaml
token: "${{ vault.get(ward, 'BUILD_TOKEN#Nightly build') }}"
```

Each reference asks for itself. To be asked once for several variables of a set,
name them together, with commas. That gives one JSON object, and needs Ward 1.4
or later:

```yaml
env:
  KEYS: "${{ vault.get(ward, 'KEY_ID,KEY#Nightly build') }}" # {"KEY_ID":"…","KEY":"…"}
run: |
  KEY_ID=$(printf %s "$KEYS" | jq -r .KEY_ID)
```

swamp knows that whole object as the secret, not the values in it: a command
that prints one of them by itself may have it in its log.

## Configuration

| Field     | Default   | Meaning                                                |
| --------- | --------- | ------------------------------------------------------ |
| `space`   | `global`  | Ward space to read                                     |
| `set`     | `default` | Set of variables in that space, as in `ward set --set` |
| `command` | `ward`    | The ward executable, if it is not on swamp's `PATH`    |

```sh
swamp vault create @ehazlett/ward ward-prod \
  --config '{"space":"work","set":"prod"}'
```

The current Herdr space is never used implicitly, so a run reads the same
secrets wherever it starts. A vault reads one space and does not fall back to
`global`; create a second vault to use both.

## When it asks

| Reading from                                 | Ward unlocked   | Ward locked                                 |
| -------------------------------------------- | --------------- | ------------------------------------------- |
| `global`, or the Herdr space swamp is run in | Does not ask    | Asks once, which unlocks it for later reads |
| Any other space                              | Asks every time | Asks every time                             |
| A set added or updated with `--always`       | Asks every time | Asks every time                             |

Listing keys and checking that one exists never ask. When steps wait on the same
locked space, one approval covers them all, but Ward may ask again for each one
you refuse. An approval lasts as long as `ward unlock` does by default. To
choose how long, unlock before the run:

```sh
ward unlock --for 30m
```

## Limits

- **Read-only.** `swamp vault put` fails and prints the `ward set` command to
  use instead.
- **Someone has to be there** whenever Ward asks. Do not use it for scheduled
  runs.
- **Only where Ward runs.** A swamp serve or worker on another machine cannot
  reach it.
- A refused or unanswered request fails the run. It is never reported as a
  missing secret.

## License

AGPL-3.0-only. See `LICENSE.md` and `COPYING.txt`.
