#!/usr/bin/env bash
# What is holding a large share of this machine's memory now, one line each,
# for every user's sessions (memory is the machine's, not a session's):
#
#   android <pid> <avd> rw|ro   an Android emulator; ro when started -read-only
#   iphone <slice>              an iPhone simulator: x86Sim's slice holds processes
#   firebase <pid>              an emulator stack (its Java Firestore emulator)
#   narration <pid>             the help films' narration model or speech check
#
# Sourced by emulator.sh and iphone-linux.sh (`heavy`); films.mjs runs it
# with --describe, for the lines heavy_describe gives.
# Matched on the program run, never on a pattern over whole command lines
# alone: earlyoom's arguments name qemu-system-x86, node and java.
#
# Test hook: CGROUP_ROOT (default /sys/fs/cgroup).

heavy() {
  ps -eo pid=,comm=,args= | awk '
    $2 ~ /^qemu-system/ {
      avd = "?"; mode = "rw"
      for (i = 3; i <= NF; i++) { if ($i == "-avd" && i < NF) avd = $(i + 1); if ($i == "-read-only") mode = "ro" }
      print "android", $1, avd, mode; next
    }
    $2 == "java" && /cloud-firestore-emulator/ { print "firebase", $1; next }
    $2 ~ /^python/ && /[ \/](tts|asr_check)\.py( |$)/ { print "narration", $1 }'
  # Each phone is a scope in x86Sim's slice from its first process: memory
  # alone would miss a phone still booting, which holds a few MB.
  local slice
  for slice in "${CGROUP_ROOT:-/sys/fs/cgroup}"/user.slice/user-*.slice/user@*.service/x86sim.slice; do
    [ -e "$slice/cgroup.events" ] && grep -qx 'populated 1' "$slice/cgroup.events" && echo "iphone $slice"
  done
  return 0
}

# One line a person can act on, for a line of `heavy`.
heavy_describe() {
  local kind pid rest
  read -r kind pid rest <<<"$1"
  case $kind in
    android) echo "an Android emulator ($rest): pid $pid, in $(readlink "/proc/$pid/cwd" 2>/dev/null || echo 'a directory not readable here')" ;;
    iphone) echo "an iPhone simulator, holding $(awk '{ printf "%.1f", $1 / 1073741824 }' "$pid/memory.current" 2>/dev/null || echo '?') GB ($pid)" ;;
    firebase) echo "Firebase emulators: pid $pid, in $(readlink "/proc/$pid/cwd" 2>/dev/null || echo 'a directory not readable here')" ;;
    narration) echo "the films' narration model or speech check: pid $pid" ;;
  esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  if [ "${1:-}" = --describe ]; then
    heavy | while read -r line; do heavy_describe "$line"; done
  else
    heavy
  fi
fi
