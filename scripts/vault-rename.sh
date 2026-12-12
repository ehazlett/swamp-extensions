#!/bin/sh
# Copy the secrets the @ehazlett/vm family kept in nox-named vaults into the
# vaults it uses now:
#
#   nox-vm-keys   -> vm-keys     each VM's console SSH private key (vm)
#   nox-gateway   -> gateway     pki keys, the ACME account, DNS credentials (pki, gateway, lb)
#   nox-providers -> providers   the Strata API token (volume/strata)
#
#   scripts/vault-rename.sh [--repo-dir DIR] [--dry-run] [-- <extra swamp args, e.g. --server URL>]
#
# For each old vault that exists: the new one is created when it's missing
# (local_encryption only; a vault of another type has config this script can't
# guess, so create it by hand first and run this again), then every key the new
# vault doesn't have yet is copied. Keys already in the new vault are left
# alone. Secret values are piped from one swamp call to the next and never
# printed.
#
# The old vaults are kept: records written before the rename point at them
# (each stored secret is a reference naming its vault), and the workflows
# allow both names for that reason. nox-providers also keeps nox's own
# migrate-signal-<vm> secrets, which aren't copied.
#
# Run it through the serve (`-- --server URL`, with a token that may create
# vaults, read the old ones and write the new ones), or with a local swamp in
# the serve's repo (its env unset) and then restart the serve: a serve reads
# vault configs when it starts, and `swamp serve reload` doesn't re-read them,
# so until then its runs fail with "Vault 'vm-keys' not found". Serve grants
# are per vault: give whoever had a grant on an old vault the same grant on its
# new one.
set -eu

die() {
	echo "vault-rename: $*" >&2
	exit 1
}

REPO_DIR=""
DRY=false
while [ $# -gt 0 ]; do
	case $1 in
	--repo-dir)
		[ $# -ge 2 ] || die "--repo-dir needs a directory"
		REPO_DIR=$2
		shift 2
		;;
	--dry-run)
		DRY=true
		shift
		;;
	--)
		shift
		break
		;;
	-h | --help)
		sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'
		exit 0
		;;
	*) die "unknown argument: $1 (see --help)" ;;
	esac
done
command -v jq >/dev/null || die "needs jq"

sw() {
	if [ -n "$REPO_DIR" ]; then
		swamp "$@" --repo-dir "$REPO_DIR" ${EXTRA_ARGS}
	else
		swamp "$@" ${EXTRA_ARGS}
	fi
}
EXTRA_ARGS="$*"

# keys OLD: the vault's key names, one per line (nothing when it has none)
keys() {
	sw vault list-keys "$1" --json | jq -r '.secretKeys[]?'
}

copied=0
for pair in nox-vm-keys:vm-keys nox-gateway:gateway nox-providers:providers; do
	old=${pair%%:*}
	new=${pair#*:}
	if ! oldinfo=$(sw vault get "$old" --json 2>/dev/null); then
		echo "$old: not here, nothing to copy"
		continue
	fi
	if newinfo=$(sw vault get "$new" --json 2>/dev/null); then
		:
	else
		newinfo=""
		type=$(printf '%s' "$oldinfo" | jq -r .type)
		if [ "$type" != local_encryption ]; then
			die "$new doesn't exist and $old is a $type vault: create $new by hand (swamp vault create $type $new --config ...), then run this again"
		fi
		if $DRY; then
			echo "$new: would be created (local_encryption)"
		else
			sw vault create local_encryption "$new" --json >/dev/null
			echo "$new: created (local_encryption)"
			newinfo=created
		fi
	fi
	have=""
	[ -n "$newinfo" ] && have=$(keys "$new")
	n=0
	for key in $(keys "$old"); do
		if printf '%s\n' "$have" | grep -qxF -- "$key"; then
			continue
		fi
		case $old/$key in
		# nox's own, short-lived: they stay where nox's UI writes them.
		nox-providers/migrate-signal-*) continue ;;
		esac
		if $DRY; then
			echo "$old/$key -> $new: would be copied"
		else
			sw vault read-secret "$old" "$key" --yes --json | jq -j .value |
				sw vault put "$new" "$key" >/dev/null
		fi
		n=$((n + 1))
	done
	if $DRY; then
		echo "$old -> $new: $n key(s) to copy"
	else
		echo "$old -> $new: $n key(s) copied"
	fi
	copied=$((copied + n))
done
$DRY || echo "done: $copied key(s) copied; the old vaults are kept"
