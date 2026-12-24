#!/usr/bin/env bash
set -euo pipefail
# The app's iPhone debug build on an iPhone simulator on Linux (x86Sim):
#
#   sabeel-ci iphone-linux doctor [--user-override]
#   sabeel-ci iphone-linux start [--user-override]
#   sabeel-ci iphone-linux stop
#   sabeel-ci iphone-linux app [--sha <commit>] [--dir <dir>]
#   sabeel-ci iphone-linux build [--fresh]
#   sabeel-ci iphone-linux flows [native-e2e's options] [flow]
#   sabeel-ci iphone-linux as-new
#   sabeel-ci iphone-linux sound [<seconds>]
#   sabeel-ci iphone-linux tap <text> [--then <text>]
#   sabeel-ci iphone-linux dismiss-toasts
#   sabeel-ci iphone-linux open <url> --ready <text>
#
# x86Sim (its AppImage, as `x86sim` on PATH) runs Apple's iOS runtime on
# x86-64; README.md, "An iPhone on Linux", has the setup. Everything else is
# x86sim's own commands (`x86sim --phone <name> snapshot`, `screenshot`,
# `launch`, ...). These are the parts that failed quietly, or that this
# machine's rules need, each measured:
#
#   doctor           what must hold before the phone runs: x86sim, the phone,
#                    the inotify limit (at 128 the Firebase emulators, a web
#                    server and Metro die with EMFILE, the phone alone holds
#                    about forty), nothing beside it (README, "This
#                    machine"), x86sim's host limits and its own checks.
#                    Memory is a warning: the phone peaks near 8 GB, and
#                    x86Sim lets it no swap while disk swap is on.
#   start            boots the phone unless it runs, and waits for its home
#                    screen. Refuses beside an Android emulator, another
#                    iPhone or the films' narration. --user-override, for
#                    doctor and start, boots beside them, only when the user
#                    has asked for that in so many words.
#   stop             stops the phone.
#   app              downloads Native's `native-ios-app-<commit>` artifact and
#                    installs it. The commit is HEAD unless given; an artifact
#                    lives 7 days and exists for a main push or a pull request
#                    whose iOS job ran.
#   build            builds the debug app here (native-build ios: x86Sim's
#                    CocoaPods and build, about six minutes from nothing)
#                    and installs it when the phone runs. A build of the
#                    same native inputs is kept and reused, so only a native
#                    change builds again; a JavaScript change needs none.
#   flows            the app's Maestro flows on the phone, booted if it is not:
#                    `native-e2e --ios`, the same flows as on GitHub's Mac.
#   as-new           the installed app put back as first installed, signed out
#                    and with nothing kept. A re-seed empties the Auth
#                    emulator, and an app still signed in as an account that
#                    is gone waits on a spinner for good.
#   sound            whether the phone is playing anything a person would hear,
#                    and how loud, over 3 seconds unless given; exits 1 on
#                    silence. Nothing comes out of this machine's speakers.
#   tap              taps the first element whose text matches, and refuses a
#                    disabled one; with --then, waits for what the tap should
#                    show and taps once more if it does not (the first tap
#                    after a transition or a toast is sometimes lost: 1 in 12).
#   dismiss-toasts   closes React Native's LogBox toasts, which cover the tab
#                    bar and the bottom buttons. A debug build on a simulator
#                    shows one for every unsigned-build notification error.
#   open             opens a URL or the app's deep link once --ready is on
#                    screen. A link sent while the JavaScript is still loading
#                    is dropped without a word.
#
# SABEEL_IPHONE names the phone (default sabeel), shared by every app as
# tb_emu is. SABEEL_IPHONE_FIDELITY=high boots it at an iPhone's full 3x with
# every animation, for a screenshot to show or an animation to judge. Test hooks: INOTIFY_FILE, MEMINFO, STOP_AT_MEMORY_GB,
# TOAST_SETTLE_S, CGROUP_ROOT, BOOT_WAIT_S, TMP_DIR, MOUNTS.

export PATH="$HOME/.local/bin:$PATH"
cmd=${1:-}
[ $# -gt 0 ] && shift

usage() {
  sed -n '5,15p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}
die() { echo "iphone-linux: $*" >&2; exit 1; }
# x86Sim is an AppImage, which mounts itself under TMPDIR, and Ubuntu's
# AppArmor lets it mount under /tmp alone: any other TMPDIR ends every x86sim
# command with "fusermount: mount failed: Permission denied".
export TMPDIR=/tmp

need_x86sim() {
  command -v x86sim >/dev/null 2>&1 || die "x86sim is not on PATH (setup: ci-tools README, \"An iPhone on Linux\")"
}
# shellcheck source-path=SCRIPTDIR source=lib/heavy.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/heavy.sh"
phone=${SABEEL_IPHONE:-sabeel}
sim() { x86sim --phone "$phone" "$@"; }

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

# This user's phones booted or booting, one name a line.
running_phones() {
  x86sim limits --json | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const u = JSON.parse(s).usage;
      for (const p of [...u.running, ...u.starting]) console.log(p);
    });'
}
phone_running() { running_phones | grep -qxF -- "$phone"; }

# What the phone must not run beside, described: an Android emulator, the
# films' narration, another iPhone (this user's under another name, or in
# another user's session).
beside() {
  local line kind rest name mine
  mine="user@$(id -u).service"
  while read -r line; do
    [ -n "$line" ] || continue
    read -r kind rest <<<"$line"
    case $kind in
      # This user's phones are named below, by x86sim.
      iphone) case $rest in */"$mine"/*) ;; *) echo "$(heavy_describe "$line") in another user's session" ;; esac ;;
      *) heavy_describe "$line" ;;
    esac
  done < <(heavy_blockers iphone)
  while read -r name; do
    [ -n "$name" ] && [ "$name" != "$phone" ] && echo "another iPhone simulator, $name"
  done < <(running_phones)
  return 0
}

# What this user may still write to /tmp, in MB. A tmpfs mounted with usrquota
# (systemd's own /tmp) stops one user at 80% of it, which df does not show.
tmp_room_mb() {
  local size used
  read -r size used < <(df -Pm "${TMP_DIR:-/tmp}" | awk 'NR == 2 { print $2, $3 }')
  if grep -qE ' /tmp tmpfs [^ ]*usrquota' "${MOUNTS:-/proc/mounts}"; then size=$((size * 80 / 100)); fi
  echo $((size > used ? size - used : 0))
}

doctor() {
  need_x86sim
  local failed=0 limit want=1024 avail busy line room
  if x86sim device path "$phone" >/dev/null 2>&1; then
    echo "ok    phone $phone exists"
  else
    echo "fail: no phone named $phone; make it: x86sim device create --model \"iPhone 17 Pro\" $phone" >&2
    failed=1
  fi
  limit=$(cat "${INOTIFY_FILE:-/proc/sys/fs/inotify/max_user_instances}")
  if [ "$limit" -lt "$want" ]; then
    echo "fail: fs.inotify.max_user_instances is $limit, the phone needs $want or more; as root:" >&2
    echo "      echo 'fs.inotify.max_user_instances = $want' > /etc/sysctl.d/60-inotify-instances.conf && sysctl --system" >&2
    failed=1
  else
    echo "ok    inotify instances: $limit"
  fi
  room=$(tmp_room_mb)
  if [ "$room" -lt 1024 ]; then
    echo "warn: /tmp has $room MB left for this user; a suite that fills it fails with \"UNKNOWN: unknown error, write\" (du -sh /tmp/* | sort -h)" >&2
  else
    echo "ok    /tmp has $room MB left"
  fi
  busy=$(beside)
  if [ -z "$busy" ]; then
    echo "ok    no Android emulator, other iPhone or narration running"
  else
    while read -r line; do
      if [ "$override" = 1 ]; then
        echo "warn: --user-override: $line runs beside the phone; this machine will swap" >&2
      else
        echo "fail: $line is running; the phone never runs beside it unless the user asks (--user-override)" >&2
        failed=1
      fi
    done <<<"$busy"
  fi
  avail=$(awk '/^MemAvailable/ { printf "%.1f", $2 / 1048576 }' "${MEMINFO:-/proc/meminfo}")
  if phone_running; then
    echo "ok    phone $phone is running; ${avail} GB available"
  else
    if awk -v a="$avail" -v w="${STOP_AT_MEMORY_GB:-8}" 'BEGIN { exit !(a < w) }'; then
      echo "warn: ${avail} GB available and the phone peaks near 8 GB, none of it swapped; the rest of the machine will swap" >&2
    else
      echo "ok    ${avail} GB available"
    fi
    if ! line=$(x86sim limits check "$phone" 2>&1); then
      echo "fail: x86sim would not boot it now: $line" >&2
      failed=1
    fi
  fi
  x86sim check >/dev/null 2>&1 || { echo "fail: x86sim check fails; run it for the reason" >&2; failed=1; }
  return $failed
}

start() {
  need_x86sim
  if phone_running; then
    echo "phone $phone is already running"
    return
  fi
  local busy
  heavy_lock
  busy=$(beside)
  if [ -n "$busy" ]; then
    if [ "$override" = 0 ]; then
      while read -r line; do echo "iphone-linux: $line is running" >&2; done <<<"$busy"
      die "the phone never boots beside it (ci-tools README, \"This machine\"); it may be another session's: ask before stopping it. Only when the user has asked for both at once: --user-override"
    fi
    echo "--user-override: booting the phone beside what runs; this machine will swap" >&2
  fi
  # Applies at a boot. "fast" draws at 2x rather than 3x, the same layout, with
  # Reduce Motion on: Maestro waits for a still screen by comparing two
  # screenshots, 1.7 s a time at 3x and 0.8 s at 2x.
  sim fidelity "${SABEEL_IPHONE_FIDELITY:-fast}" >/dev/null || die "x86sim could not set $phone's drawing"
  x86sim start "$phone" 9>&- || die "x86sim refused to boot $phone (above)"
  heavy_wait_for iphone
  heavy_unlock
  sim wait home "${BOOT_WAIT_S:-300}" >/dev/null || die "$phone showed no home screen after ${BOOT_WAIT_S:-300} s"
  echo "phone $phone is up"
}

# For native-e2e, which drives a running phone and boots none.
running() {
  need_x86sim
  phone_running || die "phone $phone is not running (sabeel-ci iphone-linux start)"
}

stop() {
  need_x86sim
  if phone_running; then x86sim stop "$phone"; else echo "phone $phone is not running"; fi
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
  need_x86sim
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
  sim install "$app_dir"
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
  need_x86sim
  # expect fails, saying what is there instead, when nothing matches or it is disabled
  line=$(sim expect "$text" --enabled --timeout 5 2>&1 | head -1) || die "cannot tap \"$text\": $line"
  sim tap "$text" >/dev/null
  [ -n "$then" ] || return 0
  sim wait-for "$then" --timeout 8 >/dev/null 2>&1 && return 0
  echo "iphone-linux: \"$then\" not shown after tapping \"$text\"; tapping once more" >&2
  sim tap "$text" >/dev/null
  sim wait-for "$then" --timeout 15 >/dev/null 2>&1 || die "\"$then\" not shown after tapping \"$text\" twice"
}

# Device pixels per point: x86sim's `tap X Y` takes pixels, a snapshot gives points.
scale() {
  local points pixels
  points=$(sim snapshot 2>/dev/null | awk 'NR == 1 && match($0, / [0-9]+x[0-9]+ pt /) { split(substr($0, RSTART + 1), a, "x"); print a[1] }')
  pixels=$(x86sim device list | awk -v p="$phone" '$NF == p { for (i = 1; i <= NF; i++) if ($i ~ /^[0-9]+x[0-9]+$/) { split($i, a, "x"); print a[1]; exit } }')
  [ -n "$points" ] && [ -n "$pixels" ] || die "cannot tell the screen's scale of $phone"
  echo $((pixels / points))
}

dismiss_toasts() {
  local x=369 round y k
  need_x86sim
  k=$(scale)
  for round in 1 2 3 4 5 6; do
    y=$(sim snapshot 2>/dev/null | awk 'match($0, /^@e[0-9]+ [a-z]+ "!, /) { if (match($0, /\([0-9]+,[0-9]+\)$/)) { split(substr($0, RSTART + 1, RLENGTH - 2), p, ","); print p[2]; exit } }')
    [ -n "$y" ] || return 0
    sim tap $((x * k)) $((y * k)) >/dev/null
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
  need_x86sim
  sim wait-for "$ready" --timeout 60 >/dev/null 2>&1 || die "\"$ready\" not on screen after 60 s"
  sim open "$url" >/dev/null
}

build() {
  need_x86sim
  local fresh=() made name
  case "${1:-}" in
    '') ;;
    --fresh) fresh=(--fresh) ;;
    *) die "build: unknown argument $1 (build [--fresh])" ;;
  esac
  name=$(node -p "require('./ci-tools.json').name")
  made=$(bash "$CI_TOOLS/scripts/native-build.sh" ios "${XDG_CACHE_HOME:-$HOME/.cache}/sabeel-ci/iphone-linux/$name" ${fresh[@]+"${fresh[@]}"}) ||
    die "the build failed (above)"
  if phone_running; then
    sim install "$made" >/dev/null || die "x86sim could not install $made (above)"
    echo "installed $made on $phone"
  else
    echo "built $made; the phone is off: npx sabeel-ci iphone-linux start, then build again to install it (the build is kept)"
  fi
}

flows() {
  phone_running || start
  exec bash "$CI_TOOLS/scripts/native-e2e.sh" --ios "$@"
}

as_new() {
  need_x86sim
  phone_running || die "phone $phone is not running (sabeel-ci iphone-linux start)"
  local id installed copy
  id=$(node -p "require('./app/app.json').expo.ios.bundleIdentifier")
  installed=$(sim get_app_container "$id" 2>/dev/null) || die "$id is not on $phone (sabeel-ci iphone-linux build)"
  copy=$(mktemp -d)
  cp -a "$installed" "$copy/"
  sim uninstall "$id" >/dev/null
  sim install "$copy/$(basename "$installed")" >/dev/null || die "could not put $id back; the app is in $copy"
  rm -rf "$copy"
  echo "$id is as first installed on $phone"
}

sound() {
  need_x86sim
  phone_running || die "phone $phone is not running (sabeel-ci iphone-linux start)"
  [[ $1 =~ ^[1-9][0-9]?$ ]] || die "sound: seconds must be 1 to 99, not \"$1\""
  local device
  device=$(x86sim device path "$phone")
  node "$(dirname "${BASH_SOURCE[0]}")/lib/x86sim/sound.mjs" "$(dirname "$device")/run-a64-$phone/simaudio-tap.sock" "$1"
}

case $cmd in
  doctor) options "$@"; doctor ;;
  start) options "$@"; start ;;
  running) running ;;
  stop) [ $# = 0 ] || die "stop: unknown argument $1"; stop ;;
  app) app "$@" ;;
  build) build "$@" ;;
  flows) flows "$@" ;;
  sound) [ $# -le 1 ] || die "sound: unknown argument $2"; sound "${1:-3}" ;;
  as-new) [ $# = 0 ] || die "as-new: unknown argument $1"; as_new ;;
  tap) tap "$@" ;;
  dismiss-toasts) dismiss_toasts ;;
  open) open_url "$@" ;;
  *) usage ;;
esac
