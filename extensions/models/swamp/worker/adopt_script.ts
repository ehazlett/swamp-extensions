/**
 * The script the worker behavior runs for an adopted worker: one that
 * something else installed (`adopt` in its settings). It never writes the
 * service's own file (the systemd unit, the launchd plist), a token or the
 * cache: `binary` replaces one program, `restart` and `stop` have the service
 * manager and the worker itself do the rest.
 *
 * Called like worker_script.ts: one operation per call, checked arguments,
 * one JSON object on standard output, a refusal as `{"error": <word>}`.
 *
 * It runs under Linux's dash and under macOS's bash 3.2 with BSD tools, and
 * needs no root rights for a launchd job of the login user. Programs: sh, id,
 * uname, ls, wc, awk, curl, mktemp, tar, chmod, mv, rm, cat, sleep, kill,
 * sha256sum or shasum, and systemctl, or launchctl and lsof.
 */
// `\${` stands for `${`, which a template literal would interpolate.
export const adoptScript = String.raw`set -eu
op=$1 manager=$2 unit=$3 file=$4; shift 4
exec 2>/dev/null
PATH=$PATH:/usr/bin:/bin:/usr/sbin:/sbin; export PATH
cd /
umask 077
fail() { printf '{"error":"%s"}\n' "$1"; exit 0; }
sum() {
  if command -v sha256sum >/dev/null; then set -- $(sha256sum < "$1")
  else set -- $(shasum -a 256 < "$1"); fi
  printf %s "$1"
}
size() { set -- $(wc -c < "$1"); printf %s "$1"; }
inode() { set -- $(ls -diL -- "$1"); printf %s "\${1:-none}"; }
fsum() { if [ -f "$1" ] && [ ! -L "$1" ]; then sum "$1"; else printf none; fi; }
present() { if [ -f "$1" ] && [ ! -L "$1" ] && [ -s "$1" ]; then printf true; else printf false; fi; }
case $manager in
systemd)
  command -v systemctl >/dev/null || fail manager
  [ "$file" != - ] || file=/etc/systemd/system/$unit.service
  ;;
launchd)
  command -v launchctl >/dev/null || fail manager
  [ "$file" != - ] || file=$HOME/Library/LaunchAgents/$unit.plist
  domain=gui/$(id -u)
  ;;
*) fail manager ;;
esac
loaded() { launchctl print "$domain/$unit" >/dev/null; }
# The service's main process, or nothing when it does not run.
pid() {
  if [ "$manager" = systemd ]; then
    p=$(systemctl show -p MainPID --value "$unit.service" || true)
    [ "$p" = 0 ] || printf %s "$p"
  else
    { launchctl print "$domain/$unit" || true; } |
      awk '$1 == "pid" && $2 == "=" && !p { p = $3 } END { printf "%s", p }'
  fi
}
# One SIGTERM to the worker alone, on which it finishes its dispatches. The
# manager's own stop would signal the steps it runs too, or kill it after
# the service's stop timeout.
finish() {
  # finish <pid> <seconds> <signal: yes|no>
  i=0
  [ "$3" = no ] || kill -TERM "$1" || ! kill -0 "$1" || fail signal
  while kill -0 "$1"; do
    [ "$i" -lt "$2" ] || return 1
    i=$((i + 1)); sleep 1
  done
}
case $op in
probe)
  # probe <binary> <token> <server token> <cache>
  bin=$1
  machine=none
  if [ -f "$4/machine-id" ] && [ ! -L "$4/machine-id" ]; then
    m=$(cat "$4/machine-id" || true)
    case $m in ""|*[!0-9a-f-]*) machine=other ;; *) machine=$m ;; esac
  fi
  main=$(pid) active=inactive current=false
  if [ -n "$main" ]; then
    active=active
    # Whether it runs the file at the path, or one that was replaced since.
    if [ "$(uname -s)" = Linux ]; then
      [ "$(inode "/proc/$main/exe")" != "$(inode "$bin")" ] || current=true
    elif lsof -a -p "$main" -d txt -Fi | grep -qx "i$(inode "$bin")"; then
      current=true
    fi
  fi
  printf '{"os":"%s","arch":"%s","uid":%s,"binary":"%s","unit":"%s","unitPath":"%s","token":%s,"serverToken":%s,"machineId":"%s","active":"%s","current":%s}\n' \
    "$(uname -s)" "$(uname -m)" "$(id -u)" "$(fsum "$bin")" "$(fsum "$file")" \
    "$file" "$(present "$2")" "$(present "$3")" "$machine" "$active" "$current"
  ;;
version)
  # version <binary>
  v=$("$1" --version || true)
  v=\${v#swamp }
  case $v in ""|*[!0-9a-z.-]*) v=unknown ;; esac
  printf '{"version":"%s"}\n' "$v"
  ;;
binary)
  # binary <url> <archive sha> <archive size> <binary sha> <binary size> <version> <path>
  url=$1 asum=$2 asize=$3 bsum=$4 bsize=$5 version=$6 bin=$7
  [ -f "$bin" ] && [ ! -L "$bin" ] || fail binary-path
  # Another account's directory could change under us.
  [ -O "\${bin%/*}" ] || fail directory-owner
  if [ "$(sum "$bin")" = "$bsum" ]; then printf '{"binary":"kept"}\n'; exit 0; fi
  # Beside the binary: the same file system for the rename.
  dir=$(mktemp -d "\${bin%/*}/.swamp-release.XXXXXXXX") || fail directory
  trap 'rm -rf -- "$dir"' EXIT
  curl -fsSL --proto =https --proto-redir =https --tlsv1.2 --max-time 600 \
    -o "$dir/release.tar.gz" -- "$url" || fail download
  [ "$(size "$dir/release.tar.gz")" = "$asize" ] || fail archive-size
  [ "$(sum "$dir/release.tar.gz")" = "$asum" ] || fail archive-digest
  [ "$(tar -tzf "$dir/release.tar.gz")" = swamp ] || fail archive-contents
  tar -xzof "$dir/release.tar.gz" -C "$dir" swamp || fail archive-contents
  [ -f "$dir/swamp" ] && [ ! -L "$dir/swamp" ] || fail binary-file
  [ "$(size "$dir/swamp")" = "$bsize" ] || fail binary-size
  [ "$(sum "$dir/swamp")" = "$bsum" ] || fail binary-digest
  chmod 0755 "$dir/swamp"
  [ "$("$dir/swamp" --version)" = "swamp $version" ] || fail binary-version
  mv -f -- "$dir/swamp" "$bin" || fail rename
  printf '{"binary":"installed"}\n'
  ;;
restart)
  # restart <seconds> <signal: yes|no>: the worker ends by itself, and its
  # service manager starts it again, now from the new binary. One that does
  # not run is started.
  old=$(pid) did=started i=0
  if [ -n "$old" ]; then
    did=restarted
    finish "$old" "$1" "$2" || { printf '{"restart":"stopping"}\n'; exit 0; }
  fi
  if [ "$manager" = systemd ]; then systemctl start "$unit.service" || fail start
  elif ! loaded; then launchctl bootstrap "$domain" "$file" || fail start
  fi
  n=0
  while p=$(pid); [ -z "$p" ] || [ "$p" = "$old" ]; do
    [ "$n" -lt 30 ] || fail start
    # A job that launchd does not start again by itself.
    [ "$n" -ne 12 ] || [ "$manager" != launchd ] ||
      launchctl kickstart "$domain/$unit" >/dev/null || true
    n=$((n + 1)); sleep 1
  done
  printf '{"restart":"%s","seconds":%s}\n' "$did" "$i"
  ;;
stop)
  # stop <seconds> <signal: yes|no>: as restart, and it stays stopped.
  old=$(pid) did=inactive i=0
  if [ -n "$old" ]; then
    did=stopped
    finish "$old" "$1" "$2" || { printf '{"stop":"stopping"}\n'; exit 0; }
  fi
  if [ "$manager" = systemd ]; then systemctl stop "$unit.service" || fail stop
  else
    launchctl bootout "$domain/$unit" || true
    n=0
    while loaded; do
      [ "$n" -lt 30 ] || fail stop
      n=$((n + 1)); sleep 1
    done
  fi
  printf '{"stop":"%s","seconds":%s}\n' "$did" "$i"
  ;;
*) fail operation ;;
esac
`.replaceAll("\\${", "${");
