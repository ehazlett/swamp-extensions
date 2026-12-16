#!/bin/bash
# Only the signed-in CLI check needs the cached account proof. Keep all services local.
set -eu
cd "$(dirname "$0")"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir "$dir/home" "$dir/config"
config=${SWAMP_CONFIG_DIR:-"$HOME/.config/swamp"}
bwrap --unshare-net --die-with-parent --ro-bind / / --dev /dev --proc /proc \
  --bind "$dir" "$dir" --ro-bind "$config/auth.json" "$dir/config/auth.json" \
  --ro-bind "$config/auth_verified.json" "$dir/config/auth_verified.json" \
  --clearenv --setenv HOME "$dir/home" --setenv PATH "$PATH" \
  --setenv SWAMP_HOME "${SWAMP_HOME:-$HOME/.swamp}" --setenv SWAMP_CONFIG_DIR "$dir/config" \
  --setenv DENO_DIR "${DENO_DIR:-$HOME/.cache/deno}" --setenv TMPDIR "$dir" \
  --setenv SWAMP_NO_TELEMETRY 1 --setenv SWAMP_NO_INBOX_NOTICE 1 \
  deno run --cached-only --allow-read --allow-write --allow-net=127.0.0.1 \
  --allow-env=HOME,PATH,TMPDIR,SWAMP_CONFIG_DIR,SWAMP_HOME --allow-run=swamp,/usr/bin/cat check_cli.ts
