/**
 * The script the worker behavior runs on the member, the serve the worker
 * enrolls with. It runs swamp's worker and access commands there against the
 * member's own serve, `--server https://localhost:<port>`, with the member's
 * local admin token file, so the member's serve API never has to be
 * reachable from where the behavior runs. swamp runs as the member's service
 * account with only its daemon environment (`env -i`, its paths, its Swamp
 * Club key file and sign-in token file), as `runuser` when the login is
 * root.
 *
 * Called as `/bin/sh -c <script> swamp-worker-member <op> <account>
 * <binary> <server> <token file> <ca> <HOME> <SWAMP_HOME>
 * <SWAMP_CONFIG_DIR> <club file|-> <sign-in file|-> <env file|-> <repo>
 * [args]`.
 *
 * With `-` for the server, swamp works on the serve's own repository (`repo`)
 * as its account, as an operator on that machine does: no admin token and no
 * CA take part. With `-` for the CA alone, the system's roots count.
 *
 * Two kinds of operation:
 *
 * - **Metadata** (`version`, `tokens`, `workers`, `servers`, `revoke`,
 *   `revoke-server`) go through `@swamp/ssh` `exec`, which records the output
 *   verbatim. They print one JSON value and exit 0; a refusal is
 *   `{"error": <word>}`.
 * - **Secret sources** (`create`, `reveal`, `mint-server`, `reveal-server`)
 *   never go through `@swamp/ssh`: they are the `member` source of serve's
 *   secret delivery (../serve/deliver.ts `capture`), run over `ssh` itself.
 *   Their standard output is the token and its newline, nothing else; on any
 *   failure they print nothing and exit 1.
 */
// `\${` stands for `${`, which a template literal would interpolate.
/** Arguments, the member's swamp as its account, and reply helpers. */
const prelude = String.raw`set -eu
op=$1 acct=$2 bin=$3 server=$4 tokfile=$5 ca=$6 home=$7 shome=$8 cdir=$9
shift 9
club=$1 signin=$2 envfile=$3 repo=$4
shift 4
exec 2>/dev/null
cd /
umask 077
fail() { printf '{"error":"%s"}\n' "$1"; exit 0; }
die() { exit 1; }
as() {
  if [ "$(id -un)" = "$acct" ]; then "$@"
  elif [ "$(id -u)" = 0 ]; then runuser -u "$acct" -- "$@"
  else return 97
  fi
}
var() { sed -n "s/^$1=//p" "$envfile" | sed -e 's/^"\(.*\)"$/\1/' | tail -n 1; }
sw() {
  if [ "$server" = - ]; then set -- "$@" --repo-dir "$repo"
  else
    set -- "$@" --server "$server" --token-file "$tokfile"
    [ "$ca" = - ] || set -- "$@" --ca-cert "$ca"
  fi
  # The env file may be root's alone: its two values go on descriptor 3,
  # never in an argument.
  key= sign=
  if [ "$envfile" != - ]; then
    key=$(var SWAMP_API_KEY) sign=$(var SWAMP_SIGNIN_TOKEN)
    [ -n "$key" ] || return 97
  fi
  as env -i PATH=/usr/bin:/bin HOME="$home" SWAMP_HOME="$shome" \
    SWAMP_CONFIG_DIR="$cdir" SWAMP_NO_TELEMETRY=1 SWAMP_NO_INBOX_NOTICE=1 \
    /bin/sh -c '
      [ "$1" = - ] || { SWAMP_API_KEY_FILE=$1; export SWAMP_API_KEY_FILE; }
      # The file as serve writes it (an EnvironmentFile line), or the bare
      # token.
      [ "$2" = - ] || { v=$(cat -- "$2") || exit 1
        SWAMP_SIGNIN_TOKEN=\${v#SWAMP_SIGNIN_TOKEN=}; export SWAMP_SIGNIN_TOKEN; }
      IFS= read -r k <&3; IFS= read -r s <&3; exec 3<&-
      [ -z "$k" ] || { SWAMP_API_KEY=$k; export SWAMP_API_KEY; }
      [ -z "$s" ] || { SWAMP_SIGNIN_TOKEN=$s; export SWAMP_SIGNIN_TOKEN; }
      shift 2; exec "$@"' sh "$club" "$signin" "$bin" "$@" --json 3<<EOF
$key
$sign
EOF
}
# swamp, and when it refuses, the error it printed: with --json on its
# standard error, which a success leaves out.
ask() {
  if said=$(sw "$@" 2>"$errs"); then printf '%s\n' "$said"
  else printf '%s\n' "$said"; cat -- "$errs"; return 1
  fi
}
why() {
  case $1 in
  *unauthorized*|*"Access denied"*) fail unauthorized ;;
  *swamp-club.com\ account*) fail not-signed-in ;;
  *) fail "$2" ;;
  esac
}
token() {
  # The "token" field of swamp's JSON reply, alone on its line.
  t=$(printf '%s\n' "$1" |
    sed -n 's/^  "token": "\([A-Za-z0-9._-]\{16,512\}\)",\{0,1\}$/\1/p')
  [ -n "$t" ] || die
  printf '%s\n' "$t"
}
`;

/** The metadata operations: through `@swamp/ssh`. */
export const memberScript =
  (prelude + String.raw`errs=$(mktemp) || fail temporary-file
trap 'rm -f -- "$errs"' EXIT
case $op in
version)
  # version: the serve's swamp, and whether a serve still runs a binary that
  # was replaced since (stale)
  v=$(as "$bin" --version || true)
  v=\${v#swamp }
  case $v in ""|*[!0-9a-z.-]*) v=unknown ;; esac
  stale=false real=$(readlink -f -- "$bin" || printf %s "$bin")
  for p in /proc/[0-9]*; do
    [ "$(readlink "$p/exe" || true)" = "$real (deleted)" ] || continue
    [ "$(tr '\0' '\n' < "$p/cmdline" | sed -n 2p)" != serve ] || stale=true
  done
  printf '{"version":"%s","stale":%s}\n' "$v" "$stale"
  ;;
tokens)
  out=$(ask worker token list) || why "$out" list
  printf '%s\n' "$out"
  ;;
workers)
  out=$(ask worker list --all) || why "$out" list
  printf '%s\n' "$out"
  ;;
servers)
  out=$(ask access token list) || why "$out" list
  printf '%s\n' "$out"
  ;;
revoke)
  # revoke <name>
  if out=$(ask worker token revoke "$1"); then printf '%s\n' "$out"
  else case $out in *"not found"*) printf '{"absent":true}\n' ;; *) why "$out" revoke ;; esac
  fi
  ;;
revoke-server)
  # revoke-server <token name>
  if out=$(ask access token revoke "$1"); then printf '%s\n' "$out"
  else case $out in *"not found"*) printf '{"absent":true}\n' ;; *) why "$out" revoke ;; esac
  fi
  ;;
*) fail operation ;;
esac
`).replaceAll("\\${", "${");

/**
 * The secret sources: only through serve's delivery. serve's `capture`
 * takes one-line arguments, so this script goes as one base64 argument
 * ({@link memberSecretArgv}).
 */
export const memberSecretScript = (prelude + String.raw`case $op in
create)
  # create <name> <duration> [<label>...]: a single-enrollment token
  name=$1 dur=$2; shift 2
  for l in "$@"; do set -- "$@" --label "$l"; shift; done
  out=$(sw worker token create "$name" --max-enrollments 1 --duration "$dur" "$@") || die
  token "$out"
  ;;
reveal)
  # reveal <name>: the token's current credential, while it is not expired
  out=$(sw worker token reveal "$1" --yes) || die
  printf '%s\n' "$out" | grep -q '^  "expired": false,\{0,1\}$' || die
  token "$out"
  ;;
mint-server)
  # mint-server <token name> <principal> <duration>
  sw access token mint "$1" --principal "$2" --duration "$3" >/dev/null || die
  out=$(sw access token reveal "$1" --yes) || die
  token "$out"
  ;;
reveal-server)
  # reveal-server <token name>
  out=$(sw access token reveal "$1" --yes) || die
  token "$out"
  ;;
*) die ;;
esac
`).replaceAll("\\${", "${");

/** A script without its comment lines and indentation. */
export const packed = (script: string) =>
  script.replace(/^[ ]+/gm, "").replace(/^#.*\n/gm, "");

/** The argv that runs {@link memberSecretScript} with these arguments. */
export function memberSecretArgv(args: string[]) {
  const bytes = new TextEncoder().encode(packed(memberSecretScript));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return [
    "/bin/sh",
    "-c",
    'eval "$(printf %s "$0" | base64 -d)"',
    btoa(binary),
    ...args,
  ];
}

/** The operations whose output is a secret: only through serve's delivery. */
export const secretOps = [
  "create",
  "reveal",
  "mint-server",
  "reveal-server",
] as const;
