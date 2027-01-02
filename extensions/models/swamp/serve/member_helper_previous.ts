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

/** 2026.12.23.2 (backup and restore). */
const fourth = String.raw`#!/bin/sh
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
number() { case $1 in *[!0-9]*|'') return 1 ;; esac; [ \${#1} -le 15 ]; }

# Backup and restore. What a serve's state is, by name in the private
# directory: all of it but the binary, the scope and scratch files.
STATE="repo home config club signin key cert ca access admin"
# These operations say why they refuse: the word is the reply, and the exit
# is 0, since @swamp/ssh keeps the reply of a command that failed to itself.
refuse() { printf '{"error":"%s"}\n' "$1"; exit 0; }
# One of them at a time, held on the private directory itself for as long as
# this helper runs. Nothing it starts may inherit descriptor 9.
hold() { exec 9<"$ROOT"; flock -w 120 9 || refuse busy; }
running() { systemctl is-active --quiet "$UNIT" 9<&-; }
# Stop the serve, and say so in .stopped first: bring_up starts only a serve
# that was stopped here, now or by a helper that was killed since.
take_down() {
  running || return 0
  as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || return 1
  systemctl stop "$UNIT" >/dev/null 9<&-
}
bring_up() {
  [ -e "$ROOT/.stopped" ] || return 0
  systemctl enable --now "$UNIT" >/dev/null 9<&- || return 1
  i=0
  until curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; do
    i=$((i + 1)); [ "$i" -lt 90 ] || return 1; sleep 1
  done
  as rm -f -- "$ROOT/.stopped"
}
# KiB of the state, without what a backup leaves out.
weigh() {
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$ROOT/$e"; done
  as du -sck --exclude="$ROOT/home/deno" --exclude="$ROOT/home/deno-cache" \
    --exclude="$ROOT/home/cache" --exclude="$ROOT/home/source" -- "$@" |
    awk 'END { print $1 + 0 }'
}
# Room for this many KiB, with 64 MiB to spare.
room() {
  free=$(df -Pk -- "$ROOT" | awk 'NR == 2 { print $4 + 0 }')
  [ "\${free:-0}" -gt $(($1 + 65536)) ]
}
# .replaced back in place, from wherever a swap or an earlier put_back
# stopped: a name still in .replaced is the serve's own; one that is not,
# and that the serve did not have, came with the restore.
put_back() {
  for e in $STATE; do
    if [ -e "$ROOT/.replaced/$e" ]; then
      as rm -rf -- "$ROOT/$e" || return 1
      as mv -T -- "$ROOT/.replaced/$e" "$ROOT/$e" || return 1
    elif ! as grep -qx "$e" "$ROOT/.replaced/.had"; then
      as rm -rf -- "$ROOT/$e" || return 1
    fi
  done
  if [ -f "$ROOT/.replaced/.unit" ]; then
    as cat -- "$ROOT/.replaced/.unit" > "$UNITS/.$UNIT.new" &&
      chmod 0644 -- "$UNITS/.$UNIT.new" &&
      mv -f -- "$UNITS/.$UNIT.new" "$UNITS/$UNIT" &&
      systemctl daemon-reload || return 1
  fi
  as rm -rf -- "$ROOT/.replaced"
}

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
  # replaced in place (its listener, remote-only), or put there for a state
  # restored onto a new machine, and a running serve restarted with it and
  # with the repo as it is now. serve.yaml, with the Hub link in it, stays
  # as it is.
  [ $# -eq 2 ] && [ "$1" = "$UNIT" ] && hash64 "$2" || fail arguments
  [ -d "$UNITS" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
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
snapshot)
  # snapshot: the serve's state as one archive in .backup, taken with the
  # serve stopped. Whatever happens here, a serve this stopped is started
  # again: it does not wait for the Hub, and a lost connection ends nothing.
  [ $# -eq 0 ] || fail arguments
  hold
  [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    refuse not-installed
  # A restore that is not accepted or reverted yet keeps its state there.
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  trap bring_up EXIT
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming"
  as mkdir -m 0700 -- "$ROOT/.backup" || refuse space
  need=$(weigh)
  # No smaller than the state is unpacked: checked before the serve stops.
  room "$need" || { as rm -rf -- "$ROOT/.backup"; refuse space; }
  from=$(date +%s)
  take_down || { as rm -rf -- "$ROOT/.backup"; refuse stop; }
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$e"; done
  copied=true
  as tar -czf "$ROOT/.backup/archive" -C "$ROOT" --anchored \
    --exclude=home/deno --exclude=home/deno-cache --exclude=home/cache \
    --exclude=home/source -- "$@" || copied=false
  back=true
  bring_up || back=false
  down=$(($(date +%s) - from))
  if ! $copied; then
    as rm -rf -- "$ROOT/.backup"
    $back || refuse copy-and-start
    refuse copy
  fi
  printf '{"size":%s,"sha256":"%s","unpacked":%s,"seconds":%s,"back":%s,"running":%s}\n' \
    "$(size "$ROOT/.backup/archive")" "$(sum "$ROOT/.backup/archive")" \
    "$((need * 1024))" "$down" "$back" "$(bool running)"
  ;;
resume)
  # resume: a serve that snapshot, swap or revert stopped and did not get
  # to start again.
  [ $# -eq 0 ] || fail arguments
  hold
  bring_up || refuse not-ready
  printf '{"running":%s}\n' "$(bool running)"
  ;;
send)
  # send: the archive's bytes on standard output. It holds every secret of
  # the member: only for ssh itself, never through @swamp/ssh.
  [ $# -eq 0 ] || fail arguments
  [ -f "$ROOT/.backup/archive" ] && [ ! -L "$ROOT/.backup/archive" ] || exit 1
  as cat -- "$ROOT/.backup/archive"
  exit
  ;;
clear)
  # clear: what a backup or a restore left behind.
  [ $# -eq 0 ] || fail arguments
  hold
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming" "$ROOT/.replaced" ||
    refuse clear
  ok
  ;;
receive)
  # receive <size> <unpacked size> <sha256>: an archive from standard input,
  # checked and unpacked beside the serve's state, which stays as it is.
  [ $# -eq 3 ] && number "$1" && number "$2" && hash64 "$3" || fail arguments
  hold
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  in=$ROOT/.incoming
  as rm -rf -- "$in" "$ROOT/.backup"
  room $((($1 + $2) / 1024)) || refuse space
  as mkdir -m 0700 -- "$in" "$in/state" || refuse space
  printf 'ready\n'
  as /bin/sh -c 'umask 077; head -c "$1" > "$2"' sh "$1" "$in/archive" ||
    { as rm -rf -- "$in"; refuse copy; }
  [ "$(sum "$in/archive")" = "$3" ] || { as rm -rf -- "$in"; refuse digest; }
  # Only the state's own names, and nothing that climbs out of them.
  as tar -tzf "$in/archive" | awk -F/ -v names=" $STATE " '
    index(names, " " $1 " ") == 0 || /(^|\/)\.\.(\/|$)/ { bad = 1 }
    END { exit bad || NR == 0 }' || { as rm -rf -- "$in"; refuse contents; }
  as tar -xzpf "$in/archive" --no-same-owner -C "$in/state" ||
    { as rm -rf -- "$in"; refuse unpack; }
  [ -f "$in/state/repo/.swamp/serve.yaml" ] && [ -f "$in/state/access" ] ||
    { as rm -rf -- "$in"; refuse contents; }
  as rm -f -- "$in/archive"
  as /bin/sh -c ': > "$1"' sh "$in/.ok" || refuse space
  ok
  ;;
swap)
  # swap <run>: the unpacked state in place of the serve's, which goes to
  # .replaced with its unit, under the run that may put it back. The serve
  # is left stopped.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -f "$ROOT/.incoming/.ok" ] || refuse not-staged
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  as rm -rf -- "$ROOT/.replaced.new"
  as mkdir -m 0700 -- "$ROOT/.replaced.new" || refuse space
  had=
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || had="$had$e "; done
  as /bin/sh -c 'umask 077; printf %s "$2" > "$1/.run" &&
    for e in $3; do echo "$e"; done > "$1/.had"' sh \
    "$ROOT/.replaced.new" "$1" "$had" || refuse space
  if [ -f "$UNITS/$UNIT" ]; then
    as /bin/sh -c 'umask 077; cat > "$1"' sh "$ROOT/.replaced.new/.unit" \
      < "$UNITS/$UNIT" || refuse space
  fi
  as mv -T -- "$ROOT/.replaced.new" "$ROOT/.replaced" || refuse swap
  undo() { put_back; bring_up; refuse "$1"; }
  take_down || undo stop
  for e in $STATE; do
    if [ -e "$ROOT/$e" ]; then
      as mv -T -- "$ROOT/$e" "$ROOT/.replaced/$e" || undo swap
    fi
    if [ -e "$ROOT/.incoming/state/$e" ]; then
      as mv -T -- "$ROOT/.incoming/state/$e" "$ROOT/$e" || undo swap
    fi
  done
  # What a backup leaves out of home, swamp makes or downloads again:
  # linked from the replaced state, it need not.
  for e in deno deno-cache cache; do
    if [ -d "$ROOT/.replaced/home/$e" ] && [ -d "$ROOT/home" ] &&
      [ ! -e "$ROOT/home/$e" ]; then
      as cp -al -- "$ROOT/.replaced/home/$e" "$ROOT/home/$e"
    fi
  done
  as rm -rf -- "$ROOT/.incoming"
  ok
  ;;
revert)
  # revert <run>: the state that run's swap replaced, put back and started.
  # Safe to repeat after a revert or a swap that stopped anywhere.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ ! -e "$ROOT/.replaced" ]; then
    bring_up
    printf '{"reverted":false,"running":%s}\n' "$(bool running)"
    exit
  fi
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  take_down || refuse stop
  put_back || refuse revert
  as rm -rf -- "$ROOT/.incoming"
  bring_up
  printf '{"reverted":true,"running":%s}\n' "$(bool running)"
  ;;
accept)
  # accept <run>: the restored state stays; what it replaced goes.
  # Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -e "$ROOT/.replaced" ] || { ok; exit; }
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  as rm -rf -- "$ROOT/.replaced" "$ROOT/.incoming" "$ROOT/.stopped" ||
    refuse clear
  ok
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
/** 2026.12.23.3 and 2026.12.23.4 (users' own workflows). */
const fifth = String.raw`#!/bin/sh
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
SMOKEID=a8268400-ba69-4cb8-9b6f-985f8a536561
MEASURE=serve-measure
MEASURETYPE=@ehazlett/swamp/measure
# The serve's own files in the repo. Everything else there is its users'.
WORKFLOW=$ROOT/repo/workflows/workflow-$SMOKEID.yaml
BEHAVIOR=$ROOT/repo/extensions/models/serve/measure.ts
DEFINITION=$ROOT/repo/models/$MEASURETYPE/$MEASURE.yaml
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
plain() { [ -f "$1" ] && [ ! -L "$1" ]; }
# The definition as swamp makes it for the smoke behavior. Its ID is the
# member's own, and swamp writes the type's version into it.
defined() {
  plain "$DEFINITION" || return 1
  [ "$(as sed -e '/^id: [0-9a-f-]*$/d' -e '/^typeVersion: [0-9.]*$/d' \
    -- "$DEFINITION")" = "type: '$MEASURETYPE'
name: $MEASURE
version: 1
tags: {}
globalArguments: {}
methods: {}" ]
}
# The users' own workflows and definitions, as swamp finds them: a find with
# more arguments, over the files that are not the serve's.
workflows() {
  as find "$ROOT/repo/workflows/" -maxdepth 1 -type f \
    -name 'workflow-*.yaml' ! -path "$WORKFLOW" "$@"
}
definitions() {
  as find "$ROOT/repo/models/" \( -type f -o -type l \) \
    -name '*.yaml' ! -path "$DEFINITION" "$@"
}
count() { "$@" -printf . | wc -c | tr -d ' '; }
# "key: value" at the top level of a YAML file, quoted or not.
top() {
  q="[\"']?"
  printf %s "^$q$1$q[[:space:]]*:[[:space:]]*$q$2$q[[:space:]]*(#.*)?\$"
}
# The first file of a user's that takes the name, ID or type of one of the
# serve's own: swamp may run that one in its place.
shadow() {
  {
    workflows -exec grep -lE -e "$(top name "$SMOKE")" \
      -e "$(top id "$SMOKEID")" -- {} +
    definitions -exec grep -lE -e "$(top name "$MEASURE")" -- {} +
    as find "$ROOT/repo/extensions/models/" -type f -name '*.ts' \
      ! -path "$BEHAVIOR" \
      -exec grep -lE "type:[[:space:]]*.$MEASURETYPE[^/A-Za-z0-9_-]" -- {} +
  } | head -n 1 | cut -c "$((\${#ROOT} + 7))-$((\${#ROOT} + 106))" |
    LC_ALL=C tr -c 'A-Za-z0-9@/._\n-' '?'
}
number() { case $1 in *[!0-9]*|'') return 1 ;; esac; [ \${#1} -le 15 ]; }

# Backup and restore. What a serve's state is, by name in the private
# directory: all of it but the binary, the scope and scratch files.
STATE="repo home config club signin key cert ca access admin"
# These operations say why they refuse: the word is the reply, and the exit
# is 0, since @swamp/ssh keeps the reply of a command that failed to itself.
refuse() { printf '{"error":"%s"}\n' "$1"; exit 0; }
# One of them at a time, held on the private directory itself for as long as
# this helper runs. Nothing it starts may inherit descriptor 9.
hold() { exec 9<"$ROOT"; flock -w 120 9 || refuse busy; }
running() { systemctl is-active --quiet "$UNIT" 9<&-; }
# Stop the serve, and say so in .stopped first: bring_up starts only a serve
# that was stopped here, now or by a helper that was killed since.
take_down() {
  running || return 0
  as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || return 1
  systemctl stop "$UNIT" >/dev/null 9<&-
}
bring_up() {
  [ -e "$ROOT/.stopped" ] || return 0
  systemctl enable --now "$UNIT" >/dev/null 9<&- || return 1
  i=0
  until curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; do
    i=$((i + 1)); [ "$i" -lt 90 ] || return 1; sleep 1
  done
  as rm -f -- "$ROOT/.stopped"
}
# KiB of the state, without what a backup leaves out.
weigh() {
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$ROOT/$e"; done
  as du -sck --exclude="$ROOT/home/deno" --exclude="$ROOT/home/deno-cache" \
    --exclude="$ROOT/home/cache" --exclude="$ROOT/home/source" -- "$@" |
    awk 'END { print $1 + 0 }'
}
# Room for this many KiB, with 64 MiB to spare.
room() {
  free=$(df -Pk -- "$ROOT" | awk 'NR == 2 { print $4 + 0 }')
  [ "\${free:-0}" -gt $(($1 + 65536)) ]
}
# .replaced back in place, from wherever a swap or an earlier put_back
# stopped: a name still in .replaced is the serve's own; one that is not,
# and that the serve did not have, came with the restore.
put_back() {
  for e in $STATE; do
    if [ -e "$ROOT/.replaced/$e" ]; then
      as rm -rf -- "$ROOT/$e" || return 1
      as mv -T -- "$ROOT/.replaced/$e" "$ROOT/$e" || return 1
    elif ! as grep -qx "$e" "$ROOT/.replaced/.had"; then
      as rm -rf -- "$ROOT/$e" || return 1
    fi
  done
  if [ -f "$ROOT/.replaced/.unit" ]; then
    as cat -- "$ROOT/.replaced/.unit" > "$UNITS/.$UNIT.new" &&
      chmod 0644 -- "$UNITS/.$UNIT.new" &&
      mv -f -- "$UNITS/.$UNIT.new" "$UNITS/$UNIT" &&
      systemctl daemon-reload || return 1
  fi
  as rm -rf -- "$ROOT/.replaced"
}

if [ "$op" != inspect ] && [ "$op" != prepare ]; then mine || fail scope; fi
case $op in
inspect)
  # What is installed, without a secret and without writing anything.
  scope=null binary=null ver=null repo=false workflow=null behavior=null
  service=null client=absent token=false hub=null running=false link=unjoined
  listen=null admin=false shadow=null workflows=0 definitions=0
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
      # The serve's own files, by their digests. A user's are counted, and
      # only one that would run in place of the serve's is named.
      plain "$WORKFLOW" && workflow=\"$(sum "$WORKFLOW")\"
      plain "$BEHAVIOR" && defined && behavior=\"$(sum "$BEHAVIOR")\"
      s=$(shadow); [ -z "$s" ] || shadow=\"$s\"
      workflows=$(count workflows) definitions=$(count definitions)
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
  printf '{"arch":"%s","os":"%s","scope":%s,"binary":%s,"version":%s,"repo":%s,"workflow":%s,"behavior":%s,"service":%s,"client":"%s","token":%s,"configuredHub":%s,"running":%s,"link":"%s","listen":%s,"admin":%s,"shadow":%s,"userContent":{"workflows":%s,"definitions":%s}}\n' \
    "$(uname -m)" "$(uname -s | tr A-Z a-z)" "$scope" "$binary" "$ver" \
    "$repo" "$workflow" "$behavior" "$service" "$client" "$token" "$hub" \
    "$running" "$link" "$listen" "$admin" "$shadow" "$workflows" \
    "$definitions"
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
    [ "$id" = "$SMOKEID" ] || fail workflow-id
    as /bin/sh -c 'umask 077; mkdir -p "$2/workflows" &&
      cp -- "$1" "$2/workflows/.new" &&
      mv -f -- "$2/workflows/.new" "$3"' sh \
      "$ROOT/workflow" "$ROOT/repo" "$WORKFLOW" || fail install
    [ "$(sum "$WORKFLOW")" = "$2" ] || fail install
    ;;
  behavior)
    as /bin/sh -c 'umask 077; d=$2/extensions/models/serve; mkdir -p "$d" &&
      cp -- "$1" "$d/.new" && mv -f -- "$d/.new" "$d/measure.ts"' sh \
      "$ROOT/behavior" "$ROOT/repo" || fail install
    [ "$(sum "$BEHAVIOR")" = "$2" ] || fail install
    # A definition that is not as swamp made it is made again.
    if ! defined; then
      as rm -f -- "$DEFINITION" || fail install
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
  # replaced in place (its listener, remote-only), or put there for a state
  # restored onto a new machine, and a running serve restarted with it and
  # with the repo as it is now. serve.yaml, with the Hub link in it, stays
  # as it is.
  [ $# -eq 2 ] && [ "$1" = "$UNIT" ] && hash64 "$2" || fail arguments
  [ -d "$UNITS" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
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
snapshot)
  # snapshot: the serve's state as one archive in .backup, taken with the
  # serve stopped. Whatever happens here, a serve this stopped is started
  # again: it does not wait for the Hub, and a lost connection ends nothing.
  [ $# -eq 0 ] || fail arguments
  hold
  [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    refuse not-installed
  # A restore that is not accepted or reverted yet keeps its state there.
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  trap bring_up EXIT
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming"
  as mkdir -m 0700 -- "$ROOT/.backup" || refuse space
  need=$(weigh)
  # No smaller than the state is unpacked: checked before the serve stops.
  room "$need" || { as rm -rf -- "$ROOT/.backup"; refuse space; }
  from=$(date +%s)
  take_down || { as rm -rf -- "$ROOT/.backup"; refuse stop; }
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$e"; done
  copied=true
  as tar -czf "$ROOT/.backup/archive" -C "$ROOT" --anchored \
    --exclude=home/deno --exclude=home/deno-cache --exclude=home/cache \
    --exclude=home/source -- "$@" || copied=false
  back=true
  bring_up || back=false
  down=$(($(date +%s) - from))
  if ! $copied; then
    as rm -rf -- "$ROOT/.backup"
    $back || refuse copy-and-start
    refuse copy
  fi
  printf '{"size":%s,"sha256":"%s","unpacked":%s,"seconds":%s,"back":%s,"running":%s}\n' \
    "$(size "$ROOT/.backup/archive")" "$(sum "$ROOT/.backup/archive")" \
    "$((need * 1024))" "$down" "$back" "$(bool running)"
  ;;
resume)
  # resume: a serve that snapshot, swap or revert stopped and did not get
  # to start again.
  [ $# -eq 0 ] || fail arguments
  hold
  bring_up || refuse not-ready
  printf '{"running":%s}\n' "$(bool running)"
  ;;
send)
  # send: the archive's bytes on standard output. It holds every secret of
  # the member: only for ssh itself, never through @swamp/ssh.
  [ $# -eq 0 ] || fail arguments
  [ -f "$ROOT/.backup/archive" ] && [ ! -L "$ROOT/.backup/archive" ] || exit 1
  as cat -- "$ROOT/.backup/archive"
  exit
  ;;
clear)
  # clear: what a backup or a restore left behind.
  [ $# -eq 0 ] || fail arguments
  hold
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming" "$ROOT/.replaced" ||
    refuse clear
  ok
  ;;
receive)
  # receive <size> <unpacked size> <sha256>: an archive from standard input,
  # checked and unpacked beside the serve's state, which stays as it is.
  [ $# -eq 3 ] && number "$1" && number "$2" && hash64 "$3" || fail arguments
  hold
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  in=$ROOT/.incoming
  as rm -rf -- "$in" "$ROOT/.backup"
  room $((($1 + $2) / 1024)) || refuse space
  as mkdir -m 0700 -- "$in" "$in/state" || refuse space
  printf 'ready\n'
  as /bin/sh -c 'umask 077; head -c "$1" > "$2"' sh "$1" "$in/archive" ||
    { as rm -rf -- "$in"; refuse copy; }
  [ "$(sum "$in/archive")" = "$3" ] || { as rm -rf -- "$in"; refuse digest; }
  # Only the state's own names, and nothing that climbs out of them.
  as tar -tzf "$in/archive" | awk -F/ -v names=" $STATE " '
    index(names, " " $1 " ") == 0 || /(^|\/)\.\.(\/|$)/ { bad = 1 }
    END { exit bad || NR == 0 }' || { as rm -rf -- "$in"; refuse contents; }
  as tar -xzpf "$in/archive" --no-same-owner -C "$in/state" ||
    { as rm -rf -- "$in"; refuse unpack; }
  [ -f "$in/state/repo/.swamp/serve.yaml" ] && [ -f "$in/state/access" ] ||
    { as rm -rf -- "$in"; refuse contents; }
  as rm -f -- "$in/archive"
  as /bin/sh -c ': > "$1"' sh "$in/.ok" || refuse space
  ok
  ;;
swap)
  # swap <run>: the unpacked state in place of the serve's, which goes to
  # .replaced with its unit, under the run that may put it back. The serve
  # is left stopped.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -f "$ROOT/.incoming/.ok" ] || refuse not-staged
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  as rm -rf -- "$ROOT/.replaced.new"
  as mkdir -m 0700 -- "$ROOT/.replaced.new" || refuse space
  had=
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || had="$had$e "; done
  as /bin/sh -c 'umask 077; printf %s "$2" > "$1/.run" &&
    for e in $3; do echo "$e"; done > "$1/.had"' sh \
    "$ROOT/.replaced.new" "$1" "$had" || refuse space
  if [ -f "$UNITS/$UNIT" ]; then
    as /bin/sh -c 'umask 077; cat > "$1"' sh "$ROOT/.replaced.new/.unit" \
      < "$UNITS/$UNIT" || refuse space
  fi
  as mv -T -- "$ROOT/.replaced.new" "$ROOT/.replaced" || refuse swap
  undo() { put_back; bring_up; refuse "$1"; }
  take_down || undo stop
  for e in $STATE; do
    if [ -e "$ROOT/$e" ]; then
      as mv -T -- "$ROOT/$e" "$ROOT/.replaced/$e" || undo swap
    fi
    if [ -e "$ROOT/.incoming/state/$e" ]; then
      as mv -T -- "$ROOT/.incoming/state/$e" "$ROOT/$e" || undo swap
    fi
  done
  # What a backup leaves out of home, swamp makes or downloads again:
  # linked from the replaced state, it need not.
  for e in deno deno-cache cache; do
    if [ -d "$ROOT/.replaced/home/$e" ] && [ -d "$ROOT/home" ] &&
      [ ! -e "$ROOT/home/$e" ]; then
      as cp -al -- "$ROOT/.replaced/home/$e" "$ROOT/home/$e"
    fi
  done
  as rm -rf -- "$ROOT/.incoming"
  ok
  ;;
revert)
  # revert <run>: the state that run's swap replaced, put back and started.
  # Safe to repeat after a revert or a swap that stopped anywhere.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ ! -e "$ROOT/.replaced" ]; then
    bring_up
    printf '{"reverted":false,"running":%s}\n' "$(bool running)"
    exit
  fi
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  take_down || refuse stop
  put_back || refuse revert
  as rm -rf -- "$ROOT/.incoming"
  bring_up
  printf '{"reverted":true,"running":%s}\n' "$(bool running)"
  ;;
accept)
  # accept <run>: the restored state stays; what it replaced goes.
  # Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -e "$ROOT/.replaced" ] || { ok; exit; }
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  as rm -rf -- "$ROOT/.replaced" "$ROOT/.incoming" "$ROOT/.stopped" ||
    refuse clear
  ok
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

/** 2026.12.23.5 (another build beside the one in place). */
const sixth = String.raw`#!/bin/sh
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
SMOKEID=a8268400-ba69-4cb8-9b6f-985f8a536561
MEASURE=serve-measure
MEASURETYPE=@ehazlett/swamp/measure
# The serve's own files in the repo. Everything else there is its users'.
WORKFLOW=$ROOT/repo/workflows/workflow-$SMOKEID.yaml
BEHAVIOR=$ROOT/repo/extensions/models/serve/measure.ts
DEFINITION=$ROOT/repo/models/$MEASURETYPE/$MEASURE.yaml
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
plain() { [ -f "$1" ] && [ ! -L "$1" ]; }
# The definition as swamp makes it for the smoke behavior. Its ID is the
# member's own, and swamp writes the type's version into it.
defined() {
  plain "$DEFINITION" || return 1
  [ "$(as sed -e '/^id: [0-9a-f-]*$/d' -e '/^typeVersion: [0-9.]*$/d' \
    -- "$DEFINITION")" = "type: '$MEASURETYPE'
name: $MEASURE
version: 1
tags: {}
globalArguments: {}
methods: {}" ]
}
# The users' own workflows and definitions, as swamp finds them: a find with
# more arguments, over the files that are not the serve's.
workflows() {
  as find "$ROOT/repo/workflows/" -maxdepth 1 -type f \
    -name 'workflow-*.yaml' ! -path "$WORKFLOW" "$@"
}
definitions() {
  as find "$ROOT/repo/models/" \( -type f -o -type l \) \
    -name '*.yaml' ! -path "$DEFINITION" "$@"
}
count() { "$@" -printf . | wc -c | tr -d ' '; }
# "key: value" at the top level of a YAML file, quoted or not.
top() {
  q="[\"']?"
  printf %s "^$q$1$q[[:space:]]*:[[:space:]]*$q$2$q[[:space:]]*(#.*)?\$"
}
# The first file of a user's that takes the name, ID or type of one of the
# serve's own: swamp may run that one in its place.
shadow() {
  {
    workflows -exec grep -lE -e "$(top name "$SMOKE")" \
      -e "$(top id "$SMOKEID")" -- {} +
    definitions -exec grep -lE -e "$(top name "$MEASURE")" -- {} +
    as find "$ROOT/repo/extensions/models/" -type f -name '*.ts' \
      ! -path "$BEHAVIOR" \
      -exec grep -lE "type:[[:space:]]*.$MEASURETYPE[^/A-Za-z0-9_-]" -- {} +
  } | head -n 1 | cut -c "$((\${#ROOT} + 7))-$((\${#ROOT} + 106))" |
    LC_ALL=C tr -c 'A-Za-z0-9@/._\n-' '?'
}
number() { case $1 in *[!0-9]*|'') return 1 ;; esac; [ \${#1} -le 15 ]; }

# Backup and restore. What a serve's state is, by name in the private
# directory: all of it but the binary, the scope and scratch files.
STATE="repo home config club signin key cert ca access admin"
# These operations say why they refuse: the word is the reply, and the exit
# is 0, since @swamp/ssh keeps the reply of a command that failed to itself.
refuse() { printf '{"error":"%s"}\n' "$1"; exit 0; }
# One of them at a time, held on the private directory itself for as long as
# this helper runs. Nothing it starts may inherit descriptor 9.
hold() { exec 9<"$ROOT"; flock -w 120 9 || refuse busy; }
running() { systemctl is-active --quiet "$UNIT" 9<&-; }
# Stop the serve, and say so in .stopped first: bring_up starts only a serve
# that was stopped here, now or by a helper that was killed since.
take_down() {
  running || return 0
  as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || return 1
  systemctl stop "$UNIT" >/dev/null 9<&-
}
bring_up() {
  [ -e "$ROOT/.stopped" ] || return 0
  systemctl enable --now "$UNIT" >/dev/null 9<&- || return 1
  i=0
  until curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; do
    i=$((i + 1)); [ "$i" -lt 90 ] || return 1; sleep 1
  done
  as rm -f -- "$ROOT/.stopped"
}
# KiB of the state, without what a backup leaves out.
weigh() {
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$ROOT/$e"; done
  as du -sck --exclude="$ROOT/home/deno" --exclude="$ROOT/home/deno-cache" \
    --exclude="$ROOT/home/cache" --exclude="$ROOT/home/source" -- "$@" |
    awk 'END { print $1 + 0 }'
}
# Room for this many KiB, with 64 MiB to spare.
room() {
  free=$(df -Pk -- "$ROOT" | awk 'NR == 2 { print $4 + 0 }')
  [ "\${free:-0}" -gt $(($1 + 65536)) ]
}
# .replaced back in place, from wherever a swap or an earlier put_back
# stopped: a name still in .replaced is the serve's own; one that is not,
# and that the serve did not have, came with the restore.
put_back() {
  for e in $STATE; do
    if [ -e "$ROOT/.replaced/$e" ]; then
      as rm -rf -- "$ROOT/$e" || return 1
      as mv -T -- "$ROOT/.replaced/$e" "$ROOT/$e" || return 1
    elif ! as grep -qx "$e" "$ROOT/.replaced/.had"; then
      as rm -rf -- "$ROOT/$e" || return 1
    fi
  done
  if [ -f "$ROOT/.replaced/.unit" ]; then
    as cat -- "$ROOT/.replaced/.unit" > "$UNITS/.$UNIT.new" &&
      chmod 0644 -- "$UNITS/.$UNIT.new" &&
      mv -f -- "$UNITS/.$UNIT.new" "$UNITS/$UNIT" &&
      systemctl daemon-reload || return 1
  fi
  as rm -rf -- "$ROOT/.replaced"
}

if [ "$op" != inspect ] && [ "$op" != prepare ]; then mine || fail scope; fi
case $op in
inspect)
  # What is installed, without a secret and without writing anything.
  scope=null binary=null ver=null repo=false workflow=null behavior=null
  service=null client=absent token=false hub=null running=false link=unjoined
  listen=null admin=false shadow=null workflows=0 definitions=0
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
      # The serve's own files, by their digests. A user's are counted, and
      # only one that would run in place of the serve's is named.
      plain "$WORKFLOW" && workflow=\"$(sum "$WORKFLOW")\"
      plain "$BEHAVIOR" && defined && behavior=\"$(sum "$BEHAVIOR")\"
      s=$(shadow); [ -z "$s" ] || shadow=\"$s\"
      workflows=$(count workflows) definitions=$(count definitions)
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
  printf '{"arch":"%s","os":"%s","scope":%s,"binary":%s,"version":%s,"repo":%s,"workflow":%s,"behavior":%s,"service":%s,"client":"%s","token":%s,"configuredHub":%s,"running":%s,"link":"%s","listen":%s,"admin":%s,"shadow":%s,"userContent":{"workflows":%s,"definitions":%s}}\n' \
    "$(uname -m)" "$(uname -s | tr A-Z a-z)" "$scope" "$binary" "$ver" \
    "$repo" "$workflow" "$behavior" "$service" "$client" "$token" "$hub" \
    "$running" "$link" "$listen" "$admin" "$shadow" "$workflows" \
    "$definitions"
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
switch)
  # switch <new sha> <old sha>: the checked binary (swamp.new) in place of the
  # serve's, which is kept as swamp.old. The serve is left stopped. Safe to
  # repeat: a binary that is in place already stays.
  [ $# -eq 2 ] && hash64 "$1" && hash64 "$2" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ "$(sum "$ROOT/swamp")" = "$2" ]; then
    [ "$(sum "$ROOT/swamp.new")" = "$1" ] || refuse binary-digest
    undo() { bring_up; refuse "$1"; }
    take_down || undo stop
    as ln -f -- "$ROOT/swamp" "$ROOT/swamp.old" || undo keep
    as mv -f -- "$ROOT/swamp.new" "$ROOT/swamp" || undo switch
    as /bin/sh -c 'rm -f -- "$1"/release.* "$1/.stopped"' sh "$ROOT"
  fi
  [ "$(sum "$ROOT/swamp")" = "$1" ] || refuse binary-digest
  ok
  ;;
switch-back)
  # switch-back <old sha>: the binary a switch kept, in place again, the serve
  # left stopped. "kept" is false when there is none. Safe to repeat.
  [ $# -eq 1 ] && hash64 "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  kept=true
  if [ "$(sum "$ROOT/swamp")" != "$1" ]; then
    take_down || refuse stop
    if [ "$(sum "$ROOT/swamp.old")" = "$1" ]; then
      as mv -f -- "$ROOT/swamp.old" "$ROOT/swamp" || refuse switch
    else kept=false; fi
    as rm -f -- "$ROOT/.stopped"
  fi
  printf '{"kept":%s}\n' "$kept"
  ;;
discard)
  # discard: what an upgrade kept or staged beside the serve's binary.
  [ $# -eq 0 ] || fail arguments
  hold
  as /bin/sh -c 'rm -f -- "$1/swamp.old" "$1/swamp.new" "$1"/release.*' \
    sh "$ROOT" || refuse clear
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
    [ "$id" = "$SMOKEID" ] || fail workflow-id
    as /bin/sh -c 'umask 077; mkdir -p "$2/workflows" &&
      cp -- "$1" "$2/workflows/.new" &&
      mv -f -- "$2/workflows/.new" "$3"' sh \
      "$ROOT/workflow" "$ROOT/repo" "$WORKFLOW" || fail install
    [ "$(sum "$WORKFLOW")" = "$2" ] || fail install
    ;;
  behavior)
    as /bin/sh -c 'umask 077; d=$2/extensions/models/serve; mkdir -p "$d" &&
      cp -- "$1" "$d/.new" && mv -f -- "$d/.new" "$d/measure.ts"' sh \
      "$ROOT/behavior" "$ROOT/repo" || fail install
    [ "$(sum "$BEHAVIOR")" = "$2" ] || fail install
    # A definition that is not as swamp made it is made again.
    if ! defined; then
      as rm -f -- "$DEFINITION" || fail install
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
  # replaced in place (its listener, remote-only), or put there for a state
  # restored onto a new machine, and a running serve restarted with it and
  # with the repo as it is now. serve.yaml, with the Hub link in it, stays
  # as it is.
  [ $# -eq 2 ] && [ "$1" = "$UNIT" ] && hash64 "$2" || fail arguments
  [ -d "$UNITS" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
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
snapshot)
  # snapshot: the serve's state as one archive in .backup, taken with the
  # serve stopped. Whatever happens here, a serve this stopped is started
  # again: it does not wait for the Hub, and a lost connection ends nothing.
  [ $# -eq 0 ] || fail arguments
  hold
  [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    refuse not-installed
  # A restore that is not accepted or reverted yet keeps its state there.
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  trap bring_up EXIT
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming"
  as mkdir -m 0700 -- "$ROOT/.backup" || refuse space
  need=$(weigh)
  # No smaller than the state is unpacked: checked before the serve stops.
  room "$need" || { as rm -rf -- "$ROOT/.backup"; refuse space; }
  from=$(date +%s)
  take_down || { as rm -rf -- "$ROOT/.backup"; refuse stop; }
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$e"; done
  copied=true
  as tar -czf "$ROOT/.backup/archive" -C "$ROOT" --anchored \
    --exclude=home/deno --exclude=home/deno-cache --exclude=home/cache \
    --exclude=home/source -- "$@" || copied=false
  back=true
  bring_up || back=false
  down=$(($(date +%s) - from))
  if ! $copied; then
    as rm -rf -- "$ROOT/.backup"
    $back || refuse copy-and-start
    refuse copy
  fi
  printf '{"size":%s,"sha256":"%s","unpacked":%s,"seconds":%s,"back":%s,"running":%s}\n' \
    "$(size "$ROOT/.backup/archive")" "$(sum "$ROOT/.backup/archive")" \
    "$((need * 1024))" "$down" "$back" "$(bool running)"
  ;;
resume)
  # resume: a serve that snapshot, swap or revert stopped and did not get
  # to start again.
  [ $# -eq 0 ] || fail arguments
  hold
  bring_up || refuse not-ready
  printf '{"running":%s}\n' "$(bool running)"
  ;;
send)
  # send: the archive's bytes on standard output. It holds every secret of
  # the member: only for ssh itself, never through @swamp/ssh.
  [ $# -eq 0 ] || fail arguments
  [ -f "$ROOT/.backup/archive" ] && [ ! -L "$ROOT/.backup/archive" ] || exit 1
  as cat -- "$ROOT/.backup/archive"
  exit
  ;;
clear)
  # clear: what a backup or a restore left behind.
  [ $# -eq 0 ] || fail arguments
  hold
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming" "$ROOT/.replaced" ||
    refuse clear
  ok
  ;;
receive)
  # receive <size> <unpacked size> <sha256>: an archive from standard input,
  # checked and unpacked beside the serve's state, which stays as it is.
  [ $# -eq 3 ] && number "$1" && number "$2" && hash64 "$3" || fail arguments
  hold
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  in=$ROOT/.incoming
  as rm -rf -- "$in" "$ROOT/.backup"
  room $((($1 + $2) / 1024)) || refuse space
  as mkdir -m 0700 -- "$in" "$in/state" || refuse space
  printf 'ready\n'
  as /bin/sh -c 'umask 077; head -c "$1" > "$2"' sh "$1" "$in/archive" ||
    { as rm -rf -- "$in"; refuse copy; }
  [ "$(sum "$in/archive")" = "$3" ] || { as rm -rf -- "$in"; refuse digest; }
  # Only the state's own names, and nothing that climbs out of them.
  as tar -tzf "$in/archive" | awk -F/ -v names=" $STATE " '
    index(names, " " $1 " ") == 0 || /(^|\/)\.\.(\/|$)/ { bad = 1 }
    END { exit bad || NR == 0 }' || { as rm -rf -- "$in"; refuse contents; }
  as tar -xzpf "$in/archive" --no-same-owner -C "$in/state" ||
    { as rm -rf -- "$in"; refuse unpack; }
  [ -f "$in/state/repo/.swamp/serve.yaml" ] && [ -f "$in/state/access" ] ||
    { as rm -rf -- "$in"; refuse contents; }
  as rm -f -- "$in/archive"
  as /bin/sh -c ': > "$1"' sh "$in/.ok" || refuse space
  ok
  ;;
swap)
  # swap <run>: the unpacked state in place of the serve's, which goes to
  # .replaced with its unit, under the run that may put it back. The serve
  # is left stopped.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -f "$ROOT/.incoming/.ok" ] || refuse not-staged
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  as rm -rf -- "$ROOT/.replaced.new"
  as mkdir -m 0700 -- "$ROOT/.replaced.new" || refuse space
  had=
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || had="$had$e "; done
  as /bin/sh -c 'umask 077; printf %s "$2" > "$1/.run" &&
    for e in $3; do echo "$e"; done > "$1/.had"' sh \
    "$ROOT/.replaced.new" "$1" "$had" || refuse space
  if [ -f "$UNITS/$UNIT" ]; then
    as /bin/sh -c 'umask 077; cat > "$1"' sh "$ROOT/.replaced.new/.unit" \
      < "$UNITS/$UNIT" || refuse space
  fi
  as mv -T -- "$ROOT/.replaced.new" "$ROOT/.replaced" || refuse swap
  undo() { put_back; bring_up; refuse "$1"; }
  take_down || undo stop
  for e in $STATE; do
    if [ -e "$ROOT/$e" ]; then
      as mv -T -- "$ROOT/$e" "$ROOT/.replaced/$e" || undo swap
    fi
    if [ -e "$ROOT/.incoming/state/$e" ]; then
      as mv -T -- "$ROOT/.incoming/state/$e" "$ROOT/$e" || undo swap
    fi
  done
  # What a backup leaves out of home, swamp makes or downloads again:
  # linked from the replaced state, it need not.
  for e in deno deno-cache cache; do
    if [ -d "$ROOT/.replaced/home/$e" ] && [ -d "$ROOT/home" ] &&
      [ ! -e "$ROOT/home/$e" ]; then
      as cp -al -- "$ROOT/.replaced/home/$e" "$ROOT/home/$e"
    fi
  done
  as rm -rf -- "$ROOT/.incoming"
  ok
  ;;
revert)
  # revert <run>: the state that run's swap replaced, put back and started.
  # Safe to repeat after a revert or a swap that stopped anywhere.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ ! -e "$ROOT/.replaced" ]; then
    bring_up
    printf '{"reverted":false,"running":%s}\n' "$(bool running)"
    exit
  fi
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  take_down || refuse stop
  put_back || refuse revert
  as rm -rf -- "$ROOT/.incoming"
  bring_up
  printf '{"reverted":true,"running":%s}\n' "$(bool running)"
  ;;
accept)
  # accept <run>: the restored state stays; what it replaced goes.
  # Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -e "$ROOT/.replaced" ] || { ok; exit; }
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  as rm -rf -- "$ROOT/.replaced" "$ROOT/.incoming" "$ROOT/.stopped" ||
    refuse clear
  ok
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

/** 2026.12.23.6 and 2026.12.23.7 (secret files exchanged). */
const seventh = String.raw`#!/bin/sh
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
SMOKEID=a8268400-ba69-4cb8-9b6f-985f8a536561
MEASURE=serve-measure
MEASURETYPE=@ehazlett/swamp/measure
# The serve's own files in the repo. Everything else there is its users'.
WORKFLOW=$ROOT/repo/workflows/workflow-$SMOKEID.yaml
BEHAVIOR=$ROOT/repo/extensions/models/serve/measure.ts
DEFINITION=$ROOT/repo/models/$MEASURETYPE/$MEASURE.yaml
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
plain() { [ -f "$1" ] && [ ! -L "$1" ]; }
# The definition as swamp makes it for the smoke behavior. Its ID is the
# member's own, and swamp writes the type's version into it.
defined() {
  plain "$DEFINITION" || return 1
  [ "$(as sed -e '/^id: [0-9a-f-]*$/d' -e '/^typeVersion: [0-9.]*$/d' \
    -- "$DEFINITION")" = "type: '$MEASURETYPE'
name: $MEASURE
version: 1
tags: {}
globalArguments: {}
methods: {}" ]
}
# The users' own workflows and definitions, as swamp finds them: a find with
# more arguments, over the files that are not the serve's.
workflows() {
  as find "$ROOT/repo/workflows/" -maxdepth 1 -type f \
    -name 'workflow-*.yaml' ! -path "$WORKFLOW" "$@"
}
definitions() {
  as find "$ROOT/repo/models/" \( -type f -o -type l \) \
    -name '*.yaml' ! -path "$DEFINITION" "$@"
}
count() { "$@" -printf . | wc -c | tr -d ' '; }
# "key: value" at the top level of a YAML file, quoted or not.
top() {
  q="[\"']?"
  printf %s "^$q$1$q[[:space:]]*:[[:space:]]*$q$2$q[[:space:]]*(#.*)?\$"
}
# The first file of a user's that takes the name, ID or type of one of the
# serve's own: swamp may run that one in its place.
shadow() {
  {
    workflows -exec grep -lE -e "$(top name "$SMOKE")" \
      -e "$(top id "$SMOKEID")" -- {} +
    definitions -exec grep -lE -e "$(top name "$MEASURE")" -- {} +
    as find "$ROOT/repo/extensions/models/" -type f -name '*.ts' \
      ! -path "$BEHAVIOR" \
      -exec grep -lE "type:[[:space:]]*.$MEASURETYPE[^/A-Za-z0-9_-]" -- {} +
  } | head -n 1 | cut -c "$((\${#ROOT} + 7))-$((\${#ROOT} + 106))" |
    LC_ALL=C tr -c 'A-Za-z0-9@/._\n-' '?'
}
number() { case $1 in *[!0-9]*|'') return 1 ;; esac; [ \${#1} -le 15 ]; }

# Backup and restore. What a serve's state is, by name in the private
# directory: all of it but the binary, the scope and scratch files.
STATE="repo home config club signin key cert ca access admin"
# These operations say why they refuse: the word is the reply, and the exit
# is 0, since @swamp/ssh keeps the reply of a command that failed to itself.
refuse() { printf '{"error":"%s"}\n' "$1"; exit 0; }
# One of them at a time, held on the private directory itself for as long as
# this helper runs. Nothing it starts may inherit descriptor 9.
hold() { exec 9<"$ROOT"; flock -w 120 9 || refuse busy; }
running() { systemctl is-active --quiet "$UNIT" 9<&-; }
# Stop the serve, and say so in .stopped first: bring_up starts only a serve
# that was stopped here, now or by a helper that was killed since.
take_down() {
  running || return 0
  as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || return 1
  systemctl stop "$UNIT" >/dev/null 9<&-
}
bring_up() {
  [ -e "$ROOT/.stopped" ] || return 0
  systemctl enable --now "$UNIT" >/dev/null 9<&- || return 1
  i=0
  until curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; do
    i=$((i + 1)); [ "$i" -lt 90 ] || return 1; sleep 1
  done
  as rm -f -- "$ROOT/.stopped"
}
# KiB of the state, without what a backup leaves out.
weigh() {
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$ROOT/$e"; done
  as du -sck --exclude="$ROOT/home/deno" --exclude="$ROOT/home/deno-cache" \
    --exclude="$ROOT/home/cache" --exclude="$ROOT/home/source" -- "$@" |
    awk 'END { print $1 + 0 }'
}
# Room for this many KiB, with 64 MiB to spare.
room() {
  free=$(df -Pk -- "$ROOT" | awk 'NR == 2 { print $4 + 0 }')
  [ "\${free:-0}" -gt $(($1 + 65536)) ]
}
# .replaced back in place, from wherever a swap or an earlier put_back
# stopped: a name still in .replaced is the serve's own; one that is not,
# and that the serve did not have, came with the restore.
put_back() {
  for e in $STATE; do
    if [ -e "$ROOT/.replaced/$e" ]; then
      as rm -rf -- "$ROOT/$e" || return 1
      as mv -T -- "$ROOT/.replaced/$e" "$ROOT/$e" || return 1
    elif ! as grep -qx "$e" "$ROOT/.replaced/.had"; then
      as rm -rf -- "$ROOT/$e" || return 1
    fi
  done
  if [ -f "$ROOT/.replaced/.unit" ]; then
    as cat -- "$ROOT/.replaced/.unit" > "$UNITS/.$UNIT.new" &&
      chmod 0644 -- "$UNITS/.$UNIT.new" &&
      mv -f -- "$UNITS/.$UNIT.new" "$UNITS/$UNIT" &&
      systemctl daemon-reload || return 1
  fi
  as rm -rf -- "$ROOT/.replaced"
}

# A credential exchange. What it replaced waits in .previous, under its run,
# until the caller says that it may go.
PREVIOUS=$ROOT/.previous
# The files an exchange replaced, back in place. They stay in .previous: a
# helper that is killed here can do it again.
give_back() {
  for n in club signin key cert ca; do
    [ -e "$PREVIOUS/$n" ] || continue
    as cp -p -- "$PREVIOUS/$n" "$ROOT/.back" &&
      as mv -f -- "$ROOT/.back" "$ROOT/$n" || return 1
  done
  as rm -f -- "$PREVIOUS/.done"
  # A token replaced in swamp whose file was not written yet.
  for n in access admin; do
    [ ! -e "$PREVIOUS/.$n" ] || [ -e "$PREVIOUS/.$n.written" ] ||
      token "$n" || return 1
  done
}
# The token of one of the serve's own principals, from swamp into its file, on
# the member only.
token() {
  case $1 in access) name=$CLIENT ;; admin) name=$ADMINTOKEN ;; esac
  tok=$(sw "$ROOT/repo" access token reveal "$name" --yes --json |
    sed -n "s/^  \"token\": \"\($name\.[A-Za-z0-9_-]*\)\",\{0,1\}$/\1/p" |
    head -n 1)
  [ -n "$tok" ] || return 1
  printf %s "$tok" | as /bin/sh -c 'umask 077; cat > "$1.new" &&
    mv -f -- "$1.new" "$1" && : > "$2"' sh "$ROOT/$1" \
    "$PREVIOUS/.$1.written" || { tok=; return 1; }
  tok=
}
# New tokens for the serve's own principals, each made once per exchange. The
# serve is stopped: a local change needs the datastore.
renew() {
  for n in access admin; do
    [ -e "$PREVIOUS/$n" ] || continue
    case $n in access) name=$CLIENT ;; admin) name=$ADMINTOKEN ;; esac
    if [ ! -e "$PREVIOUS/.$n" ]; then
      sw "$ROOT/repo" access token rotate "$name" --json >/dev/null || return 1
      as /bin/sh -c ': > "$1"' sh "$PREVIOUS/.$n" || return 1
    fi
    [ -e "$PREVIOUS/.$n.written" ] || token "$n" || return 1
  done
}

if [ "$op" != inspect ] && [ "$op" != prepare ]; then mine || fail scope; fi
case $op in
inspect)
  # What is installed, without a secret and without writing anything.
  scope=null binary=null ver=null repo=false workflow=null behavior=null
  service=null client=absent token=false hub=null running=false link=unjoined
  listen=null admin=false shadow=null workflows=0 definitions=0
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
      # The serve's own files, by their digests. A user's are counted, and
      # only one that would run in place of the serve's is named.
      plain "$WORKFLOW" && workflow=\"$(sum "$WORKFLOW")\"
      plain "$BEHAVIOR" && defined && behavior=\"$(sum "$BEHAVIOR")\"
      s=$(shadow); [ -z "$s" ] || shadow=\"$s\"
      workflows=$(count workflows) definitions=$(count definitions)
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
  printf '{"arch":"%s","os":"%s","scope":%s,"binary":%s,"version":%s,"repo":%s,"workflow":%s,"behavior":%s,"service":%s,"client":"%s","token":%s,"configuredHub":%s,"running":%s,"link":"%s","listen":%s,"admin":%s,"shadow":%s,"userContent":{"workflows":%s,"definitions":%s}}\n' \
    "$(uname -m)" "$(uname -s | tr A-Z a-z)" "$scope" "$binary" "$ver" \
    "$repo" "$workflow" "$behavior" "$service" "$client" "$token" "$hub" \
    "$running" "$link" "$listen" "$admin" "$shadow" "$workflows" \
    "$definitions"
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
switch)
  # switch <new sha> <old sha>: the checked binary (swamp.new) in place of the
  # serve's, which is kept as swamp.old. The serve is left stopped. Safe to
  # repeat: a binary that is in place already stays.
  [ $# -eq 2 ] && hash64 "$1" && hash64 "$2" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ "$(sum "$ROOT/swamp")" = "$2" ]; then
    [ "$(sum "$ROOT/swamp.new")" = "$1" ] || refuse binary-digest
    undo() { bring_up; refuse "$1"; }
    take_down || undo stop
    as ln -f -- "$ROOT/swamp" "$ROOT/swamp.old" || undo keep
    as mv -f -- "$ROOT/swamp.new" "$ROOT/swamp" || undo switch
    as /bin/sh -c 'rm -f -- "$1"/release.* "$1/.stopped"' sh "$ROOT"
  fi
  [ "$(sum "$ROOT/swamp")" = "$1" ] || refuse binary-digest
  ok
  ;;
switch-back)
  # switch-back <old sha>: the binary a switch kept, in place again, the serve
  # left stopped. "kept" is false when there is none. Safe to repeat.
  [ $# -eq 1 ] && hash64 "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  kept=true
  if [ "$(sum "$ROOT/swamp")" != "$1" ]; then
    take_down || refuse stop
    if [ "$(sum "$ROOT/swamp.old")" = "$1" ]; then
      as mv -f -- "$ROOT/swamp.old" "$ROOT/swamp" || refuse switch
    else kept=false; fi
    as rm -f -- "$ROOT/.stopped"
  fi
  printf '{"kept":%s}\n' "$kept"
  ;;
discard)
  # discard: what an upgrade kept or staged beside the serve's binary.
  [ $# -eq 0 ] || fail arguments
  hold
  as /bin/sh -c 'rm -f -- "$1/swamp.old" "$1/swamp.new" "$1"/release.*' \
    sh "$ROOT" || refuse clear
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
    [ "$id" = "$SMOKEID" ] || fail workflow-id
    as /bin/sh -c 'umask 077; mkdir -p "$2/workflows" &&
      cp -- "$1" "$2/workflows/.new" &&
      mv -f -- "$2/workflows/.new" "$3"' sh \
      "$ROOT/workflow" "$ROOT/repo" "$WORKFLOW" || fail install
    [ "$(sum "$WORKFLOW")" = "$2" ] || fail install
    ;;
  behavior)
    as /bin/sh -c 'umask 077; d=$2/extensions/models/serve; mkdir -p "$d" &&
      cp -- "$1" "$d/.new" && mv -f -- "$d/.new" "$d/measure.ts"' sh \
      "$ROOT/behavior" "$ROOT/repo" || fail install
    [ "$(sum "$BEHAVIOR")" = "$2" ] || fail install
    # A definition that is not as swamp made it is made again.
    if ! defined; then
      as rm -f -- "$DEFINITION" || fail install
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
  # replaced in place (its listener, remote-only), or put there for a state
  # restored onto a new machine, and a running serve restarted with it and
  # with the repo as it is now. serve.yaml, with the Hub link in it, stays
  # as it is.
  [ $# -eq 2 ] && [ "$1" = "$UNIT" ] && hash64 "$2" || fail arguments
  [ -d "$UNITS" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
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
snapshot)
  # snapshot: the serve's state as one archive in .backup, taken with the
  # serve stopped. Whatever happens here, a serve this stopped is started
  # again: it does not wait for the Hub, and a lost connection ends nothing.
  [ $# -eq 0 ] || fail arguments
  hold
  [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    refuse not-installed
  # A restore that is not accepted or reverted yet keeps its state there.
  # So does an exchange of its credentials.
  [ ! -e "$ROOT/.replaced" ] && [ ! -e "$PREVIOUS" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  trap bring_up EXIT
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming"
  as mkdir -m 0700 -- "$ROOT/.backup" || refuse space
  need=$(weigh)
  # No smaller than the state is unpacked: checked before the serve stops.
  room "$need" || { as rm -rf -- "$ROOT/.backup"; refuse space; }
  from=$(date +%s)
  take_down || { as rm -rf -- "$ROOT/.backup"; refuse stop; }
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$e"; done
  copied=true
  as tar -czf "$ROOT/.backup/archive" -C "$ROOT" --anchored \
    --exclude=home/deno --exclude=home/deno-cache --exclude=home/cache \
    --exclude=home/source -- "$@" || copied=false
  back=true
  bring_up || back=false
  down=$(($(date +%s) - from))
  if ! $copied; then
    as rm -rf -- "$ROOT/.backup"
    $back || refuse copy-and-start
    refuse copy
  fi
  printf '{"size":%s,"sha256":"%s","unpacked":%s,"seconds":%s,"back":%s,"running":%s}\n' \
    "$(size "$ROOT/.backup/archive")" "$(sum "$ROOT/.backup/archive")" \
    "$((need * 1024))" "$down" "$back" "$(bool running)"
  ;;
resume)
  # resume: a serve that snapshot, swap or revert stopped and did not get
  # to start again.
  [ $# -eq 0 ] || fail arguments
  hold
  bring_up || refuse not-ready
  printf '{"running":%s}\n' "$(bool running)"
  ;;
send)
  # send: the archive's bytes on standard output. It holds every secret of
  # the member: only for ssh itself, never through @swamp/ssh.
  [ $# -eq 0 ] || fail arguments
  [ -f "$ROOT/.backup/archive" ] && [ ! -L "$ROOT/.backup/archive" ] || exit 1
  as cat -- "$ROOT/.backup/archive"
  exit
  ;;
clear)
  # clear: what a backup or a restore left behind.
  [ $# -eq 0 ] || fail arguments
  hold
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming" "$ROOT/.replaced" ||
    refuse clear
  ok
  ;;
receive)
  # receive <size> <unpacked size> <sha256>: an archive from standard input,
  # checked and unpacked beside the serve's state, which stays as it is.
  [ $# -eq 3 ] && number "$1" && number "$2" && hash64 "$3" || fail arguments
  hold
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  in=$ROOT/.incoming
  as rm -rf -- "$in" "$ROOT/.backup"
  room $((($1 + $2) / 1024)) || refuse space
  as mkdir -m 0700 -- "$in" "$in/state" || refuse space
  printf 'ready\n'
  as /bin/sh -c 'umask 077; head -c "$1" > "$2"' sh "$1" "$in/archive" ||
    { as rm -rf -- "$in"; refuse copy; }
  [ "$(sum "$in/archive")" = "$3" ] || { as rm -rf -- "$in"; refuse digest; }
  # Only the state's own names, and nothing that climbs out of them.
  as tar -tzf "$in/archive" | awk -F/ -v names=" $STATE " '
    index(names, " " $1 " ") == 0 || /(^|\/)\.\.(\/|$)/ { bad = 1 }
    END { exit bad || NR == 0 }' || { as rm -rf -- "$in"; refuse contents; }
  as tar -xzpf "$in/archive" --no-same-owner -C "$in/state" ||
    { as rm -rf -- "$in"; refuse unpack; }
  [ -f "$in/state/repo/.swamp/serve.yaml" ] && [ -f "$in/state/access" ] ||
    { as rm -rf -- "$in"; refuse contents; }
  as rm -f -- "$in/archive"
  as /bin/sh -c ': > "$1"' sh "$in/.ok" || refuse space
  ok
  ;;
swap)
  # swap <run>: the unpacked state in place of the serve's, which goes to
  # .replaced with its unit, under the run that may put it back. The serve
  # is left stopped.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -f "$ROOT/.incoming/.ok" ] || refuse not-staged
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  as rm -rf -- "$ROOT/.replaced.new"
  as mkdir -m 0700 -- "$ROOT/.replaced.new" || refuse space
  had=
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || had="$had$e "; done
  as /bin/sh -c 'umask 077; printf %s "$2" > "$1/.run" &&
    for e in $3; do echo "$e"; done > "$1/.had"' sh \
    "$ROOT/.replaced.new" "$1" "$had" || refuse space
  if [ -f "$UNITS/$UNIT" ]; then
    as /bin/sh -c 'umask 077; cat > "$1"' sh "$ROOT/.replaced.new/.unit" \
      < "$UNITS/$UNIT" || refuse space
  fi
  as mv -T -- "$ROOT/.replaced.new" "$ROOT/.replaced" || refuse swap
  undo() { put_back; bring_up; refuse "$1"; }
  take_down || undo stop
  for e in $STATE; do
    if [ -e "$ROOT/$e" ]; then
      as mv -T -- "$ROOT/$e" "$ROOT/.replaced/$e" || undo swap
    fi
    if [ -e "$ROOT/.incoming/state/$e" ]; then
      as mv -T -- "$ROOT/.incoming/state/$e" "$ROOT/$e" || undo swap
    fi
  done
  # What a backup leaves out of home, swamp makes or downloads again:
  # linked from the replaced state, it need not.
  for e in deno deno-cache cache; do
    if [ -d "$ROOT/.replaced/home/$e" ] && [ -d "$ROOT/home" ] &&
      [ ! -e "$ROOT/home/$e" ]; then
      as cp -al -- "$ROOT/.replaced/home/$e" "$ROOT/home/$e"
    fi
  done
  as rm -rf -- "$ROOT/.incoming"
  ok
  ;;
revert)
  # revert <run>: the state that run's swap replaced, put back and started.
  # Safe to repeat after a revert or a swap that stopped anywhere.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ ! -e "$ROOT/.replaced" ]; then
    bring_up
    printf '{"reverted":false,"running":%s}\n' "$(bool running)"
    exit
  fi
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  take_down || refuse stop
  put_back || refuse revert
  as rm -rf -- "$ROOT/.incoming"
  bring_up
  printf '{"reverted":true,"running":%s}\n' "$(bool running)"
  ;;
accept)
  # accept <run>: the restored state stays; what it replaced goes.
  # Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -e "$ROOT/.replaced" ] || { ok; exit; }
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  as rm -rf -- "$ROOT/.replaced" "$ROOT/.incoming" "$ROOT/.stopped" ||
    refuse clear
  ok
  ;;
digests)
  # digests: what the member's secret files are, for the caller to hold the
  # vault's against: the digests of the secrets, and the certificate and its
  # CA, which are public. Only for ssh itself, never through @swamp/ssh.
  [ $# -eq 0 ] || fail arguments
  printf '{"club":"%s","signin":"%s","key":"%s","cert":"%s","ca":"%s"}\n' \
    "$(sum "$ROOT/club")" "$(sum "$ROOT/signin")" "$(sum "$ROOT/key")" \
    "$(as cat -- "$ROOT/cert" | base64 | tr -d '\n')" \
    "$(as cat -- "$ROOT/ca" | base64 | tr -d '\n')"
  ;;
exchange)
  # exchange <run> <file|tokens>...: the staged files (<file>.next) in place
  # of the serve's, which are kept in .previous under the run, and with
  # "tokens" new tokens for the serve's own principals. The serve is stopped
  # for it and started again. One that does not come up gets its old files
  # back: "exchanged" is then false. Safe to repeat after it stopped anywhere.
  [ $# -ge 2 ] && uuid "$1" || fail arguments
  run=$1; shift
  names= tokens=false
  for n in "$@"; do
    case $n in
      club|signin|key|cert|ca) names="$names $n" ;;
      tokens) tokens=true ;;
      *) fail arguments ;;
    esac
  done
  hold
  [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    refuse not-installed
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  if [ ! -e "$PREVIOUS/.done" ]; then
    for n in $names; do plain "$ROOT/$n.next" || refuse not-staged; done
  fi
  if [ -e "$PREVIOUS" ]; then
    [ "$(as cat -- "$PREVIOUS/.run")" = "$run" ] || refuse other-run
  else
    as rm -rf -- "$PREVIOUS.new"
    as mkdir -m 0700 -- "$PREVIOUS.new" || refuse space
    as /bin/sh -c 'umask 077; printf %s "$2" > "$1/.run"' sh \
      "$PREVIOUS.new" "$run" || refuse space
    old=$names
    if $tokens; then old="$old access admin"; fi
    for n in $old; do
      [ ! -e "$ROOT/$n" ] || as cp -p -- "$ROOT/$n" "$PREVIOUS.new/$n" ||
        refuse space
    done
    as mv -T -- "$PREVIOUS.new" "$PREVIOUS" || refuse space
  fi
  from=$(date +%s)
  if [ ! -e "$PREVIOUS/.done" ]; then
    take_down || { bring_up; refuse stop; }
    as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || { bring_up; refuse space; }
    swapped=true
    for n in $names; do
      as mv -f -- "$ROOT/$n.next" "$ROOT/$n" || swapped=false
    done
    if $swapped && $tokens; then renew || swapped=false; fi
    if $swapped && bring_up && running; then
      as /bin/sh -c ': > "$1"' sh "$PREVIOUS/.done" || refuse space
    else
      # It may run, and not answer: only a start reads the files again.
      take_down
      give_back
      up=$(bring_up && bool running) || up=false
      printf '{"exchanged":false,"running":%s,"seconds":%s}\n' "$up" \
        "$(($(date +%s) - from))"
      exit
    fi
  fi
  printf '{"exchanged":true,"running":%s,"seconds":%s}\n' "$(bool running)" \
    "$(($(date +%s) - from))"
  ;;
exchange-back)
  # exchange-back <run>: the files that run's exchange replaced, in place
  # again, and the serve started with them. New tokens stay: swamp has no
  # way back to an old one. Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ -e "$PREVIOUS" ]; then
    [ "$(as cat -- "$PREVIOUS/.run")" = "$1" ] || refuse other-run
    take_down || refuse stop
    as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || refuse space
    give_back || refuse revert
  fi
  bring_up
  printf '{"running":%s}\n' "$(bool running)"
  ;;
exchange-done)
  # exchange-done <run>: the replaced tokens are shown to be refused by the
  # running serve, and what the exchange kept goes. Says "accepted" or
  # "unclear", and keeps them, when they are not. Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  old=none
  if [ -e "$PREVIOUS" ]; then
    [ "$(as cat -- "$PREVIOUS/.run")" = "$1" ] || refuse other-run
    for n in access admin; do
      [ -f "$PREVIOUS/$n" ] || continue
      # A token that was not replaced is the serve's own still.
      ! as cmp -s -- "$PREVIOUS/$n" "$ROOT/$n" || continue
      code=$(as cat -- "$PREVIOUS/$n" |
        sed 's/^/header = "Authorization: Bearer /; s/$/"/' |
        curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
          --cacert "$ROOT/ca" -K - "$SERVER/api/v1/health")
      case $code in
        401|403) [ "$old" != none ] || old=refused ;;
        2??) old=accepted; break ;;
        *) old=unclear; break ;;
      esac
    done
  fi
  case $old in none|refused)
    as rm -rf -- "$PREVIOUS" "$PREVIOUS.new" || refuse clear
    for n in club signin key cert ca; do
      as rm -f -- "$ROOT/$n.next" || refuse clear
    done ;;
  esac
  printf '{"tokens":"%s"}\n' "$old"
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

/** 2026.12.24.1 (a public address). */
const eighth = String.raw`#!/bin/sh
# swamp-serve-helper: the member side of @ehazlett/swamp/serve. Generated.
set -u
ROOT=@ROOT@
OWNER=@OWNER@
UNITS=@UNITS@
UNIT=swamp-serve.service
PROXYUNIT=swamp-serve-proxy.service
PROXYCFG=swamp-serve-proxy.cfg
SERVER=@SERVER@
PROBE=user:serve-probe
CLIENT=serve-probe
ADMIN=user:serve-admin
ADMINTOKEN=serve-admin
SMOKE=@ehazlett/swamp/serve-smoke
SMOKEID=a8268400-ba69-4cb8-9b6f-985f8a536561
MEASURE=serve-measure
MEASURETYPE=@ehazlett/swamp/measure
# The serve's own files in the repo. Everything else there is its users'.
WORKFLOW=$ROOT/repo/workflows/workflow-$SMOKEID.yaml
BEHAVIOR=$ROOT/repo/extensions/models/serve/measure.ts
DEFINITION=$ROOT/repo/models/$MEASURETYPE/$MEASURE.yaml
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
plain() { [ -f "$1" ] && [ ! -L "$1" ]; }
# The definition as swamp makes it for the smoke behavior. Its ID is the
# member's own, and swamp writes the type's version into it.
defined() {
  plain "$DEFINITION" || return 1
  [ "$(as sed -e '/^id: [0-9a-f-]*$/d' -e '/^typeVersion: [0-9.]*$/d' \
    -- "$DEFINITION")" = "type: '$MEASURETYPE'
name: $MEASURE
version: 1
tags: {}
globalArguments: {}
methods: {}" ]
}
# The users' own workflows and definitions, as swamp finds them: a find with
# more arguments, over the files that are not the serve's.
workflows() {
  as find "$ROOT/repo/workflows/" -maxdepth 1 -type f \
    -name 'workflow-*.yaml' ! -path "$WORKFLOW" "$@"
}
definitions() {
  as find "$ROOT/repo/models/" \( -type f -o -type l \) \
    -name '*.yaml' ! -path "$DEFINITION" "$@"
}
count() { "$@" -printf . | wc -c | tr -d ' '; }
# "key: value" at the top level of a YAML file, quoted or not.
top() {
  q="[\"']?"
  printf %s "^$q$1$q[[:space:]]*:[[:space:]]*$q$2$q[[:space:]]*(#.*)?\$"
}
# The first file of a user's that takes the name, ID or type of one of the
# serve's own: swamp may run that one in its place.
shadow() {
  {
    workflows -exec grep -lE -e "$(top name "$SMOKE")" \
      -e "$(top id "$SMOKEID")" -- {} +
    definitions -exec grep -lE -e "$(top name "$MEASURE")" -- {} +
    as find "$ROOT/repo/extensions/models/" -type f -name '*.ts' \
      ! -path "$BEHAVIOR" \
      -exec grep -lE "type:[[:space:]]*.$MEASURETYPE[^/A-Za-z0-9_-]" -- {} +
  } | head -n 1 | cut -c "$((\${#ROOT} + 7))-$((\${#ROOT} + 106))" |
    LC_ALL=C tr -c 'A-Za-z0-9@/._\n-' '?'
}
number() { case $1 in *[!0-9]*|'') return 1 ;; esac; [ \${#1} -le 15 ]; }

# Backup and restore. What a serve's state is, by name in the private
# directory: all of it but the binary, the scope and scratch files.
STATE="repo home config club signin key cert ca access admin"
# These operations say why they refuse: the word is the reply, and the exit
# is 0, since @swamp/ssh keeps the reply of a command that failed to itself.
refuse() { printf '{"error":"%s"}\n' "$1"; exit 0; }
# One of them at a time, held on the private directory itself for as long as
# this helper runs. Nothing it starts may inherit descriptor 9.
hold() { exec 9<"$ROOT"; flock -w 120 9 || refuse busy; }
running() { systemctl is-active --quiet "$UNIT" 9<&-; }
# Stop the serve, and say so in .stopped first: bring_up starts only a serve
# that was stopped here, now or by a helper that was killed since.
take_down() {
  running || return 0
  as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || return 1
  systemctl stop "$UNIT" >/dev/null 9<&-
}
bring_up() {
  [ -e "$ROOT/.stopped" ] || return 0
  systemctl enable --now "$UNIT" >/dev/null 9<&- || return 1
  i=0
  until curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; do
    i=$((i + 1)); [ "$i" -lt 90 ] || return 1; sleep 1
  done
  as rm -f -- "$ROOT/.stopped"
}
# KiB of the state, without what a backup leaves out.
weigh() {
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$ROOT/$e"; done
  as du -sck --exclude="$ROOT/home/deno" --exclude="$ROOT/home/deno-cache" \
    --exclude="$ROOT/home/cache" --exclude="$ROOT/home/source" -- "$@" |
    awk 'END { print $1 + 0 }'
}
# Room for this many KiB, with 64 MiB to spare.
room() {
  free=$(df -Pk -- "$ROOT" | awk 'NR == 2 { print $4 + 0 }')
  [ "\${free:-0}" -gt $(($1 + 65536)) ]
}
# .replaced back in place, from wherever a swap or an earlier put_back
# stopped: a name still in .replaced is the serve's own; one that is not,
# and that the serve did not have, came with the restore.
put_back() {
  for e in $STATE; do
    if [ -e "$ROOT/.replaced/$e" ]; then
      as rm -rf -- "$ROOT/$e" || return 1
      as mv -T -- "$ROOT/.replaced/$e" "$ROOT/$e" || return 1
    elif ! as grep -qx "$e" "$ROOT/.replaced/.had"; then
      as rm -rf -- "$ROOT/$e" || return 1
    fi
  done
  if [ -f "$ROOT/.replaced/.unit" ]; then
    as cat -- "$ROOT/.replaced/.unit" > "$UNITS/.$UNIT.new" &&
      chmod 0644 -- "$UNITS/.$UNIT.new" &&
      mv -f -- "$UNITS/.$UNIT.new" "$UNITS/$UNIT" &&
      systemctl daemon-reload || return 1
  fi
  as rm -rf -- "$ROOT/.replaced"
}

# A credential exchange. What it replaced waits in .previous, under its run,
# until the caller says that it may go.
PREVIOUS=$ROOT/.previous
# The files an exchange replaced, back in place. They stay in .previous: a
# helper that is killed here can do it again.
give_back() {
  for n in club signin key cert ca; do
    [ -e "$PREVIOUS/$n" ] || continue
    as cp -p -- "$PREVIOUS/$n" "$ROOT/.back" &&
      as mv -f -- "$ROOT/.back" "$ROOT/$n" || return 1
  done
  as rm -f -- "$PREVIOUS/.done"
  # A token replaced in swamp whose file was not written yet.
  for n in access admin; do
    [ ! -e "$PREVIOUS/.$n" ] || [ -e "$PREVIOUS/.$n.written" ] ||
      token "$n" || return 1
  done
}
# The token of one of the serve's own principals, from swamp into its file, on
# the member only.
token() {
  case $1 in access) name=$CLIENT ;; admin) name=$ADMINTOKEN ;; esac
  tok=$(sw "$ROOT/repo" access token reveal "$name" --yes --json |
    sed -n "s/^  \"token\": \"\($name\.[A-Za-z0-9_-]*\)\",\{0,1\}$/\1/p" |
    head -n 1)
  [ -n "$tok" ] || return 1
  printf %s "$tok" | as /bin/sh -c 'umask 077; cat > "$1.new" &&
    mv -f -- "$1.new" "$1" && : > "$2"' sh "$ROOT/$1" \
    "$PREVIOUS/.$1.written" || { tok=; return 1; }
  tok=
}
# New tokens for the serve's own principals, each made once per exchange. The
# serve is stopped: a local change needs the datastore.
renew() {
  for n in access admin; do
    [ -e "$PREVIOUS/$n" ] || continue
    case $n in access) name=$CLIENT ;; admin) name=$ADMINTOKEN ;; esac
    if [ ! -e "$PREVIOUS/.$n" ]; then
      sw "$ROOT/repo" access token rotate "$name" --json >/dev/null || return 1
      as /bin/sh -c ': > "$1"' sh "$PREVIOUS/.$n" || return 1
    fi
    [ -e "$PREVIOUS/.$n.written" ] || token "$n" || return 1
  done
}

if [ "$op" != inspect ] && [ "$op" != prepare ]; then mine || fail scope; fi
case $op in
inspect)
  # What is installed, without a secret and without writing anything.
  scope=null binary=null ver=null repo=false workflow=null behavior=null
  service=null client=absent token=false hub=null running=false link=unjoined
  listen=null admin=false shadow=null workflows=0 definitions=0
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
      # The serve's own files, by their digests. A user's are counted, and
      # only one that would run in place of the serve's is named.
      plain "$WORKFLOW" && workflow=\"$(sum "$WORKFLOW")\"
      plain "$BEHAVIOR" && defined && behavior=\"$(sum "$BEHAVIOR")\"
      s=$(shadow); [ -z "$s" ] || shadow=\"$s\"
      workflows=$(count workflows) definitions=$(count definitions)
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
      a=$(sed -n 's/^ExecStart=.* --trusted-hosts \([0-9.]*\)[ ,].*$/\1/p' \
        "$UNITS/$UNIT" | head -n 1)
      [ -n "$a" ] && listen=\"$a\"
    fi
    [ -f "$ROOT/admin" ] && admin=true
    [ -f "$ROOT/join" ] && token=true
    systemctl is-active --quiet "$UNIT" && running=true
  fi
  printf '{"arch":"%s","os":"%s","scope":%s,"binary":%s,"version":%s,"repo":%s,"workflow":%s,"behavior":%s,"service":%s,"client":"%s","token":%s,"configuredHub":%s,"running":%s,"link":"%s","listen":%s,"admin":%s,"shadow":%s,"userContent":{"workflows":%s,"definitions":%s}}\n' \
    "$(uname -m)" "$(uname -s | tr A-Z a-z)" "$scope" "$binary" "$ver" \
    "$repo" "$workflow" "$behavior" "$service" "$client" "$token" "$hub" \
    "$running" "$link" "$listen" "$admin" "$shadow" "$workflows" \
    "$definitions"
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
switch)
  # switch <new sha> <old sha>: the checked binary (swamp.new) in place of the
  # serve's, which is kept as swamp.old. The serve is left stopped. Safe to
  # repeat: a binary that is in place already stays.
  [ $# -eq 2 ] && hash64 "$1" && hash64 "$2" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ "$(sum "$ROOT/swamp")" = "$2" ]; then
    [ "$(sum "$ROOT/swamp.new")" = "$1" ] || refuse binary-digest
    undo() { bring_up; refuse "$1"; }
    take_down || undo stop
    as ln -f -- "$ROOT/swamp" "$ROOT/swamp.old" || undo keep
    as mv -f -- "$ROOT/swamp.new" "$ROOT/swamp" || undo switch
    as /bin/sh -c 'rm -f -- "$1"/release.* "$1/.stopped"' sh "$ROOT"
  fi
  [ "$(sum "$ROOT/swamp")" = "$1" ] || refuse binary-digest
  ok
  ;;
switch-back)
  # switch-back <old sha>: the binary a switch kept, in place again, the serve
  # left stopped. "kept" is false when there is none. Safe to repeat.
  [ $# -eq 1 ] && hash64 "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  kept=true
  if [ "$(sum "$ROOT/swamp")" != "$1" ]; then
    take_down || refuse stop
    if [ "$(sum "$ROOT/swamp.old")" = "$1" ]; then
      as mv -f -- "$ROOT/swamp.old" "$ROOT/swamp" || refuse switch
    else kept=false; fi
    as rm -f -- "$ROOT/.stopped"
  fi
  printf '{"kept":%s}\n' "$kept"
  ;;
discard)
  # discard: what an upgrade kept or staged beside the serve's binary.
  [ $# -eq 0 ] || fail arguments
  hold
  as /bin/sh -c 'rm -f -- "$1/swamp.old" "$1/swamp.new" "$1"/release.*' \
    sh "$ROOT" || refuse clear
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
    [ "$id" = "$SMOKEID" ] || fail workflow-id
    as /bin/sh -c 'umask 077; mkdir -p "$2/workflows" &&
      cp -- "$1" "$2/workflows/.new" &&
      mv -f -- "$2/workflows/.new" "$3"' sh \
      "$ROOT/workflow" "$ROOT/repo" "$WORKFLOW" || fail install
    [ "$(sum "$WORKFLOW")" = "$2" ] || fail install
    ;;
  behavior)
    as /bin/sh -c 'umask 077; d=$2/extensions/models/serve; mkdir -p "$d" &&
      cp -- "$1" "$d/.new" && mv -f -- "$d/.new" "$d/measure.ts"' sh \
      "$ROOT/behavior" "$ROOT/repo" || fail install
    [ "$(sum "$BEHAVIOR")" = "$2" ] || fail install
    # A definition that is not as swamp made it is made again.
    if ! defined; then
      as rm -f -- "$DEFINITION" || fail install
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
  # replaced in place (its listener, remote-only), or put there for a state
  # restored onto a new machine, and a running serve restarted with it and
  # with the repo as it is now. serve.yaml, with the Hub link in it, stays
  # as it is.
  [ $# -eq 2 ] && [ "$1" = "$UNIT" ] && hash64 "$2" || fail arguments
  [ -d "$UNITS" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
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
public-grant)
  # public-grant <subject> <action> <resource>: what a public serve's own
  # admin token and its collectives are granted. The serve is stopped.
  [ $# -eq 3 ] || fail arguments
  case $1 in
    collective:*)
      case \${1#collective:} in *[!A-Za-z0-9_-]*|'') fail arguments ;; esac
      case "$2 $3" in
        "read workflow:*"|"read behavior:*"|"read data:*") ;;
        *) fail arguments ;;
      esac ;;
    "$ADMIN") [ "$2 $3" = "admin access:*" ] || fail arguments ;;
    *) fail arguments ;;
  esac
  ! systemctl is-active --quiet "$UNIT" || fail running
  sw "$ROOT/repo" access grant create --subject "$1" --allow "$2" --on "$3" \
    --json >/dev/null || fail grant
  ok
  ;;
publish)
  # publish <proxy sha> <proxy unit sha> <unit sha>: HAProxy, its settings and
  # unit, and the serve's unit, then the serve is started. It may wait for a
  # person's approval (sign-in), so nothing here waits for it.
  $ROOTUSER || fail login
  [ $# -eq 3 ] && hash64 "$1" && hash64 "$2" && hash64 "$3" || fail arguments
  [ -d "$UNITS" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    fail not-installed
  if ! command -v haproxy >/dev/null; then
    export DEBIAN_FRONTEND=noninteractive
    # A fresh image may have no package lists yet.
    apt-get install -y --no-install-recommends haproxy >/dev/null ||
      { apt-get update >/dev/null &&
        apt-get install -y --no-install-recommends haproxy >/dev/null; } ||
      fail proxy-package
    systemctl disable --now haproxy.service >/dev/null
  fi
  # The serve's unit last: with it in place, all of it is.
  for part in "proxy $1 $PROXYCFG" "proxy-unit $2 $PROXYUNIT" "unit $3 $UNIT"; do
    set -- $part
    tmp="\${UNITS:?}/.\${3:?}.new"
    as cat -- "$ROOT/$1" > "$tmp" || fail "$1"
    s=$(sha256sum < "$tmp")
    [ "\${s%% *}" = "$2" ] || fail "$1-digest"
    chmod 0644 -- "$tmp" && mv -f -- "$tmp" "$UNITS/$3" || fail "$1"
  done
  systemctl daemon-reload || fail daemon-reload
  # Enabled for the serve's unit: it comes and goes with the serve.
  systemctl enable "$PROXYUNIT" >/dev/null || fail proxy-enable
  systemctl enable --now "$UNIT" >/dev/null || fail start
  ok
  ;;
proxied)
  # proxied <proxy sha> <proxy unit sha>: whether that proxy is in place. A
  # member brought back on a new machine has none.
  [ $# -eq 2 ] && hash64 "$1" && hash64 "$2" || fail arguments
  there=false
  if [ -f "$UNITS/$PROXYCFG" ] && [ -f "$UNITS/$PROXYUNIT" ]; then
    a=$(sha256sum < "$UNITS/$PROXYCFG") && b=$(sha256sum < "$UNITS/$PROXYUNIT") ||
      fail proxy
    [ "\${a%% *} \${b%% *}" != "$1 $2" ] || there=true
  fi
  printf '{"proxied":%s}\n' "$there"
  ;;
sign-in)
  # sign-in code|ready: until the serve answers, up to 45 s. With "code", also
  # until it asks for an approval: the address and code its log has for a
  # person. No other line of the log is ever shown.
  case "$*" in code|ready) ;; *) fail arguments ;; esac
  i=0 state=starting url= code=
  while [ "$i" -lt 45 ]; do
    if curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; then
      printf '{"state":"ready"}\n'; exit 0
    fi
    systemctl is-active --quiet "$UNIT" ||
      { printf '{"state":"stopped"}\n'; exit 0; }
    if [ -z "$code" ]; then
      run=$(systemctl show -p InvocationID --value "$UNIT")
      case $run in *[!0-9a-f]*|'') fail journal ;; esac
      line=$(journalctl "_SYSTEMD_INVOCATION_ID=$run" -o cat --no-pager |
        sed -n 's/^.*[Vv]isit "\{0,1\}\(https:[A-Za-z0-9.\/?=_%:-]*\)"\{0,1\} and verify code: "\{0,1\}\([A-Z0-9-]*\).*$/\1 \2/p' |
        tail -n 1)
      url=\${line%% *} code=\${line#* }
    fi
    if [ -n "$code" ]; then
      state=waiting
      [ "$1" = ready ] || break
    fi
    i=$((i + 1)); sleep 1
  done
  if [ "$state" = waiting ]; then
    printf '{"state":"waiting","url":"%s","code":"%s"}\n' "$url" "$code"
  else printf '{"state":"%s"}\n' "$state"; fi
  ;;
unpublish)
  # unpublish: the proxy stopped and gone. HAProxy itself stays installed.
  [ $# -eq 0 ] || fail arguments
  if [ -e "$UNITS/$PROXYUNIT" ]; then
    $ROOTUSER || fail login
    systemctl disable --now "$PROXYUNIT" >/dev/null || fail proxy
    rm -f -- "\${UNITS:?}/\${PROXYUNIT:?}" "\${UNITS:?}/\${PROXYCFG:?}" ||
      fail proxy
    systemctl daemon-reload || fail daemon-reload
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
snapshot)
  # snapshot: the serve's state as one archive in .backup, taken with the
  # serve stopped. Whatever happens here, a serve this stopped is started
  # again: it does not wait for the Hub, and a lost connection ends nothing.
  [ $# -eq 0 ] || fail arguments
  hold
  [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    refuse not-installed
  # A restore that is not accepted or reverted yet keeps its state there.
  # So does an exchange of its credentials.
  [ ! -e "$ROOT/.replaced" ] && [ ! -e "$PREVIOUS" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  trap bring_up EXIT
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming"
  as mkdir -m 0700 -- "$ROOT/.backup" || refuse space
  need=$(weigh)
  # No smaller than the state is unpacked: checked before the serve stops.
  room "$need" || { as rm -rf -- "$ROOT/.backup"; refuse space; }
  from=$(date +%s)
  take_down || { as rm -rf -- "$ROOT/.backup"; refuse stop; }
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$e"; done
  copied=true
  as tar -czf "$ROOT/.backup/archive" -C "$ROOT" --anchored \
    --exclude=home/deno --exclude=home/deno-cache --exclude=home/cache \
    --exclude=home/source -- "$@" || copied=false
  back=true
  bring_up || back=false
  down=$(($(date +%s) - from))
  if ! $copied; then
    as rm -rf -- "$ROOT/.backup"
    $back || refuse copy-and-start
    refuse copy
  fi
  printf '{"size":%s,"sha256":"%s","unpacked":%s,"seconds":%s,"back":%s,"running":%s}\n' \
    "$(size "$ROOT/.backup/archive")" "$(sum "$ROOT/.backup/archive")" \
    "$((need * 1024))" "$down" "$back" "$(bool running)"
  ;;
resume)
  # resume: a serve that snapshot, swap or revert stopped and did not get
  # to start again.
  [ $# -eq 0 ] || fail arguments
  hold
  bring_up || refuse not-ready
  printf '{"running":%s}\n' "$(bool running)"
  ;;
send)
  # send: the archive's bytes on standard output. It holds every secret of
  # the member: only for ssh itself, never through @swamp/ssh.
  [ $# -eq 0 ] || fail arguments
  [ -f "$ROOT/.backup/archive" ] && [ ! -L "$ROOT/.backup/archive" ] || exit 1
  as cat -- "$ROOT/.backup/archive"
  exit
  ;;
clear)
  # clear: what a backup or a restore left behind.
  [ $# -eq 0 ] || fail arguments
  hold
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming" "$ROOT/.replaced" ||
    refuse clear
  ok
  ;;
receive)
  # receive <size> <unpacked size> <sha256>: an archive from standard input,
  # checked and unpacked beside the serve's state, which stays as it is.
  [ $# -eq 3 ] && number "$1" && number "$2" && hash64 "$3" || fail arguments
  hold
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  in=$ROOT/.incoming
  as rm -rf -- "$in" "$ROOT/.backup"
  room $((($1 + $2) / 1024)) || refuse space
  as mkdir -m 0700 -- "$in" "$in/state" || refuse space
  printf 'ready\n'
  as /bin/sh -c 'umask 077; head -c "$1" > "$2"' sh "$1" "$in/archive" ||
    { as rm -rf -- "$in"; refuse copy; }
  [ "$(sum "$in/archive")" = "$3" ] || { as rm -rf -- "$in"; refuse digest; }
  # Only the state's own names, and nothing that climbs out of them.
  as tar -tzf "$in/archive" | awk -F/ -v names=" $STATE " '
    index(names, " " $1 " ") == 0 || /(^|\/)\.\.(\/|$)/ { bad = 1 }
    END { exit bad || NR == 0 }' || { as rm -rf -- "$in"; refuse contents; }
  as tar -xzpf "$in/archive" --no-same-owner -C "$in/state" ||
    { as rm -rf -- "$in"; refuse unpack; }
  [ -f "$in/state/repo/.swamp/serve.yaml" ] && [ -f "$in/state/access" ] ||
    { as rm -rf -- "$in"; refuse contents; }
  as rm -f -- "$in/archive"
  as /bin/sh -c ': > "$1"' sh "$in/.ok" || refuse space
  ok
  ;;
swap)
  # swap <run>: the unpacked state in place of the serve's, which goes to
  # .replaced with its unit, under the run that may put it back. The serve
  # is left stopped.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -f "$ROOT/.incoming/.ok" ] || refuse not-staged
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  as rm -rf -- "$ROOT/.replaced.new"
  as mkdir -m 0700 -- "$ROOT/.replaced.new" || refuse space
  had=
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || had="$had$e "; done
  as /bin/sh -c 'umask 077; printf %s "$2" > "$1/.run" &&
    for e in $3; do echo "$e"; done > "$1/.had"' sh \
    "$ROOT/.replaced.new" "$1" "$had" || refuse space
  if [ -f "$UNITS/$UNIT" ]; then
    as /bin/sh -c 'umask 077; cat > "$1"' sh "$ROOT/.replaced.new/.unit" \
      < "$UNITS/$UNIT" || refuse space
  fi
  as mv -T -- "$ROOT/.replaced.new" "$ROOT/.replaced" || refuse swap
  undo() { put_back; bring_up; refuse "$1"; }
  take_down || undo stop
  for e in $STATE; do
    if [ -e "$ROOT/$e" ]; then
      as mv -T -- "$ROOT/$e" "$ROOT/.replaced/$e" || undo swap
    fi
    if [ -e "$ROOT/.incoming/state/$e" ]; then
      as mv -T -- "$ROOT/.incoming/state/$e" "$ROOT/$e" || undo swap
    fi
  done
  # What a backup leaves out of home, swamp makes or downloads again:
  # linked from the replaced state, it need not.
  for e in deno deno-cache cache; do
    if [ -d "$ROOT/.replaced/home/$e" ] && [ -d "$ROOT/home" ] &&
      [ ! -e "$ROOT/home/$e" ]; then
      as cp -al -- "$ROOT/.replaced/home/$e" "$ROOT/home/$e"
    fi
  done
  as rm -rf -- "$ROOT/.incoming"
  ok
  ;;
revert)
  # revert <run>: the state that run's swap replaced, put back and started.
  # Safe to repeat after a revert or a swap that stopped anywhere.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ ! -e "$ROOT/.replaced" ]; then
    bring_up
    printf '{"reverted":false,"running":%s}\n' "$(bool running)"
    exit
  fi
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  take_down || refuse stop
  put_back || refuse revert
  as rm -rf -- "$ROOT/.incoming"
  bring_up
  printf '{"reverted":true,"running":%s}\n' "$(bool running)"
  ;;
accept)
  # accept <run>: the restored state stays; what it replaced goes.
  # Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -e "$ROOT/.replaced" ] || { ok; exit; }
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  as rm -rf -- "$ROOT/.replaced" "$ROOT/.incoming" "$ROOT/.stopped" ||
    refuse clear
  ok
  ;;
digests)
  # digests: what the member's secret files are, for the caller to hold the
  # vault's against: the digests of the secrets, and the certificate and its
  # CA, which are public. Only for ssh itself, never through @swamp/ssh.
  [ $# -eq 0 ] || fail arguments
  printf '{"club":"%s","signin":"%s","key":"%s","cert":"%s","ca":"%s"}\n' \
    "$(sum "$ROOT/club")" "$(sum "$ROOT/signin")" "$(sum "$ROOT/key")" \
    "$(as cat -- "$ROOT/cert" | base64 | tr -d '\n')" \
    "$(as cat -- "$ROOT/ca" | base64 | tr -d '\n')"
  ;;
exchange)
  # exchange <run> <file|tokens>...: the staged files (<file>.next) in place
  # of the serve's, which are kept in .previous under the run, and with
  # "tokens" new tokens for the serve's own principals. The serve is stopped
  # for it and started again. One that does not come up gets its old files
  # back: "exchanged" is then false. Safe to repeat after it stopped anywhere.
  [ $# -ge 2 ] && uuid "$1" || fail arguments
  run=$1; shift
  names= tokens=false
  for n in "$@"; do
    case $n in
      club|signin|key|cert|ca) names="$names $n" ;;
      tokens) tokens=true ;;
      *) fail arguments ;;
    esac
  done
  hold
  [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    refuse not-installed
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  if [ ! -e "$PREVIOUS/.done" ]; then
    for n in $names; do plain "$ROOT/$n.next" || refuse not-staged; done
  fi
  if [ -e "$PREVIOUS" ]; then
    [ "$(as cat -- "$PREVIOUS/.run")" = "$run" ] || refuse other-run
  else
    as rm -rf -- "$PREVIOUS.new"
    as mkdir -m 0700 -- "$PREVIOUS.new" || refuse space
    as /bin/sh -c 'umask 077; printf %s "$2" > "$1/.run"' sh \
      "$PREVIOUS.new" "$run" || refuse space
    old=$names
    if $tokens; then old="$old access admin"; fi
    for n in $old; do
      [ ! -e "$ROOT/$n" ] || as cp -p -- "$ROOT/$n" "$PREVIOUS.new/$n" ||
        refuse space
    done
    as mv -T -- "$PREVIOUS.new" "$PREVIOUS" || refuse space
  fi
  from=$(date +%s)
  if [ ! -e "$PREVIOUS/.done" ]; then
    take_down || { bring_up; refuse stop; }
    as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || { bring_up; refuse space; }
    swapped=true
    for n in $names; do
      as mv -f -- "$ROOT/$n.next" "$ROOT/$n" || swapped=false
    done
    if $swapped && $tokens; then renew || swapped=false; fi
    if $swapped && bring_up && running; then
      as /bin/sh -c ': > "$1"' sh "$PREVIOUS/.done" || refuse space
    else
      # It may run, and not answer: only a start reads the files again.
      take_down
      give_back
      up=$(bring_up && bool running) || up=false
      printf '{"exchanged":false,"running":%s,"seconds":%s}\n' "$up" \
        "$(($(date +%s) - from))"
      exit
    fi
  fi
  printf '{"exchanged":true,"running":%s,"seconds":%s}\n' "$(bool running)" \
    "$(($(date +%s) - from))"
  ;;
exchange-back)
  # exchange-back <run>: the files that run's exchange replaced, in place
  # again, and the serve started with them. New tokens stay: swamp has no
  # way back to an old one. Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ -e "$PREVIOUS" ]; then
    [ "$(as cat -- "$PREVIOUS/.run")" = "$1" ] || refuse other-run
    take_down || refuse stop
    as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || refuse space
    give_back || refuse revert
  fi
  bring_up
  printf '{"running":%s}\n' "$(bool running)"
  ;;
exchange-done)
  # exchange-done <run>: the replaced tokens are shown to be refused by the
  # running serve, and what the exchange kept goes. Says "accepted" or
  # "unclear", and keeps them, when they are not. Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  old=none
  if [ -e "$PREVIOUS" ]; then
    [ "$(as cat -- "$PREVIOUS/.run")" = "$1" ] || refuse other-run
    for n in access admin; do
      [ -f "$PREVIOUS/$n" ] || continue
      # A token that was not replaced is the serve's own still.
      ! as cmp -s -- "$PREVIOUS/$n" "$ROOT/$n" || continue
      code=$(as cat -- "$PREVIOUS/$n" |
        sed 's/^/header = "Authorization: Bearer /; s/$/"/' |
        curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
          --cacert "$ROOT/ca" -K - "$SERVER/api/v1/health")
      case $code in
        401|403) [ "$old" != none ] || old=refused ;;
        2??) old=accepted; break ;;
        *) old=unclear; break ;;
      esac
    done
  fi
  case $old in none|refused)
    as rm -rf -- "$PREVIOUS" "$PREVIOUS.new" || refuse clear
    for n in club signin key cert ca; do
      as rm -f -- "$ROOT/$n.next" || refuse clear
    done ;;
  esac
  printf '{"tokens":"%s"}\n' "$old"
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

/** 2026.12.30.1 (why a serve stopped). */
const ninth = String.raw`#!/bin/sh
# swamp-serve-helper: the member side of @ehazlett/swamp/serve. Generated.
set -u
ROOT=@ROOT@
OWNER=@OWNER@
UNITS=@UNITS@
UNIT=swamp-serve.service
PROXYUNIT=swamp-serve-proxy.service
PROXYCFG=swamp-serve-proxy.cfg
SERVER=@SERVER@
PROBE=user:serve-probe
CLIENT=serve-probe
ADMIN=user:serve-admin
ADMINTOKEN=serve-admin
SMOKE=@ehazlett/swamp/serve-smoke
SMOKEID=a8268400-ba69-4cb8-9b6f-985f8a536561
MEASURE=serve-measure
MEASURETYPE=@ehazlett/swamp/measure
# The serve's own files in the repo. Everything else there is its users'.
WORKFLOW=$ROOT/repo/workflows/workflow-$SMOKEID.yaml
BEHAVIOR=$ROOT/repo/extensions/models/serve/measure.ts
DEFINITION=$ROOT/repo/models/$MEASURETYPE/$MEASURE.yaml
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
plain() { [ -f "$1" ] && [ ! -L "$1" ]; }
# The definition as swamp makes it for the smoke behavior. Its ID is the
# member's own, and swamp writes the type's version into it.
defined() {
  plain "$DEFINITION" || return 1
  [ "$(as sed -e '/^id: [0-9a-f-]*$/d' -e '/^typeVersion: [0-9.]*$/d' \
    -- "$DEFINITION")" = "type: '$MEASURETYPE'
name: $MEASURE
version: 1
tags: {}
globalArguments: {}
methods: {}" ]
}
# The users' own workflows and definitions, as swamp finds them: a find with
# more arguments, over the files that are not the serve's.
workflows() {
  as find "$ROOT/repo/workflows/" -maxdepth 1 -type f \
    -name 'workflow-*.yaml' ! -path "$WORKFLOW" "$@"
}
definitions() {
  as find "$ROOT/repo/models/" \( -type f -o -type l \) \
    -name '*.yaml' ! -path "$DEFINITION" "$@"
}
count() { "$@" -printf . | wc -c | tr -d ' '; }
# "key: value" at the top level of a YAML file, quoted or not.
top() {
  q="[\"']?"
  printf %s "^$q$1$q[[:space:]]*:[[:space:]]*$q$2$q[[:space:]]*(#.*)?\$"
}
# The first file of a user's that takes the name, ID or type of one of the
# serve's own: swamp may run that one in its place.
shadow() {
  {
    workflows -exec grep -lE -e "$(top name "$SMOKE")" \
      -e "$(top id "$SMOKEID")" -- {} +
    definitions -exec grep -lE -e "$(top name "$MEASURE")" -- {} +
    as find "$ROOT/repo/extensions/models/" -type f -name '*.ts' \
      ! -path "$BEHAVIOR" \
      -exec grep -lE "type:[[:space:]]*.$MEASURETYPE[^/A-Za-z0-9_-]" -- {} +
  } | head -n 1 | cut -c "$((\${#ROOT} + 7))-$((\${#ROOT} + 106))" |
    LC_ALL=C tr -c 'A-Za-z0-9@/._\n-' '?'
}
number() { case $1 in *[!0-9]*|'') return 1 ;; esac; [ \${#1} -le 15 ]; }

# Backup and restore. What a serve's state is, by name in the private
# directory: all of it but the binary, the scope and scratch files.
STATE="repo home config club signin key cert ca access admin"
# These operations say why they refuse: the word is the reply, and the exit
# is 0, since @swamp/ssh keeps the reply of a command that failed to itself.
refuse() { printf '{"error":"%s"}\n' "$1"; exit 0; }
# One of them at a time, held on the private directory itself for as long as
# this helper runs. Nothing it starts may inherit descriptor 9.
hold() { exec 9<"$ROOT"; flock -w 120 9 || refuse busy; }
running() { systemctl is-active --quiet "$UNIT" 9<&-; }
# Stop the serve, and say so in .stopped first: bring_up starts only a serve
# that was stopped here, now or by a helper that was killed since.
take_down() {
  running || return 0
  as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || return 1
  systemctl stop "$UNIT" >/dev/null 9<&-
}
bring_up() {
  [ -e "$ROOT/.stopped" ] || return 0
  systemctl enable --now "$UNIT" >/dev/null 9<&- || return 1
  i=0
  until curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; do
    i=$((i + 1)); [ "$i" -lt 90 ] || return 1; sleep 1
  done
  as rm -f -- "$ROOT/.stopped"
}
# KiB of the state, without what a backup leaves out.
weigh() {
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$ROOT/$e"; done
  as du -sck --exclude="$ROOT/home/deno" --exclude="$ROOT/home/deno-cache" \
    --exclude="$ROOT/home/cache" --exclude="$ROOT/home/source" -- "$@" |
    awk 'END { print $1 + 0 }'
}
# Room for this many KiB, with 64 MiB to spare.
room() {
  free=$(df -Pk -- "$ROOT" | awk 'NR == 2 { print $4 + 0 }')
  [ "\${free:-0}" -gt $(($1 + 65536)) ]
}
# .replaced back in place, from wherever a swap or an earlier put_back
# stopped: a name still in .replaced is the serve's own; one that is not,
# and that the serve did not have, came with the restore.
put_back() {
  for e in $STATE; do
    if [ -e "$ROOT/.replaced/$e" ]; then
      as rm -rf -- "$ROOT/$e" || return 1
      as mv -T -- "$ROOT/.replaced/$e" "$ROOT/$e" || return 1
    elif ! as grep -qx "$e" "$ROOT/.replaced/.had"; then
      as rm -rf -- "$ROOT/$e" || return 1
    fi
  done
  if [ -f "$ROOT/.replaced/.unit" ]; then
    as cat -- "$ROOT/.replaced/.unit" > "$UNITS/.$UNIT.new" &&
      chmod 0644 -- "$UNITS/.$UNIT.new" &&
      mv -f -- "$UNITS/.$UNIT.new" "$UNITS/$UNIT" &&
      systemctl daemon-reload || return 1
  fi
  as rm -rf -- "$ROOT/.replaced"
}

# A credential exchange. What it replaced waits in .previous, under its run,
# until the caller says that it may go.
PREVIOUS=$ROOT/.previous
# The files an exchange replaced, back in place. They stay in .previous: a
# helper that is killed here can do it again.
give_back() {
  for n in club signin key cert ca; do
    [ -e "$PREVIOUS/$n" ] || continue
    as cp -p -- "$PREVIOUS/$n" "$ROOT/.back" &&
      as mv -f -- "$ROOT/.back" "$ROOT/$n" || return 1
  done
  as rm -f -- "$PREVIOUS/.done"
  # A token replaced in swamp whose file was not written yet.
  for n in access admin; do
    [ ! -e "$PREVIOUS/.$n" ] || [ -e "$PREVIOUS/.$n.written" ] ||
      token "$n" || return 1
  done
}
# The token of one of the serve's own principals, from swamp into its file, on
# the member only.
token() {
  case $1 in access) name=$CLIENT ;; admin) name=$ADMINTOKEN ;; esac
  tok=$(sw "$ROOT/repo" access token reveal "$name" --yes --json |
    sed -n "s/^  \"token\": \"\($name\.[A-Za-z0-9_-]*\)\",\{0,1\}$/\1/p" |
    head -n 1)
  [ -n "$tok" ] || return 1
  printf %s "$tok" | as /bin/sh -c 'umask 077; cat > "$1.new" &&
    mv -f -- "$1.new" "$1" && : > "$2"' sh "$ROOT/$1" \
    "$PREVIOUS/.$1.written" || { tok=; return 1; }
  tok=
}
# New tokens for the serve's own principals, each made once per exchange. The
# serve is stopped: a local change needs the datastore.
renew() {
  for n in access admin; do
    [ -e "$PREVIOUS/$n" ] || continue
    case $n in access) name=$CLIENT ;; admin) name=$ADMINTOKEN ;; esac
    if [ ! -e "$PREVIOUS/.$n" ]; then
      sw "$ROOT/repo" access token rotate "$name" --json >/dev/null || return 1
      as /bin/sh -c ': > "$1"' sh "$PREVIOUS/.$n" || return 1
    fi
    [ -e "$PREVIOUS/.$n.written" ] || token "$n" || return 1
  done
}

if [ "$op" != inspect ] && [ "$op" != prepare ]; then mine || fail scope; fi
case $op in
inspect)
  # What is installed, without a secret and without writing anything.
  scope=null binary=null ver=null repo=false workflow=null behavior=null
  service=null client=absent token=false hub=null running=false link=unjoined
  listen=null admin=false shadow=null workflows=0 definitions=0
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
      # The serve's own files, by their digests. A user's are counted, and
      # only one that would run in place of the serve's is named.
      plain "$WORKFLOW" && workflow=\"$(sum "$WORKFLOW")\"
      plain "$BEHAVIOR" && defined && behavior=\"$(sum "$BEHAVIOR")\"
      s=$(shadow); [ -z "$s" ] || shadow=\"$s\"
      workflows=$(count workflows) definitions=$(count definitions)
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
      a=$(sed -n 's/^ExecStart=.* --trusted-hosts \([0-9.]*\)[ ,].*$/\1/p' \
        "$UNITS/$UNIT" | head -n 1)
      [ -n "$a" ] && listen=\"$a\"
    fi
    [ -f "$ROOT/admin" ] && admin=true
    [ -f "$ROOT/join" ] && token=true
    systemctl is-active --quiet "$UNIT" && running=true
  fi
  printf '{"arch":"%s","os":"%s","scope":%s,"binary":%s,"version":%s,"repo":%s,"workflow":%s,"behavior":%s,"service":%s,"client":"%s","token":%s,"configuredHub":%s,"running":%s,"link":"%s","listen":%s,"admin":%s,"shadow":%s,"userContent":{"workflows":%s,"definitions":%s}}\n' \
    "$(uname -m)" "$(uname -s | tr A-Z a-z)" "$scope" "$binary" "$ver" \
    "$repo" "$workflow" "$behavior" "$service" "$client" "$token" "$hub" \
    "$running" "$link" "$listen" "$admin" "$shadow" "$workflows" \
    "$definitions"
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
switch)
  # switch <new sha> <old sha>: the checked binary (swamp.new) in place of the
  # serve's, which is kept as swamp.old. The serve is left stopped. Safe to
  # repeat: a binary that is in place already stays.
  [ $# -eq 2 ] && hash64 "$1" && hash64 "$2" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ "$(sum "$ROOT/swamp")" = "$2" ]; then
    [ "$(sum "$ROOT/swamp.new")" = "$1" ] || refuse binary-digest
    undo() { bring_up; refuse "$1"; }
    take_down || undo stop
    as ln -f -- "$ROOT/swamp" "$ROOT/swamp.old" || undo keep
    as mv -f -- "$ROOT/swamp.new" "$ROOT/swamp" || undo switch
    as /bin/sh -c 'rm -f -- "$1"/release.* "$1/.stopped"' sh "$ROOT"
  fi
  [ "$(sum "$ROOT/swamp")" = "$1" ] || refuse binary-digest
  ok
  ;;
switch-back)
  # switch-back <old sha>: the binary a switch kept, in place again, the serve
  # left stopped. "kept" is false when there is none. Safe to repeat.
  [ $# -eq 1 ] && hash64 "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  kept=true
  if [ "$(sum "$ROOT/swamp")" != "$1" ]; then
    take_down || refuse stop
    if [ "$(sum "$ROOT/swamp.old")" = "$1" ]; then
      as mv -f -- "$ROOT/swamp.old" "$ROOT/swamp" || refuse switch
    else kept=false; fi
    as rm -f -- "$ROOT/.stopped"
  fi
  printf '{"kept":%s}\n' "$kept"
  ;;
discard)
  # discard: what an upgrade kept or staged beside the serve's binary.
  [ $# -eq 0 ] || fail arguments
  hold
  as /bin/sh -c 'rm -f -- "$1/swamp.old" "$1/swamp.new" "$1"/release.*' \
    sh "$ROOT" || refuse clear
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
    [ "$id" = "$SMOKEID" ] || fail workflow-id
    as /bin/sh -c 'umask 077; mkdir -p "$2/workflows" &&
      cp -- "$1" "$2/workflows/.new" &&
      mv -f -- "$2/workflows/.new" "$3"' sh \
      "$ROOT/workflow" "$ROOT/repo" "$WORKFLOW" || fail install
    [ "$(sum "$WORKFLOW")" = "$2" ] || fail install
    ;;
  behavior)
    as /bin/sh -c 'umask 077; d=$2/extensions/models/serve; mkdir -p "$d" &&
      cp -- "$1" "$d/.new" && mv -f -- "$d/.new" "$d/measure.ts"' sh \
      "$ROOT/behavior" "$ROOT/repo" || fail install
    [ "$(sum "$BEHAVIOR")" = "$2" ] || fail install
    # A definition that is not as swamp made it is made again.
    if ! defined; then
      as rm -f -- "$DEFINITION" || fail install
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
  # replaced in place (its listener, remote-only), or put there for a state
  # restored onto a new machine, and a running serve restarted with it and
  # with the repo as it is now. serve.yaml, with the Hub link in it, stays
  # as it is.
  [ $# -eq 2 ] && [ "$1" = "$UNIT" ] && hash64 "$2" || fail arguments
  [ -d "$UNITS" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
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
public-grant)
  # public-grant <subject> <action> <resource>: what a public serve's own
  # admin token and its collectives are granted. The serve is stopped.
  [ $# -eq 3 ] || fail arguments
  case $1 in
    collective:*)
      case \${1#collective:} in *[!A-Za-z0-9_-]*|'') fail arguments ;; esac
      case "$2 $3" in
        "read workflow:*"|"read behavior:*"|"read data:*") ;;
        *) fail arguments ;;
      esac ;;
    "$ADMIN") [ "$2 $3" = "admin access:*" ] || fail arguments ;;
    *) fail arguments ;;
  esac
  ! systemctl is-active --quiet "$UNIT" || fail running
  sw "$ROOT/repo" access grant create --subject "$1" --allow "$2" --on "$3" \
    --json >/dev/null || fail grant
  ok
  ;;
publish)
  # publish <proxy sha> <proxy unit sha> <unit sha>: HAProxy, its settings and
  # unit, and the serve's unit, then the serve is started. It may wait for a
  # person's approval (sign-in), so nothing here waits for it.
  $ROOTUSER || fail login
  [ $# -eq 3 ] && hash64 "$1" && hash64 "$2" && hash64 "$3" || fail arguments
  [ -d "$UNITS" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    fail not-installed
  if ! command -v haproxy >/dev/null; then
    export DEBIAN_FRONTEND=noninteractive
    # A fresh image may have no package lists yet.
    apt-get install -y --no-install-recommends haproxy >/dev/null ||
      { apt-get update >/dev/null &&
        apt-get install -y --no-install-recommends haproxy >/dev/null; } ||
      fail proxy-package
    systemctl disable --now haproxy.service >/dev/null
  fi
  # The serve's unit last: with it in place, all of it is.
  for part in "proxy $1 $PROXYCFG" "proxy-unit $2 $PROXYUNIT" "unit $3 $UNIT"; do
    set -- $part
    tmp="\${UNITS:?}/.\${3:?}.new"
    as cat -- "$ROOT/$1" > "$tmp" || fail "$1"
    s=$(sha256sum < "$tmp")
    [ "\${s%% *}" = "$2" ] || fail "$1-digest"
    chmod 0644 -- "$tmp" && mv -f -- "$tmp" "$UNITS/$3" || fail "$1"
  done
  systemctl daemon-reload || fail daemon-reload
  # Enabled for the serve's unit: it comes and goes with the serve.
  systemctl enable "$PROXYUNIT" >/dev/null || fail proxy-enable
  systemctl enable --now "$UNIT" >/dev/null || fail start
  ok
  ;;
proxied)
  # proxied <proxy sha> <proxy unit sha>: whether that proxy is in place. A
  # member brought back on a new machine has none.
  [ $# -eq 2 ] && hash64 "$1" && hash64 "$2" || fail arguments
  there=false
  if [ -f "$UNITS/$PROXYCFG" ] && [ -f "$UNITS/$PROXYUNIT" ]; then
    a=$(sha256sum < "$UNITS/$PROXYCFG") && b=$(sha256sum < "$UNITS/$PROXYUNIT") ||
      fail proxy
    [ "\${a%% *} \${b%% *}" != "$1 $2" ] || there=true
  fi
  printf '{"proxied":%s}\n' "$there"
  ;;
sign-in)
  # sign-in code|ready: until the serve answers, up to 45 s. With "code", also
  # until it asks for an approval: the address and code its log has for a
  # person. No other line of the log is ever shown: one that stopped says why
  # in a word of ours, when the log has a reason we know.
  case "$*" in code|ready) ;; *) fail arguments ;; esac
  i=0 state=starting url= code=
  while [ "$i" -lt 45 ]; do
    if curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; then
      printf '{"state":"ready"}\n'; exit 0
    fi
    systemctl is-active --quiet "$UNIT" ||
      {
        run=$(systemctl show -p InvocationID --value "$UNIT")
        case $run in *[!0-9a-f]*|'') fail journal ;; esac
        log=$(journalctl "_SYSTEMD_INVOCATION_ID=$run" -o cat --no-pager)
        case $log in
        *'"oauth:manage" scope'*) why=key-scope ;;
        *'Failed to resolve '*) why=people ;;
        *'swamp-club.com account'*) why=not-signed-in ;;
        *) why=unknown ;;
        esac
        printf '{"state":"stopped","why":"%s"}\n' "$why"; exit 0
      }
    if [ -z "$code" ]; then
      run=$(systemctl show -p InvocationID --value "$UNIT")
      case $run in *[!0-9a-f]*|'') fail journal ;; esac
      line=$(journalctl "_SYSTEMD_INVOCATION_ID=$run" -o cat --no-pager |
        sed -n 's/^.*[Vv]isit "\{0,1\}\(https:[A-Za-z0-9.\/?=_%:-]*\)"\{0,1\} and verify code: "\{0,1\}\([A-Z0-9-]*\).*$/\1 \2/p' |
        tail -n 1)
      url=\${line%% *} code=\${line#* }
    fi
    if [ -n "$code" ]; then
      state=waiting
      [ "$1" = ready ] || break
    fi
    i=$((i + 1)); sleep 1
  done
  if [ "$state" = waiting ]; then
    printf '{"state":"waiting","url":"%s","code":"%s"}\n' "$url" "$code"
  else printf '{"state":"%s"}\n' "$state"; fi
  ;;
unpublish)
  # unpublish: the proxy stopped and gone. HAProxy itself stays installed.
  [ $# -eq 0 ] || fail arguments
  if [ -e "$UNITS/$PROXYUNIT" ]; then
    $ROOTUSER || fail login
    systemctl disable --now "$PROXYUNIT" >/dev/null || fail proxy
    rm -f -- "\${UNITS:?}/\${PROXYUNIT:?}" "\${UNITS:?}/\${PROXYCFG:?}" ||
      fail proxy
    systemctl daemon-reload || fail daemon-reload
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
snapshot)
  # snapshot: the serve's state as one archive in .backup, taken with the
  # serve stopped. Whatever happens here, a serve this stopped is started
  # again: it does not wait for the Hub, and a lost connection ends nothing.
  [ $# -eq 0 ] || fail arguments
  hold
  [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    refuse not-installed
  # A restore that is not accepted or reverted yet keeps its state there.
  # So does an exchange of its credentials.
  [ ! -e "$ROOT/.replaced" ] && [ ! -e "$PREVIOUS" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  trap bring_up EXIT
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming"
  as mkdir -m 0700 -- "$ROOT/.backup" || refuse space
  need=$(weigh)
  # No smaller than the state is unpacked: checked before the serve stops.
  room "$need" || { as rm -rf -- "$ROOT/.backup"; refuse space; }
  from=$(date +%s)
  take_down || { as rm -rf -- "$ROOT/.backup"; refuse stop; }
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$e"; done
  copied=true
  as tar -czf "$ROOT/.backup/archive" -C "$ROOT" --anchored \
    --exclude=home/deno --exclude=home/deno-cache --exclude=home/cache \
    --exclude=home/source -- "$@" || copied=false
  back=true
  bring_up || back=false
  down=$(($(date +%s) - from))
  if ! $copied; then
    as rm -rf -- "$ROOT/.backup"
    $back || refuse copy-and-start
    refuse copy
  fi
  printf '{"size":%s,"sha256":"%s","unpacked":%s,"seconds":%s,"back":%s,"running":%s}\n' \
    "$(size "$ROOT/.backup/archive")" "$(sum "$ROOT/.backup/archive")" \
    "$((need * 1024))" "$down" "$back" "$(bool running)"
  ;;
resume)
  # resume: a serve that snapshot, swap or revert stopped and did not get
  # to start again.
  [ $# -eq 0 ] || fail arguments
  hold
  bring_up || refuse not-ready
  printf '{"running":%s}\n' "$(bool running)"
  ;;
send)
  # send: the archive's bytes on standard output. It holds every secret of
  # the member: only for ssh itself, never through @swamp/ssh.
  [ $# -eq 0 ] || fail arguments
  [ -f "$ROOT/.backup/archive" ] && [ ! -L "$ROOT/.backup/archive" ] || exit 1
  as cat -- "$ROOT/.backup/archive"
  exit
  ;;
clear)
  # clear: what a backup or a restore left behind.
  [ $# -eq 0 ] || fail arguments
  hold
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming" "$ROOT/.replaced" ||
    refuse clear
  ok
  ;;
receive)
  # receive <size> <unpacked size> <sha256>: an archive from standard input,
  # checked and unpacked beside the serve's state, which stays as it is.
  [ $# -eq 3 ] && number "$1" && number "$2" && hash64 "$3" || fail arguments
  hold
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  in=$ROOT/.incoming
  as rm -rf -- "$in" "$ROOT/.backup"
  room $((($1 + $2) / 1024)) || refuse space
  as mkdir -m 0700 -- "$in" "$in/state" || refuse space
  printf 'ready\n'
  as /bin/sh -c 'umask 077; head -c "$1" > "$2"' sh "$1" "$in/archive" ||
    { as rm -rf -- "$in"; refuse copy; }
  [ "$(sum "$in/archive")" = "$3" ] || { as rm -rf -- "$in"; refuse digest; }
  # Only the state's own names, and nothing that climbs out of them.
  as tar -tzf "$in/archive" | awk -F/ -v names=" $STATE " '
    index(names, " " $1 " ") == 0 || /(^|\/)\.\.(\/|$)/ { bad = 1 }
    END { exit bad || NR == 0 }' || { as rm -rf -- "$in"; refuse contents; }
  as tar -xzpf "$in/archive" --no-same-owner -C "$in/state" ||
    { as rm -rf -- "$in"; refuse unpack; }
  [ -f "$in/state/repo/.swamp/serve.yaml" ] && [ -f "$in/state/access" ] ||
    { as rm -rf -- "$in"; refuse contents; }
  as rm -f -- "$in/archive"
  as /bin/sh -c ': > "$1"' sh "$in/.ok" || refuse space
  ok
  ;;
swap)
  # swap <run>: the unpacked state in place of the serve's, which goes to
  # .replaced with its unit, under the run that may put it back. The serve
  # is left stopped.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -f "$ROOT/.incoming/.ok" ] || refuse not-staged
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  as rm -rf -- "$ROOT/.replaced.new"
  as mkdir -m 0700 -- "$ROOT/.replaced.new" || refuse space
  had=
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || had="$had$e "; done
  as /bin/sh -c 'umask 077; printf %s "$2" > "$1/.run" &&
    for e in $3; do echo "$e"; done > "$1/.had"' sh \
    "$ROOT/.replaced.new" "$1" "$had" || refuse space
  if [ -f "$UNITS/$UNIT" ]; then
    as /bin/sh -c 'umask 077; cat > "$1"' sh "$ROOT/.replaced.new/.unit" \
      < "$UNITS/$UNIT" || refuse space
  fi
  as mv -T -- "$ROOT/.replaced.new" "$ROOT/.replaced" || refuse swap
  undo() { put_back; bring_up; refuse "$1"; }
  take_down || undo stop
  for e in $STATE; do
    if [ -e "$ROOT/$e" ]; then
      as mv -T -- "$ROOT/$e" "$ROOT/.replaced/$e" || undo swap
    fi
    if [ -e "$ROOT/.incoming/state/$e" ]; then
      as mv -T -- "$ROOT/.incoming/state/$e" "$ROOT/$e" || undo swap
    fi
  done
  # What a backup leaves out of home, swamp makes or downloads again:
  # linked from the replaced state, it need not.
  for e in deno deno-cache cache; do
    if [ -d "$ROOT/.replaced/home/$e" ] && [ -d "$ROOT/home" ] &&
      [ ! -e "$ROOT/home/$e" ]; then
      as cp -al -- "$ROOT/.replaced/home/$e" "$ROOT/home/$e"
    fi
  done
  as rm -rf -- "$ROOT/.incoming"
  ok
  ;;
revert)
  # revert <run>: the state that run's swap replaced, put back and started.
  # Safe to repeat after a revert or a swap that stopped anywhere.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ ! -e "$ROOT/.replaced" ]; then
    bring_up
    printf '{"reverted":false,"running":%s}\n' "$(bool running)"
    exit
  fi
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  take_down || refuse stop
  put_back || refuse revert
  as rm -rf -- "$ROOT/.incoming"
  bring_up
  printf '{"reverted":true,"running":%s}\n' "$(bool running)"
  ;;
accept)
  # accept <run>: the restored state stays; what it replaced goes.
  # Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -e "$ROOT/.replaced" ] || { ok; exit; }
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  as rm -rf -- "$ROOT/.replaced" "$ROOT/.incoming" "$ROOT/.stopped" ||
    refuse clear
  ok
  ;;
digests)
  # digests: what the member's secret files are, for the caller to hold the
  # vault's against: the digests of the secrets, and the certificate and its
  # CA, which are public. Only for ssh itself, never through @swamp/ssh.
  [ $# -eq 0 ] || fail arguments
  printf '{"club":"%s","signin":"%s","key":"%s","cert":"%s","ca":"%s"}\n' \
    "$(sum "$ROOT/club")" "$(sum "$ROOT/signin")" "$(sum "$ROOT/key")" \
    "$(as cat -- "$ROOT/cert" | base64 | tr -d '\n')" \
    "$(as cat -- "$ROOT/ca" | base64 | tr -d '\n')"
  ;;
exchange)
  # exchange <run> <file|tokens>...: the staged files (<file>.next) in place
  # of the serve's, which are kept in .previous under the run, and with
  # "tokens" new tokens for the serve's own principals. The serve is stopped
  # for it and started again. One that does not come up gets its old files
  # back: "exchanged" is then false. Safe to repeat after it stopped anywhere.
  [ $# -ge 2 ] && uuid "$1" || fail arguments
  run=$1; shift
  names= tokens=false
  for n in "$@"; do
    case $n in
      club|signin|key|cert|ca) names="$names $n" ;;
      tokens) tokens=true ;;
      *) fail arguments ;;
    esac
  done
  hold
  [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    refuse not-installed
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  if [ ! -e "$PREVIOUS/.done" ]; then
    for n in $names; do plain "$ROOT/$n.next" || refuse not-staged; done
  fi
  if [ -e "$PREVIOUS" ]; then
    [ "$(as cat -- "$PREVIOUS/.run")" = "$run" ] || refuse other-run
  else
    as rm -rf -- "$PREVIOUS.new"
    as mkdir -m 0700 -- "$PREVIOUS.new" || refuse space
    as /bin/sh -c 'umask 077; printf %s "$2" > "$1/.run"' sh \
      "$PREVIOUS.new" "$run" || refuse space
    old=$names
    if $tokens; then old="$old access admin"; fi
    for n in $old; do
      [ ! -e "$ROOT/$n" ] || as cp -p -- "$ROOT/$n" "$PREVIOUS.new/$n" ||
        refuse space
    done
    as mv -T -- "$PREVIOUS.new" "$PREVIOUS" || refuse space
  fi
  from=$(date +%s)
  if [ ! -e "$PREVIOUS/.done" ]; then
    take_down || { bring_up; refuse stop; }
    as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || { bring_up; refuse space; }
    swapped=true
    for n in $names; do
      as mv -f -- "$ROOT/$n.next" "$ROOT/$n" || swapped=false
    done
    if $swapped && $tokens; then renew || swapped=false; fi
    if $swapped && bring_up && running; then
      as /bin/sh -c ': > "$1"' sh "$PREVIOUS/.done" || refuse space
    else
      # It may run, and not answer: only a start reads the files again.
      take_down
      give_back
      up=$(bring_up && bool running) || up=false
      printf '{"exchanged":false,"running":%s,"seconds":%s}\n' "$up" \
        "$(($(date +%s) - from))"
      exit
    fi
  fi
  printf '{"exchanged":true,"running":%s,"seconds":%s}\n' "$(bool running)" \
    "$(($(date +%s) - from))"
  ;;
exchange-back)
  # exchange-back <run>: the files that run's exchange replaced, in place
  # again, and the serve started with them. New tokens stay: swamp has no
  # way back to an old one. Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ -e "$PREVIOUS" ]; then
    [ "$(as cat -- "$PREVIOUS/.run")" = "$1" ] || refuse other-run
    take_down || refuse stop
    as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || refuse space
    give_back || refuse revert
  fi
  bring_up
  printf '{"running":%s}\n' "$(bool running)"
  ;;
exchange-done)
  # exchange-done <run>: the replaced tokens are shown to be refused by the
  # running serve, and what the exchange kept goes. Says "accepted" or
  # "unclear", and keeps them, when they are not. Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  old=none
  if [ -e "$PREVIOUS" ]; then
    [ "$(as cat -- "$PREVIOUS/.run")" = "$1" ] || refuse other-run
    for n in access admin; do
      [ -f "$PREVIOUS/$n" ] || continue
      # A token that was not replaced is the serve's own still.
      ! as cmp -s -- "$PREVIOUS/$n" "$ROOT/$n" || continue
      code=$(as cat -- "$PREVIOUS/$n" |
        sed 's/^/header = "Authorization: Bearer /; s/$/"/' |
        curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
          --cacert "$ROOT/ca" -K - "$SERVER/api/v1/health")
      case $code in
        401|403) [ "$old" != none ] || old=refused ;;
        2??) old=accepted; break ;;
        *) old=unclear; break ;;
      esac
    done
  fi
  case $old in none|refused)
    as rm -rf -- "$PREVIOUS" "$PREVIOUS.new" || refuse clear
    for n in club signin key cert ca; do
      as rm -f -- "$ROOT/$n.next" || refuse clear
    done ;;
  esac
  printf '{"tokens":"%s"}\n' "$old"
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

/** 2027.01.01.1 and before (member_helper.ts at 24ae230). */
const tenth = String.raw`#!/bin/sh
# swamp-serve-helper: the member side of @ehazlett/swamp/serve. Generated.
set -u
ROOT=@ROOT@
OWNER=@OWNER@
UNITS=@UNITS@
UNIT=swamp-serve.service
PROXYUNIT=swamp-serve-proxy.service
PROXYCFG=swamp-serve-proxy.cfg
SERVER=@SERVER@
PROBE=user:serve-probe
CLIENT=serve-probe
ADMIN=user:serve-admin
ADMINTOKEN=serve-admin
SMOKE=@ehazlett/swamp/serve-smoke
SMOKEID=a8268400-ba69-4cb8-9b6f-985f8a536561
MEASURE=serve-measure
MEASURETYPE=@ehazlett/swamp/measure
# The serve's own files in the repo. Everything else there is its users'.
WORKFLOW=$ROOT/repo/workflows/workflow-$SMOKEID.yaml
BEHAVIOR=$ROOT/repo/extensions/models/serve/measure.ts
DEFINITION=$ROOT/repo/models/$MEASURETYPE/$MEASURE.yaml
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
plain() { [ -f "$1" ] && [ ! -L "$1" ]; }
# The definition as swamp makes it for the smoke behavior. Its ID is the
# member's own, and swamp writes the type's version into it.
defined() {
  plain "$DEFINITION" || return 1
  [ "$(as sed -e '/^id: [0-9a-f-]*$/d' -e '/^typeVersion: [0-9.]*$/d' \
    -- "$DEFINITION")" = "type: '$MEASURETYPE'
name: $MEASURE
version: 1
tags: {}
globalArguments: {}
methods: {}" ]
}
# The users' own workflows and definitions, as swamp finds them: a find with
# more arguments, over the files that are not the serve's.
workflows() {
  as find "$ROOT/repo/workflows/" -maxdepth 1 -type f \
    -name 'workflow-*.yaml' ! -path "$WORKFLOW" "$@"
}
definitions() {
  as find "$ROOT/repo/models/" \( -type f -o -type l \) \
    -name '*.yaml' ! -path "$DEFINITION" "$@"
}
count() { "$@" -printf . | wc -c | tr -d ' '; }
# "key: value" at the top level of a YAML file, quoted or not.
top() {
  q="[\"']?"
  printf %s "^$q$1$q[[:space:]]*:[[:space:]]*$q$2$q[[:space:]]*(#.*)?\$"
}
# The first file of a user's that takes the name, ID or type of one of the
# serve's own: swamp may run that one in its place.
shadow() {
  {
    workflows -exec grep -lE -e "$(top name "$SMOKE")" \
      -e "$(top id "$SMOKEID")" -- {} +
    definitions -exec grep -lE -e "$(top name "$MEASURE")" -- {} +
    as find "$ROOT/repo/extensions/models/" -type f -name '*.ts' \
      ! -path "$BEHAVIOR" \
      -exec grep -lE "type:[[:space:]]*.$MEASURETYPE[^/A-Za-z0-9_-]" -- {} +
  } | head -n 1 | cut -c "$((\${#ROOT} + 7))-$((\${#ROOT} + 106))" |
    LC_ALL=C tr -c 'A-Za-z0-9@/._\n-' '?'
}
number() { case $1 in *[!0-9]*|'') return 1 ;; esac; [ \${#1} -le 15 ]; }

# Backup and restore. What a serve's state is, by name in the private
# directory: all of it but the binary, the scope and scratch files.
STATE="repo home config club signin key cert ca access admin"
# These operations say why they refuse: the word is the reply, and the exit
# is 0, since @swamp/ssh keeps the reply of a command that failed to itself.
refuse() { printf '{"error":"%s"}\n' "$1"; exit 0; }
# One of them at a time, held on the private directory itself for as long as
# this helper runs. Nothing it starts may inherit descriptor 9.
hold() { exec 9<"$ROOT"; flock -w 120 9 || refuse busy; }
running() { systemctl is-active --quiet "$UNIT" 9<&-; }
# Stop the serve, and say so in .stopped first: bring_up starts only a serve
# that was stopped here, now or by a helper that was killed since.
take_down() {
  running || return 0
  as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || return 1
  systemctl stop "$UNIT" >/dev/null 9<&-
}
bring_up() {
  [ -e "$ROOT/.stopped" ] || return 0
  systemctl enable --now "$UNIT" >/dev/null 9<&- || return 1
  i=0
  until curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; do
    i=$((i + 1)); [ "$i" -lt 90 ] || return 1; sleep 1
  done
  as rm -f -- "$ROOT/.stopped"
}
# KiB of the state, without what a backup leaves out.
weigh() {
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$ROOT/$e"; done
  as du -sck --exclude="$ROOT/home/deno" --exclude="$ROOT/home/deno-cache" \
    --exclude="$ROOT/home/cache" --exclude="$ROOT/home/source" -- "$@" |
    awk 'END { print $1 + 0 }'
}
# Room for this many KiB, with 64 MiB to spare.
room() {
  free=$(df -Pk -- "$ROOT" | awk 'NR == 2 { print $4 + 0 }')
  [ "\${free:-0}" -gt $(($1 + 65536)) ]
}
# .replaced back in place, from wherever a swap or an earlier put_back
# stopped: a name still in .replaced is the serve's own; one that is not,
# and that the serve did not have, came with the restore.
put_back() {
  for e in $STATE; do
    if [ -e "$ROOT/.replaced/$e" ]; then
      as rm -rf -- "$ROOT/$e" || return 1
      as mv -T -- "$ROOT/.replaced/$e" "$ROOT/$e" || return 1
    elif ! as grep -qx "$e" "$ROOT/.replaced/.had"; then
      as rm -rf -- "$ROOT/$e" || return 1
    fi
  done
  if [ -f "$ROOT/.replaced/.unit" ]; then
    as cat -- "$ROOT/.replaced/.unit" > "$UNITS/.$UNIT.new" &&
      chmod 0644 -- "$UNITS/.$UNIT.new" &&
      mv -f -- "$UNITS/.$UNIT.new" "$UNITS/$UNIT" &&
      systemctl daemon-reload || return 1
  fi
  as rm -rf -- "$ROOT/.replaced"
}

# A credential exchange. What it replaced waits in .previous, under its run,
# until the caller says that it may go.
PREVIOUS=$ROOT/.previous
# The files an exchange replaced, back in place. They stay in .previous: a
# helper that is killed here can do it again.
give_back() {
  for n in club signin key cert ca; do
    [ -e "$PREVIOUS/$n" ] || continue
    as cp -p -- "$PREVIOUS/$n" "$ROOT/.back" &&
      as mv -f -- "$ROOT/.back" "$ROOT/$n" || return 1
  done
  as rm -f -- "$PREVIOUS/.done"
  # A token replaced in swamp whose file was not written yet.
  for n in access admin; do
    [ ! -e "$PREVIOUS/.$n" ] || [ -e "$PREVIOUS/.$n.written" ] ||
      token "$n" || return 1
  done
}
# The token of one of the serve's own principals, from swamp into its file, on
# the member only.
token() {
  case $1 in access) name=$CLIENT ;; admin) name=$ADMINTOKEN ;; esac
  tok=$(sw "$ROOT/repo" access token reveal "$name" --yes --json |
    sed -n "s/^  \"token\": \"\($name\.[A-Za-z0-9_-]*\)\",\{0,1\}$/\1/p" |
    head -n 1)
  [ -n "$tok" ] || return 1
  printf %s "$tok" | as /bin/sh -c 'umask 077; cat > "$1.new" &&
    mv -f -- "$1.new" "$1" && : > "$2"' sh "$ROOT/$1" \
    "$PREVIOUS/.$1.written" || { tok=; return 1; }
  tok=
}
# New tokens for the serve's own principals, each made once per exchange. The
# serve is stopped: a local change needs the datastore.
renew() {
  for n in access admin; do
    [ -e "$PREVIOUS/$n" ] || continue
    case $n in access) name=$CLIENT ;; admin) name=$ADMINTOKEN ;; esac
    if [ ! -e "$PREVIOUS/.$n" ]; then
      sw "$ROOT/repo" access token rotate "$name" --json >/dev/null || return 1
      as /bin/sh -c ': > "$1"' sh "$PREVIOUS/.$n" || return 1
    fi
    [ -e "$PREVIOUS/.$n.written" ] || token "$n" || return 1
  done
}

if [ "$op" != inspect ] && [ "$op" != prepare ]; then mine || fail scope; fi
case $op in
inspect)
  # What is installed, without a secret and without writing anything.
  scope=null binary=null ver=null repo=false workflow=null behavior=null
  service=null client=absent token=false hub=null running=false link=unjoined
  listen=null admin=false shadow=null workflows=0 definitions=0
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
      # The serve's own files, by their digests. A user's are counted, and
      # only one that would run in place of the serve's is named.
      plain "$WORKFLOW" && workflow=\"$(sum "$WORKFLOW")\"
      plain "$BEHAVIOR" && defined && behavior=\"$(sum "$BEHAVIOR")\"
      s=$(shadow); [ -z "$s" ] || shadow=\"$s\"
      workflows=$(count workflows) definitions=$(count definitions)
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
      a=$(sed -n 's/^ExecStart=.* --trusted-hosts \([0-9.]*\)[ ,].*$/\1/p' \
        "$UNITS/$UNIT" | head -n 1)
      [ -n "$a" ] && listen=\"$a\"
    fi
    [ -f "$ROOT/admin" ] && admin=true
    [ -f "$ROOT/join" ] && token=true
    systemctl is-active --quiet "$UNIT" && running=true
  fi
  printf '{"arch":"%s","os":"%s","scope":%s,"binary":%s,"version":%s,"repo":%s,"workflow":%s,"behavior":%s,"service":%s,"client":"%s","token":%s,"configuredHub":%s,"running":%s,"link":"%s","listen":%s,"admin":%s,"shadow":%s,"userContent":{"workflows":%s,"definitions":%s}}\n' \
    "$(uname -m)" "$(uname -s | tr A-Z a-z)" "$scope" "$binary" "$ver" \
    "$repo" "$workflow" "$behavior" "$service" "$client" "$token" "$hub" \
    "$running" "$link" "$listen" "$admin" "$shadow" "$workflows" \
    "$definitions"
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
switch)
  # switch <new sha> <old sha>: the checked binary (swamp.new) in place of the
  # serve's, which is kept as swamp.old. The serve is left stopped. Safe to
  # repeat: a binary that is in place already stays.
  [ $# -eq 2 ] && hash64 "$1" && hash64 "$2" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ "$(sum "$ROOT/swamp")" = "$2" ]; then
    [ "$(sum "$ROOT/swamp.new")" = "$1" ] || refuse binary-digest
    undo() { bring_up; refuse "$1"; }
    take_down || undo stop
    as ln -f -- "$ROOT/swamp" "$ROOT/swamp.old" || undo keep
    as mv -f -- "$ROOT/swamp.new" "$ROOT/swamp" || undo switch
    as /bin/sh -c 'rm -f -- "$1"/release.* "$1/.stopped"' sh "$ROOT"
  fi
  [ "$(sum "$ROOT/swamp")" = "$1" ] || refuse binary-digest
  ok
  ;;
switch-back)
  # switch-back <old sha>: the binary a switch kept, in place again, the serve
  # left stopped. "kept" is false when there is none. Safe to repeat.
  [ $# -eq 1 ] && hash64 "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  kept=true
  if [ "$(sum "$ROOT/swamp")" != "$1" ]; then
    take_down || refuse stop
    if [ "$(sum "$ROOT/swamp.old")" = "$1" ]; then
      as mv -f -- "$ROOT/swamp.old" "$ROOT/swamp" || refuse switch
    else kept=false; fi
    as rm -f -- "$ROOT/.stopped"
  fi
  printf '{"kept":%s}\n' "$kept"
  ;;
discard)
  # discard: what an upgrade kept or staged beside the serve's binary.
  [ $# -eq 0 ] || fail arguments
  hold
  as /bin/sh -c 'rm -f -- "$1/swamp.old" "$1/swamp.new" "$1"/release.*' \
    sh "$ROOT" || refuse clear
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
    [ "$id" = "$SMOKEID" ] || fail workflow-id
    as /bin/sh -c 'umask 077; mkdir -p "$2/workflows" &&
      cp -- "$1" "$2/workflows/.new" &&
      mv -f -- "$2/workflows/.new" "$3"' sh \
      "$ROOT/workflow" "$ROOT/repo" "$WORKFLOW" || fail install
    [ "$(sum "$WORKFLOW")" = "$2" ] || fail install
    ;;
  behavior)
    as /bin/sh -c 'umask 077; d=$2/extensions/models/serve; mkdir -p "$d" &&
      cp -- "$1" "$d/.new" && mv -f -- "$d/.new" "$d/measure.ts"' sh \
      "$ROOT/behavior" "$ROOT/repo" || fail install
    [ "$(sum "$BEHAVIOR")" = "$2" ] || fail install
    # A definition that is not as swamp made it is made again.
    if ! defined; then
      as rm -f -- "$DEFINITION" || fail install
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
  # replaced in place (its listener, remote-only), or put there for a state
  # restored onto a new machine, and a running serve restarted with it and
  # with the repo as it is now. serve.yaml, with the Hub link in it, stays
  # as it is.
  [ $# -eq 2 ] && [ "$1" = "$UNIT" ] && hash64 "$2" || fail arguments
  [ -d "$UNITS" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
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
public-grant)
  # public-grant <subject> <action> <resource>: what a public serve's own
  # admin token and its collectives are granted. The serve is stopped.
  [ $# -eq 3 ] || fail arguments
  case $1 in
    collective:*)
      case \${1#collective:} in *[!A-Za-z0-9_-]*|'') fail arguments ;; esac
      case "$2 $3" in
        "read workflow:*"|"read behavior:*"|"read data:*") ;;
        *) fail arguments ;;
      esac ;;
    "$ADMIN") [ "$2 $3" = "admin access:*" ] || fail arguments ;;
    *) fail arguments ;;
  esac
  ! systemctl is-active --quiet "$UNIT" || fail running
  sw "$ROOT/repo" access grant create --subject "$1" --allow "$2" --on "$3" \
    --json >/dev/null || fail grant
  ok
  ;;
publish)
  # publish <proxy sha> <proxy unit sha> <unit sha>: HAProxy, its settings and
  # unit, and the serve's unit, then the serve is started. It may wait for a
  # person's approval (sign-in), so nothing here waits for it.
  $ROOTUSER || fail login
  [ $# -eq 3 ] && hash64 "$1" && hash64 "$2" && hash64 "$3" || fail arguments
  [ -d "$UNITS" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    fail not-installed
  if ! command -v haproxy >/dev/null; then
    export DEBIAN_FRONTEND=noninteractive
    # A fresh image may have no package lists yet.
    apt-get install -y --no-install-recommends haproxy >/dev/null ||
      { apt-get update >/dev/null &&
        apt-get install -y --no-install-recommends haproxy >/dev/null; } ||
      fail proxy-package
    systemctl disable --now haproxy.service >/dev/null
  fi
  # The serve's unit last: with it in place, all of it is.
  for part in "proxy $1 $PROXYCFG" "proxy-unit $2 $PROXYUNIT" "unit $3 $UNIT"; do
    set -- $part
    tmp="\${UNITS:?}/.\${3:?}.new"
    as cat -- "$ROOT/$1" > "$tmp" || fail "$1"
    s=$(sha256sum < "$tmp")
    [ "\${s%% *}" = "$2" ] || fail "$1-digest"
    chmod 0644 -- "$tmp" && mv -f -- "$tmp" "$UNITS/$3" || fail "$1"
  done
  systemctl daemon-reload || fail daemon-reload
  # Enabled for the serve's unit: it comes and goes with the serve.
  systemctl enable "$PROXYUNIT" >/dev/null || fail proxy-enable
  systemctl enable --now "$UNIT" >/dev/null || fail start
  ok
  ;;
proxied)
  # proxied <proxy sha> <proxy unit sha>: whether that proxy is in place. A
  # member brought back on a new machine has none.
  [ $# -eq 2 ] && hash64 "$1" && hash64 "$2" || fail arguments
  there=false
  if [ -f "$UNITS/$PROXYCFG" ] && [ -f "$UNITS/$PROXYUNIT" ]; then
    a=$(sha256sum < "$UNITS/$PROXYCFG") && b=$(sha256sum < "$UNITS/$PROXYUNIT") ||
      fail proxy
    [ "\${a%% *} \${b%% *}" != "$1 $2" ] || there=true
  fi
  printf '{"proxied":%s}\n' "$there"
  ;;
sign-in)
  # sign-in code|ready: until the serve answers, up to 45 s. With "code", also
  # until it asks for an approval: the address and code its log has for a
  # person. No other line of the log is ever shown: one that stopped says why
  # in a word of ours, when the log has a reason we know.
  case "$*" in code|ready) ;; *) fail arguments ;; esac
  i=0 state=starting url= code=
  while [ "$i" -lt 45 ]; do
    if curl -fsS --max-time 5 --cacert "$ROOT/ca" "$SERVER/ready" >/dev/null; then
      printf '{"state":"ready"}\n'; exit 0
    fi
    systemctl is-active --quiet "$UNIT" ||
      {
        run=$(systemctl show -p InvocationID --value "$UNIT")
        case $run in *[!0-9a-f]*|'') fail journal ;; esac
        log=$(journalctl "_SYSTEMD_INVOCATION_ID=$run" -o cat --no-pager)
        case $log in
        *'"oauth:manage" scope'*|*'collective token lacks the '*) why=key-scope ;;
        *'Failed to resolve '*) why=people ;;
        *'swamp-club.com account'*) why=not-signed-in ;;
        *) why=unknown ;;
        esac
        printf '{"state":"stopped","why":"%s"}\n' "$why"; exit 0
      }
    if [ -z "$code" ]; then
      run=$(systemctl show -p InvocationID --value "$UNIT")
      case $run in *[!0-9a-f]*|'') fail journal ;; esac
      line=$(journalctl "_SYSTEMD_INVOCATION_ID=$run" -o cat --no-pager |
        sed -n 's/^.*[Vv]isit "\{0,1\}\(https:[A-Za-z0-9.\/?=_%:-]*\)"\{0,1\} and verify code: "\{0,1\}\([A-Z0-9-]*\).*$/\1 \2/p' |
        tail -n 1)
      url=\${line%% *} code=\${line#* }
    fi
    if [ -n "$code" ]; then
      state=waiting
      [ "$1" = ready ] || break
    fi
    i=$((i + 1)); sleep 1
  done
  if [ "$state" = waiting ]; then
    printf '{"state":"waiting","url":"%s","code":"%s"}\n' "$url" "$code"
  else printf '{"state":"%s"}\n' "$state"; fi
  ;;
unpublish)
  # unpublish: the proxy stopped and gone. HAProxy itself stays installed.
  [ $# -eq 0 ] || fail arguments
  if [ -e "$UNITS/$PROXYUNIT" ]; then
    $ROOTUSER || fail login
    systemctl disable --now "$PROXYUNIT" >/dev/null || fail proxy
    rm -f -- "\${UNITS:?}/\${PROXYUNIT:?}" "\${UNITS:?}/\${PROXYCFG:?}" ||
      fail proxy
    systemctl daemon-reload || fail daemon-reload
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
snapshot)
  # snapshot: the serve's state as one archive in .backup, taken with the
  # serve stopped. Whatever happens here, a serve this stopped is started
  # again: it does not wait for the Hub, and a lost connection ends nothing.
  [ $# -eq 0 ] || fail arguments
  hold
  [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    refuse not-installed
  # A restore that is not accepted or reverted yet keeps its state there.
  # So does an exchange of its credentials.
  [ ! -e "$ROOT/.replaced" ] && [ ! -e "$PREVIOUS" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  trap bring_up EXIT
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming"
  as mkdir -m 0700 -- "$ROOT/.backup" || refuse space
  need=$(weigh)
  # No smaller than the state is unpacked: checked before the serve stops.
  room "$need" || { as rm -rf -- "$ROOT/.backup"; refuse space; }
  from=$(date +%s)
  take_down || { as rm -rf -- "$ROOT/.backup"; refuse stop; }
  set --
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || set -- "$@" "$e"; done
  copied=true
  as tar -czf "$ROOT/.backup/archive" -C "$ROOT" --anchored \
    --exclude=home/deno --exclude=home/deno-cache --exclude=home/cache \
    --exclude=home/source -- "$@" || copied=false
  back=true
  bring_up || back=false
  down=$(($(date +%s) - from))
  if ! $copied; then
    as rm -rf -- "$ROOT/.backup"
    $back || refuse copy-and-start
    refuse copy
  fi
  printf '{"size":%s,"sha256":"%s","unpacked":%s,"seconds":%s,"back":%s,"running":%s}\n' \
    "$(size "$ROOT/.backup/archive")" "$(sum "$ROOT/.backup/archive")" \
    "$((need * 1024))" "$down" "$back" "$(bool running)"
  ;;
resume)
  # resume: a serve that snapshot, swap or revert stopped and did not get
  # to start again.
  [ $# -eq 0 ] || fail arguments
  hold
  bring_up || refuse not-ready
  printf '{"running":%s}\n' "$(bool running)"
  ;;
send)
  # send: the archive's bytes on standard output. It holds every secret of
  # the member: only for ssh itself, never through @swamp/ssh.
  [ $# -eq 0 ] || fail arguments
  [ -f "$ROOT/.backup/archive" ] && [ ! -L "$ROOT/.backup/archive" ] || exit 1
  as cat -- "$ROOT/.backup/archive"
  exit
  ;;
clear)
  # clear: what a backup or a restore left behind.
  [ $# -eq 0 ] || fail arguments
  hold
  as rm -rf -- "$ROOT/.backup" "$ROOT/.incoming" "$ROOT/.replaced" ||
    refuse clear
  ok
  ;;
receive)
  # receive <size> <unpacked size> <sha256>: an archive from standard input,
  # checked and unpacked beside the serve's state, which stays as it is.
  [ $# -eq 3 ] && number "$1" && number "$2" && hash64 "$3" || fail arguments
  hold
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  in=$ROOT/.incoming
  as rm -rf -- "$in" "$ROOT/.backup"
  room $((($1 + $2) / 1024)) || refuse space
  as mkdir -m 0700 -- "$in" "$in/state" || refuse space
  printf 'ready\n'
  as /bin/sh -c 'umask 077; head -c "$1" > "$2"' sh "$1" "$in/archive" ||
    { as rm -rf -- "$in"; refuse copy; }
  [ "$(sum "$in/archive")" = "$3" ] || { as rm -rf -- "$in"; refuse digest; }
  # Only the state's own names, and nothing that climbs out of them.
  as tar -tzf "$in/archive" | awk -F/ -v names=" $STATE " '
    index(names, " " $1 " ") == 0 || /(^|\/)\.\.(\/|$)/ { bad = 1 }
    END { exit bad || NR == 0 }' || { as rm -rf -- "$in"; refuse contents; }
  as tar -xzpf "$in/archive" --no-same-owner -C "$in/state" ||
    { as rm -rf -- "$in"; refuse unpack; }
  [ -f "$in/state/repo/.swamp/serve.yaml" ] && [ -f "$in/state/access" ] ||
    { as rm -rf -- "$in"; refuse contents; }
  as rm -f -- "$in/archive"
  as /bin/sh -c ': > "$1"' sh "$in/.ok" || refuse space
  ok
  ;;
swap)
  # swap <run>: the unpacked state in place of the serve's, which goes to
  # .replaced with its unit, under the run that may put it back. The serve
  # is left stopped.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -f "$ROOT/.incoming/.ok" ] || refuse not-staged
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  as rm -rf -- "$ROOT/.replaced.new"
  as mkdir -m 0700 -- "$ROOT/.replaced.new" || refuse space
  had=
  for e in $STATE; do [ ! -e "$ROOT/$e" ] || had="$had$e "; done
  as /bin/sh -c 'umask 077; printf %s "$2" > "$1/.run" &&
    for e in $3; do echo "$e"; done > "$1/.had"' sh \
    "$ROOT/.replaced.new" "$1" "$had" || refuse space
  if [ -f "$UNITS/$UNIT" ]; then
    as /bin/sh -c 'umask 077; cat > "$1"' sh "$ROOT/.replaced.new/.unit" \
      < "$UNITS/$UNIT" || refuse space
  fi
  as mv -T -- "$ROOT/.replaced.new" "$ROOT/.replaced" || refuse swap
  undo() { put_back; bring_up; refuse "$1"; }
  take_down || undo stop
  for e in $STATE; do
    if [ -e "$ROOT/$e" ]; then
      as mv -T -- "$ROOT/$e" "$ROOT/.replaced/$e" || undo swap
    fi
    if [ -e "$ROOT/.incoming/state/$e" ]; then
      as mv -T -- "$ROOT/.incoming/state/$e" "$ROOT/$e" || undo swap
    fi
  done
  # What a backup leaves out of home, swamp makes or downloads again:
  # linked from the replaced state, it need not.
  for e in deno deno-cache cache; do
    if [ -d "$ROOT/.replaced/home/$e" ] && [ -d "$ROOT/home" ] &&
      [ ! -e "$ROOT/home/$e" ]; then
      as cp -al -- "$ROOT/.replaced/home/$e" "$ROOT/home/$e"
    fi
  done
  as rm -rf -- "$ROOT/.incoming"
  ok
  ;;
revert)
  # revert <run>: the state that run's swap replaced, put back and started.
  # Safe to repeat after a revert or a swap that stopped anywhere.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ ! -e "$ROOT/.replaced" ]; then
    bring_up
    printf '{"reverted":false,"running":%s}\n' "$(bool running)"
    exit
  fi
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  take_down || refuse stop
  put_back || refuse revert
  as rm -rf -- "$ROOT/.incoming"
  bring_up
  printf '{"reverted":true,"running":%s}\n' "$(bool running)"
  ;;
accept)
  # accept <run>: the restored state stays; what it replaced goes.
  # Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  [ -e "$ROOT/.replaced" ] || { ok; exit; }
  [ "$(as cat -- "$ROOT/.replaced/.run")" = "$1" ] || refuse other-run
  as rm -rf -- "$ROOT/.replaced" "$ROOT/.incoming" "$ROOT/.stopped" ||
    refuse clear
  ok
  ;;
digests)
  # digests: what the member's secret files are, for the caller to hold the
  # vault's against: the digests of the secrets, and the certificate and its
  # CA, which are public. Only for ssh itself, never through @swamp/ssh.
  [ $# -eq 0 ] || fail arguments
  printf '{"club":"%s","signin":"%s","key":"%s","cert":"%s","ca":"%s"}\n' \
    "$(sum "$ROOT/club")" "$(sum "$ROOT/signin")" "$(sum "$ROOT/key")" \
    "$(as cat -- "$ROOT/cert" | base64 | tr -d '\n')" \
    "$(as cat -- "$ROOT/ca" | base64 | tr -d '\n')"
  ;;
exchange)
  # exchange <run> <file|tokens>...: the staged files (<file>.next) in place
  # of the serve's, which are kept in .previous under the run, and with
  # "tokens" new tokens for the serve's own principals. The serve is stopped
  # for it and started again. One that does not come up gets its old files
  # back: "exchanged" is then false. Safe to repeat after it stopped anywhere.
  [ $# -ge 2 ] && uuid "$1" || fail arguments
  run=$1; shift
  names= tokens=false
  for n in "$@"; do
    case $n in
      club|signin|key|cert|ca) names="$names $n" ;;
      tokens) tokens=true ;;
      *) fail arguments ;;
    esac
  done
  hold
  [ -f "$UNITS/$UNIT" ] && [ -f "$ROOT/repo/.swamp/serve.yaml" ] ||
    refuse not-installed
  [ ! -e "$ROOT/.replaced" ] || refuse unfinished
  trap : HUP INT TERM PIPE
  if [ ! -e "$PREVIOUS/.done" ]; then
    for n in $names; do plain "$ROOT/$n.next" || refuse not-staged; done
  fi
  if [ -e "$PREVIOUS" ]; then
    [ "$(as cat -- "$PREVIOUS/.run")" = "$run" ] || refuse other-run
  else
    as rm -rf -- "$PREVIOUS.new"
    as mkdir -m 0700 -- "$PREVIOUS.new" || refuse space
    as /bin/sh -c 'umask 077; printf %s "$2" > "$1/.run"' sh \
      "$PREVIOUS.new" "$run" || refuse space
    old=$names
    if $tokens; then old="$old access admin"; fi
    for n in $old; do
      [ ! -e "$ROOT/$n" ] || as cp -p -- "$ROOT/$n" "$PREVIOUS.new/$n" ||
        refuse space
    done
    as mv -T -- "$PREVIOUS.new" "$PREVIOUS" || refuse space
  fi
  from=$(date +%s)
  if [ ! -e "$PREVIOUS/.done" ]; then
    take_down || { bring_up; refuse stop; }
    as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || { bring_up; refuse space; }
    swapped=true
    for n in $names; do
      as mv -f -- "$ROOT/$n.next" "$ROOT/$n" || swapped=false
    done
    if $swapped && $tokens; then renew || swapped=false; fi
    if $swapped && bring_up && running; then
      as /bin/sh -c ': > "$1"' sh "$PREVIOUS/.done" || refuse space
    else
      # It may run, and not answer: only a start reads the files again.
      take_down
      give_back
      up=$(bring_up && bool running) || up=false
      printf '{"exchanged":false,"running":%s,"seconds":%s}\n' "$up" \
        "$(($(date +%s) - from))"
      exit
    fi
  fi
  printf '{"exchanged":true,"running":%s,"seconds":%s}\n' "$(bool running)" \
    "$(($(date +%s) - from))"
  ;;
exchange-back)
  # exchange-back <run>: the files that run's exchange replaced, in place
  # again, and the serve started with them. New tokens stay: swamp has no
  # way back to an old one. Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  trap : HUP INT TERM PIPE
  if [ -e "$PREVIOUS" ]; then
    [ "$(as cat -- "$PREVIOUS/.run")" = "$1" ] || refuse other-run
    take_down || refuse stop
    as /bin/sh -c ': > "$1"' sh "$ROOT/.stopped" || refuse space
    give_back || refuse revert
  fi
  bring_up
  printf '{"running":%s}\n' "$(bool running)"
  ;;
exchange-done)
  # exchange-done <run>: the replaced tokens are shown to be refused by the
  # running serve, and what the exchange kept goes. Says "accepted" or
  # "unclear", and keeps them, when they are not. Safe to repeat.
  [ $# -eq 1 ] && uuid "$1" || fail arguments
  hold
  old=none
  if [ -e "$PREVIOUS" ]; then
    [ "$(as cat -- "$PREVIOUS/.run")" = "$1" ] || refuse other-run
    for n in access admin; do
      [ -f "$PREVIOUS/$n" ] || continue
      # A token that was not replaced is the serve's own still.
      ! as cmp -s -- "$PREVIOUS/$n" "$ROOT/$n" || continue
      code=$(as cat -- "$PREVIOUS/$n" |
        sed 's/^/header = "Authorization: Bearer /; s/$/"/' |
        curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
          --cacert "$ROOT/ca" -K - "$SERVER/api/v1/health")
      case $code in
        401|403) [ "$old" != none ] || old=refused ;;
        2??) old=accepted; break ;;
        *) old=unclear; break ;;
      esac
    done
  fi
  case $old in none|refused)
    as rm -rf -- "$PREVIOUS" "$PREVIOUS.new" || refuse clear
    for n in club signin key cert ca; do
      as rm -f -- "$ROOT/$n.next" || refuse clear
    done ;;
  esac
  printf '{"tokens":"%s"}\n' "$old"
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
  return [
    first,
    second,
    third,
    fourth,
    fifth,
    sixth,
    seventh,
    eighth,
    ninth,
    tenth,
  ]
    .map((
      script,
    ) => render(script, layout));
}

/** Their SHA-256 digests. */
export function previousHelperDigests(layout: Layout) {
  return Promise.all(
    previousHelpers(layout).map((text) => digest(bytes(text))),
  );
}
