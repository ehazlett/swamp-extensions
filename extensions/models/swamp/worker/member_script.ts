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
 * <SWAMP_CONFIG_DIR> <club file|-> <sign-in file|-> [args]`.
 *
 * Two kinds of operation:
 *
 * - **Metadata** (`tokens`, `workers`, `servers`, `rotate`, `revoke`,
 *   `revoke-server`) go through `@swamp/ssh` `exec`, which records the output
 *   verbatim. They print one JSON value and exit 0; a refusal is
 *   `{"error": <word>}`. `rotate` keeps swamp's reply, which holds the new
 *   token, in a shell variable and prints only its expiry and counts.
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
club=$1 signin=$2
shift 2
exec 2>/dev/null
cd /
umask 077
fail() { printf '{"error":"%s"}\n' "$1"; exit 0; }
die() { exit 1; }
sw() {
  set -- env -i PATH=/usr/bin:/bin HOME="$home" SWAMP_HOME="$shome" \
    SWAMP_CONFIG_DIR="$cdir" SWAMP_NO_TELEMETRY=1 SWAMP_NO_INBOX_NOTICE=1 \
    /bin/sh -c '
      [ "$1" = - ] || { SWAMP_API_KEY_FILE=$1; export SWAMP_API_KEY_FILE; }
      # The file as serve writes it (an EnvironmentFile line), or the bare
      # token.
      [ "$2" = - ] || { v=$(cat -- "$2") || exit 1
        SWAMP_SIGNIN_TOKEN=\${v#SWAMP_SIGNIN_TOKEN=}; export SWAMP_SIGNIN_TOKEN; }
      shift 2; exec "$@"' sh "$club" "$signin" \
    "$bin" "$@" --server "$server" --token-file "$tokfile" --ca-cert "$ca" \
    --json
  if [ "$(id -un)" = "$acct" ]; then "$@"
  elif [ "$(id -u)" = 0 ]; then runuser -u "$acct" -- "$@"
  else return 97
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
field() {
  printf '%s\n' "$1" | sed -n 's/^  "'"$2"'": "\{0,1\}\([A-Za-z0-9:.-]*\)"\{0,1\},\{0,1\}$/\1/p'
}
`;

/** The metadata operations: through `@swamp/ssh`. */
export const memberScript = (prelude + String.raw`case $op in
tokens)
  out=$(sw worker token list) || why "$out" list
  printf '%s\n' "$out"
  ;;
workers)
  out=$(sw worker list --all) || why "$out" list
  printf '%s\n' "$out"
  ;;
servers)
  out=$(sw access token list) || why "$out" list
  printf '%s\n' "$out"
  ;;
rotate)
  # rotate <name> <duration>
  out=$(sw worker token rotate "$1" --duration "$2") || why "$out" rotate
  d=$(field "$out" delivered)
  case $d in true|false) ;; *) d=false ;; esac
  persisted=$(printf '%s\n' "$out" | grep -c '"persisted": true' || true)
  none=false
  printf '%s\n' "$out" | grep -q '^  "notRotated": \[\],\{0,1\}$' && none=true
  printf '{"expiresAt":"%s","delivered":%s,"persisted":%s,"notRotatedEmpty":%s}\n' \
    "$(field "$out" expiresAt)" "$d" "\${persisted:-0}" "$none"
  out=
  ;;
revoke)
  # revoke <name>
  if out=$(sw worker token revoke "$1"); then printf '%s\n' "$out"
  else case $out in *"not found"*) printf '{"absent":true}\n' ;; *) why "$out" revoke ;; esac
  fi
  ;;
revoke-server)
  # revoke-server <token name>
  if out=$(sw access token revoke "$1"); then printf '%s\n' "$out"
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

/** The argv that runs {@link memberSecretScript} with these arguments. */
export function memberSecretArgv(args: string[]) {
  const bytes = new TextEncoder().encode(memberSecretScript);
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
