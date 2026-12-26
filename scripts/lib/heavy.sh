#!/usr/bin/env bash
# What is holding a large share of this machine's memory now, one line each,
# for every user's sessions (memory is the machine's, not a session's):
#
#   android <pid> <avd> rw|ro   an Android emulator; ro when started -read-only
#   iphone <slice>              an iPhone simulator: x86Sim's slice holds processes
#   firebase <pid>              an emulator stack (its Java Firestore emulator)
#   narration <pid>             the help films' narration model or speech check
#   gradle <pid>                a Gradle daemon (it stops after 15 minutes idle)
#   metro <pid>                 whoever holds Metro's port, 8081
#
# Sourced by emulator.sh, iphone-linux.sh and machine.sh; films.mjs runs it
# with --blockers narration. `may_start_beside` is the one rule table every
# refusal reads, and `heavy_lock` keeps two starts from passing it at once.
# Matched on the program run, never on a pattern over whole command lines
# alone: earlyoom's arguments name qemu-system-x86, node and java.
#
# Test hooks: CGROUP_ROOT (default /sys/fs/cgroup), HEAVY_LOCK, HEAVY_SHOW_S.

# shellcheck source-path=SCRIPTDIR source=procs.sh
. "$(dirname "${BASH_SOURCE[0]}")/procs.sh"

heavy() {
  ps -eo pid=,comm=,args= | awk '
    # -avd is what makes it a phone: other work here runs virtual machines too.
    $2 ~ /^qemu-system/ && / -avd / {
      avd = "?"; mode = "rw"
      for (i = 3; i <= NF; i++) { if ($i == "-avd" && i < NF) avd = $(i + 1); if ($i == "-read-only") mode = "ro" }
      print "android", $1, avd, mode; next
    }
    $2 == "java" && /cloud-firestore-emulator/ { print "firebase", $1; next }
    $2 == "java" && /GradleDaemon/ { print "gradle", $1; next }
    $2 ~ /^python/ && /[ \/](tts|asr_check)\.py( |$)/ { print "narration", $1 }'
  # Each phone is a scope in x86Sim's slice from its first process: memory
  # alone would miss a phone still booting, which holds a few MB.
  local slice
  for slice in "${CGROUP_ROOT:-/sys/fs/cgroup}"/user.slice/user-*.slice/user@*.service/x86sim.slice; do
    [ -e "$slice/cgroup.events" ] && grep -qx 'populated 1' "$slice/cgroup.events" && echo "iphone $slice"
  done
  local pid
  for pid in $(port_pids 8081); do echo "metro $pid"; done
  return 0
}

# THE RULE TABLE: whether a job of kind $1 (android, iphone, narration) may
# start beside a running job of kind $2 without --user-override. One phone at
# a time, measured in the stress runs of 2026-12: two Android emulators, an
# iPhone and a build needed about twice this machine. The narration (11 GB)
# and its check (4 GB) run alone. The Firebase emulators, Metro and a Gradle
# daemon are what a phone works with, so they never block one.
may_start_beside() {
  case "$1:$2" in
    android:firebase | iphone:firebase) return 0 ;;
    *:gradle | *:metro) return 0 ;;
    *) return 1 ;;
  esac
}

# The lines of `heavy` that keep a job of kind $1 from starting.
heavy_blockers() {
  local line kind
  heavy | while read -r line; do
    read -r kind _ <<<"$line"
    may_start_beside "$1" "$kind" || echo "$line"
  done
}

# Two starts in the same second would both find the machine free. A start
# takes this lock before it reads `heavy` and drops it once its own job shows
# in `heavy` (heavy_wait_for), so the second start sees the first. One file
# for every user, as memory is the machine's. Without flock (macOS) there is
# no lock: these refusals are for the shared Linux machine.
HEAVY_LOCK=${HEAVY_LOCK:-/tmp/sabeel-ci-start.lock}
heavy_lock() {
  command -v flock >/dev/null 2>&1 || return 0
  exec 9>>"$HEAVY_LOCK"
  chmod 666 "$HEAVY_LOCK" 2>/dev/null || true
  if ! flock -w 60 9; then
    echo "Another start has held $HEAVY_LOCK for a minute; try again once it is up." >&2
    exit 1
  fi
}
# Every process started while the lock is held must not inherit it: run it
# with 9>&-, or the lock lives as long as the phone.
heavy_unlock() { exec 9>&-; }

# Until a line of kind $1 shows in `heavy`, at most $2 seconds (default
# HEAVY_SHOW_S, 15; the tests' fakes never show).
heavy_wait_for() {
  local i
  for ((i = 0; i < ${2:-${HEAVY_SHOW_S:-15}} * 2; i++)); do
    heavy | grep -q "^$1 " && return 0
    sleep 0.5
  done
  return 0
}

# For a start that ends this shell (exec) or another process's start: a
# child keeps the lock until a $1 shows in `heavy`, and this shell lets go of
# it now. The child writes nothing, so it never holds a caller's pipe open.
heavy_handoff() {
  (heavy_wait_for "$1" "${2:-}") </dev/null >/dev/null 2>&1 &
  heavy_unlock
}

# A start of kind $1: take the lock and refuse when something blocks it,
# unless $2 is --user-override. Prints why; the caller starts its job, then
# calls heavy_handoff or heavy_wait_for + heavy_unlock.
heavy_claim() {
  local busy line
  heavy_lock
  busy=$(heavy_blockers "$1")
  [ -z "$busy" ] && return 0
  if [ "${2:-}" != --user-override ]; then
    echo "Running already:" >&2
    while read -r line; do echo "  $(heavy_describe "$line")" >&2; done <<<"$busy"
    echo "One phone at a time on this machine, and the narration alone (ci-tools README, \"This machine\"; \`sabeel-ci machine\` shows what runs)." >&2
    echo "It may be another session's: use it or wait, or ask before stopping it. Only when the user has asked for both at once: --user-override." >&2
    exit 1
  fi
  echo "--user-override: starting beside $(heavy_describe "$(head -1 <<<"$busy")")$([ "$(grep -c . <<<"$busy")" -gt 1 ] && echo ' and more'); this machine swaps, and everything on it slows." >&2
}

# One line a person can act on, for a line of `heavy`.
heavy_describe() {
  local kind pid rest
  read -r kind pid rest <<<"$1"
  case $kind in
    android) echo "an Android emulator ($rest): pid $pid, in $(readlink "/proc/$pid/cwd" 2>/dev/null || echo 'a directory not readable here')" ;;
    iphone)
      local uid=${pid#*/user-} name
      uid=${uid%%.slice*}
      name=$(getent passwd "$uid" | cut -d: -f1)
      echo "an iPhone simulator in ${name:-user $uid}'s session" ;;
    firebase) echo "Firebase emulators: pid $pid, in $(readlink "/proc/$pid/cwd" 2>/dev/null || echo 'a directory not readable here')" ;;
    narration) echo "the films' narration model or speech check: pid $pid" ;;
    gradle) echo "a Gradle daemon: pid $pid, in $(readlink "/proc/$pid/cwd" 2>/dev/null || echo 'a directory not readable here')" ;;
    metro) echo "Metro on 8081: pid $pid, in $(readlink "/proc/$pid/cwd" 2>/dev/null || echo 'a directory not readable here')" ;;
  esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    --describe) heavy | while read -r line; do heavy_describe "$line"; done ;;
    --blockers) heavy_blockers "${2:?--blockers needs a kind}" | while read -r line; do heavy_describe "$line"; done ;;
    # For a start outside bash (films.mjs): claim, then hand the lock to a
    # child that holds it until the job shows. Exit 1 when refused.
    --claim) heavy_claim "${2:?--claim needs a kind}" "${3:-}" && heavy_handoff "$2" ;;
    *) heavy ;;
  esac
fi
