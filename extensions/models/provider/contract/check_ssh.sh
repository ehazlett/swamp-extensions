#!/bin/sh
# Run the offline SSH check in its bubblewrap sandbox. Needs bwrap, sshd, ssh,
# ssh-agent, deno and swamp, and a pulled @swamp/ssh (see README.md).
set -eu
cd "$(dirname "$0")"
exec deno run --cached-only --allow-read --allow-write --allow-env --allow-run check_ssh.ts
