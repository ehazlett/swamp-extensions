#!/bin/sh
# The in-place upgrade e2e: @ehazlett/e2e/upgrade-setup with the last release
# before vm's own host-side names, then @ehazlett/e2e/upgrade with this
# checkout's, on one test host, through a swamp serve.
#
# A serve loads one version of each extension, from the repo it runs in, so
# the two halves need that repo switched in between. This script does the
# switching: it puts a tree of extensions in the serve repo's
# extensions/models (the old release plus this checkout's @ehazlett/e2e, or
# this checkout's tree), copies its workflows into the repo's workflows/ as
# workflow-test-*.yaml (a serve loads workflows from there), and reloads the
# serve. restore puts the repo back as it was.
#
#   scripts/e2e-upgrade.sh stage-old --repo DIR     # then run upgrade-setup
#   scripts/e2e-upgrade.sh stage-new --repo DIR     # then run upgrade
#   scripts/e2e-upgrade.sh restore   --repo DIR
#   scripts/e2e-upgrade.sh run --repo DIR --host WORKER [--prefix e2e-xxxxxxxx] [--no-fail-part-way] [--keep]
#
# run does all of it with `swamp workflow run` (as the caller of this script,
# who needs the right to run create-vm on the serve), restoring the repo
# whatever happens. The repo must have no changes under extensions/ or
# workflows/ to begin with.
#
# Options: --repo (or E2E_SERVE_REPO) is the serve's repo; --old-ref (default
# 2cc12e8, the last commit before the move) the pre-move release.
set -eu

die() {
	echo "e2e-upgrade: $*" >&2
	exit 1
}

SRC=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
REPO=${E2E_SERVE_REPO:-}
OLD_REF=2cc12e8
HOST=""
PREFIX=""
FAIL=true
KEEP=false
CMD=${1:-}
[ -n "$CMD" ] || die "usage: $0 stage-old|stage-new|restore|run --repo DIR [--host WORKER]"
shift
while [ $# -gt 0 ]; do
	case $1 in
	--repo) REPO=$2; shift 2 ;;
	--old-ref) OLD_REF=$2; shift 2 ;;
	--host) HOST=$2; shift 2 ;;
	--prefix) PREFIX=$2; shift 2 ;;
	--no-fail-part-way) FAIL=false; shift ;;
	--keep) KEEP=true; shift ;;
	*) die "unknown option $1" ;;
	esac
done
[ -n "$REPO" ] || die "--repo (or E2E_SERVE_REPO): the swamp repo the serve runs from"
REPO=$(cd "$REPO" && pwd)
[ "$REPO" != "$SRC" ] || die "the serve repo is this checkout; use another checkout for one of them"
[ -f "$REPO/.swamp.yaml" ] || die "$REPO is not a swamp repo"

local_swamp() {
	(cd "$REPO" && env -u SWAMP_SERVE_URL -u SWAMP_SERVER_URL -u SWAMP_SERVER_TOKEN swamp "$@")
}

clean_check() {
	if [ -n "$(git -C "$REPO" status --porcelain -- extensions workflows)" ]; then
		die "$REPO has changes under extensions/ or workflows/; commit or remove them first (restore if a staged run was left)"
	fi
}

# Copy every workflow under the repo's extensions/models into workflows/.
stage_workflows() {
	mkdir -p "$REPO/workflows"
	rm -f "$REPO"/workflows/workflow-test-*.yaml
	(cd "$REPO/extensions/models" && find . -path '*/workflows/*.yaml' -type f) | while read -r f; do
		f=${f#./}
		cp "$REPO/extensions/models/$f" "$REPO/workflows/workflow-test-$(echo "$f" | tr / -)"
	done
}

reload() {
	local_swamp serve reload
	# The serve reloads in the background.
	sleep 10
}

restore() {
	git -C "$REPO" checkout -q -- extensions
	git -C "$REPO" clean -fdq -- extensions
	rm -f "$REPO"/workflows/workflow-test-*.yaml
	rmdir "$REPO/workflows" 2>/dev/null || true
	reload
	echo "e2e-upgrade: $REPO restored"
}

stage_old() {
	clean_check
	git -C "$REPO" cat-file -e "$OLD_REF^{commit}" || die "$OLD_REF isn't in $REPO"
	git -C "$REPO" diff --binary HEAD "$OLD_REF" -- extensions/models | git -C "$REPO" apply --whitespace=nowarn
	# The test hooks come from this checkout (the old release has none), and
	# so does upgrade-setup, but none of this checkout's other suites: the old
	# release ships its own under the same names (nox's @ehazlett/e2e/...).
	# upgrade-setup calls the old release's preflight, @ehazlett/vm/e2e-preflight
	# (@ehazlett/e2e/vm-preflight since swamp-extens-26).
	mkdir -p "$REPO/extensions/models/e2e/workflows"
	find "$SRC/extensions/models/e2e" -maxdepth 1 -type f -exec cp {} "$REPO/extensions/models/e2e/" \;
	sed 's#"@ehazlett/e2e/vm-preflight"#"@ehazlett/vm/e2e-preflight"#' \
		"$SRC/extensions/models/e2e/workflows/upgrade-setup.yaml" >"$REPO/extensions/models/e2e/workflows/upgrade-setup.yaml"
	stage_workflows
	reload
	echo "e2e-upgrade: $REPO has $OLD_REF's extensions (and this checkout's testhost and upgrade-setup); run @ehazlett/e2e/upgrade-setup"
}

stage_new() {
	if [ -n "$(git -C "$REPO" status --porcelain -- extensions workflows)" ]; then
		git -C "$REPO" checkout -q -- extensions
		git -C "$REPO" clean -fdq -- extensions
	fi
	# This checkout's files over the repo's, and the files it deleted since the repo's commit removed
	# (no --delete: files git ignores in the repo stay).
	rsync -a --exclude '.swamp/' "$SRC/extensions/models/" "$REPO/extensions/models/"
	git -C "$SRC" diff --no-renames --name-only --diff-filter=D "$(git -C "$REPO" rev-parse HEAD)" -- extensions/models |
		while read -r f; do rm -f "$REPO/$f"; done
	stage_workflows
	reload
	echo "e2e-upgrade: $REPO has this checkout's extensions; run @ehazlett/e2e/upgrade"
}

run_wf() {
	echo "e2e-upgrade: running $1"
	name=$1
	shift
	swamp workflow run "$name" "$@"
}

case $CMD in
stage-old) stage_old ;;
stage-new) stage_new ;;
restore) restore ;;
run)
	[ -n "$HOST" ] || die "run needs --host (a worker labelled e2e=vm)"
	[ -n "$PREFIX" ] || PREFIX="e2e-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
	echo "e2e-upgrade: host $HOST, prefix $PREFIX"
	trap restore EXIT
	stage_old
	run_wf '@ehazlett/e2e/upgrade-setup' --input "host=$HOST" --input "prefix=$PREFIX"
	stage_new
	run_wf '@ehazlett/e2e/upgrade' --input "host=$HOST" --input "prefix=$PREFIX" \
		--input "failPartWay=$FAIL" --input "keep=$KEEP"
	;;
*) die "unknown command $CMD" ;;
esac
