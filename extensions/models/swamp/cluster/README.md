# Standalone cluster validation

Use `planCluster(desired, operator)` to propose one local serve with no workers.
Pass plain decoded data, rejecting duplicate keys during decoding and retaining
unknown fields for validation. Supply trusted operator configuration separately.
The request can select a configured provider by name and the stable profile.
Only the operator can pin the exact Swamp build or set a target.

The public plan includes `resolvedVersion`, a deterministic VM name and a digest
covering the selected target and limits. The digest detects drift. It grants no
permission to write. The current catalog supports Debian 13 and Nox sizes
including the 40 GiB preset. The HTTP loopback configuration is for simulation.

Inside **each** mutating method, including retries, hold the current exclusive
claim and invoke the guard before any infrastructure write.

```ts
await withValidatedCluster(
  desired,
  operator,
  suppliedPlan,
  async (plan, target) => {
    // Recheck claim ownership, authoritative revision, live authorization,
    // inventory and provider identity before writing. Keep target private.
    return await ensureUnderClaim(plan, target);
  },
);
```

Pass `undefined` for a fresh plan. A supplied plan must match the recomputed one
in full. Use only the arguments passed to the callback for dispatch. Never log
or return the private target. The guard does no I/O, credential resolution,
claim handling or live authorization.

## Offline checks

From the extension checkout, set `ASTER_ROOT` to the Aster checkout. Set
`OPERATOR_FILE` only if the operator fixture lives in another checkout.

```sh
export PATH="$HOME/.swamp/deno:$PATH"
pkg=extensions/models/swamp/cluster
deno fmt --check "$pkg"
deno lint "$pkg"
deno check "$pkg"
deno test "$pkg"
config=${OPERATOR_FILE:-"$ASTER_ROOT/config/operator.example.json"}
deno test --allow-read="$ASTER_ROOT/examples,$config" "$pkg" -- "$ASTER_ROOT" "$config"
```

The first suite uses in-memory data. The second adds three required Aster file
tests covering standalone, distributed and multi-cluster YAML with the operator
example. Missing files fail that run. Both use a counting callback and need no
infrastructure access.
