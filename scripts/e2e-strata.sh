#!/usr/bin/env bash
# A throwaway Strata for the Strata e2e suites (@ehazlett/e2e/volume-strata,
# @ehazlett/e2e/volume-strata-standalone): everything on the test host itself,
# set up before the suites and removed after them.
#
#   scripts/e2e-strata.sh up   USER@HOST --strata DIR --silo FILE [--out DIR] [--ssh-key FILE]
#   scripts/e2e-strata.sh down USER@HOST [--ssh-key FILE]
#
# up puts on the host, as root (USER needs sudo without a password):
#   - a test CA (/etc/e2e-strata), trusted by the host while the Strata runs
#     (the node's S3 client reads the system store; a source must be HTTPS);
#   - SILO (S3), https://HOST:3900, one bucket, unit e2e-strata-silo;
#   - a Strata node (strata-controld, through the Strata checkout's own
#     scripts/deploy/node-install.sh), https://HOST:7443, with ublk
#     (linux-modules-extra is installed when the kernel lacks ublk_drv) and
#     its journals on an 8 GiB ext4 file of their own, loop-mounted;
#   - a Strata console, https://HOST:8443, unit e2e-strata-console, the node
#     registered on it (environment e2e) and the SILO bucket as source "e2e".
# It writes, in --out (default ${TMPDIR:-/tmp}/e2e-strata-HOST, made 0700):
#   strata.json  the suites' `strata` input (url, caCert, source, prefix e2e)
#   instance     the host's instance id, the suites' `instance` input
#   token        an admin console token (one day), for the providers vault's
#                strata-token: swamp vault put providers strata-token < token
#
# down stops and removes all of it, and refuses a host up did not set up
# (marker /etc/e2e-strata/installed), so a real Strata node is never touched.
#
# --strata is a Strata checkout with its node and console built for amd64
# (bin/strata-node-amd64, bin/strata-console-amd64; see its docs/DEPLOY.md).
# --silo is a SILO binary for linux/amd64: SILO is git.nytra.io/vendor/silo,
# branch nytra, built with CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build.
#
# HOST is how the swamp running the suites reaches the host (the volume steps
# run on the serve, or the local swamp in local mode): an IP address or a name,
# which the certificates name.
set -euo pipefail

die() { echo "e2e-strata: $*" >&2; exit 1; }
usage() { sed -n '2,8p' "$0" >&2; exit 2; }

cmd=${1:-}; target=${2:-}
[[ ( "$cmd" == up || "$cmd" == down ) && -n "$target" && "$target" != -* ]] || usage
shift 2
strata='' silo='' out='' ssh_key=''
while (($#)); do
  case "$1" in
    --strata) strata="$2"; shift 2 ;;
    --silo) silo="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --ssh-key) ssh_key="$2"; shift 2 ;;
    *) usage ;;
  esac
done
host=${target#*@}
[[ "$host" =~ ^[A-Za-z0-9.-]+$ ]] || die "bad host: $host"

ssh_opts=(-o BatchMode=yes -o ConnectTimeout=10)
[[ -n "$ssh_key" ]] && ssh_opts+=(-i "$ssh_key")
on_host() { ssh "${ssh_opts[@]}" "$target" "$@"; }

# The root half, run on the host as root: remote.sh up|down HOST [STAGE].
remote_script() {
  cat <<'REMOTE'
set -euo pipefail
umask 077
log() { printf 'e2e-strata(%s): %s\n' "$(hostname)" "$*" >&2; }
cmd=$1 host=$2 stage=${3:-}
state=/etc/e2e-strata
marker=$state/installed
trust=/usr/local/share/ca-certificates/e2e-strata.crt
console_db=/var/lib/strata-console/console.db

down() {
  [[ -f "$marker" ]] || { log 'not set up by e2e-strata (no marker); leaving it alone'; return 0; }
  log 'removing the test Strata'
  for u in e2e-strata-console strata-controld e2e-strata-silo; do
    systemctl disable --now "$u.service" >/dev/null 2>&1 || true
  done
  # strata-controld leaves devices to their shims (KillMode=process).
  pkill -x strata-shim 2>/dev/null || true
  pkill -x stratad 2>/dev/null || true
  for _ in $(seq 50); do pgrep -x stratad >/dev/null || pgrep -x strata-shim >/dev/null || break; sleep 0.2; done
  pkill -9 -x stratad 2>/dev/null || true
  pkill -9 -x strata-shim 2>/dev/null || true
  mountpoint -q /var/lib/strata/journals && umount /var/lib/strata/journals
  rm -f /etc/systemd/system/e2e-strata-console.service /etc/systemd/system/e2e-strata-silo.service \
    /etc/systemd/system/strata-controld.service
  rm -rf /etc/systemd/system/strata-controld.service.d
  systemctl daemon-reload
  for b in stratad strata-shim strata-controld strata-ctl strata-bench strata-consoled; do
    rm -f "/usr/local/bin/$b" "/usr/local/bin/$b.prev"
  done
  rm -rf /usr/local/share/strata /usr/local/lib/e2e-strata /etc/strata-control /etc/strata-console \
    /var/lib/strata /var/lib/strata-control /var/lib/strata-console /var/lib/e2e-strata /var/lib/e2e-strata-silo \
    /var/lib/private/e2e-strata-silo /var/cache/strata /run/strata \
    /root/strata-control-admin-password /root/strata-control-console-token
  [[ -d /sys/fs/cgroup/strata ]] && find /sys/fs/cgroup/strata -depth -type d -exec rmdir {} \; 2>/dev/null || true
  rm -f /etc/modules-load.d/strata.conf
  modprobe -r ublk_drv 2>/dev/null || true
  getent passwd strata-console >/dev/null && userdel strata-console
  getent group strata-console >/dev/null && groupdel strata-console
  getent group strata-admin >/dev/null && groupdel strata-admin
  if [[ -f "$trust" ]]; then rm -f "$trust"; update-ca-certificates --fresh >/dev/null 2>&1; fi
  if [[ -f "$state/modules-extra" ]]; then
    DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get purge -y -q "$(cat "$state/modules-extra")" >/dev/null 2>&1 || true
  fi
  rm -rf "$state"
  log 'removed'
}

up() {
  if [[ ! -f "$marker" ]] && { [[ -e /etc/strata-control ]] || systemctl cat strata-controld.service >/dev/null 2>&1; }; then
    log 'this host already runs a Strata node not set up by e2e-strata; refusing'
    exit 1
  fi
  install -d -m 0700 "$state"
  touch "$marker"
  for tool in openssl curl python3 systemctl update-ca-certificates; do
    command -v "$tool" >/dev/null || { log "missing $tool"; exit 1; }
  done
  if [[ "$host" =~ ^[0-9.]+$ ]]; then san="IP:$host"; else san="DNS:$host"; fi
  san+=",IP:127.0.0.1,DNS:localhost"

  # ublk
  if ! modinfo ublk_drv >/dev/null 2>&1; then
    pkg="linux-modules-extra-$(uname -r)"
    log "installing $pkg (ublk_drv)"
    DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get install -y -q "$pkg" >"$state/apt.log" 2>&1 ||
      { tail -n 20 "$state/apt.log" >&2; exit 1; }
    echo "$pkg" > "$state/modules-extra"
  fi
  modprobe ublk_drv

  # The test CA and one server certificate for SILO and the console.
  if [[ ! -s "$state/ca.pem" ]]; then
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 \
      -subj "/CN=e2e-strata test CA $host" \
      -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
      -addext 'keyUsage=critical,keyCertSign,cRLSign' \
      -keyout "$state/ca-key.pem" -out "$state/ca.pem" 2>/dev/null
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$host" \
      -keyout "$state/key.pem" -out "$state/req.pem" 2>/dev/null
    printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'keyUsage=critical,digitalSignature' \
      'extendedKeyUsage=serverAuth' "subjectAltName=$san" > "$state/ext.cnf"
    openssl x509 -req -in "$state/req.pem" -CA "$state/ca.pem" -CAkey "$state/ca-key.pem" \
      -CAcreateserial -CAserial "$state/ca.srl" -days 7 -extfile "$state/ext.cnf" \
      -out "$state/cert.pem" 2>/dev/null
    chmod 0644 "$state/ca.pem" "$state/cert.pem"
  fi
  install -m 0644 "$state/ca.pem" "$trust"
  update-ca-certificates >/dev/null 2>&1

  # SILO
  install -d -m 0755 /usr/local/lib/e2e-strata
  install -m 0755 "$stage/silo" /usr/local/lib/e2e-strata/silo
  install -d -m 0700 "$state/silo-certs"
  install -m 0644 "$state/cert.pem" "$state/silo-certs/public.crt"
  install -m 0600 "$state/key.pem" "$state/silo-certs/private.key"
  if [[ ! -s "$state/silo.env" ]]; then
    printf 'MINIO_ROOT_USER=e2e%s\nMINIO_ROOT_PASSWORD=%s\nMINIO_BROWSER=off\n' \
      "$(openssl rand -hex 8)" "$(openssl rand -hex 24)" > "$state/silo.env"
  fi
  cat > /etc/systemd/system/e2e-strata-silo.service <<EOF
[Unit]
Description=e2e-strata SILO (S3) for the Strata e2e suites
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=$state/silo.env
StateDirectory=e2e-strata-silo
ExecStart=/usr/local/lib/e2e-strata/silo server --address $host:3900 --console-address 127.0.0.1:3901 --certs-dir $state/silo-certs /var/lib/e2e-strata-silo
Restart=on-failure
LimitNOFILE=1048576
EOF
  systemctl daemon-reload
  systemctl restart e2e-strata-silo.service
  ok=''
  for _ in $(seq 60); do
    if curl -sf -o /dev/null "https://$host:3900/minio/health/live"; then ok=1; break; fi
    sleep 1
  done
  [[ -n "$ok" ]] || { journalctl -u e2e-strata-silo -n 20 --no-pager >&2; exit 1; }
  # shellcheck disable=SC1091
  . "$state/silo.env"
  code=$(curl -s -o /dev/null -w '%{http_code}' -X PUT --aws-sigv4 'aws:amz:us-east-1:s3' \
    --user "$MINIO_ROOT_USER:$MINIO_ROOT_PASSWORD" "https://$host:3900/e2e-strata")
  case "$code" in 200|409) ;; *) log "creating the bucket: HTTP $code"; exit 1 ;; esac
  log "SILO up at https://$host:3900 (bucket e2e-strata)"

  # The journals need a filesystem of their own (on / the node refuses
  # attachments: journal_on_root_filesystem): an ext4 file, loop-mounted.
  journals=/var/lib/strata/journals
  install -d -m 0755 /var/lib/strata
  install -d -m 0700 "$journals"
  if ! mountpoint -q "$journals"; then
    install -d -m 0700 /var/lib/e2e-strata
    if [[ ! -f /var/lib/e2e-strata/journals.img ]]; then
      truncate -s 8G /var/lib/e2e-strata/journals.img
      mkfs.ext4 -q -L e2e-strata-j /var/lib/e2e-strata/journals.img
    fi
    mount -o loop /var/lib/e2e-strata/journals.img "$journals"
    chmod 0700 "$journals"
  fi

  # The node, by Strata's own installer.
  bash "$stage/node/node-install.sh" --stage "$stage/node" --fqdn "$host" --san "$san" \
    --token-days 1 >"$state/node-install.out"
  node_ca=/etc/strata-control/tls/ca.pem

  # The console.
  install -m 0755 "$stage/strata-consoled" /usr/local/bin/strata-consoled
  getent passwd strata-console >/dev/null ||
    useradd --system --no-create-home --home-dir /var/lib/strata-console --shell /usr/sbin/nologin strata-console
  install -d -m 0750 -o root -g strata-console /etc/strata-console
  install -m 0640 -o root -g strata-console "$state/cert.pem" /etc/strata-console/cert.pem
  install -m 0640 -o root -g strata-console "$state/key.pem" /etc/strata-console/key.pem
  [[ -s /etc/strata-console/sources.key ]] || head -c 32 /dev/urandom > /etc/strata-console/sources.key
  chown strata-console:strata-console /etc/strata-console/sources.key
  chmod 0400 /etc/strata-console/sources.key
  cat > /etc/systemd/system/e2e-strata-console.service <<EOF
[Unit]
Description=e2e-strata Strata console for the Strata e2e suites
After=network-online.target
Wants=network-online.target

[Service]
User=strata-console
Group=strata-console
StateDirectory=strata-console
StateDirectoryMode=0700
UMask=0077
ExecStart=/usr/local/bin/strata-consoled serve --datastore sqlite://$console_db --listen $host:8443 --tls-cert /etc/strata-console/cert.pem --tls-key /etc/strata-console/key.pem --source-key-file /etc/strata-console/sources.key
Restart=on-failure
RestartSec=2
EOF
  systemctl daemon-reload
  systemctl restart e2e-strata-console.service
  ok=''
  for _ in $(seq 60); do
    code=$(curl -s -o /dev/null -w '%{http_code}' "https://$host:8443/api/v1/instances" || true)
    if [[ "$code" == 401 ]]; then ok=1; break; fi
    sleep 1
  done
  [[ -n "$ok" ]] || { journalctl -u e2e-strata-console -n 20 --no-pager >&2; exit 1; }
  runuser -u strata-console -- strata-consoled token create "e2e-$(date -u +%Y%m%d%H%M%S)" \
    --scope admin --expires 1d --datastore "sqlite://$console_db" > "$state/token"
  tok=$(tr -d '[:space:]' < "$state/token")
  [[ "$tok" == sck_* ]] || { log 'the console did not print a token'; exit 1; }
  api() { curl -sS -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' "$@"; }

  # Register the node (once; a rerun finds it).
  ins=$(api "https://$host:8443/api/v1/instances" | python3 -c '
import json, sys
print(next((i["id"] for i in json.load(sys.stdin)["items"] if i["name"] == "e2e"), ""))')
  if [[ -z "$ins" ]]; then
    [[ -s /root/strata-control-console-token ]] || { log 'no node token to register with'; exit 1; }
    body=$(python3 -c '
import json, sys
print(json.dumps({"name": "e2e", "environment": "e2e", "endpoint": sys.argv[1],
  "ca_pem": open(sys.argv[2]).read(), "token": open(sys.argv[3]).read().strip()}))' \
      "https://$host:7443" "$node_ca" /root/strata-control-console-token)
    ins=$(api -X POST --data-binary @- "https://$host:8443/api/v1/instances" <<<"$body" |
      python3 -c 'import json, sys; r = json.load(sys.stdin); print(r.get("id") or sys.exit("register: %s" % r))')
    rm -f /root/strata-control-console-token
  fi
  log "node registered as $ins"

  # The source.
  src=$(api "https://$host:8443/api/v1/sources" | python3 -c '
import json, sys
print(next((s["id"] for s in json.load(sys.stdin)["items"] if s["name"] == "e2e"), ""))')
  if [[ -z "$src" ]]; then
    body=$(python3 -c '
import json, sys
print(json.dumps({"name": "e2e", "spec": {"endpoint": sys.argv[1], "bucket": "e2e-strata",
  "region": "us-east-1", "addressing_style": "path"},
  "secrets": {"access_key_id": sys.argv[2], "secret_access_key": sys.argv[3]}}))' \
      "https://$host:3900" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD")
    src=$(api -X POST --data-binary @- "https://$host:8443/api/v1/sources" <<<"$body" |
      python3 -c 'import json, sys; r = json.load(sys.stdin); print(r.get("id") or sys.exit("source: %s" % r))')
  fi
  log "source e2e is $src"

  python3 -c '
import json, sys
print(json.dumps({"strata": {"url": sys.argv[1], "caCert": open(sys.argv[2]).read(),
  "source": sys.argv[3], "prefix": "e2e"}, "instance": sys.argv[4], "token": sys.argv[5]}))' \
    "https://$host:8443" "$state/ca.pem" "$src" "$ins" "$tok"
}

case "$cmd" in
  up) up ;;
  down) down ;;
esac
REMOTE
}

# Copies the root half to the host and runs it there with sudo; its stdin is
# /dev/null, so nothing it runs can read the script.
run_remote() {
  local dir=$1; shift
  remote_script | on_host "cat > $dir/remote.sh"
  on_host "sudo bash $dir/remote.sh $*" </dev/null
}

case "$cmd" in
  down)
    dir=$(on_host 'mktemp -d /var/tmp/e2e-strata.XXXXXX')
    [[ "$dir" == /var/tmp/e2e-strata.* ]] || die "bad staging dir: $dir"
    trap 'on_host "rm -rf $dir" || true' EXIT
    run_remote "$dir" down "$host"
    ;;
  up)
    [[ -n "$strata" && -n "$silo" ]] || usage
    nodebin="$strata/bin/strata-node-amd64" consolebin="$strata/bin/strata-console-amd64"
    for f in "$nodebin"/{stratad,strata-shim,strata-controld,strata-ctl,SHA256SUMS,REVISION} \
      "$consolebin/strata-consoled" "$strata/scripts/deploy/node-install.sh" \
      "$strata/dist/systemd/strata-controld.service" \
      "$strata/dist/systemd/strata-controld.service.d/listen.conf.in" \
      "$strata/dist/modules-load.d/strata.conf"; do
      [[ -f "$f" ]] || die "no $f (build Strata's node and console for amd64 first)"
    done
    (cd "$nodebin" && sha256sum --quiet -c SHA256SUMS) || die "$nodebin fails its SHA256SUMS"
    [[ -x "$silo" ]] || die "--silo $silo is not an executable"
    [[ "$(on_host uname -m)" == x86_64 ]] || die "$host is not x86_64"
    out=${out:-${TMPDIR:-/tmp}/e2e-strata-$host}
    install -d -m 0700 "$out"

    stage=$(on_host 'mktemp -d /var/tmp/e2e-strata.XXXXXX')
    [[ "$stage" == /var/tmp/e2e-strata.* ]] || die "bad staging dir: $stage"
    trap 'on_host "sudo rm -rf $stage" || true' EXIT
    on_host "mkdir -p $stage/node/release-keys/revoked"
    echo "e2e-strata: staging Strata $(cat "$nodebin/REVISION") and SILO on $host" >&2
    scp -q "${ssh_opts[@]}" "$nodebin"/{stratad,strata-shim,strata-controld,strata-ctl,SHA256SUMS,REVISION} \
      "$strata/scripts/deploy/node-install.sh" "$strata/dist/systemd/strata-controld.service" \
      "$strata/dist/systemd/strata-controld.service.d/listen.conf.in" \
      "$strata/dist/modules-load.d/strata.conf" "$target:$stage/node/"
    # strata-bench when the bundle has it: SHA256SUMS lists it then.
    [[ -f "$nodebin/strata-bench" ]] && scp -q "${ssh_opts[@]}" "$nodebin/strata-bench" "$target:$stage/node/"
    shopt -s nullglob
    keys=("$strata"/dist/release-keys/*.pub)
    shopt -u nullglob
    ((${#keys[@]})) && scp -q "${ssh_opts[@]}" "${keys[@]}" "$target:$stage/node/release-keys/"
    scp -q "${ssh_opts[@]}" "$consolebin/strata-consoled" "$target:$stage/strata-consoled"
    gzip -1 -c "$silo" | on_host "gunzip > $stage/silo && chmod 0755 $stage/silo"

    result=$(run_remote "$stage" up "$host" "$stage")
    (
      umask 077
      python3 -c '
import json, os, sys
r = json.loads(sys.argv[1]); out = sys.argv[2]
open(os.path.join(out, "strata.json"), "w").write(json.dumps(r["strata"]) + "\n")
open(os.path.join(out, "instance"), "w").write(r["instance"] + "\n")
open(os.path.join(out, "token"), "w").write(r["token"])' "$result" "$out"
    )
    echo "e2e-strata: up; suite inputs in $out (strata.json, instance), console token in $out/token" >&2
    ;;
esac
