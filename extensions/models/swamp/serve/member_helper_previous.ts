/**
 * The member helpers that earlier releases of @ehazlett/swamp/serve shipped,
 * each frozen byte for byte. Members set up by those releases run them:
 * `ensureHelper` recognizes their digests for the member's layout as ours and
 * replaces them with the current helper. Never edit a script here: its digest
 * is the point (member_test.ts pins them).
 */
import {
  bytes,
  defaultUnits,
  digest,
  type Layout,
  memberServer,
} from "./state.ts";

// `\${` stands for `${`, which a template literal would interpolate.
/** 2026.12.19.1 (member_helper.ts at 844d6c1). */
const first = String.raw`#!/bin/sh
# swamp-serve-helper: the member side of @ehazlett/swamp/serve. Generated.
set -u
ROOT=@ROOT@
OWNER=@OWNER@
UNITS=@UNITS@
UNIT=swamp-serve.service
SERVER=@SERVER@
PROBE=user:serve-probe
CLIENT=serve-probe
SMOKE=@ehazlett/swamp/serve-smoke
MEASURE=serve-measure
PATH=$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
exec 2>/dev/null
umask 077
# The login directory is the login user's (0700 for root and for a sudo
# login): the service account's swamp cannot read it, and swamp reads its
# working directory at start.
cd / || exit 1
fail() { printf '{"error":"%s"}\n' "$1"; exit 1; }
[ $# -ge 2 ] || fail usage
SCOPE=$1 op=$2; shift 2
case $SCOPE in *[!0-9a-f]*|'') fail scope ;; esac
[ \${#SCOPE} -eq 64 ] || fail scope
[ "$OWNER" != root ] || fail owner
if [ "$(id -u)" = 0 ]; then ROOTUSER=true; else
  ROOTUSER=false; [ "$(id -un)" = "$OWNER" ] || fail login
fi
# Everything in the private directory runs as the service account.
as() { if $ROOTUSER; then runuser -u "$OWNER" -- "$@"; else "$@"; fi; }
# The account opens the file: as root, a redirect would open it as root.
sum() { s=$(as sha256sum -- "$1") || return 1; printf %s "\${s%% *}"; }
size() { as stat -c %s -- "$1"; }
bool() { if "$@"; then printf true; else printf false; fi; }
# The first JSON value swamp printed: a one-line value, or the lines from an
# opening bracket at column 0 to the closing one. Banners are left out.
json1() {
  awk 'f==0 && /^[[{]/ { f=1; print; if ($0 ~ /^[[{].*[]}]$/) exit; next }
       f==1 { print; if ($0 ~ /^[]}]$/) exit }'
}
# swamp, as the account, in a directory, with the daemon's settings only.
sw() {
  d=$1; shift
  as env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$ROOT" \
    SWAMP_HOME="$ROOT/home" SWAMP_CONFIG_DIR="$ROOT/config" \
    TMPDIR="$ROOT/tmp" SWAMP_API_KEY_FILE="$ROOT/club" \
    SWAMP_NO_TELEMETRY=1 SWAMP_NO_INBOX_NOTICE=1 \
    /bin/sh -c 'set -a; . "$1" || exit 1; set +a; cd "$2" || exit 1; shift 2; exec "$@"' \
    swamp "$ROOT/signin" "$d" "$ROOT/swamp" "$@" </dev/null
}
version() {
  v=$(as env -i HOME="$ROOT" SWAMP_HOME="$ROOT/home" \
    SWAMP_CONFIG_DIR="$ROOT/config" TMPDIR="$ROOT/tmp" SWAMP_NO_TELEMETRY=1 \
    "$1" --version </dev/null) || return 1
  case $v in "swamp "[0-9]*) ;; *) return 1 ;; esac
  case $v in *[!A-Za-z0-9.\ -]*) return 1 ;; esac
  printf %s "$v"
}
# The private directory is this scope's: a real directory, the account's,
# 0700, with this scope written in it.
mine() {
  [ -d "$ROOT" ] && [ ! -L "$ROOT" ] || return 1
  [ "$(stat -c '%U %a' -- "$ROOT")" = "$OWNER 700" ] || return 1
  [ "$(as cat -- "$ROOT/.scope")" = "$SCOPE" ]
}
# One file directly in the private directory, named as serve names them.
inside() {
  case $1 in "$ROOT"/*) ;; *) return 1 ;; esac
  n=\${1#"$ROOT"/}
  case $n in */*|.*|'') return 1 ;; *[!a-z0-9.-]*) return 1 ;; esac
}
flags() {
  [ $# -ge 7 ] && [ "$1 $2 $3 $4 $5 $6 $7" = \
    "--server $SERVER --ca-cert $ROOT/ca --token-file $ROOT/access --json" ]
}
uuid() {
  case $1 in
    [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) return 0 ;;
  esac
  return 1
}
hash64() { case $1 in *[!0-9a-f]*|'') return 1 ;; esac; [ \${#1} -eq 64 ]; }
ok() { printf '{"ok":true}\n'; }

if [ "$op" != inspect ] && [ "$op" != prepare ]; then mine || fail scope; fi
case $op in
inspect)
  # What is installed, without a secret and without writing anything.
  scope=null binary=null ver=null repo=false workflow=null behavior=null
  service=null client=absent token=false hub=null running=false link=unjoined
  if [ -e "$ROOT" ] || [ -L "$ROOT" ]; then
    s=$(as cat -- "$ROOT/.scope" 2>/dev/null) || s=
    if [ -d "$ROOT" ] && [ ! -L "$ROOT" ] && hash64 "$s" &&
      [ "$(stat -c '%U %a' -- "$ROOT")" = "$OWNER 700" ]; then
      scope=\"$s\"
    else
      # Someone else's directory: report a scope that is no one's.
      scope=\"0000000000000000000000000000000000000000000000000000000000000000\"
    fi
  fi
  if [ "$scope" = "\"$SCOPE\"" ]; then
    if [ -f "$ROOT/swamp" ]; then
      binary=\"$(sum "$ROOT/swamp")\"
      v=$(version "$ROOT/swamp") && ver=\"\${v#swamp }\"
    fi
    if [ -d "$ROOT/repo/.swamp" ]; then
      repo=true
      set -- "$ROOT"/repo/workflows/workflow-*.yaml
      if [ $# -eq 1 ] && [ -f "$1" ]; then workflow=\"$(sum "$1")\"; fi
      if [ -f "$ROOT/repo/models/@ehazlett/swamp/measure/$MEASURE.yaml" ] &&
        [ -f "$ROOT/repo/extensions/models/serve/measure.ts" ]; then
        behavior=\"$(sum "$ROOT/repo/extensions/models/serve/measure.ts")\"
      fi
      if [ -f "$ROOT/access" ]; then client=installed
      elif sw "$ROOT/repo" access token list --json | json1 |
        grep -q "^    \"name\": \"$CLIENT\","; then client=minted
      fi
      h=$(as sed -n 's/^  hub: "\(https\{0,1\}:\/\/[A-Za-z0-9.:-]*\)"$/\1/p' \
        "$ROOT/repo/.swamp/serve.yaml" | head -n 1)
      if [ -n "$h" ]; then
        hub=\"$h\"
        l=$(sw "$ROOT/repo" serve hub --json | json1 |
          sed -n 's/^    "state": "\([a-z]*\)",$/\1/p' | head -n 1)
        case $l in joining|joined|unjoined|refused|mismatched) link=$l ;;
          *) link=refused ;; esac
      fi
    fi
    if [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ]; then
      s=$(sha256sum < "$UNITS/$UNIT") && service=\"\${s%% *}\"
    fi
    [ -f "$ROOT/join" ] && token=true
    systemctl is-active --quiet "$UNIT" && running=true
  fi
  printf '{"arch":"%s","os":"%s","scope":%s,"binary":%s,"version":%s,"repo":%s,"workflow":%s,"behavior":%s,"service":%s,"client":"%s","token":%s,"configuredHub":%s,"running":%s,"link":"%s"}\n' \
    "$(uname -m)" "$(uname -s | tr A-Z a-z)" "$scope" "$binary" "$ver" \
    "$repo" "$workflow" "$behavior" "$service" "$client" "$token" "$hub" \
    "$running" "$link"
  ;;
prepare)
  # prepare <owner> 0700: a fresh private directory, nothing else there.
  [ "$*" = "$OWNER 0700" ] || fail arguments
  [ ! -e "$ROOT" ] && [ ! -L "$ROOT" ] || fail exists
  if $ROOTUSER; then
    if ! id -u "$OWNER" >/dev/null 2>&1; then
      useradd --system --user-group --home-dir "$ROOT" --no-create-home \
        --shell /usr/sbin/nologin "$OWNER" || fail useradd
    fi
    mkdir -m 0700 -- "$ROOT" || fail mkdir
    chown "$OWNER:" -- "$ROOT" 2>/dev/null || chown "$OWNER" -- "$ROOT" ||
      fail chown
  else
    mkdir -m 0700 -- "$ROOT" || fail mkdir
  fi
  as /bin/sh -c 'umask 077; mkdir "$1/home" "$1/config" "$1/tmp" &&
    printf %s "$2" > "$1/.scope"' sh "$ROOT" "$SCOPE" || fail prepare
  mine || fail prepare
  ok
  ;;
stat)
  # stat <file>: the metadata of one file in the private directory.
  [ $# -eq 1 ] && inside "$1" || fail arguments
  [ -e "$1" ] || [ -L "$1" ] || fail missing
  set -- $(stat -c '%U %a %h' -- "$1") "$([ -f "$1" ] && [ ! -L "$1" ] && echo true || echo false)"
  m=$2; while [ \${#m} -lt 4 ]; do m=0$m; done
  p=$(stat -c '%U %a' -- "$ROOT")
  pm=\${p#* }; while [ \${#pm} -lt 4 ]; do pm=0$pm; done
  printf '{"owner":"%s","scope":"%s","regular":%s,"mode":"%s","links":%s,"parentOwner":"%s","parentMode":"%s"}\n' \
    "$1" "$SCOPE" "$4" "$m" "$3" "\${p%% *}" "$pm"
  ;;
assemble)
  # assemble <piece>...: the archive, from the pieces in index order.
  [ $# -ge 1 ] || fail arguments
  i=0
  for p in "$@"; do
    [ "$p" = "$ROOT/release.$i" ] && [ -f "$p" ] && [ ! -L "$p" ] ||
      fail arguments
    i=$((i + 1))
  done
  as /bin/sh -c 'umask 077; a=$1; shift; cat -- "$@" > "$a"' sh \
    "$ROOT/release.tar.gz" "$@" || fail assemble
  printf '{"size":%s,"sha256":"%s"}\n' "$(size "$ROOT/release.tar.gz")" \
    "$(sum "$ROOT/release.tar.gz")"
  ;;
extract)
  # extract tar -xOzf <archive> swamp: only swamp, from the checked archive.
  [ "$*" = "tar -xOzf $ROOT/release.tar.gz swamp" ] || fail arguments
  [ "$(as tar -tzf "$ROOT/release.tar.gz")" = swamp ] || fail archive-contents
  as /bin/sh -c 'umask 077; tar -xOzf "$1" swamp > "$2" && chmod 0700 "$2"' \
    sh "$ROOT/release.tar.gz" "$ROOT/swamp.new" || fail extract
  printf '{"size":%s,"sha256":"%s"}\n' "$(size "$ROOT/swamp.new")" \
    "$(sum "$ROOT/swamp.new")"
  ;;
version)
  # version <root>/swamp.new --version
  [ "$*" = "$ROOT/swamp.new --version" ] || fail arguments
  v=$(version "$ROOT/swamp.new") || fail version
  printf '"%s"\n' "$v"
  ;;
activate)
  # activate <binary sha>: the checked binary goes in place.
  [ $# -eq 1 ] && hash64 "$1" || fail arguments
  [ "$(sum "$ROOT/swamp.new")" = "$1" ] || fail binary-digest
  as mv -f -- "$ROOT/swamp.new" "$ROOT/swamp" || fail activate
  as /bin/sh -c 'rm -f -- "$1"/release.*' sh "$ROOT"
  ok
  ;;
repo)
  # repo swamp repo init <root>/repo
  [ "$*" = "swamp repo init $ROOT/repo" ] || fail arguments
  [ ! -e "$ROOT/repo" ] || fail exists
  out=$(sw "$ROOT" repo init repo --tool none --json 2>&1) || {
    case $out in *auth_gate_blocked*|*"swamp-club.com account"*) fail not-signed-in ;; esac
    fail repo-init
  }
  [ -d "$ROOT/repo/.swamp" ] || fail repo-init
  ok
  ;;
install)
  # install workflow|behavior <sha>: the smoke payloads, into the repo.
  [ $# -eq 2 ] && hash64 "$2" || fail arguments
  [ -d "$ROOT/repo/.swamp" ] || fail repo
  [ -f "$ROOT/$1" ] && [ ! -L "$ROOT/$1" ] || fail payload
  [ "$(sum "$ROOT/$1")" = "$2" ] || fail payload-digest
  case $1 in
  workflow)
    id=$(as sed -n 's/^id: \([0-9a-f-]*\)$/\1/p' "$ROOT/workflow" | head -n 1)
    uuid "$id" || fail workflow-id
    as /bin/sh -c 'umask 077; mkdir -p "$2/workflows" &&
      cp -- "$1" "$2/workflows/.new" &&
      mv -f -- "$2/workflows/.new" "$2/workflows/workflow-$3.yaml"' sh \
      "$ROOT/workflow" "$ROOT/repo" "$id" || fail install
    [ "$(sum "$ROOT/repo/workflows/workflow-$id.yaml")" = "$2" ] ||
      fail install
    ;;
  behavior)
    as /bin/sh -c 'umask 077; d=$2/extensions/models/serve; mkdir -p "$d" &&
      cp -- "$1" "$d/.new" && mv -f -- "$d/.new" "$d/measure.ts"' sh \
      "$ROOT/behavior" "$ROOT/repo" || fail install
    [ "$(sum "$ROOT/repo/extensions/models/serve/measure.ts")" = "$2" ] ||
      fail install
    if [ ! -f "$ROOT/repo/models/@ehazlett/swamp/measure/$MEASURE.yaml" ]; then
      sw "$ROOT/repo" behavior create @ehazlett/swamp/measure "$MEASURE" \
        --json >/dev/null || fail behavior-create
    fi
    ;;
  *) fail arguments ;;
  esac
  ok
  ;;
configure)
  # configure "version: 2" swamp-serve.service <unit sha>: serve.yaml
  # version 2 and the checked unit.
  [ $# -eq 3 ] && [ "$1" = "version: 2" ] && [ "$2" = "$UNIT" ] &&
    hash64 "$3" || fail arguments
  [ -d "$ROOT/repo/.swamp" ] || fail repo
  as /bin/sh -c 'umask 077; printf "version: 2\nschedule: false\ndispatch-env-allow: []\n" > "$1.new" &&
    mv -f -- "$1.new" "$1"' sh "$ROOT/repo/.swamp/serve.yaml" || fail serve-yaml
  # Read the unit as the account, check the copy, then put the copy in place.
  [ -d "$UNITS" ] || fail units
  tmp="$UNITS/.$UNIT.new"
  rm -f -- "$tmp"
  as cat -- "$ROOT/unit" > "$tmp" || { rm -f -- "$tmp"; fail unit; }
  s=$(sha256sum < "$tmp")
  [ "\${s%% *}" = "$3" ] || { rm -f -- "$tmp"; fail unit-digest; }
  chmod 0644 -- "$tmp" && mv -f -- "$tmp" "$UNITS/$UNIT" || fail unit
  systemctl daemon-reload || fail daemon-reload
  ok
  ;;
access)
  # access serve-probe: the grants and server tokens, as swamp lists them.
  # A listing holds no token: names, principals, states and times.
  [ "$*" = "$CLIENT" ] || fail arguments
  g=$(sw "$ROOT/repo" access grant list --json | json1) || fail grants
  t=$(sw "$ROOT/repo" access token list --json | json1) || fail tokens
  [ -n "$g" ] && [ -n "$t" ] || fail access
  printf '{"scope":"%s","installed":%s,"grants":%s,"tokens":%s}\n' "$SCOPE" \
    "$(bool test -f "$ROOT/access")" "$g" "$t"
  ;;
grant)
  # grant swamp access grant create --subject user:serve-probe --allow <a> --on <r>
  [ $# -eq 10 ] && [ "$1 $2 $3 $4 $5 $6 $7 $9" = \
    "swamp access grant create --subject $PROBE --allow --on" ] ||
    fail arguments
  case "$8 \${10}" in
    "read access:swamp/federation"|"run,read workflow:$SMOKE"|\
    "run behavior:$MEASURE"|"read data:$MEASURE") ;;
    *) fail arguments ;;
  esac
  sw "$ROOT/repo" access grant create --subject "$PROBE" --allow "$8" \
    --on "\${10}" --json >/dev/null || fail grant
  ok
  ;;
mint)
  # mint swamp access token mint serve-probe --principal user:serve-probe
  [ "$*" = "swamp access token mint $CLIENT --principal $PROBE" ] ||
    fail arguments
  sw "$ROOT/repo" access token mint "$CLIENT" --principal "$PROBE" \
    --json >/dev/null || fail mint
  ok
  ;;
deliver)
  # deliver swamp access token reveal serve-probe --yes --json: the token
  # goes from swamp's output into the client file, on the member only.
  [ "$*" = "swamp access token reveal $CLIENT --yes --json" ] ||
    fail arguments
  [ ! -e "$ROOT/access" ] || fail exists
  out=$(sw "$ROOT/repo" access token reveal "$CLIENT" --yes --json) ||
    fail reveal
  tok=$(printf '%s\n' "$out" | sed -n "s/^  \"token\": \"\($CLIENT\.[A-Za-z0-9_-]*\)\",\{0,1\}$/\1/p" |
    head -n 1)
  out=
  [ -n "$tok" ] || fail reveal
  printf %s "$tok" | as /bin/sh -c 'umask 077; cat > "$1.new" &&
    mv -f -- "$1.new" "$1"' sh "$ROOT/access" || { tok=; fail deliver; }
  tok=
  ok
  ;;
join)
  # join swamp serve hub join <hub> --token-file <root>/join: writes the
  # federation block into serve.yaml. swamp never reads the token here.
  [ $# -eq 7 ] && [ "$1 $2 $3 $4 $6 $7" = \
    "swamp serve hub join --token-file $ROOT/join" ] || fail arguments
  case $5 in
    https://*|http://127.0.0.1:*) ;;
    *) fail arguments ;;
  esac
  case \${5#*://} in *[!A-Za-z0-9.:-]*|'') fail arguments ;; esac
  [ -f "$ROOT/join" ] || fail token
  sw "$ROOT/repo" serve hub join "$5" --token-file "$ROOT/join" \
    --json >/dev/null || fail join
  ok
  ;;
start)
  # start systemctl enable --now swamp-serve.service
  [ "$*" = "systemctl enable --now $UNIT" ] || fail arguments
  systemctl enable --now "$UNIT" >/dev/null || fail start
  # Until the serve answers on TLS with the member's CA.
  i=0
  until curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; do
    i=$((i + 1)); [ "$i" -lt 90 ] || fail not-ready; sleep 1
  done
  ok
  ;;
stop)
  # stop systemctl stop swamp-serve.service: before a new join token, which
  # swamp reads only when the serve starts.
  [ "$*" = "systemctl stop $UNIT" ] || fail arguments
  systemctl stop "$UNIT" >/dev/null || fail stop
  ok
  ;;
probe)
  # probe <flags> serve hub: TLS with the member's CA, the token the client
  # file holds, the running instance and its link to the Hub.
  flags "$@" && [ $# -eq 9 ] && [ "$8 $9" = "serve hub" ] || fail arguments
  ready=$(curl -fsS --max-time 10 --cacert "$ROOT/ca" "$SERVER/ready" |
    tr -d ' \n') || fail tls
  id=$(printf %s "$ready" | sed -n 's/.*"instanceId":"\([0-9a-f-]*\)".*/\1/p')
  uuid "$id" || fail ready
  anon=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
    --cacert "$ROOT/ca" "$SERVER/api/v1/health")
  [ "$anon" = 401 ] || [ "$anon" = 403 ] || fail anonymous
  link=$(sw "$ROOT/repo" serve hub --server "$SERVER" --ca-cert "$ROOT/ca" \
    --token-file "$ROOT/access" --json | json1) || fail hub
  [ "$(printf '%s\n' "$link" | head -n 1)" = "{" ] || fail hub
  started=$(printf '%s\n' "$link" | awk -v id="$id" '
    index($0, "\"instanceId\": \"" id "\"") { f=1; next }
    f && /"startedAt": "/ { sub(/.*"startedAt": "/, ""); sub(/".*/, ""); print; exit }')
  v=$(version "$ROOT/swamp") || fail version
  printf '{"ready":true,"tls":true,"authenticated":true,"version":"%s","instanceId":"%s","startedAt":"%s",\n%s\n' \
    "\${v#swamp }" "$id" "$started" "$(printf '%s\n' "$link" | sed '1d')"
  ;;
remove-join)
  # remove-join: once both sides confirmed the join.
  [ $# -eq 0 ] || fail arguments
  [ -f "$ROOT/join" ] || fail missing
  as rm -f -- "$ROOT/join" || fail remove
  ok
  ;;
member)
  # member <flags> workflow ...: the smoke workflow, through the local serve.
  flags "$@" || fail arguments
  shift 7
  case "$*" in
    "workflow validate $SMOKE") ;;
    "workflow run $SMOKE --input challenge="*" --detach")
      [ $# -eq 6 ] || fail arguments
      c=\${5#challenge=}
      case $c in *[!A-Za-z0-9_-]*|'') fail arguments ;; esac
      [ \${#c} -ge 16 ] && [ \${#c} -le 128 ] || fail arguments
      ;;
    "workflow history get "*)
      [ $# -eq 4 ] && uuid "$4" || fail arguments
      ;;
    *) fail arguments ;;
  esac
  out=$(sw "$ROOT/repo" "$@" --server "$SERVER" --ca-cert "$ROOT/ca" \
    --token-file "$ROOT/access" --json | json1)
  [ -n "$out" ] || fail member
  printf '%s\n' "$out"
  ;;
measure)
  # measure: the machine and boot identity, measured here, as the smoke
  # behavior does: SHA-256 of "<machine-id>\n<boot_id>".
  [ $# -eq 0 ] || fail arguments
  m=$(cat /etc/machine-id) && b=$(cat /proc/sys/kernel/random/boot_id) ||
    fail measure
  case $m in *[!0-9a-f]*|'') fail measure ;; esac
  d=$(printf '%s\n%s' "$m" "$b" | sha256sum)
  printf '{"digest":"%s"}\n' "\${d%% *}"
  ;;
*) fail operation ;;
esac
`.replaceAll("\\${", "${");

/** 2026.12.20.1 to 2026.12.21.2 (member_helper.ts at 12e02c0). */
const second = String.raw`#!/bin/sh
# swamp-serve-helper: the member side of @ehazlett/swamp/serve. Generated.
set -u
ROOT=@ROOT@
OWNER=@OWNER@
UNITS=@UNITS@
UNIT=swamp-serve.service
SERVER=@SERVER@
PROBE=user:serve-probe
CLIENT=serve-probe
ADMIN=user:serve-admin
ADMINTOKEN=serve-admin
SMOKE=@ehazlett/swamp/serve-smoke
MEASURE=serve-measure
PATH=$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
exec 2>/dev/null
umask 077
# The login directory is the login user's (0700 for root and for a sudo
# login): the service account's swamp cannot read it, and swamp reads its
# working directory at start.
cd / || exit 1
fail() { printf '{"error":"%s"}\n' "$1"; exit 1; }
[ $# -ge 2 ] || fail usage
SCOPE=$1 op=$2; shift 2
case $SCOPE in *[!0-9a-f]*|'') fail scope ;; esac
[ \${#SCOPE} -eq 64 ] || fail scope
[ "$OWNER" != root ] || fail owner
if [ "$(id -u)" = 0 ]; then ROOTUSER=true; else
  ROOTUSER=false; [ "$(id -un)" = "$OWNER" ] || fail login
fi
# Everything in the private directory runs as the service account.
as() { if $ROOTUSER; then runuser -u "$OWNER" -- "$@"; else "$@"; fi; }
# The account opens the file: as root, a redirect would open it as root.
sum() { s=$(as sha256sum -- "$1") || return 1; printf %s "\${s%% *}"; }
size() { as stat -c %s -- "$1"; }
bool() { if "$@"; then printf true; else printf false; fi; }
# The first JSON value swamp printed: a one-line value, or the lines from an
# opening bracket at column 0 to the closing one. Banners are left out.
json1() {
  awk 'f==0 && /^[[{]/ { f=1; print; if ($0 ~ /^[[{].*[]}]$/) exit; next }
       f==1 { print; if ($0 ~ /^[]}]$/) exit }'
}
# swamp, as the account, in a directory, with the daemon's settings only.
sw() {
  d=$1; shift
  as env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$ROOT" \
    SWAMP_HOME="$ROOT/home" SWAMP_CONFIG_DIR="$ROOT/config" \
    TMPDIR="$ROOT/tmp" SWAMP_API_KEY_FILE="$ROOT/club" \
    SWAMP_NO_TELEMETRY=1 SWAMP_NO_INBOX_NOTICE=1 \
    /bin/sh -c 'set -a; . "$1" || exit 1; set +a; cd "$2" || exit 1; shift 2; exec "$@"' \
    swamp "$ROOT/signin" "$d" "$ROOT/swamp" "$@" </dev/null
}
version() {
  v=$(as env -i HOME="$ROOT" SWAMP_HOME="$ROOT/home" \
    SWAMP_CONFIG_DIR="$ROOT/config" TMPDIR="$ROOT/tmp" SWAMP_NO_TELEMETRY=1 \
    "$1" --version </dev/null) || return 1
  case $v in "swamp "[0-9]*) ;; *) return 1 ;; esac
  case $v in *[!A-Za-z0-9.\ -]*) return 1 ;; esac
  printf %s "$v"
}
# The private directory is this scope's: a real directory, the account's,
# 0700, with this scope written in it.
mine() {
  [ -d "$ROOT" ] && [ ! -L "$ROOT" ] || return 1
  [ "$(stat -c '%U %a' -- "$ROOT")" = "$OWNER 700" ] || return 1
  [ "$(as cat -- "$ROOT/.scope")" = "$SCOPE" ]
}
# One file directly in the private directory, named as serve names them.
inside() {
  case $1 in "$ROOT"/*) ;; *) return 1 ;; esac
  n=\${1#"$ROOT"/}
  case $n in */*|.*|'') return 1 ;; *[!a-z0-9.-]*) return 1 ;; esac
}
flags() {
  [ $# -ge 7 ] && [ "$1 $2 $3 $4 $5 $6 $7" = \
    "--server $SERVER --ca-cert $ROOT/ca --token-file $ROOT/access --json" ]
}
uuid() {
  case $1 in
    [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) return 0 ;;
  esac
  return 1
}
hash64() { case $1 in *[!0-9a-f]*|'') return 1 ;; esac; [ \${#1} -eq 64 ]; }
ok() { printf '{"ok":true}\n'; }

if [ "$op" != inspect ] && [ "$op" != prepare ]; then mine || fail scope; fi
case $op in
inspect)
  # What is installed, without a secret and without writing anything.
  scope=null binary=null ver=null repo=false workflow=null behavior=null
  service=null client=absent token=false hub=null running=false link=unjoined
  listen=null admin=false
  if [ -e "$ROOT" ] || [ -L "$ROOT" ]; then
    s=$(as cat -- "$ROOT/.scope" 2>/dev/null) || s=
    if [ -d "$ROOT" ] && [ ! -L "$ROOT" ] && hash64 "$s" &&
      [ "$(stat -c '%U %a' -- "$ROOT")" = "$OWNER 700" ]; then
      scope=\"$s\"
    else
      # Someone else's directory: report a scope that is no one's.
      scope=\"0000000000000000000000000000000000000000000000000000000000000000\"
    fi
  fi
  if [ "$scope" = "\"$SCOPE\"" ]; then
    if [ -f "$ROOT/swamp" ]; then
      binary=\"$(sum "$ROOT/swamp")\"
      v=$(version "$ROOT/swamp") && ver=\"\${v#swamp }\"
    fi
    if [ -d "$ROOT/repo/.swamp" ]; then
      repo=true
      set -- "$ROOT"/repo/workflows/workflow-*.yaml
      if [ $# -eq 1 ] && [ -f "$1" ]; then workflow=\"$(sum "$1")\"; fi
      if [ -f "$ROOT/repo/models/@ehazlett/swamp/measure/$MEASURE.yaml" ] &&
        [ -f "$ROOT/repo/extensions/models/serve/measure.ts" ]; then
        behavior=\"$(sum "$ROOT/repo/extensions/models/serve/measure.ts")\"
      fi
      if [ -f "$ROOT/access" ]; then client=installed
      elif sw "$ROOT/repo" access token list --json | json1 |
        grep -q "^    \"name\": \"$CLIENT\","; then client=minted
      fi
      h=$(as sed -n 's/^  hub: "\(https\{0,1\}:\/\/[A-Za-z0-9.:-]*\)"$/\1/p' \
        "$ROOT/repo/.swamp/serve.yaml" | head -n 1)
      if [ -n "$h" ]; then
        hub=\"$h\"
        l=$(sw "$ROOT/repo" serve hub --json | json1 |
          sed -n 's/^    "state": "\([a-z]*\)",$/\1/p' | head -n 1)
        case $l in joining|joined|unjoined|refused|mismatched) link=$l ;;
          *) link=refused ;; esac
      fi
    fi
    if [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ]; then
      s=$(sha256sum < "$UNITS/$UNIT") && service=\"\${s%% *}\"
      # The worker-facing address the unit names, if any.
      a=$(sed -n 's/^ExecStart=.* --trusted-hosts \([0-9.]*\) .*$/\1/p' \
        "$UNITS/$UNIT" | head -n 1)
      [ -n "$a" ] && listen=\"$a\"
    fi
    [ -f "$ROOT/admin" ] && admin=true
    [ -f "$ROOT/join" ] && token=true
    systemctl is-active --quiet "$UNIT" && running=true
  fi
  printf '{"arch":"%s","os":"%s","scope":%s,"binary":%s,"version":%s,"repo":%s,"workflow":%s,"behavior":%s,"service":%s,"client":"%s","token":%s,"configuredHub":%s,"running":%s,"link":"%s","listen":%s,"admin":%s}\n' \
    "$(uname -m)" "$(uname -s | tr A-Z a-z)" "$scope" "$binary" "$ver" \
    "$repo" "$workflow" "$behavior" "$service" "$client" "$token" "$hub" \
    "$running" "$link" "$listen" "$admin"
  ;;
prepare)
  # prepare <owner> 0700: a fresh private directory, nothing else there.
  [ "$*" = "$OWNER 0700" ] || fail arguments
  [ ! -e "$ROOT" ] && [ ! -L "$ROOT" ] || fail exists
  if $ROOTUSER; then
    if ! id -u "$OWNER" >/dev/null 2>&1; then
      useradd --system --user-group --home-dir "$ROOT" --no-create-home \
        --shell /usr/sbin/nologin "$OWNER" || fail useradd
    fi
    mkdir -m 0700 -- "$ROOT" || fail mkdir
    chown "$OWNER:" -- "$ROOT" 2>/dev/null || chown "$OWNER" -- "$ROOT" ||
      fail chown
  else
    mkdir -m 0700 -- "$ROOT" || fail mkdir
  fi
  as /bin/sh -c 'umask 077; mkdir "$1/home" "$1/config" "$1/tmp" &&
    printf %s "$2" > "$1/.scope"' sh "$ROOT" "$SCOPE" || fail prepare
  mine || fail prepare
  ok
  ;;
stat)
  # stat <file>: the metadata of one file in the private directory.
  [ $# -eq 1 ] && inside "$1" || fail arguments
  [ -e "$1" ] || [ -L "$1" ] || fail missing
  set -- $(stat -c '%U %a %h' -- "$1") "$([ -f "$1" ] && [ ! -L "$1" ] && echo true || echo false)"
  m=$2; while [ \${#m} -lt 4 ]; do m=0$m; done
  p=$(stat -c '%U %a' -- "$ROOT")
  pm=\${p#* }; while [ \${#pm} -lt 4 ]; do pm=0$pm; done
  printf '{"owner":"%s","scope":"%s","regular":%s,"mode":"%s","links":%s,"parentOwner":"%s","parentMode":"%s"}\n' \
    "$1" "$SCOPE" "$4" "$m" "$3" "\${p%% *}" "$pm"
  ;;
assemble)
  # assemble <piece>...: the archive, from the pieces in index order.
  [ $# -ge 1 ] || fail arguments
  i=0
  for p in "$@"; do
    [ "$p" = "$ROOT/release.$i" ] && [ -f "$p" ] && [ ! -L "$p" ] ||
      fail arguments
    i=$((i + 1))
  done
  as /bin/sh -c 'umask 077; a=$1; shift; cat -- "$@" > "$a"' sh \
    "$ROOT/release.tar.gz" "$@" || fail assemble
  printf '{"size":%s,"sha256":"%s"}\n' "$(size "$ROOT/release.tar.gz")" \
    "$(sum "$ROOT/release.tar.gz")"
  ;;
extract)
  # extract tar -xOzf <archive> swamp: only swamp, from the checked archive.
  [ "$*" = "tar -xOzf $ROOT/release.tar.gz swamp" ] || fail arguments
  [ "$(as tar -tzf "$ROOT/release.tar.gz")" = swamp ] || fail archive-contents
  as /bin/sh -c 'umask 077; tar -xOzf "$1" swamp > "$2" && chmod 0700 "$2"' \
    sh "$ROOT/release.tar.gz" "$ROOT/swamp.new" || fail extract
  printf '{"size":%s,"sha256":"%s"}\n' "$(size "$ROOT/swamp.new")" \
    "$(sum "$ROOT/swamp.new")"
  ;;
version)
  # version <root>/swamp.new --version
  [ "$*" = "$ROOT/swamp.new --version" ] || fail arguments
  v=$(version "$ROOT/swamp.new") || fail version
  printf '"%s"\n' "$v"
  ;;
activate)
  # activate <binary sha>: the checked binary goes in place.
  [ $# -eq 1 ] && hash64 "$1" || fail arguments
  [ "$(sum "$ROOT/swamp.new")" = "$1" ] || fail binary-digest
  as mv -f -- "$ROOT/swamp.new" "$ROOT/swamp" || fail activate
  as /bin/sh -c 'rm -f -- "$1"/release.*' sh "$ROOT"
  ok
  ;;
repo)
  # repo swamp repo init <root>/repo
  [ "$*" = "swamp repo init $ROOT/repo" ] || fail arguments
  [ ! -e "$ROOT/repo" ] || fail exists
  out=$(sw "$ROOT" repo init repo --tool none --json 2>&1) || {
    case $out in *auth_gate_blocked*|*"swamp-club.com account"*) fail not-signed-in ;; esac
    fail repo-init
  }
  [ -d "$ROOT/repo/.swamp" ] || fail repo-init
  ok
  ;;
install)
  # install workflow|behavior <sha>: the smoke payloads, into the repo.
  [ $# -eq 2 ] && hash64 "$2" || fail arguments
  [ -d "$ROOT/repo/.swamp" ] || fail repo
  [ -f "$ROOT/$1" ] && [ ! -L "$ROOT/$1" ] || fail payload
  [ "$(sum "$ROOT/$1")" = "$2" ] || fail payload-digest
  case $1 in
  workflow)
    id=$(as sed -n 's/^id: \([0-9a-f-]*\)$/\1/p' "$ROOT/workflow" | head -n 1)
    uuid "$id" || fail workflow-id
    as /bin/sh -c 'umask 077; mkdir -p "$2/workflows" &&
      cp -- "$1" "$2/workflows/.new" &&
      mv -f -- "$2/workflows/.new" "$2/workflows/workflow-$3.yaml"' sh \
      "$ROOT/workflow" "$ROOT/repo" "$id" || fail install
    [ "$(sum "$ROOT/repo/workflows/workflow-$id.yaml")" = "$2" ] ||
      fail install
    ;;
  behavior)
    as /bin/sh -c 'umask 077; d=$2/extensions/models/serve; mkdir -p "$d" &&
      cp -- "$1" "$d/.new" && mv -f -- "$d/.new" "$d/measure.ts"' sh \
      "$ROOT/behavior" "$ROOT/repo" || fail install
    [ "$(sum "$ROOT/repo/extensions/models/serve/measure.ts")" = "$2" ] ||
      fail install
    if [ ! -f "$ROOT/repo/models/@ehazlett/swamp/measure/$MEASURE.yaml" ]; then
      sw "$ROOT/repo" behavior create @ehazlett/swamp/measure "$MEASURE" \
        --json >/dev/null || fail behavior-create
    fi
    ;;
  *) fail arguments ;;
  esac
  ok
  ;;
configure)
  # configure "version: 2" swamp-serve.service <unit sha>: serve.yaml
  # version 2 and the checked unit.
  [ $# -eq 3 ] && [ "$1" = "version: 2" ] && [ "$2" = "$UNIT" ] &&
    hash64 "$3" || fail arguments
  [ -d "$ROOT/repo/.swamp" ] || fail repo
  as /bin/sh -c 'umask 077; printf "version: 2\nschedule: false\ndispatch-env-allow: []\n" > "$1.new" &&
    mv -f -- "$1.new" "$1"' sh "$ROOT/repo/.swamp/serve.yaml" || fail serve-yaml
  # Read the unit as the account, check the copy, then put the copy in place.
  [ -d "$UNITS" ] || fail units
  tmp="$UNITS/.$UNIT.new"
  rm -f -- "$tmp"
  as cat -- "$ROOT/unit" > "$tmp" || { rm -f -- "$tmp"; fail unit; }
  s=$(sha256sum < "$tmp")
  [ "\${s%% *}" = "$3" ] || { rm -f -- "$tmp"; fail unit-digest; }
  chmod 0644 -- "$tmp" && mv -f -- "$tmp" "$UNITS/$UNIT" || fail unit
  systemctl daemon-reload || fail daemon-reload
  ok
  ;;
admin)
  # admin swamp access token mint serve-admin --principal user:serve-admin:
  # the serve's admin token, for local commands through it (worker tokens),
  # made and revealed into the admin file here, on the member only. The
  # serve is stopped: a local mint needs the datastore.
  [ "$*" = "swamp access token mint $ADMINTOKEN --principal $ADMIN" ] ||
    fail arguments
  [ ! -e "$ROOT/admin" ] || fail exists
  ! systemctl is-active --quiet "$UNIT" || fail running
  if ! sw "$ROOT/repo" access token list --json | json1 |
    grep -q "^    \"name\": \"$ADMINTOKEN\","; then
    sw "$ROOT/repo" access token mint "$ADMINTOKEN" --principal "$ADMIN" \
      --json >/dev/null || fail mint
  fi
  out=$(sw "$ROOT/repo" access token reveal "$ADMINTOKEN" --yes --json) ||
    fail reveal
  tok=$(printf '%s\n' "$out" | sed -n "s/^  \"token\": \"\($ADMINTOKEN\.[A-Za-z0-9_-]*\)\",\{0,1\}$/\1/p" |
    head -n 1)
  out=
  [ -n "$tok" ] || fail reveal
  printf %s "$tok" | as /bin/sh -c 'umask 077; cat > "$1.new" &&
    mv -f -- "$1.new" "$1"' sh "$ROOT/admin" || { tok=; fail deliver; }
  tok=
  ok
  ;;
reconfigure)
  # reconfigure swamp-serve.service <unit sha>: an installed serve's unit
  # replaced in place (its listener, remote-only), and a running serve
  # restarted with it and with the repo as it is now. serve.yaml, with the
  # Hub link in it, stays as it is.
  [ $# -eq 2 ] && [ "$1" = "$UNIT" ] && hash64 "$2" || fail arguments
  [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    fail not-installed
  tmp="$UNITS/.$UNIT.new"
  rm -f -- "$tmp"
  as cat -- "$ROOT/unit" > "$tmp" || { rm -f -- "$tmp"; fail unit; }
  s=$(sha256sum < "$tmp")
  [ "\${s%% *}" = "$2" ] || { rm -f -- "$tmp"; fail unit-digest; }
  chmod 0644 -- "$tmp" && mv -f -- "$tmp" "$UNITS/$UNIT" || fail unit
  systemctl daemon-reload || fail daemon-reload
  if systemctl is-active --quiet "$UNIT"; then
    systemctl restart "$UNIT" >/dev/null || fail restart
    i=0
    until curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; do
      i=$((i + 1)); [ "$i" -lt 90 ] || fail not-ready; sleep 1
    done
  fi
  ok
  ;;
access)
  # access serve-probe: the grants and server tokens, as swamp lists them.
  # A listing holds no token: names, principals, states and times.
  [ "$*" = "$CLIENT" ] || fail arguments
  g=$(sw "$ROOT/repo" access grant list --json | json1) || fail grants
  t=$(sw "$ROOT/repo" access token list --json | json1) || fail tokens
  [ -n "$g" ] && [ -n "$t" ] || fail access
  printf '{"scope":"%s","installed":%s,"grants":%s,"tokens":%s}\n' "$SCOPE" \
    "$(bool test -f "$ROOT/access")" "$g" "$t"
  ;;
grant)
  # grant swamp access grant create --subject user:serve-probe --allow <a> --on <r>
  [ $# -eq 10 ] && [ "$1 $2 $3 $4 $5 $6 $7 $9" = \
    "swamp access grant create --subject $PROBE --allow --on" ] ||
    fail arguments
  case "$8 \${10}" in
    "read access:swamp/federation"|"run,read workflow:$SMOKE"|\
    "run behavior:$MEASURE"|"read data:$MEASURE") ;;
    *) fail arguments ;;
  esac
  sw "$ROOT/repo" access grant create --subject "$PROBE" --allow "$8" \
    --on "\${10}" --json >/dev/null || fail grant
  ok
  ;;
mint)
  # mint swamp access token mint serve-probe --principal user:serve-probe
  [ "$*" = "swamp access token mint $CLIENT --principal $PROBE" ] ||
    fail arguments
  sw "$ROOT/repo" access token mint "$CLIENT" --principal "$PROBE" \
    --json >/dev/null || fail mint
  ok
  ;;
deliver)
  # deliver swamp access token reveal serve-probe --yes --json: the token
  # goes from swamp's output into the client file, on the member only.
  [ "$*" = "swamp access token reveal $CLIENT --yes --json" ] ||
    fail arguments
  [ ! -e "$ROOT/access" ] || fail exists
  out=$(sw "$ROOT/repo" access token reveal "$CLIENT" --yes --json) ||
    fail reveal
  tok=$(printf '%s\n' "$out" | sed -n "s/^  \"token\": \"\($CLIENT\.[A-Za-z0-9_-]*\)\",\{0,1\}$/\1/p" |
    head -n 1)
  out=
  [ -n "$tok" ] || fail reveal
  printf %s "$tok" | as /bin/sh -c 'umask 077; cat > "$1.new" &&
    mv -f -- "$1.new" "$1"' sh "$ROOT/access" || { tok=; fail deliver; }
  tok=
  ok
  ;;
join)
  # join swamp serve hub join <hub> --token-file <root>/join: writes the
  # federation block into serve.yaml. swamp never reads the token here.
  [ $# -eq 7 ] && [ "$1 $2 $3 $4 $6 $7" = \
    "swamp serve hub join --token-file $ROOT/join" ] || fail arguments
  case $5 in
    https://*|http://127.0.0.1:*) ;;
    *) fail arguments ;;
  esac
  case \${5#*://} in *[!A-Za-z0-9.:-]*|'') fail arguments ;; esac
  [ -f "$ROOT/join" ] || fail token
  sw "$ROOT/repo" serve hub join "$5" --token-file "$ROOT/join" \
    --json >/dev/null || fail join
  ok
  ;;
start)
  # start systemctl enable --now swamp-serve.service
  [ "$*" = "systemctl enable --now $UNIT" ] || fail arguments
  systemctl enable --now "$UNIT" >/dev/null || fail start
  # Until the serve answers on TLS with the member's CA.
  i=0
  until curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; do
    i=$((i + 1)); [ "$i" -lt 90 ] || fail not-ready; sleep 1
  done
  ok
  ;;
stop)
  # stop systemctl stop swamp-serve.service: before a new join token, which
  # swamp reads only when the serve starts.
  [ "$*" = "systemctl stop $UNIT" ] || fail arguments
  systemctl stop "$UNIT" >/dev/null || fail stop
  ok
  ;;
probe)
  # probe <flags> serve hub: TLS with the member's CA, the token the client
  # file holds, the running instance and its link to the Hub.
  flags "$@" && [ $# -eq 9 ] && [ "$8 $9" = "serve hub" ] || fail arguments
  ready=$(curl -fsS --max-time 10 --cacert "$ROOT/ca" "$SERVER/ready" |
    tr -d ' \n') || fail tls
  id=$(printf %s "$ready" | sed -n 's/.*"instanceId":"\([0-9a-f-]*\)".*/\1/p')
  uuid "$id" || fail ready
  anon=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
    --cacert "$ROOT/ca" "$SERVER/api/v1/health")
  [ "$anon" = 401 ] || [ "$anon" = 403 ] || fail anonymous
  link=$(sw "$ROOT/repo" serve hub --server "$SERVER" --ca-cert "$ROOT/ca" \
    --token-file "$ROOT/access" --json | json1) || fail hub
  [ "$(printf '%s\n' "$link" | head -n 1)" = "{" ] || fail hub
  started=$(printf '%s\n' "$link" | awk -v id="$id" '
    index($0, "\"instanceId\": \"" id "\"") { f=1; next }
    f && /"startedAt": "/ { sub(/.*"startedAt": "/, ""); sub(/".*/, ""); print; exit }')
  v=$(version "$ROOT/swamp") || fail version
  printf '{"ready":true,"tls":true,"authenticated":true,"version":"%s","instanceId":"%s","startedAt":"%s",\n%s\n' \
    "\${v#swamp }" "$id" "$started" "$(printf '%s\n' "$link" | sed '1d')"
  ;;
remove-join)
  # remove-join: once both sides confirmed the join.
  [ $# -eq 0 ] || fail arguments
  [ -f "$ROOT/join" ] || fail missing
  as rm -f -- "$ROOT/join" || fail remove
  ok
  ;;
member)
  # member <flags> workflow ...: the smoke workflow, through the local serve.
  flags "$@" || fail arguments
  shift 7
  case "$*" in
    "workflow validate $SMOKE") ;;
    "workflow run $SMOKE --input challenge="*" --detach")
      # The placed smoke: --input pool=<pool> before --detach.
      [ "$1" = workflow ] && [ "$2" = run ] && [ "$3" = "$SMOKE" ] &&
        [ "$4" = --input ] || fail arguments
      c=\${5#challenge=}
      case $c in *[!A-Za-z0-9_-]*|'') fail arguments ;; esac
      [ \${#c} -ge 16 ] && [ \${#c} -le 128 ] || fail arguments
      if [ $# -eq 8 ]; then
        [ "$6" = --input ] && [ "$8" = --detach ] || fail arguments
        p=\${7#pool=}
        [ "$p" != "$7" ] || fail arguments
        case $p in [A-Za-z0-9]*) ;; *) fail arguments ;; esac
        case $p in *[!A-Za-z0-9._-]*) fail arguments ;; esac
        [ \${#p} -le 63 ] || fail arguments
      else
        [ $# -eq 6 ] && [ "$6" = --detach ] || fail arguments
      fi
      ;;
    "workflow history get "*)
      [ $# -eq 4 ] && uuid "$4" || fail arguments
      ;;
    *) fail arguments ;;
  esac
  out=$(sw "$ROOT/repo" "$@" --server "$SERVER" --ca-cert "$ROOT/ca" \
    --token-file "$ROOT/access" --json | json1)
  [ -n "$out" ] || fail member
  printf '%s\n' "$out"
  ;;
measure)
  # measure: the machine and boot identity, measured here, as the smoke
  # behavior does: SHA-256 of "<machine-id>\n<boot_id>".
  [ $# -eq 0 ] || fail arguments
  m=$(cat /etc/machine-id) && b=$(cat /proc/sys/kernel/random/boot_id) ||
    fail measure
  case $m in *[!0-9a-f]*|'') fail measure ;; esac
  d=$(printf '%s\n%s' "$m" "$b" | sha256sum)
  printf '{"digest":"%s"}\n' "\${d%% *}"
  ;;
*) fail operation ;;
esac
`.replaceAll("\\${", "${");

/** 2026.12.22.1 and 2026.12.22.2 (`version` read as JSON). */
const third = String.raw`#!/bin/sh
# swamp-serve-helper: the member side of @ehazlett/swamp/serve. Generated.
set -u
ROOT=@ROOT@
OWNER=@OWNER@
UNITS=@UNITS@
UNIT=swamp-serve.service
SERVER=@SERVER@
PROBE=user:serve-probe
CLIENT=serve-probe
ADMIN=user:serve-admin
ADMINTOKEN=serve-admin
SMOKE=@ehazlett/swamp/serve-smoke
MEASURE=serve-measure
PATH=$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
exec 2>/dev/null
umask 077
# The login directory is the login user's (0700 for root and for a sudo
# login): the service account's swamp cannot read it, and swamp reads its
# working directory at start.
cd / || exit 1
fail() { printf '{"error":"%s"}\n' "$1"; exit 1; }
[ $# -ge 2 ] || fail usage
SCOPE=$1 op=$2; shift 2
case $SCOPE in *[!0-9a-f]*|'') fail scope ;; esac
[ \${#SCOPE} -eq 64 ] || fail scope
[ "$OWNER" != root ] || fail owner
if [ "$(id -u)" = 0 ]; then ROOTUSER=true; else
  ROOTUSER=false; [ "$(id -un)" = "$OWNER" ] || fail login
fi
# Everything in the private directory runs as the service account.
as() { if $ROOTUSER; then runuser -u "$OWNER" -- "$@"; else "$@"; fi; }
# The account opens the file: as root, a redirect would open it as root.
sum() { s=$(as sha256sum -- "$1") || return 1; printf %s "\${s%% *}"; }
size() { as stat -c %s -- "$1"; }
bool() { if "$@"; then printf true; else printf false; fi; }
# The first JSON value swamp printed: a one-line value, or the lines from an
# opening bracket at column 0 to the closing one. Banners are left out.
json1() {
  awk 'f==0 && /^[[{]/ { f=1; print; if ($0 ~ /^[[{].*[]}]$/) exit; next }
       f==1 { print; if ($0 ~ /^[]}]$/) exit }'
}
# swamp, as the account, in a directory, with the daemon's settings only.
sw() {
  d=$1; shift
  as env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$ROOT" \
    SWAMP_HOME="$ROOT/home" SWAMP_CONFIG_DIR="$ROOT/config" \
    TMPDIR="$ROOT/tmp" SWAMP_API_KEY_FILE="$ROOT/club" \
    SWAMP_NO_TELEMETRY=1 SWAMP_NO_INBOX_NOTICE=1 \
    /bin/sh -c 'set -a; . "$1" || exit 1; set +a; cd "$2" || exit 1; shift 2; exec "$@"' \
    swamp "$ROOT/signin" "$d" "$ROOT/swamp" "$@" </dev/null
}
# "swamp <version>", from "version --json": the pinned swamp takes some four
# times as long, all of it processor time, to answer "--version".
version() {
  v=$(as env -i HOME="$ROOT" SWAMP_HOME="$ROOT/home" \
    SWAMP_CONFIG_DIR="$ROOT/config" TMPDIR="$ROOT/tmp" SWAMP_NO_TELEMETRY=1 \
    "$1" version --json </dev/null) || return 1
  v="swamp $(printf '%s\n' "$v" | json1 |
    sed -n 's/^  "version": "\([^"]*\)",\{0,1\}$/\1/p' | head -n 1)"
  case $v in "swamp "[0-9]*) ;; *) return 1 ;; esac
  case $v in *[!A-Za-z0-9.\ -]*) return 1 ;; esac
  printf %s "$v"
}
# The private directory is this scope's: a real directory, the account's,
# 0700, with this scope written in it.
mine() {
  [ -d "$ROOT" ] && [ ! -L "$ROOT" ] || return 1
  [ "$(stat -c '%U %a' -- "$ROOT")" = "$OWNER 700" ] || return 1
  [ "$(as cat -- "$ROOT/.scope")" = "$SCOPE" ]
}
# One file directly in the private directory, named as serve names them.
inside() {
  case $1 in "$ROOT"/*) ;; *) return 1 ;; esac
  n=\${1#"$ROOT"/}
  case $n in */*|.*|'') return 1 ;; *[!a-z0-9.-]*) return 1 ;; esac
}
flags() {
  [ $# -ge 7 ] && [ "$1 $2 $3 $4 $5 $6 $7" = \
    "--server $SERVER --ca-cert $ROOT/ca --token-file $ROOT/access --json" ]
}
uuid() {
  case $1 in
    [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) return 0 ;;
  esac
  return 1
}
hash64() { case $1 in *[!0-9a-f]*|'') return 1 ;; esac; [ \${#1} -eq 64 ]; }
ok() { printf '{"ok":true}\n'; }

if [ "$op" != inspect ] && [ "$op" != prepare ]; then mine || fail scope; fi
case $op in
inspect)
  # What is installed, without a secret and without writing anything.
  scope=null binary=null ver=null repo=false workflow=null behavior=null
  service=null client=absent token=false hub=null running=false link=unjoined
  listen=null admin=false
  if [ -e "$ROOT" ] || [ -L "$ROOT" ]; then
    s=$(as cat -- "$ROOT/.scope" 2>/dev/null) || s=
    if [ -d "$ROOT" ] && [ ! -L "$ROOT" ] && hash64 "$s" &&
      [ "$(stat -c '%U %a' -- "$ROOT")" = "$OWNER 700" ]; then
      scope=\"$s\"
    else
      # Someone else's directory: report a scope that is no one's.
      scope=\"0000000000000000000000000000000000000000000000000000000000000000\"
    fi
  fi
  if [ "$scope" = "\"$SCOPE\"" ]; then
    if [ -f "$ROOT/swamp" ]; then
      binary=\"$(sum "$ROOT/swamp")\"
      v=$(version "$ROOT/swamp") && ver=\"\${v#swamp }\"
    fi
    if [ -d "$ROOT/repo/.swamp" ]; then
      repo=true
      set -- "$ROOT"/repo/workflows/workflow-*.yaml
      if [ $# -eq 1 ] && [ -f "$1" ]; then workflow=\"$(sum "$1")\"; fi
      if [ -f "$ROOT/repo/models/@ehazlett/swamp/measure/$MEASURE.yaml" ] &&
        [ -f "$ROOT/repo/extensions/models/serve/measure.ts" ]; then
        behavior=\"$(sum "$ROOT/repo/extensions/models/serve/measure.ts")\"
      fi
      if [ -f "$ROOT/access" ]; then client=installed
      elif sw "$ROOT/repo" access token list --json | json1 |
        grep -q "^    \"name\": \"$CLIENT\","; then client=minted
      fi
      h=$(as sed -n 's/^  hub: "\(https\{0,1\}:\/\/[A-Za-z0-9.:-]*\)"$/\1/p' \
        "$ROOT/repo/.swamp/serve.yaml" | head -n 1)
      if [ -n "$h" ]; then
        hub=\"$h\"
        l=$(sw "$ROOT/repo" serve hub --json | json1 |
          sed -n 's/^    "state": "\([a-z]*\)",$/\1/p' | head -n 1)
        case $l in joining|joined|unjoined|refused|mismatched) link=$l ;;
          *) link=refused ;; esac
      fi
    fi
    if [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ]; then
      s=$(sha256sum < "$UNITS/$UNIT") && service=\"\${s%% *}\"
      # The worker-facing address the unit names, if any.
      a=$(sed -n 's/^ExecStart=.* --trusted-hosts \([0-9.]*\) .*$/\1/p' \
        "$UNITS/$UNIT" | head -n 1)
      [ -n "$a" ] && listen=\"$a\"
    fi
    [ -f "$ROOT/admin" ] && admin=true
    [ -f "$ROOT/join" ] && token=true
    systemctl is-active --quiet "$UNIT" && running=true
  fi
  printf '{"arch":"%s","os":"%s","scope":%s,"binary":%s,"version":%s,"repo":%s,"workflow":%s,"behavior":%s,"service":%s,"client":"%s","token":%s,"configuredHub":%s,"running":%s,"link":"%s","listen":%s,"admin":%s}\n' \
    "$(uname -m)" "$(uname -s | tr A-Z a-z)" "$scope" "$binary" "$ver" \
    "$repo" "$workflow" "$behavior" "$service" "$client" "$token" "$hub" \
    "$running" "$link" "$listen" "$admin"
  ;;
prepare)
  # prepare <owner> 0700: a fresh private directory, nothing else there.
  [ "$*" = "$OWNER 0700" ] || fail arguments
  [ ! -e "$ROOT" ] && [ ! -L "$ROOT" ] || fail exists
  if $ROOTUSER; then
    if ! id -u "$OWNER" >/dev/null 2>&1; then
      useradd --system --user-group --home-dir "$ROOT" --no-create-home \
        --shell /usr/sbin/nologin "$OWNER" || fail useradd
    fi
    mkdir -m 0700 -- "$ROOT" || fail mkdir
    chown "$OWNER:" -- "$ROOT" 2>/dev/null || chown "$OWNER" -- "$ROOT" ||
      fail chown
  else
    mkdir -m 0700 -- "$ROOT" || fail mkdir
  fi
  as /bin/sh -c 'umask 077; mkdir "$1/home" "$1/config" "$1/tmp" &&
    printf %s "$2" > "$1/.scope"' sh "$ROOT" "$SCOPE" || fail prepare
  mine || fail prepare
  ok
  ;;
stat)
  # stat <file>: the metadata of one file in the private directory.
  [ $# -eq 1 ] && inside "$1" || fail arguments
  [ -e "$1" ] || [ -L "$1" ] || fail missing
  set -- $(stat -c '%U %a %h' -- "$1") "$([ -f "$1" ] && [ ! -L "$1" ] && echo true || echo false)"
  m=$2; while [ \${#m} -lt 4 ]; do m=0$m; done
  p=$(stat -c '%U %a' -- "$ROOT")
  pm=\${p#* }; while [ \${#pm} -lt 4 ]; do pm=0$pm; done
  printf '{"owner":"%s","scope":"%s","regular":%s,"mode":"%s","links":%s,"parentOwner":"%s","parentMode":"%s"}\n' \
    "$1" "$SCOPE" "$4" "$m" "$3" "\${p%% *}" "$pm"
  ;;
assemble)
  # assemble <piece>...: the archive, from the pieces in index order.
  [ $# -ge 1 ] || fail arguments
  i=0
  for p in "$@"; do
    [ "$p" = "$ROOT/release.$i" ] && [ -f "$p" ] && [ ! -L "$p" ] ||
      fail arguments
    i=$((i + 1))
  done
  as /bin/sh -c 'umask 077; a=$1; shift; cat -- "$@" > "$a"' sh \
    "$ROOT/release.tar.gz" "$@" || fail assemble
  printf '{"size":%s,"sha256":"%s"}\n' "$(size "$ROOT/release.tar.gz")" \
    "$(sum "$ROOT/release.tar.gz")"
  ;;
extract)
  # extract tar -xOzf <archive> swamp: only swamp, from the checked archive.
  [ "$*" = "tar -xOzf $ROOT/release.tar.gz swamp" ] || fail arguments
  [ "$(as tar -tzf "$ROOT/release.tar.gz")" = swamp ] || fail archive-contents
  as /bin/sh -c 'umask 077; tar -xOzf "$1" swamp > "$2" && chmod 0700 "$2"' \
    sh "$ROOT/release.tar.gz" "$ROOT/swamp.new" || fail extract
  printf '{"size":%s,"sha256":"%s"}\n' "$(size "$ROOT/swamp.new")" \
    "$(sum "$ROOT/swamp.new")"
  ;;
version)
  # version <root>/swamp.new --version
  [ "$*" = "$ROOT/swamp.new --version" ] || fail arguments
  v=$(version "$ROOT/swamp.new") || fail version
  printf '"%s"\n' "$v"
  ;;
activate)
  # activate <binary sha>: the checked binary goes in place.
  [ $# -eq 1 ] && hash64 "$1" || fail arguments
  [ "$(sum "$ROOT/swamp.new")" = "$1" ] || fail binary-digest
  as mv -f -- "$ROOT/swamp.new" "$ROOT/swamp" || fail activate
  as /bin/sh -c 'rm -f -- "$1"/release.*' sh "$ROOT"
  ok
  ;;
repo)
  # repo swamp repo init <root>/repo
  [ "$*" = "swamp repo init $ROOT/repo" ] || fail arguments
  [ ! -e "$ROOT/repo" ] || fail exists
  out=$(sw "$ROOT" repo init repo --tool none --json 2>&1) || {
    case $out in *auth_gate_blocked*|*"swamp-club.com account"*) fail not-signed-in ;; esac
    fail repo-init
  }
  [ -d "$ROOT/repo/.swamp" ] || fail repo-init
  ok
  ;;
install)
  # install workflow|behavior <sha>: the smoke payloads, into the repo.
  [ $# -eq 2 ] && hash64 "$2" || fail arguments
  [ -d "$ROOT/repo/.swamp" ] || fail repo
  [ -f "$ROOT/$1" ] && [ ! -L "$ROOT/$1" ] || fail payload
  [ "$(sum "$ROOT/$1")" = "$2" ] || fail payload-digest
  case $1 in
  workflow)
    id=$(as sed -n 's/^id: \([0-9a-f-]*\)$/\1/p' "$ROOT/workflow" | head -n 1)
    uuid "$id" || fail workflow-id
    as /bin/sh -c 'umask 077; mkdir -p "$2/workflows" &&
      cp -- "$1" "$2/workflows/.new" &&
      mv -f -- "$2/workflows/.new" "$2/workflows/workflow-$3.yaml"' sh \
      "$ROOT/workflow" "$ROOT/repo" "$id" || fail install
    [ "$(sum "$ROOT/repo/workflows/workflow-$id.yaml")" = "$2" ] ||
      fail install
    ;;
  behavior)
    as /bin/sh -c 'umask 077; d=$2/extensions/models/serve; mkdir -p "$d" &&
      cp -- "$1" "$d/.new" && mv -f -- "$d/.new" "$d/measure.ts"' sh \
      "$ROOT/behavior" "$ROOT/repo" || fail install
    [ "$(sum "$ROOT/repo/extensions/models/serve/measure.ts")" = "$2" ] ||
      fail install
    if [ ! -f "$ROOT/repo/models/@ehazlett/swamp/measure/$MEASURE.yaml" ]; then
      sw "$ROOT/repo" behavior create @ehazlett/swamp/measure "$MEASURE" \
        --json >/dev/null || fail behavior-create
    fi
    ;;
  *) fail arguments ;;
  esac
  ok
  ;;
configure)
  # configure "version: 2" swamp-serve.service <unit sha>: serve.yaml
  # version 2 and the checked unit.
  [ $# -eq 3 ] && [ "$1" = "version: 2" ] && [ "$2" = "$UNIT" ] &&
    hash64 "$3" || fail arguments
  [ -d "$ROOT/repo/.swamp" ] || fail repo
  as /bin/sh -c 'umask 077; printf "version: 2\nschedule: false\ndispatch-env-allow: []\n" > "$1.new" &&
    mv -f -- "$1.new" "$1"' sh "$ROOT/repo/.swamp/serve.yaml" || fail serve-yaml
  # Read the unit as the account, check the copy, then put the copy in place.
  [ -d "$UNITS" ] || fail units
  tmp="$UNITS/.$UNIT.new"
  rm -f -- "$tmp"
  as cat -- "$ROOT/unit" > "$tmp" || { rm -f -- "$tmp"; fail unit; }
  s=$(sha256sum < "$tmp")
  [ "\${s%% *}" = "$3" ] || { rm -f -- "$tmp"; fail unit-digest; }
  chmod 0644 -- "$tmp" && mv -f -- "$tmp" "$UNITS/$UNIT" || fail unit
  systemctl daemon-reload || fail daemon-reload
  ok
  ;;
admin)
  # admin swamp access token mint serve-admin --principal user:serve-admin:
  # the serve's admin token, for local commands through it (worker tokens),
  # made and revealed into the admin file here, on the member only. The
  # serve is stopped: a local mint needs the datastore.
  [ "$*" = "swamp access token mint $ADMINTOKEN --principal $ADMIN" ] ||
    fail arguments
  [ ! -e "$ROOT/admin" ] || fail exists
  ! systemctl is-active --quiet "$UNIT" || fail running
  if ! sw "$ROOT/repo" access token list --json | json1 |
    grep -q "^    \"name\": \"$ADMINTOKEN\","; then
    sw "$ROOT/repo" access token mint "$ADMINTOKEN" --principal "$ADMIN" \
      --json >/dev/null || fail mint
  fi
  out=$(sw "$ROOT/repo" access token reveal "$ADMINTOKEN" --yes --json) ||
    fail reveal
  tok=$(printf '%s\n' "$out" | sed -n "s/^  \"token\": \"\($ADMINTOKEN\.[A-Za-z0-9_-]*\)\",\{0,1\}$/\1/p" |
    head -n 1)
  out=
  [ -n "$tok" ] || fail reveal
  printf %s "$tok" | as /bin/sh -c 'umask 077; cat > "$1.new" &&
    mv -f -- "$1.new" "$1"' sh "$ROOT/admin" || { tok=; fail deliver; }
  tok=
  ok
  ;;
reconfigure)
  # reconfigure swamp-serve.service <unit sha>: an installed serve's unit
  # replaced in place (its listener, remote-only), and a running serve
  # restarted with it and with the repo as it is now. serve.yaml, with the
  # Hub link in it, stays as it is.
  [ $# -eq 2 ] && [ "$1" = "$UNIT" ] && hash64 "$2" || fail arguments
  [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    fail not-installed
  tmp="$UNITS/.$UNIT.new"
  rm -f -- "$tmp"
  as cat -- "$ROOT/unit" > "$tmp" || { rm -f -- "$tmp"; fail unit; }
  s=$(sha256sum < "$tmp")
  [ "\${s%% *}" = "$2" ] || { rm -f -- "$tmp"; fail unit-digest; }
  chmod 0644 -- "$tmp" && mv -f -- "$tmp" "$UNITS/$UNIT" || fail unit
  systemctl daemon-reload || fail daemon-reload
  if systemctl is-active --quiet "$UNIT"; then
    systemctl restart "$UNIT" >/dev/null || fail restart
    i=0
    until curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; do
      i=$((i + 1)); [ "$i" -lt 90 ] || fail not-ready; sleep 1
    done
  fi
  ok
  ;;
access)
  # access serve-probe: the grants and server tokens, as swamp lists them.
  # A listing holds no token: names, principals, states and times.
  [ "$*" = "$CLIENT" ] || fail arguments
  g=$(sw "$ROOT/repo" access grant list --json | json1) || fail grants
  t=$(sw "$ROOT/repo" access token list --json | json1) || fail tokens
  [ -n "$g" ] && [ -n "$t" ] || fail access
  printf '{"scope":"%s","installed":%s,"grants":%s,"tokens":%s}\n' "$SCOPE" \
    "$(bool test -f "$ROOT/access")" "$g" "$t"
  ;;
grant)
  # grant swamp access grant create --subject user:serve-probe --allow <a> --on <r>
  [ $# -eq 10 ] && [ "$1 $2 $3 $4 $5 $6 $7 $9" = \
    "swamp access grant create --subject $PROBE --allow --on" ] ||
    fail arguments
  case "$8 \${10}" in
    "read access:swamp/federation"|"run,read workflow:$SMOKE"|\
    "run behavior:$MEASURE"|"read data:$MEASURE") ;;
    *) fail arguments ;;
  esac
  sw "$ROOT/repo" access grant create --subject "$PROBE" --allow "$8" \
    --on "\${10}" --json >/dev/null || fail grant
  ok
  ;;
mint)
  # mint swamp access token mint serve-probe --principal user:serve-probe
  [ "$*" = "swamp access token mint $CLIENT --principal $PROBE" ] ||
    fail arguments
  sw "$ROOT/repo" access token mint "$CLIENT" --principal "$PROBE" \
    --json >/dev/null || fail mint
  ok
  ;;
deliver)
  # deliver swamp access token reveal serve-probe --yes --json: the token
  # goes from swamp's output into the client file, on the member only.
  [ "$*" = "swamp access token reveal $CLIENT --yes --json" ] ||
    fail arguments
  [ ! -e "$ROOT/access" ] || fail exists
  out=$(sw "$ROOT/repo" access token reveal "$CLIENT" --yes --json) ||
    fail reveal
  tok=$(printf '%s\n' "$out" | sed -n "s/^  \"token\": \"\($CLIENT\.[A-Za-z0-9_-]*\)\",\{0,1\}$/\1/p" |
    head -n 1)
  out=
  [ -n "$tok" ] || fail reveal
  printf %s "$tok" | as /bin/sh -c 'umask 077; cat > "$1.new" &&
    mv -f -- "$1.new" "$1"' sh "$ROOT/access" || { tok=; fail deliver; }
  tok=
  ok
  ;;
join)
  # join swamp serve hub join <hub> --token-file <root>/join: writes the
  # federation block into serve.yaml. swamp never reads the token here.
  [ $# -eq 7 ] && [ "$1 $2 $3 $4 $6 $7" = \
    "swamp serve hub join --token-file $ROOT/join" ] || fail arguments
  case $5 in
    https://*|http://127.0.0.1:*) ;;
    *) fail arguments ;;
  esac
  case \${5#*://} in *[!A-Za-z0-9.:-]*|'') fail arguments ;; esac
  [ -f "$ROOT/join" ] || fail token
  sw "$ROOT/repo" serve hub join "$5" --token-file "$ROOT/join" \
    --json >/dev/null || fail join
  ok
  ;;
start)
  # start systemctl enable --now swamp-serve.service
  [ "$*" = "systemctl enable --now $UNIT" ] || fail arguments
  systemctl enable --now "$UNIT" >/dev/null || fail start
  # Until the serve answers on TLS with the member's CA.
  i=0
  until curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; do
    i=$((i + 1)); [ "$i" -lt 90 ] || fail not-ready; sleep 1
  done
  ok
  ;;
stop)
  # stop systemctl stop swamp-serve.service: before a new join token, which
  # swamp reads only when the serve starts.
  [ "$*" = "systemctl stop $UNIT" ] || fail arguments
  systemctl stop "$UNIT" >/dev/null || fail stop
  ok
  ;;
probe)
  # probe <flags> serve hub: TLS with the member's CA, the token the client
  # file holds, the running instance and its link to the Hub.
  flags "$@" && [ $# -eq 9 ] && [ "$8 $9" = "serve hub" ] || fail arguments
  ready=$(curl -fsS --max-time 10 --cacert "$ROOT/ca" "$SERVER/ready" |
    tr -d ' \n') || fail tls
  id=$(printf %s "$ready" | sed -n 's/.*"instanceId":"\([0-9a-f-]*\)".*/\1/p')
  uuid "$id" || fail ready
  anon=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
    --cacert "$ROOT/ca" "$SERVER/api/v1/health")
  [ "$anon" = 401 ] || [ "$anon" = 403 ] || fail anonymous
  link=$(sw "$ROOT/repo" serve hub --server "$SERVER" --ca-cert "$ROOT/ca" \
    --token-file "$ROOT/access" --json | json1) || fail hub
  [ "$(printf '%s\n' "$link" | head -n 1)" = "{" ] || fail hub
  started=$(printf '%s\n' "$link" | awk -v id="$id" '
    index($0, "\"instanceId\": \"" id "\"") { f=1; next }
    f && /"startedAt": "/ { sub(/.*"startedAt": "/, ""); sub(/".*/, ""); print; exit }')
  v=$(version "$ROOT/swamp") || fail version
  printf '{"ready":true,"tls":true,"authenticated":true,"version":"%s","instanceId":"%s","startedAt":"%s",\n%s\n' \
    "\${v#swamp }" "$id" "$started" "$(printf '%s\n' "$link" | sed '1d')"
  ;;
remove-join)
  # remove-join: once both sides confirmed the join.
  [ $# -eq 0 ] || fail arguments
  [ -f "$ROOT/join" ] || fail missing
  as rm -f -- "$ROOT/join" || fail remove
  ok
  ;;
member)
  # member <flags> workflow ...: the smoke workflow, through the local serve.
  flags "$@" || fail arguments
  shift 7
  case "$*" in
    "workflow validate $SMOKE") ;;
    "workflow run $SMOKE --input challenge="*" --detach")
      # The placed smoke: --input pool=<pool> before --detach.
      [ "$1" = workflow ] && [ "$2" = run ] && [ "$3" = "$SMOKE" ] &&
        [ "$4" = --input ] || fail arguments
      c=\${5#challenge=}
      case $c in *[!A-Za-z0-9_-]*|'') fail arguments ;; esac
      [ \${#c} -ge 16 ] && [ \${#c} -le 128 ] || fail arguments
      if [ $# -eq 8 ]; then
        [ "$6" = --input ] && [ "$8" = --detach ] || fail arguments
        p=\${7#pool=}
        [ "$p" != "$7" ] || fail arguments
        case $p in [A-Za-z0-9]*) ;; *) fail arguments ;; esac
        case $p in *[!A-Za-z0-9._-]*) fail arguments ;; esac
        [ \${#p} -le 63 ] || fail arguments
      else
        [ $# -eq 6 ] && [ "$6" = --detach ] || fail arguments
      fi
      ;;
    "workflow history get "*)
      [ $# -eq 4 ] && uuid "$4" || fail arguments
      ;;
    *) fail arguments ;;
  esac
  out=$(sw "$ROOT/repo" "$@" --server "$SERVER" --ca-cert "$ROOT/ca" \
    --token-file "$ROOT/access" --json | json1)
  [ -n "$out" ] || fail member
  printf '%s\n' "$out"
  ;;
measure)
  # measure: the machine and boot identity, measured here, as the smoke
  # behavior does: SHA-256 of "<machine-id>\n<boot_id>".
  [ $# -eq 0 ] || fail arguments
  m=$(cat /etc/machine-id) && b=$(cat /proc/sys/kernel/random/boot_id) ||
    fail measure
  case $m in *[!0-9a-f]*|'') fail measure ;; esac
  d=$(printf '%s\n%s' "$m" "$b" | sha256sum)
  printf '{"digest":"%s"}\n' "\${d%% *}"
  ;;
*) fail operation ;;
esac
`.replaceAll("\\${", "${");

const quote = (s: string) => "'" + s + "'";

/**
 * One helper for one layout. Every value in it is from the layout, whose
 * schema allows only plain path and account characters.
 */
function render(script: string, layout: Layout) {
  for (const value of [layout.root, layout.owner, layout.units ?? ""]) {
    if (!/^[A-Za-z0-9/._-]*$/.test(value)) throw new Error("invalid layout");
  }
  return script
    .replace("@ROOT@", quote(layout.root))
    .replace("@OWNER@", quote(layout.owner))
    .replace("@UNITS@", quote(layout.units ?? defaultUnits))
    .replace("@SERVER@", quote(memberServer));
}

/** Every earlier helper for one layout, oldest first. */
export function previousHelpers(layout: Layout) {
  return [first, second, third].map((script) => render(script, layout));
}

/** Their SHA-256 digests. */
export function previousHelperDigests(layout: Layout) {
  return Promise.all(
    previousHelpers(layout).map((text) => digest(bytes(text))),
  );
}
