#!/bin/sh
# Make the Swamp Club key an Aster Hub shares with its clusters, with the scopes
# they need, and put it into the Hub's vault. Run it on any computer where
# `swamp auth login` signed you in, as an owner or admin of the collective.
#
#   sh club-key.sh --server wss://hub.example.com [--collective <slug>]
#
# The key is never shown, is in no command line and in no file here. An older key
# keeps working until you revoke it.
set -eu
umask 077
SCOPES='serve:*,oauth:manage'
server='' collective='' vault=aster club=member-club signin=member-signin yes=''

say() { printf '%s\n' "$*" >&2; }
die() { say "club-key: $*"; exit 1; }
usage() {
  cat >&2 <<'END'
Usage: sh club-key.sh [options]
  --server <url>        the Hub (without it: the swamp repository you are in)
  --collective <slug>   the collective that owns the key (default: your only one)
  --vault <name>        the Hub's vault (default: aster)
  --club <key>          where the key goes in it (default: member-club)
  --signin <key>        where its sign-in token goes (default: member-signin)
  --yes                 do not ask first
END
}
while [ $# -gt 0 ]; do
  case $1 in
  --yes) yes=1; shift; continue ;;
  -h | --help) usage; exit 0 ;;
  --server | --collective | --vault | --club | --signin) ;;
  *) usage; die "unknown option: $1" ;;
  esac
  [ $# -ge 2 ] || die "$1 needs a value"
  case $1 in
  --server) server=$2 ;;
  --collective) collective=$2 ;;
  --vault) vault=$2 ;;
  --club) club=$2 ;;
  --signin) signin=$2 ;;
  esac
  shift 2
done
command -v swamp >/dev/null || die "swamp is not installed"

# Your own sign-in makes the key: a key that is set would be used instead.
unset SWAMP_API_KEY SWAMP_API_KEY_FILE SWAMP_SIGNIN_TOKEN
hub() { if [ -n "$server" ]; then "$@" --server "$server"; else "$@"; fi; }
# The first top-level "name": "value" of what swamp printed.
field() { sed -n "s/^  \"$1\": \"\([^\"]*\)\",\{0,1\}\$/\1/p" | head -n 1; }

me=$(swamp auth whoami --json 2>/dev/null) || me=
[ -n "$(printf '%s\n' "$me" | field username)" ] ||
  die "sign in first: swamp auth login"
if [ -z "$collective" ]; then
  mine=$(printf '%s\n' "$me" |
    sed -n '/^  "collectives": \[/,/^  \]/s/^    "\([^"]*\)",\{0,1\}$/\1/p')
  case $(printf '%s\n' "$mine" | grep -c .) in
  1) collective=$mine ;;
  0) die "you are in no collective: make one at swamp-club.com" ;;
  *) die "name one with --collective:" $mine ;;
  esac
fi
# Before a key is made: the Hub answers, lets you in, and has the vault.
hub swamp vault list-keys "$vault" --json >/dev/null ||
  die "cannot read the names in the vault $vault${server:+ of $server}"

say "This makes a key of $collective with the scopes $SCOPES"
say "and stores it as $vault/$club and $vault/$signin${server:+ on $server}, over what is there."
if [ -z "$yes" ]; then
  [ -t 0 ] || die "nobody to ask: add --yes"
  printf 'Go on? [y/N] ' >&2
  read -r answer
  case $answer in y | Y | yes) ;; *) die "nothing was changed" ;; esac
fi

name=aster-clusters-$(date -u +%Y%m%d-%H%M%S)
made=$(swamp auth token create --collective "$collective" --scopes "$SCOPES" \
  --name "$name" --json) || die "the key was not made"
key=$(printf '%s\n' "$made" | field key)
token=$(printf '%s\n' "$made" | field signinToken)
made=
undo="revoke $name at swamp-club.com or with: swamp auth token revoke"
[ -n "$key" ] && [ -n "$token" ] ||
  die "swamp gave no key and sign-in token to store: $undo"

put() {
  for wait in 2 5 0; do
    printf %s "$2" | hub swamp vault put "$vault" "$1" --yes >/dev/null &&
      return 0
    sleep "$wait"
  done
  return 1
}
put "$club" "$key" || die "the key was not stored: $undo"
# The two belong together: a serve refuses one key with another one's token.
put "$signin" "$token" ||
  die "only half was stored, and no cluster can use it: run this again"
key='' token=''
say "Stored: $name."
say "New clusters use it. One you already have gets it when you give it a public"
say "address, or when you rotate its credentials (Maintenance in Aster). Revoke"
say "the older key once every cluster has the new one."
