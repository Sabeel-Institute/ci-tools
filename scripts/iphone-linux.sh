#!/usr/bin/env bash
set -euo pipefail
# The app's iPhone debug build on an iPhone simulator on Linux (agent-sim):
#
#   sabeel-ci iphone-linux doctor [--user-override]
#   sabeel-ci iphone-linux start [--user-override]
#   sabeel-ci iphone-linux app [--sha <commit>] [--dir <dir>]
#   sabeel-ci iphone-linux tap <text> [--then <text>]
#   sabeel-ci iphone-linux dismiss-toasts
#   sabeel-ci iphone-linux open <url> --ready <text>
#
# agent-sim (github.com/Developing-Gamer/agent-sim) is installed by its own
# setup, which needs sudo once; README.md, "An iPhone on Linux", has the
# whole path. These commands are the parts that failed quietly while the
# path was walked, each measured:
#
#   doctor           what must hold before the phone runs: the inotify limit
#                    (at 128 the Firebase emulators, a web server and Metro
#                    die with EMFILE, the phone alone holds about forty), no
#                    Android emulator or films' narration beside it (README,
#                    "This machine"), agent-sim's own checks. Memory is a
#                    warning: the phone peaks near 8 GB.
#   start            boots the phone unless it runs, and refuses to boot it
#                    beside an Android emulator or the films' narration.
#                    `agent-sim up` on a running phone reboots it (45 s) and
#                    drops the app. --user-override, for doctor and start,
#                    boots beside them, only when the user has asked for that
#                    in so many words.
#   app              downloads Native's `native-ios-app-<commit>` artifact and
#                    installs it. The commit is HEAD unless given; an artifact
#                    lives 7 days and exists for a main push or a pull request
#                    whose iOS job ran.
#   tap              taps the first element whose text matches. agent-sim
#                    reports "tapped" for a disabled element and for a tap
#                    that went nowhere, so this refuses a disabled one and,
#                    with --then, waits for what the tap should show and taps
#                    once more if it does not (the first tap after a
#                    transition or a toast is sometimes lost: 1 in 12).
#   dismiss-toasts   closes React Native's LogBox toasts, which cover the tab
#                    bar and the bottom buttons. A debug build on a simulator
#                    shows one for every unsigned-build notification error.
#   open             opens a URL or the app's deep link once --ready is on
#                    screen. A link sent while the JavaScript is still loading
#                    is dropped without a word.
#
# AGENT_SIM_DEVICE names the phone (default p). Test hooks: INOTIFY_FILE,
# MEMINFO, STOP_AT_MEMORY_GB, TOAST_SETTLE_S, CGROUP_ROOT.

export PATH="$HOME/.local/bin:$PATH"
cmd=${1:-}
[ $# -gt 0 ] && shift

usage() {
  sed -n '3,9p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}
die() { echo "iphone-linux: $*" >&2; exit 1; }
need_agent_sim() {
  command -v agent-sim >/dev/null 2>&1 || die "agent-sim is not on PATH (setup: README.md, \"An iPhone on Linux\")"
}
# shellcheck source-path=SCRIPTDIR source=lib/heavy.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/heavy.sh"
phone=${AGENT_SIM_DEVICE:-p}

override=0
options() {
  while [ $# -gt 0 ]; do
    case $1 in
      --user-override) override=1 ;;
      *) die "$cmd: unknown argument $1" ;;
    esac
    shift
  done
}

# What the phone must not run beside: an Android emulator, the films' narration.
beside() { heavy | awk '$1 == "android" || $1 == "narration"'; }
phone_running() {
  agent-sim status 2>/dev/null | awk -F'\t' -v p="$phone" '$1 == p && $2 == "running" { found = 1 } END { exit !found }'
}

doctor() {
  need_agent_sim
  local failed=0 limit want=1024 avail busy line
  limit=$(cat "${INOTIFY_FILE:-/proc/sys/fs/inotify/max_user_instances}")
  if [ "$limit" -lt "$want" ]; then
    echo "fail: fs.inotify.max_user_instances is $limit, the phone needs $want or more; as root:" >&2
    echo "      echo 'fs.inotify.max_user_instances = $want' > /etc/sysctl.d/60-inotify-instances.conf && sysctl --system" >&2
    failed=1
  else
    echo "ok    inotify instances: $limit"
  fi
  busy=$(beside)
  if [ -z "$busy" ]; then
    echo "ok    no Android emulator or narration running"
  else
    while read -r line; do
      if [ "$override" = 1 ]; then
        echo "warn: --user-override: $(heavy_describe "$line") runs beside the phone; this machine will swap" >&2
      else
        echo "fail: $(heavy_describe "$line") is running; the phone never runs beside it unless the user asks (--user-override)" >&2
        failed=1
      fi
    done <<<"$busy"
  fi
  avail=$(awk '/^MemAvailable/ { printf "%.1f", $2 / 1048576 }' "${MEMINFO:-/proc/meminfo}")
  if phone_running; then
    echo "ok    phone $phone is running; ${avail} GB available"
  elif awk -v a="$avail" -v w="${STOP_AT_MEMORY_GB:-8}" 'BEGIN { exit !(a < w) }'; then
    echo "warn: ${avail} GB available and the phone peaks near 8 GB; it will swap" >&2
  else
    echo "ok    ${avail} GB available"
  fi
  agent-sim doctor || failed=1
  return $failed
}

start() {
  need_agent_sim
  if phone_running; then
    echo "phone $phone is already running"
    return
  fi
  local busy line
  busy=$(beside)
  if [ -n "$busy" ]; then
    if [ "$override" = 0 ]; then
      while read -r line; do echo "iphone-linux: $(heavy_describe "$line") is running" >&2; done <<<"$busy"
      die "the phone never boots beside it (ci-tools README, \"This machine\"); it may be another session's: ask before stopping it. Only when the user has asked for both at once: --user-override"
    fi
    echo "--user-override: booting the phone beside what runs; this machine will swap" >&2
  fi
  agent-sim up
}

app() {
  local sha='' dir='' run app_dir
  while [ $# -gt 0 ]; do
    case $1 in
      --sha) [ $# -ge 2 ] || die "--sha needs a commit"; sha=$2; shift 2 ;;
      --dir) [ $# -ge 2 ] || die "--dir needs a directory"; dir=$2; shift 2 ;;
      *) die "app: unknown argument $1" ;;
    esac
  done
  need_agent_sim
  command -v gh >/dev/null 2>&1 || die "gh is not on PATH"
  [ -n "$sha" ] || sha=$(git rev-parse HEAD)
  [[ $sha =~ ^[0-9a-f]{40}$ ]] || die "--sha must be a full 40-character commit, not \"$sha\""
  [ -n "$dir" ] || dir=$(mktemp -d)
  mkdir -p "$dir"
  run=$(gh api "repos/{owner}/{repo}/actions/artifacts?name=native-ios-app-$sha" \
    --jq '[.artifacts[] | select(.expired | not)][0].workflow_run.id // empty') || die "gh could not list artifacts (gh auth status?)"
  [ -n "$run" ] || die "no native-ios-app-$sha artifact: Native builds it for a main push or a pull request whose iOS job ran, and keeps it 7 days"
  gh run download "$run" --name "native-ios-app-$sha" --dir "$dir"
  app_dir=$(find "$dir" -maxdepth 3 -name '*.app' -type d)
  [ "$(printf '%s\n' "$app_dir" | grep -c .)" = 1 ] || die "expected one .app in the artifact, found: ${app_dir:-none}"
  phone_running || die "phone $phone is not running (sabeel-ci iphone-linux start)"
  agent-sim install "$app_dir"
  echo "installed $app_dir"
}

tap() {
  local text='' then='' line
  [ $# -gt 0 ] || die "tap needs the text of an element"
  text=$1; shift
  while [ $# -gt 0 ]; do
    case $1 in
      --then) [ $# -ge 2 ] || die "--then needs text"; then=$2; shift 2 ;;
      *) die "tap: unknown argument $1" ;;
    esac
  done
  need_agent_sim
  line=$(agent-sim snapshot | grep -F -i -m1 -- "$text" || true)
  [ -n "$line" ] || die "nothing on screen matches \"$text\""
  case $line in *" disabled "*) die "\"$text\" is disabled: $line" ;; esac
  agent-sim tap "$text" >/dev/null
  [ -n "$then" ] || return 0
  agent-sim wait "$then" --timeout 8 >/dev/null 2>&1 && return 0
  echo "iphone-linux: \"$then\" not shown after tapping \"$text\"; tapping once more" >&2
  agent-sim tap "$text" >/dev/null
  agent-sim wait "$then" --timeout 15 >/dev/null 2>&1 || die "\"$then\" not shown after tapping \"$text\" twice"
}

dismiss_toasts() {
  local x=369 round y
  need_agent_sim
  for round in 1 2 3 4 5 6; do
    y=$(agent-sim snapshot | awk 'match($0, /^@e[0-9]+ element "!, /) { if (match($0, /\([0-9]+,[0-9]+\)$/)) { split(substr($0, RSTART + 1, RLENGTH - 2), p, ","); print p[2]; exit } }')
    [ -n "$y" ] || return 0
    agent-sim tap "$x" "$y" >/dev/null
    sleep "${TOAST_SETTLE_S:-1}"
  done
  die "a toast is still on screen after $((round)) dismissals"
}

open_url() {
  local url='' ready=''
  [ $# -gt 0 ] || die "open needs a URL"
  url=$1; shift
  while [ $# -gt 0 ]; do
    case $1 in
      --ready) [ $# -ge 2 ] || die "--ready needs text"; ready=$2; shift 2 ;;
      *) die "open: unknown argument $1" ;;
    esac
  done
  [ -n "$ready" ] || die "open needs --ready <text>: a link sent while the app loads is dropped"
  need_agent_sim
  agent-sim wait "$ready" --timeout 60 >/dev/null 2>&1 || die "\"$ready\" not on screen after 60 s"
  agent-sim open "$url"
}

case $cmd in
  doctor) options "$@"; doctor ;;
  start) options "$@"; start ;;
  app) app "$@" ;;
  tap) tap "$@" ;;
  dismiss-toasts) dismiss_toasts ;;
  open) open_url "$@" ;;
  *) usage ;;
esac
