#!/bin/sh
# Build vm's host helpers (nox-host, nox-migrate, nox-agent) and the gateway
# package's nox-gateway from a nox commit
# and, with --publish, put them on this repo's release vm-helpers-<version>.
#
#   scripts/release-vm-helpers.sh <nox checkout> <nox commit> <version> [--publish]
#
# The builds are nox's own scripts run on a clean `git archive` of the commit,
# so they are reproducible: nox's deploy (build:host, build:migrate,
# build:guest, build:gateway) of the same commit with the same Go toolchain yields the same
# bytes, and a nox UI can mirror the release. Writes the files and SHA256SUMS
# to ./vm-helpers-<version>/ and prints the HELPER_RELEASES entry for
# extensions/models/vm/_lib/helpers.ts.
#
# --publish creates the release on GitHub (ehazlett/swamp-extensions, tag
# vm-helpers-<version> on GitHub's main) and uploads every file. It needs
# GITHUB_TOKEN (a token that can write the repository's contents) and refuses
# to replace a release that exists.
set -eu

[ $# -ge 3 ] || {
  sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}
nox=$1 commit=$2 version=$3 publish=${4:-}
case $version in
  *[!A-Za-z0-9._-]* | "") echo "bad version $version" >&2; exit 2 ;;
esac
api=${GITHUB_API:-https://api.github.com}
uploads=${GITHUB_UPLOADS:-https://uploads.github.com}
repo=${GITHUB_REPO:-ehazlett/swamp-extensions}
tag=vm-helpers-$version
out=$PWD/$tag

full=$(git -C "$nox" rev-parse --verify "$commit^{commit}")
src=$(mktemp -d)
trap 'rm -rf "$src"' EXIT
git -C "$nox" archive "$full" host/nox-host host/nox-migrate host/nox-gateway guest/nox-agent | tar -x -C "$src"
rm -rf "$out"
mkdir -p "$out"
for b in host/nox-host host/nox-migrate host/nox-gateway guest/nox-agent; do
  sh "$src/$b/build.sh" "$out"
done
rm -f "$out"/*.version "$out"/.nox-agent.stamp
(cd "$out" && sha256sum nox-*-linux-* > SHA256SUMS)
echo "go: $(go env GOVERSION)"
cat "$out/SHA256SUMS"

echo
echo "HELPER_RELEASES entry:"
echo "  \"$version\": {"
echo "    noxCommit: \"$full\","
echo "    go: \"$(go env GOVERSION)\","
echo "    sha256: {"
while read -r sum file; do echo "      \"$file\":"; echo "        \"$sum\","; done < "$out/SHA256SUMS"
echo "    },"
echo "  },"

[ "$publish" = "--publish" ] || exit 0
: "${GITHUB_TOKEN:?--publish needs GITHUB_TOKEN}"
auth="Authorization: Bearer $GITHUB_TOKEN"
accept="Accept: application/vnd.github+json"
if curl -fsS -o /dev/null -H "$auth" -H "$accept" "$api/repos/$repo/releases/tags/$tag" 2>/dev/null; then
  echo "release $tag already exists on $repo; not replacing it" >&2
  exit 1
fi
body="vm host helpers built from nox $full with $(go env GOVERSION). Checksums: SHA256SUMS."
id=$(curl -fsS -H "$auth" -H "$accept" -H "Content-Type: application/json" \
  -d "{\"tag_name\":\"$tag\",\"target_commitish\":\"main\",\"name\":\"$tag\",\"body\":\"$body\"}" \
  "$api/repos/$repo/releases" | grep -o '"id": *[0-9]*' | head -n 1 | grep -o '[0-9]*$')
[ -n "$id" ] || { echo "release not created" >&2; exit 1; }
for f in "$out"/nox-*-linux-* "$out/SHA256SUMS"; do
  name=$(basename "$f")
  curl -fsS -o /dev/null -H "$auth" -H "$accept" -H "Content-Type: application/octet-stream" \
    --data-binary "@$f" "$uploads/repos/$repo/releases/$id/assets?name=$name"
  echo "uploaded $name"
done
echo "published https://github.com/$repo/releases/tag/$tag"
