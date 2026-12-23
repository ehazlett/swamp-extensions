#!/usr/bin/env bash
# The full swamp package suite (deno task test:swamp:full) spread over test
# hosts, side by side, from a checkout.
#
#   scripts/swamp-test-hosts.sh setup USER@HOST... --from USER@HOST [--ssh-key FILE]
#   scripts/swamp-test-hosts.sh run   USER@HOST... [--ssh-key FILE] [--out DIR] [-- TEST-PATH...]
#
# run copies the working tree (with the pulled @swamp/ssh) to every host and
# gives each its part of the sandboxed checks: SWAMP_TEST_PART=<i>/<hosts>,
# dealt by the recorded costs in extensions/models/swamp/test_plan.ts. It
# then puts the results together: a test that failed on any host fails the
# run, and so does one that no host ran, but for the tests that are ignored
# everywhere by design. In --out (default: a new directory under
# ${TMPDIR:-/tmp}) it leaves each host's log, junit.xml and times.jsonl (what
# each scenario took, for the cost table).
#
# The suite needs a swamp sign-in: this user's cached one (SWAMP_CONFIG_DIR,
# or ~/.config/swamp) is copied to each host for the run, into the run's own
# 0700 directory, and is gone with it when the run ends, fails or is
# interrupted.
#
# It refuses a host that runs guests (cloud-hypervisor or qemu) or another of
# these runs. The hosts are not reserved: check that nothing else is about to
# use them. SWAMP_TEST_SHARDS, SWAMP_TEST_SANDBOXES, the scenario filters and
# switches of test_plan.ts are passed on when they are set.
#
# setup makes a host like one that is ready (--from): bubblewrap with an
# AppArmor profile that lets it make user namespaces (Ubuntu 24.04), and in
# the login user's home the pinned deno and swamp (~/bin) and their caches.
# It copies no sign-in, and needs sudo without a password. A first host is set
# up by hand: the same things, with one `deno task test:swamp` to fill the
# caches while it has the network.
set -euo pipefail

die() { echo "swamp-test-hosts: $*" >&2; exit 1; }
usage() { sed -n '5,6p' "$0" >&2; exit 2; }

cmd=${1:-}
[[ "$cmd" == setup || "$cmd" == run ]] || usage
shift
hosts=() paths=() from='' ssh_key='' out=''
while (($#)); do
  case "$1" in
    --from) from=${2:?}; shift 2 ;;
    --ssh-key) ssh_key=${2:?}; shift 2 ;;
    --out) out=${2:?}; shift 2 ;;
    --) shift; paths=("$@"); break ;;
    -*) usage ;;
    *) hosts+=("$1"); shift ;;
  esac
done
((${#hosts[@]})) || usage
for h in "${hosts[@]}" ${from:+"$from"}; do
  [[ "$h" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$ ]] || die "not USER@HOST: $h"
done
[[ "$(printf '%s\n' "${hosts[@]}" | sort -u | wc -l)" == "${#hosts[@]}" ]] ||
  die "a host is named twice"

ssh_opts=(-o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=8)
# With a key of its own, never the agent: one that is slow to answer costs
# every ssh here its wait.
[[ -n "$ssh_key" ]] && ssh_opts+=(-i "$ssh_key" -o IdentitiesOnly=yes -o IdentityAgent=none)
on() { local h=$1; shift; ssh "${ssh_opts[@]}" "$h" "$@"; }
# Run a function for every host at once; fail if any of them failed.
each() {
  local pids=() rc=0 p i
  for i in "${!hosts[@]}"; do "$1" "$i" "${hosts[i]}" & pids+=($!); done
  for p in "${pids[@]}"; do wait "$p" || rc=1; done
  return "$rc"
}

setup_host() {
  local h=$2
  on "$h" bash -s <<'X'
set -euo pipefail
command -v bwrap >/dev/null && command -v rsync >/dev/null && [[ -x /usr/sbin/sshd ]] || {
  sudo -n apt-get update -q >/dev/null
  sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -q bubblewrap rsync openssh-server >/dev/null
}
if [[ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns && ! -e /etc/apparmor.d/bwrap ]]; then
  sudo -n tee /etc/apparmor.d/bwrap >/dev/null <<'P'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
P
  sudo -n apparmor_parser -r /etc/apparmor.d/bwrap
fi
bwrap --unshare-net --unshare-pid --ro-bind / / true
X
  # Named one by one: no configuration, so no sign-in, goes along.
  on "$from" 'tar cf - bin/deno bin/swamp .swamp .cache/deno .cache/swamp-serve' |
    on "$h" 'tar xf - && bin/deno --version | head -1 && bin/swamp --version'
  echo "$h is ready"
}
if [[ "$cmd" == setup ]]; then
  [[ -n "$from" ]] || usage
  each setup_host || die "a host is not ready"
  exit 0
fi

cd "$(dirname "$0")/.."
config=${SWAMP_CONFIG_DIR:-$HOME/.config/swamp}
[[ -f "$config/auth.json" && -f "$config/auth_verified.json" ]] ||
  die "no cached swamp sign-in in $config: swamp auth login"
# The pulled extension is in this checkout, or the main one of a worktree.
pulled=''
for root in . "$(git rev-parse --path-format=absolute --git-common-dir)/.."; do
  [[ -d "$root/.swamp/pulled-extensions/@swamp/ssh" ]] && { pulled=$root/.swamp/pulled-extensions/@swamp/ssh; break; }
done
[[ -n "$pulled" ]] || die "@swamp/ssh is not pulled in this checkout"
((${#paths[@]})) || paths=(extensions/models/swamp/ extensions/models/aster/environment_acceptance_test.ts)
for p in "${paths[@]}"; do [[ "$p" =~ ^[A-Za-z0-9._/-]+$ && -e "$p" ]] || die "no such test path: $p"; done
[[ -n "$out" ]] || out=$(mktemp -d "${TMPDIR:-/tmp}/swamp-test-hosts.XXXXXX")
mkdir -p "$out"; out=$(cd "$out" && pwd)

# What the caller set goes along; names and values are plain words.
settings=''
for v in SWAMP_TESTS SWAMP_TEST_SHARDS SWAMP_TEST_SANDBOXES SSH_HARNESS_DISK \
  CLUSTER_SCENARIOS ACCEPTANCE_SCENARIOS SERVE_SCENARIOS HUB_SCENARIOS \
  ASTER_SCENARIOS ENVIRONMENT_SCENARIOS \
  SERVE_MEMBER WORKER_SANDBOX ACCEPTANCE_LIVE HUB_SERVE; do
  [[ -n "${!v:-}" ]] && settings+="export $v=$(printf %q "${!v}")"$'\n'
done

lock=.cache/swamp-test-hosts   # the run's directory on a host; one run at a time
started=()
cleanup() {
  local h
  trap '' INT TERM HUP
  for h in "${started[@]}"; do
    on "$h" bash -s <<X || echo "swamp-test-hosts: CHECK $h: ~/$lock (the sign-in) may still be there" >&2 &
[[ -f $lock/pid ]] && kill -TERM -- "-\$(cat $lock/pid)" 2>/dev/null && sleep 2
rm -rf $lock
[[ ! -e $lock ]]
X
  done
  wait
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

for h in "${hosts[@]}"; do
  on "$h" bash -s <<X || die "$h is not free or not set up"
set -eu
busy=\$(pgrep -x 'cloud-hyperviso|qemu-system.*' | wc -l)
[ "\$busy" = 0 ] || { echo "\$busy guests run on this host" >&2; exit 1; }
[ -x bin/deno ] && [ -x bin/swamp ] || { echo "no ~/bin/deno and ~/bin/swamp: run setup" >&2; exit 1; }
mkdir -p .cache
mkdir -m 700 $lock || { echo "another run has this host (~/$lock)" >&2; exit 1; }
X
  started+=("$h")
done

begin=$(date +%s)
run_host() {
  local i=$1 h=$2 e="ssh"
  local name=$((i + 1))-${h#*@} o
  for o in "${ssh_opts[@]}"; do e+=" $o"; done
  rsync -a -e "$e" --exclude .git --exclude .swamp ./ "$h:$lock/tree/"
  on "$h" "mkdir -p $lock/tree/.swamp/pulled-extensions/@swamp $lock/signin"
  rsync -a -e "$e" "$pulled" "$h:$lock/tree/.swamp/pulled-extensions/@swamp/"
  tar cf - -C "$config" auth.json auth_verified.json | on "$h" "tar xf - -C $lock/signin"
  local rc=0
  on "$h" bash -s > "$out/$name.log" 2>&1 <<X || rc=$?
ps -o pgid= \$\$ | tr -d " " > $lock/pid
export PATH=\$HOME/bin:\$PATH NO_COLOR=1 SWAMP_TESTS=full
$settings
export SWAMP_CONFIG_DIR=\$HOME/$lock/signin SWAMP_TEST_PART=$((i + 1))/${#hosts[@]}
export SWAMP_TEST_TIMES=\$HOME/$lock/times.jsonl
cd $lock/tree
deno test --parallel --allow-read --allow-write --allow-env --allow-run \
  --allow-net=127.0.0.1 --junit-path=\$HOME/$lock/junit.xml ${paths[*]} </dev/null
X
  on "$h" "cat $lock/junit.xml" > "$out/$name.junit.xml" || rc=1
  on "$h" "cat $lock/times.jsonl 2>/dev/null || true" > "$out/$name.times.jsonl"
  echo "$h: part $((i + 1))/${#hosts[@]} ended with $rc after $(($(date +%s) - begin)) s"
  return "$rc"
}
rc=0
each run_host || rc=1

python3 -I - "$out" <<'P' || rc=1
import glob, sys, xml.etree.ElementTree as ET
seen = {}
files = sorted(glob.glob(sys.argv[1] + "/*.junit.xml"))
for f in files:
    for case in ET.parse(f).iter("testcase"):
        key = (case.get("classname"), case.get("name"))
        state = ("failed" if case.find("failure") is not None or case.find("error") is not None
                 else "ignored" if case.find("skipped") is not None else "passed")
        seen.setdefault(key, []).append(state)
failed = [k for k, v in seen.items() if "failed" in v]
passed = [k for k, v in seen.items() if "passed" in v and "failed" not in v]
ignored = [k for k, v in seen.items() if set(v) == {"ignored"}]
partial = [k for k, v in seen.items() if len(v) != len(files)]
for k in failed: print("FAILED ", *k)
for k in partial: print("NOT REPORTED BY EVERY HOST ", *k)
print(f"{len(passed)} passed, {len(failed)} failed, {len(ignored)} ignored on every host")
for k in ignored if len(ignored) < 10 else []: print("  ignored:", k[1])
sys.exit(1 if failed or partial or not passed else 0)
P
echo "wall time $(($(date +%s) - begin)) s; logs in $out"
exit "$rc"
