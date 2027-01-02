/**
 * The script the worker behavior runs on the worker machine, one operation
 * per call, through `@swamp/ssh` `exec` as
 * `/bin/sh -c <script> swamp-worker <op> <args>`. Every argument is checked
 * against a strict pattern before it is sent (worker.ts), and none is a
 * secret: `@swamp/ssh` records arguments and output verbatim. Each operation
 * prints one JSON object on standard output and nothing on standard error,
 * and exits 0. A refusal is `{"error": <word>}`, also with exit 0, so the
 * step can say why. Anything else fails the step.
 *
 * It never reads a token file's content: `probe` says whether one is there,
 * `sha` gives the SHA-256 of both, and `hold` and `refusal` hand one to a
 * copy and to curl.
 *
 * The release itself is installed by serve-hub's `binary` operation
 * (../serve/hub_script.ts), run the same way.
 *
 * Programs it needs on the machine: sh, id, stat, mkdir, chown, chmod, cat,
 * cp, curl, mktemp, mv, rm, sha256sum, uname, runuser and useradd (root
 * only), systemctl.
 */
// `\${` stands for `${`, which a template literal would interpolate.
export const workerScript = String.raw`set -eu
op=$1; shift
exec 2>/dev/null
cd /
umask 077
fail() { printf '{"error":"%s"}\n' "$1"; exit 0; }
sum() { set -- $(sha256sum < "$1"); printf %s "$1"; }
fsum() { if [ -f "$1" ] && [ ! -L "$1" ]; then sum "$1"; else printf none; fi; }
present() { if [ -f "$1" ] && [ ! -L "$1" ] && [ -s "$1" ]; then printf true; else printf false; fi; }
# Run as the service account: files in its directory are never opened as root.
as() { u=$1; shift; if [ "$(id -un)" = "$u" ]; then "$@"; else runuser -u "$u" -- "$@"; fi; }
active() { a=$(systemctl is-active "$1.service" 2>/dev/null || true); printf %s "\${a:-unknown}"; }
case $op in
probe)
  # probe <root> <owner> <binary> <unitdir> <unit>
  [ "$(uname -s)" = Linux ] || fail os
  root=$1 owner=$2 bin=$3 unitdir=$4 unit=$5
  acct=false; id -u "$owner" >/dev/null 2>&1 && acct=true
  rootstat=none; [ -d "$root" ] && rootstat=$(stat -c "%U:%a" -- "$root")
  secrets=none; [ -d "$root/secrets" ] && secrets=$(stat -c "%U:%a" -- "$root/secrets")
  machine=none
  if [ -f "$root/cache/machine-id" ] && [ ! -L "$root/cache/machine-id" ]; then
    m=$(as "$owner" cat -- "$root/cache/machine-id" || true)
    case $m in ""|*[!0-9a-f-]*) machine=other ;; *) machine=$m ;; esac
  fi
  printf '{"arch":"%s","uid":%s,"account":%s,"root":"%s","secrets":"%s","binary":"%s","unit":"%s","ca":"%s","token":%s,"serverToken":%s,"machineId":"%s","active":"%s"}\n' \
    "$(uname -m)" "$(id -u)" "$acct" "$rootstat" "$secrets" "$(fsum "$bin")" \
    "$(fsum "$unitdir/$unit.service")" "$(fsum "$root/ca.pem")" \
    "$(present "$root/secrets/token")" "$(present "$root/secrets/server-token")" \
    "$machine" "$(active "$unit")"
  ;;
version)
  # version <owner> <binary>: what the swamp there says it is, asked as the
  # account
  v=$(as "$1" "$2" --version || true)
  v=\${v#swamp }
  case $v in ""|*[!0-9a-z.-]*) v=unknown ;; esac
  printf '{"version":"%s"}\n' "$v"
  ;;
account)
  # account <owner> <root>: the service account and its 0700 directories
  owner=$1 root=$2
  made=false
  if ! id -u "$owner" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$root" --no-create-home \
      --shell /usr/sbin/nologin "$owner" || fail useradd
    made=true
  fi
  for d in "$root" "$root/home" "$root/cache" "$root/secrets"; do
    [ ! -L "$d" ] || fail symlink
    mkdir -p -- "$d"
    chown -h "$owner:" -- "$d" 2>/dev/null || chown -h "$owner" -- "$d"
    chmod 0700 -- "$d"
    [ "$(stat -c "%U %a" -- "$d")" = "$owner 700" ] || fail directory
  done
  printf '{"account":"%s","created":%s}\n' "$owner" "$made"
  ;;
unit)
  # unit <root> <unitdir> <unit> <sha>: the unit staged in the private
  # directory goes into the unit directory, 0644, when it differs.
  root=$1 unitdir=$2 unit=$3 want=$4
  staged=$root/$unit.service dst=$unitdir/$unit.service
  if [ "$(fsum "$dst")" = "$want" ]; then printf '{"unit":"kept"}\n'; exit 0; fi
  [ -f "$staged" ] && [ ! -L "$staged" ] || fail staged
  [ "$(sum "$staged")" = "$want" ] || fail staged-digest
  [ -d "$unitdir" ] && [ ! -L "$dst" ] || fail unit-dir
  tmp=$(mktemp -- "$unitdir/.$unit.XXXXXXXX") || fail unit-dir
  trap 'rm -f -- "$tmp"' EXIT
  cat -- "$staged" > "$tmp"
  chmod 0644 -- "$tmp"
  [ "$(sum "$tmp")" = "$want" ] || fail unit-digest
  mv -fT -- "$tmp" "$dst"
  trap - EXIT
  rm -f -- "$staged"
  systemctl daemon-reload || fail daemon-reload
  printf '{"unit":"installed"}\n'
  ;;
start)
  # start <root> <owner> <unit> <digest>: enable, then start when stopped,
  # restart when the digest of what it runs changed, and otherwise leave it
  # alone. The stamp is read and written as the owner.
  root=$1 owner=$2 unit=$3 digest=$4
  stamp=$root/.applied
  same=false
  [ "$(as "$owner" cat -- "$stamp" 2>/dev/null || true)" = "$digest" ] && same=true
  systemctl is-enabled --quiet "$unit.service" 2>/dev/null ||
    systemctl enable "$unit.service" >/dev/null 2>&1 || fail enable
  if [ "$(active "$unit")" = active ]; then
    if [ "$same" = true ]; then printf '{"start":"unchanged"}\n'; exit 0; fi
    systemctl restart "$unit.service" || fail restart
    did=restarted
  else
    systemctl start "$unit.service" || fail start
    did=started
  fi
  as "$owner" /bin/sh -c 'umask 077; printf %s "$1" > "$2.new" &&
    mv -fT -- "$2.new" "$2"' sh "$digest" "$stamp" || fail stamp
  printf '{"start":"%s"}\n' "$did"
  ;;
stop)
  # stop <unit> <seconds>: systemd sends the worker one SIGTERM (KillMode=
  # mixed), on which it drains its dispatches; wait for it to end.
  unit=$1 wait=$2 i=0
  case $(active "$unit") in
  active|activating|reloading|deactivating) ;;
  *) printf '{"stop":"inactive"}\n'; exit 0 ;;
  esac
  systemctl stop --no-block "$unit.service" || fail stop
  while [ "$i" -lt "$wait" ]; do
    case $(active "$unit") in
    active|activating|reloading|deactivating) ;;
    *) printf '{"stop":"stopped","seconds":%s}\n' "$i"; exit 0 ;;
    esac
    i=$((i + 1)); sleep 1
  done
  printf '{"stop":"stopping","seconds":%s}\n' "$i"
  ;;
reach)
  # reach <host> <port>: one TCP connection from this machine, closed at once
  if ! command -v bash >/dev/null || ! command -v timeout >/dev/null; then
    printf '{"reach":"unknown"}\n'; exit 0
  fi
  rc=0
  timeout 5 bash -c 'exec 3<>"/dev/tcp/$0/$1"' "$1" "$2" || rc=$?
  case $rc in
  0) printf '{"reach":"open"}\n' ;;
  124) printf '{"reach":"timeout"}\n' ;;
  *) printf '{"reach":"refused"}\n' ;;
  esac
  ;;
sha)
  # sha <root>: the token files' SHA-256, to see whether either still is what
  # the member has
  root=$1
  printf '{"token":"%s","serverToken":"%s"}\n' \
    "$(fsum "$root/secrets/token")" "$(fsum "$root/secrets/server-token")"
  ;;
hold)
  # hold <root> <owner>: the server token there now, beside itself, unless a
  # rotation that stopped short left one
  as "$2" /bin/sh -c 'umask 077; cd "$1/secrets" || exit 1
    [ -s server-token ] && [ ! -L server-token ] || exit 0
    [ ! -e server-token.old ] || exit 0
    cp -- server-token server-token.old.new &&
      mv -fT -- server-token.old.new server-token.old' sh "$1" || fail hold
  printf '{"hold":"%s"}\n' "$(present "$1/secrets/server-token.old")"
  ;;
refusal)
  # refusal <root> <owner> <url>: whether the serve takes the server token,
  # and the held one, which goes once it is refused. A token is only ever in
  # a file and on curl's standard input.
  root=$1 owner=$2 url=$3
  ask() {
    [ "$(present "$root/secrets/$1")" = true ] || { printf none; return; }
    c=$(as "$owner" /bin/sh -c '
      printf "header = \"Authorization: Bearer %s\"\n" "$(cat -- "$1")" |
        curl -K - -sS --max-time 15 --cacert "$2" -o /dev/null \
          -w "%{http_code}" -- "$3"' sh "$root/secrets/$1" "$root/ca.pem" "$url") || c=0
    case $c in 200) printf accepted ;; 401) printf refused ;; *) printf unclear ;; esac
  }
  now=$(ask server-token) old=$(ask server-token.old)
  if [ "$now" = accepted ] && [ "$old" = refused ]; then
    as "$owner" rm -f -- "$root/secrets/server-token.old"
  fi
  printf '{"now":"%s","old":"%s"}\n' "$now" "$old"
  ;;
remove)
  # remove <root> <unitdir> <unit>: the unit and the token files. The
  # account, the binary and the cache stay.
  root=$1 unitdir=$2 unit=$3
  had=false; [ -f "$unitdir/$unit.service" ] && had=true
  if [ "$had" = true ]; then
    systemctl disable "$unit.service" >/dev/null 2>&1 || true
    rm -f -- "$unitdir/$unit.service"
    systemctl daemon-reload || fail daemon-reload
  fi
  rm -f -- "$root/secrets/token" "$root/secrets/server-token" \
    "$root/secrets/server-token.old" "$root/.applied" "$root/$unit.service"
  printf '{"remove":"done","unit":%s}\n' "$had"
  ;;
*) fail operation ;;
esac
`.replaceAll("\\${", "${");
