#!/usr/bin/env bash
# This machine's Android emulator: the AVD tb_emu (or SABEEL_AVD), a Pixel 6
# at 1080x2400 on API 35 with a Google APIs image, so Play services and Google
# Sign-In work. A GitHub runner boots its own with ci-avd.
#
#   sabeel-ci emulator headless [--user-override] [--read-only]   no window (automation; software GPU)
#   sabeel-ci emulator window [--user-override] [--read-only]     a window, to use it at the computer
#   sabeel-ci emulator list            # what runs (AVDs, an iPhone, emulators, narration), where started; adb's devices
#   sabeel-ci emulator shot <name> [serial]   # a screenshot to shots/<name>.png
#   sabeel-ci emulator kill [serial]          # the one running unless named
#
# With more than one emulator running, `shot` and `kill` need the serial
# (`list` names them): the other may be another session's.
#
# One phone at a time on this machine (README, "This machine"): `headless`
# and `window` refuse while any Android emulator, an iPhone simulator or the
# films' narration runs, and name what runs and where it was started: it may
# be another session's. Use it, or ask before stopping it. --user-override
# boots beside them, only when the user has asked for that in so many words.
#
# A second copy of the same AVD boots only when every copy is --read-only
# (the emulator refuses otherwise): a read-only copy forgets what was
# installed or signed in on it when it stops.
set -euo pipefail

export ANDROID_HOME="${ANDROID_HOME:-$HOME/opt/Android/Sdk}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
AVD="${SABEEL_AVD:-tb_emu}"

usage() {
  echo "usage: sabeel-ci emulator headless|window [--user-override] [--read-only] | list | shot <name> [serial] | kill [serial]" >&2
  exit 2
}

# shellcheck source-path=SCRIPTDIR source=lib/heavy.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/heavy.sh"

OVERRIDE=0
READ_ONLY=()
options() {
  while [ $# -gt 0 ]; do
    case $1 in
      --user-override) OVERRIDE=1 ;;
      --read-only) READ_ONLY=(-read-only) ;;
      *) usage ;;
    esac
    shift
  done
}

# What else runs that a phone must not boot beside, unless overridden.
refuse_if_busy() {
  local busy line kind avd mode same=0 writable=0
  busy=$(heavy | awk '$1 != "firebase"')
  [ -z "$busy" ] && return 0
  while read -r line; do
    read -r kind _ avd mode <<<"$line"
    if [ "$kind" = android ] && [ "$avd" = "$AVD" ]; then
      same=1
      [ "$mode" = rw ] && writable=1
    fi
  done <<<"$busy"
  if [ "$OVERRIDE" = 0 ]; then
    echo "Running already:" >&2
    while read -r line; do echo "  $(heavy_describe "$line")" >&2; done <<<"$busy"
    echo "One phone at a time on this machine (ci-tools README, \"This machine\"). It may be another session's: use it, or ask before stopping it." >&2
    echo "Only when the user has asked for more than one at once: --user-override." >&2
    exit 1
  fi
  if [ "$same" = 1 ] && { [ "$writable" = 1 ] || [ ${#READ_ONLY[@]} = 0 ]; }; then
    echo "$AVD is running already, and a second copy of it boots only when every copy is --read-only." >&2
    echo "Stop it and boot both with --read-only (what is installed or signed in on a read-only copy is gone when it stops)," >&2
    echo "or set SABEEL_AVD to another AVD." >&2
    exit 1
  fi
  echo "--user-override: booting beside what runs; this machine swaps, and every phone on it slows." >&2
}

# The serial given, or the one emulator adb has; refuses to guess between two.
one_serial() {
  local serials
  if [ -n "$1" ]; then echo "$1"; return; fi
  serials=$(adb devices | awk '$1 ~ /^emulator-/ && $2 == "device" { print $1 }')
  case $(printf '%s' "$serials" | grep -c .) in
    0) echo "No emulator is attached (sabeel-ci emulator list)." >&2; exit 1 ;;
    1) echo "$serials" ;;
    *) echo "More than one emulator runs; name its serial, as \`list\` shows them: $(echo "$serials" | tr '\n' ' ')" >&2; exit 1 ;;
  esac
}

# The CPU acceleration flags for this host, decided per boot.
#
# `-accel auto`, the default, does not fall back to software for an x86_64
# image: it exits at once with "x86_64 emulation currently requires hardware
# acceleration!", which reads as a broken emulator. Only `-accel off` selects
# QEMU's software CPU; `-gpu swiftshader_indirect` covers the GPU alone. A host
# with KVM, the usual case, gets no flag and runs at full speed. Both spellings
# of a usable result are matched: `-accel-check` says "accel: 0" on some builds
# and "KVM (version N) is installed and usable" on others, and matching one
# alone sends an accelerated host down the slow path.
ACCEL=()
accel_flags() {
  local out
  out=$(emulator -accel-check 2>&1 | tr '\n' ' ' || true)
  case "$out" in
    *"is installed and usable"* | *"accel:0"* | *"accel: 0"*) return 0 ;;
  esac
  ACCEL=(-accel off)
  echo "No CPU acceleration on this host ($out)." >&2
  echo "Falling back to software CPU (-accel off): expect several minutes to boot" >&2
  echo "and ~14 s per screencap. Input stays usable." >&2
}

boot() {
  [ -x "$ANDROID_HOME/emulator/emulator" ] || {
    echo "No Android emulator at $ANDROID_HOME/emulator: set ANDROID_HOME to the Android SDK" >&2
    exit 1
  }
  refuse_if_busy
  [ ${#READ_ONLY[@]} = 0 ] || echo "Read-only: what is installed or signed in on this copy is gone when it stops." >&2
  accel_flags
}

case "${1:-}" in
  headless)
    shift
    options "$@"
    boot
    exec emulator -avd "$AVD" -no-window -no-boot-anim -gpu swiftshader_indirect -no-snapshot ${READ_ONLY[@]+"${READ_ONLY[@]}"} ${ACCEL[@]+"${ACCEL[@]}"}
    ;;
  window)
    shift
    options "$@"
    boot
    exec emulator -avd "$AVD" -gpu host -no-snapshot ${READ_ONLY[@]+"${READ_ONLY[@]}"} ${ACCEL[@]+"${ACCEL[@]}"}
    ;;
  list)
    heavy | while read -r line; do heavy_describe "$line"; done
    # `adb devices` starts adb's server when none runs: a live server is not a
    # running emulator, which is why the AVDs above come from ps.
    adb devices | grep -E 'emulator-|device$' || echo "no devices"
    ;;
  shot)
    name="${2:-shot}"
    case "$name" in */* | .*) usage ;; esac
    serial=$(one_serial "${3:-}")
    mkdir -p shots
    adb -s "$serial" exec-out screencap -p >"shots/$name.png.part"
    mv "shots/$name.png.part" "shots/$name.png"
    echo "wrote shots/$name.png"
    ;;
  kill)
    serial=$(one_serial "${2:-}")
    adb -s "$serial" emu kill
    ;;
  *) usage ;;
esac
