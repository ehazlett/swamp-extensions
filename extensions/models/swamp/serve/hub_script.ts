/**
 * The script `installHub` runs on the machine, one operation per call,
 * through `@swamp/ssh` `exec` as `/bin/sh -c <script> swamp-hub <op> <args>`.
 * Every argument is checked against a strict pattern before it is sent (see
 * hub.ts), and none is a secret: `@swamp/ssh` records arguments and output
 * verbatim. Each operation prints one JSON object on standard output and
 * nothing on standard error, and exits 0. A refusal is `{"error": <word>}`,
 * also with exit 0, so the step can say why. Anything else fails the step.
 *
 * Programs it needs on the machine: sh, id, stat, mkdir, chown, chmod,
 * mktemp, sha256sum, tar, install, mv, curl, runuser, useradd, systemctl,
 * journalctl (device sign-in only) and apt-get (for the proxy package only).
 */
// `\${` stands for `${`, which a template literal would interpolate.
export const hubScript = String.raw`set -eu
op=$1; shift
exec 2>/dev/null
umask 077
fail() { printf '{"error":"%s"}\n' "$1"; exit 0; }
sum() { set -- $(sha256sum < "$1"); printf %s "$1"; }
size() { stat -c %s -- "$1"; }
case $op in
probe)
  # probe <root> <owner> <binary> <unitdir> <unit>
  root=$1 owner=$2 bin=$3 unitdir=$4 unit=$5
  . /etc/os-release 2>/dev/null || true
  acct=false; id -u "$owner" >/dev/null 2>&1 && acct=true
  rootstat=none; [ -d "$root" ] && rootstat=$(stat -c "%U:%a" -- "$root")
  binsum=none; [ -f "$bin" ] && binsum=$(sum "$bin")
  repo=false; [ -d "$root/repo/.swamp" ] && repo=true
  unitfile=false; [ -f "$unitdir/$unit.service" ] && unitfile=true
  active=$(systemctl is-active "$unit.service" 2>/dev/null || true)
  printf '{"os":"%s","osVersion":"%s","arch":"%s","uid":%s,"account":%s,"root":"%s","binary":"%s","repo":%s,"unit":%s,"active":"%s"}\n' \
    "\${ID:-unknown}" "\${VERSION_ID:-unknown}" "$(uname -m)" "$(id -u)" \
    "$acct" "$rootstat" "$binsum" "$repo" "$unitfile" "\${active:-unknown}"
  ;;
binary)
  # binary <url> <archive sha> <archive size> <binary sha> <binary size> <version> <path>
  url=$1 asum=$2 asize=$3 bsum=$4 bsize=$5 version=$6 bin=$7
  if [ -f "$bin" ] && [ "$(sum "$bin")" = "$bsum" ]; then
    printf '{"binary":"kept","sha256":"%s"}\n' "$bsum"; exit 0
  fi
  # Beside the binary: the same file system for the rename, and no /tmp.
  dir=$(mktemp -d "\${bin%/*}/.swamp-release.XXXXXXXX")
  trap 'rm -rf -- "$dir"' EXIT
  curl -fsSL --proto =https --proto-redir =https --tlsv1.2 --max-time 600 \
    -o "$dir/release.tar.gz" -- "$url" || fail download
  [ "$(size "$dir/release.tar.gz")" = "$asize" ] || fail archive-size
  [ "$(sum "$dir/release.tar.gz")" = "$asum" ] || fail archive-digest
  [ "$(tar -tzf "$dir/release.tar.gz")" = swamp ] || fail archive-contents
  tar -xzf "$dir/release.tar.gz" -C "$dir" --no-same-owner swamp
  [ -f "$dir/swamp" ] && [ ! -L "$dir/swamp" ] || fail binary-file
  [ "$(size "$dir/swamp")" = "$bsize" ] || fail binary-size
  [ "$(sum "$dir/swamp")" = "$bsum" ] || fail binary-digest
  chmod 0755 "$dir/swamp"
  [ "$("$dir/swamp" --version)" = "swamp $version" ] || fail binary-version
  install -m 0755 -- "$dir/swamp" "$bin.new"
  mv -fT -- "$bin.new" "$bin"
  printf '{"binary":"installed","sha256":"%s"}\n' "$bsum"
  ;;
account)
  # account <owner> <root>
  owner=$1 root=$2
  made=false
  if ! id -u "$owner" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$root" --no-create-home \
      --shell /usr/sbin/nologin "$owner" || fail useradd
    made=true
  fi
  for d in "$root" "$root/repo" "$root/home" "$root/config" "$root/secrets" \
    "$root/sources" "$root/claim"; do
    [ ! -L "$d" ] || fail symlink
    mkdir -p -- "$d"
    chown "$owner:" -- "$d" 2>/dev/null || chown "$owner" -- "$d"
    chmod 0700 -- "$d"
    [ "$(stat -c "%U %a" -- "$d")" = "$owner 700" ] || fail directory
  done
  printf '{"account":"%s","created":%s}\n' "$owner" "$made"
  ;;
repo)
  # repo <owner> <root> <binary>
  owner=$1 root=$2 bin=$3
  as() {
    if [ "$(id -un)" = "$owner" ]; then
      env HOME="$root" SWAMP_HOME="$root/home" SWAMP_CONFIG_DIR="$root/config" \
        SWAMP_NO_TELEMETRY=1 "$@"
    else
      runuser -u "$owner" -- env HOME="$root" SWAMP_HOME="$root/home" \
        SWAMP_CONFIG_DIR="$root/config" SWAMP_NO_TELEMETRY=1 "$@"
    fi
  }
  if [ -d "$root/repo/.swamp" ]; then
    printf '{"repo":"kept"}\n'; exit 0
  fi
  out=$(cd "$root" && as "$bin" repo init repo --tool none --json 2>&1) || {
    # swamp runs nothing without a Swamp Club sign-in of the owner's own.
    case $out in *auth_gate_blocked*) fail not-signed-in ;; esac
    fail repo-init
  }
  [ -d "$root/repo/.swamp" ] || fail repo-init
  printf '{"repo":"created"}\n'
  ;;
check)
  # check <owner> <root> <binary> <full|role>: the serve config, before it
  # starts. "role" (device sign-in: no credential to look names up with yet)
  # reads only the configured federation role.
  owner=$1 root=$2 bin=$3 mode=$4
  as() {
    if [ "$(id -un)" = "$owner" ]; then "$@"; else runuser -u "$owner" -- "$@"; fi
  }
  if [ "$mode" = full ]; then
    out=$(cd "$root/repo" && as env HOME="$root" SWAMP_HOME="$root/home" \
      SWAMP_CONFIG_DIR="$root/config" SWAMP_NO_TELEMETRY=1 \
      SWAMP_API_KEY_FILE="$root/secrets/club-api-key" \
      SWAMP_OAUTH_CLIENT_SECRET_FILE="$root/secrets/oauth-client-secret" \
      "$bin" serve check-config --json) || fail check-config
    case $out in *'"passed": true'*'"wouldStart": true'*) ;; *) fail check-config ;; esac
  fi
  fp=$(cd "$root/repo" && as env HOME="$root" SWAMP_HOME="$root/home" \
    SWAMP_CONFIG_DIR="$root/config" SWAMP_NO_TELEMETRY=1 \
    "$bin" serve fingerprint --json) || fail fingerprint
  role=$(printf %s "$fp" | sed -n 's/^ *"federationRole": "\([a-z]*\)".*/\1/p')
  [ "$mode" = full ] && cc=passed || cc=skipped
  printf '{"checkConfig":"%s","federationRole":"%s"}\n' "$cc" "\${role:-none}"
  ;;
proxy-package)
  # proxy-package: HAProxy from the distribution, its own unit left off
  if ! command -v haproxy >/dev/null 2>&1; then
    # A fresh image may have no package lists yet: update once, then retry.
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      haproxy >/dev/null ||
      { apt-get update >/dev/null &&
        DEBIAN_FRONTEND=noninteractive apt-get install -y \
          --no-install-recommends haproxy >/dev/null; } || fail apt
  fi
  systemctl disable --now haproxy.service >/dev/null 2>&1 || true
  printf '{"proxyPackage":"%s"}\n' "$(haproxy -v | sed -n '1s/^HAProxy version \([^ ]*\).*/\1/p')"
  ;;
activate)
  # activate <root> <digest> <unit>...: (re)start only on change. A unit is
  # a service unless it names its type (the claim's .path). One held back by
  # its condition (the serve of an unclaimed Hub) counts as in place.
  root=$1 digest=$2; shift 2
  stamp=$root/.applied
  same=false
  [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$digest" ] && same=true
  all=true
  for u in "$@"; do
    case $u in *.*) n=$u ;; *) n=$u.service ;; esac
    [ "$(systemctl is-active "$n" 2>/dev/null || true)" = active ] && continue
    [ "$(systemctl show -p ConditionResult --value "$n" 2>/dev/null || true)" = no ] &&
      continue
    all=false
  done
  if [ "$same" = true ] && [ "$all" = true ]; then
    printf '{"activate":"unchanged"}\n'; exit 0
  fi
  systemctl daemon-reload || fail daemon-reload
  for u in "$@"; do
    case $u in *.*) n=$u ;; *) n=$u.service ;; esac
    systemctl enable "$n" >/dev/null 2>&1 || fail enable
    systemctl restart "$n" || fail restart
  done
  printf %s "$digest" > "$stamp.new" && mv -fT -- "$stamp.new" "$stamp"
  printf '{"activate":"restarted"}\n'
  ;;
sources)
  # sources <owner> <root> <sha> <unit>: the copied archive becomes the repo's
  # one local extension source; the serve restarts when that changed.
  owner=$1 root=$2 sha=$3 unit=$4
  archive=$root/sources/$sha.tar.gz dir=$root/sources/$sha
  [ -f "$archive" ] && [ ! -L "$archive" ] || fail archive
  [ "$(sum "$archive")" = "$sha" ] || fail archive-digest
  if [ ! -d "$dir" ]; then
    tmp=$(mktemp -d "$root/sources/.extract.XXXXXXXX")
    trap 'rm -rf -- "$tmp"' EXIT
    tar -xzf "$archive" -C "$tmp" --no-same-owner --no-same-permissions ||
      fail extract
    [ -d "$tmp/extensions" ] || fail layout
    if [ "$(id -un)" != "$owner" ]; then chown -R "$owner:" -- "$tmp"; fi
    chmod -R u+rwX,go-rwx -- "$tmp"
    mv -T -- "$tmp" "$dir"
    trap - EXIT
  fi
  want=$(printf 'sources:\n  - path: %s\n' "$dir")
  file=$root/repo/.swamp-sources.yaml
  changed=true
  [ -f "$file" ] && [ "$(cat "$file")" = "$want" ] && changed=false
  if [ "$changed" = true ]; then
    printf '%s\n' "$want" > "$file.new"
    if [ "$(id -un)" != "$owner" ]; then chown "$owner:" -- "$file.new"; fi
    mv -fT -- "$file.new" "$file"
    systemctl restart "$unit.service" || fail restart
  fi
  printf '{"sources":"%s","changed":%s}\n' "$sha" "$changed"
  ;;
claim-state)
  # claim-state <root>: "unclaimed", "claiming" (the claim page holds the
  # lock and is finishing) or "claimed", with the claimer; whether serve.yaml
  # names admins; the open window's end. Codes are never on the Hub.
  root=$1 dir=$1/claim
  admins=false
  if [ -f "$root/repo/.swamp/serve.yaml" ] &&
    grep -Eq '^ *admins: *\[ *"' "$root/repo/.swamp/serve.yaml"; then
    admins=true
  fi
  user() { sed -n 's/.*"user": *"\([A-Za-z0-9_-]*\)".*/\1/p' "$1" | head -1; }
  at() { sed -n 's/.*"at": *\([0-9]*\).*/\1/p' "$1" | head -1; }
  if [ -f "$dir/claimed.json" ]; then
    when=$(at "$dir/claimed.json")
    printf '{"claim":"claimed","by":"%s","at":%s,"admins":%s}\n' \
      "$(user "$dir/claimed.json")" "\${when:-0}" "$admins"
  elif [ -f "$dir/lock" ]; then
    printf '{"claim":"claiming","by":"%s","admins":%s}\n' \
      "$(user "$dir/lock")" "$admins"
  else
    ends=$(sed -n 's/^ *"windowEnds": *\([0-9]*\).*/\1/p' "$dir/config.json" \
      2>/dev/null | head -1)
    printf '{"claim":"unclaimed","windowEnds":%s,"admins":%s}\n' \
      "\${ends:-0}" "$admins"
  fi
  ;;
claim-arm)
  # claim-arm <root> <claim unit>: the claim page (re)started on its new
  # config, after a check for what it runs on (python3 3.11+, script).
  root=$1 unit=$2
  v=$(/usr/bin/python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])' \
    2>/dev/null) || fail python3
  case $v in 3.1[1-9]|3.[2-9][0-9]) ;; *) fail python3-version ;; esac
  command -v script >/dev/null 2>&1 || fail script
  for f in claim.py config.json serve.yaml.in; do
    [ -f "$root/claim/$f" ] && [ ! -L "$root/claim/$f" ] || fail claim-files
  done
  systemctl daemon-reload || fail daemon-reload
  systemctl enable "$unit.service" >/dev/null 2>&1 || fail enable
  systemctl restart "$unit.service" || fail restart
  printf '{"claimArm":"restarted","python":"%s"}\n' "$v"
  ;;
signin)
  # signin <port> <unit> <seconds>: a serve with no OAuth client waits at
  # start for Swamp Club's device sign-in. "done" once it serves /ready,
  # "pending" once its log asks for the sign-in. The code is not printed: it
  # stays in the journal, out of any record.
  port=$1 unit=$2 wait=$3 i=0
  while [ "$i" -lt "$wait" ]; do
    if curl -fsS --max-time 5 "http://127.0.0.1:$port/ready" >/dev/null; then
      printf '{"signIn":"done"}\n'; exit 0
    fi
    if journalctl -u "$unit.service" --since -15min -o cat --no-pager |
      grep -q 'First-time OAuth setup'; then
      printf '{"signIn":"pending"}\n'; exit 0
    fi
    i=$((i + 1)); sleep 1
  done
  fail signin-not-started
  ;;
ready)
  # ready <port> <seconds>: the loopback serve's /ready
  port=$1 wait=$2 i=0
  while [ "$i" -lt "$wait" ]; do
    body=$(curl -fsS --max-time 5 "http://127.0.0.1:$port/ready") && break
    i=$((i + 1)); sleep 1
  done
  [ -n "\${body:-}" ] || fail not-ready
  id=$(printf %s "$body" | tr -d ' \n' | sed -n 's/.*"instanceId":"\([A-Za-z0-9_.:-]*\)".*/\1/p')
  status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 \
    "http://127.0.0.1:$port/api/v1/health" || true)
  printf '{"ready":true,"instanceId":"%s","anonymousHealth":"%s"}\n' "$id" "$status"
  ;;
*) fail operation ;;
esac
`.replaceAll("\\${", "${");
