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
# --publish creates the release on git.nytra.io (ehazlett/swamp-extensions,
# tag vm-helpers-<version> on origin/main) and uploads every file. It needs
# GITEA_TOKEN (a token that can write the repository's releases) and refuses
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
api=${GITEA_API:-https://git.nytra.io/api/v1}
repo=${GITEA_REPO:-ehazlett/swamp-extensions}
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
: "${GITEA_TOKEN:?--publish needs GITEA_TOKEN}"
auth="Authorization: token $GITEA_TOKEN"
if curl -fsS -o /dev/null -H "$auth" "$api/repos/$repo/releases/tags/$tag" 2>/dev/null; then
  echo "release $tag already exists on $repo; not replacing it" >&2
  exit 1
fi
target=$(git -C "$(dirname "$0")/.." rev-parse origin/main)
body="vm host helpers built from nox $full with $(go env GOVERSION). Checksums: SHA256SUMS."
id=$(curl -fsS -H "$auth" -H "Content-Type: application/json" \
  -d "{\"tag_name\":\"$tag\",\"target_commitish\":\"$target\",\"name\":\"$tag\",\"body\":\"$body\"}" \
  "$api/repos/$repo/releases" | sed -n 's/^{"id":\([0-9]*\),.*/\1/p')
[ -n "$id" ] || { echo "release not created" >&2; exit 1; }
for f in "$out"/nox-*-linux-* "$out/SHA256SUMS"; do
  name=$(basename "$f")
  curl -fsS -o /dev/null -H "$auth" -F "attachment=@$f" \
    "$api/repos/$repo/releases/$id/assets?name=$name"
  echo "uploaded $name"
done
echo "published https://git.nytra.io/$repo/releases/tag/$tag"
