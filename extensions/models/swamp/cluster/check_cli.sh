#!/bin/bash
# The signed-in CLI check. It runs the real cluster-apply workflow against
# both providers inside the harness sandbox: no network, an sshd on the
# sandbox's loopback, a scratch swamp repo. See check_cli.ts.
set -eu
cd "$(dirname "$0")"
exec deno run --cached-only --allow-read --allow-write --allow-env --allow-run check_cli.ts
