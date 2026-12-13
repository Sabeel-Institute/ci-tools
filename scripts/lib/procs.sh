# shellcheck shell=bash
# Process helpers for shell scripts, ci-tools' and the apps'. Sourced, never
# run, so "who holds this port" and "what did I start" have one answer each,
# on Linux and on macOS alike. An app's script sources it from the installed
# package:
#
#   # shellcheck source=/dev/null
#   . node_modules/@sabeel-institute/ci-tools/scripts/lib/procs.sh
#
# NOTHING HERE MATCHES A PROCESS BY NAME. A pattern matches other checkouts,
# sibling projects and the shell running the pattern. Everything is by pid,
# parent pid or process group.
#
# Bash 3.2 compatible: macOS ships it, and these run there.

# Pick the port tool once. `ss` and `grep -P` are Linux-only, and `lsof` is
# missing from a non-interactive Linux shell without the toolchain env, so an
# empty answer must never mean "I could not look". Checked by the caller at
# source time: `exit` inside a `$(...)` would end only the substitution.
if command -v ss >/dev/null 2>&1; then
  PORT_TOOL=ss
elif command -v lsof >/dev/null 2>&1; then
  PORT_TOOL=lsof
else
  PORT_TOOL=
fi

# Pids listening on TCP port $1, one per line. Succeeds with no output when
# nothing listens: `lsof` exits 1 then, and under `set -e -o pipefail` (e2e.sh)
# that silently ended the caller.
port_pids() {
  if [ "$PORT_TOOL" = ss ]; then
    # sed, not `grep -oP`: BSD grep has no -P and fails closed, silently.
    ss -lptn "sport = :$1" 2>/dev/null | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | sort -u || true
  else
    lsof -ti:"$1" -sTCP:LISTEN 2>/dev/null | sort -u || true
  fi
}

# The working directory of pid $1, physical path, or nothing if it is gone.
cwd_of() {
  readlink "/proc/$1/cwd" 2>/dev/null \
    || lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' || true
}

# Pid $1 and every descendant, children before parents. Walked by PARENT pid,
# and collected before anything is signalled: once a parent dies its children
# are reparented and can no longer be found from it.
pid_tree() {
  local child
  for child in $(pgrep -P "$1" 2>/dev/null); do
    pid_tree "$child"
  done
  echo "$1"
}

# Members of process group $1, one pid per line. Numeric compare on the pgid
# column, not a match on anyone's command line.
group_pids() {
  ps -A -o pid= -o pgid= 2>/dev/null | awk -v g="$1" '$2 == g { print $1 }' || true
}

# Whether pid $1 is still running. A zombie is not: it has exited and only
# waits for its parent to reap it, which for the caller's own children happens
# after the caller's trap returns, so `kill -0` alone reports them alive.
running() {
  kill -0 "$1" 2>/dev/null || return 1
  case "$(ps -o stat= -p "$1" 2>/dev/null)" in Z*) return 1 ;; esac
  return 0
}

# Send TERM to pids "$@", wait up to 10s for them to go, KILL the rest.
# Prints the pids still running after that (none, normally).
terminate() {
  local pid alive
  [ "$#" -gt 0 ] || return 0
  kill "$@" 2>/dev/null || true
  for _ in $(seq 1 20); do
    alive=""
    for pid in "$@"; do running "$pid" && alive="$alive $pid"; done
    [ -z "$alive" ] && return 0
    sleep 0.5
  done
  # shellcheck disable=SC2086 # word-split on purpose: a list of pids
  kill -9 $alive 2>/dev/null || true
  sleep 0.5
  for pid in $alive; do running "$pid" && echo "$pid"; done
  return 0
}

# ------------------------------------------------- a dev script's own jobs
#
# An app's scripts/dev.sh starts each long-lived job (the emulators, a dev
# server, Metro) in a PROCESS GROUP of its own, recorded in a pids file, and
# stops exactly those: each group and every descendant of its members, by
# parent pid, since a child can leave its group (firebase starts the
# Firestore emulator's java detached, in a group of its own). Nothing is
# freed by port number: Metro's port is shared with other checkouts.

# Start "$@" in a group of its own, output to log $2, and record its group in
# pids file $1. The job outlives the script that started it.
dev_launch() {
  local pids=$1 log=$2 pid
  shift 2
  mkdir -p "$(dirname "$log")"
  set -m
  nohup "$@" >"$log" 2>&1 &
  pid=$!
  set +m
  disown "$pid" 2>/dev/null || true
  echo "$pid" >>"$pids"
}

# Stop what pids file $1 records, then check this checkout's ports "${@:3}":
# anything still on one was not started from here (an emulator run by hand, a
# crashed suite), so say who holds it and fail rather than stop it. A
# recorded group none of whose members work under checkout $2 is a reused
# id, after a reboot, and is left alone. Fails when something would not stop
# or a port is held.
dev_stop() {
  local pids_file=$1 root=$2 pgid members m ours pids="" left p holder held=""
  shift 2
  if [ -f "$pids_file" ]; then
    while read -r pgid; do
      [ -n "$pgid" ] || continue
      members=$(group_pids "$pgid")
      [ -n "$members" ] || continue
      ours=""
      for m in $members; do
        case "$(cwd_of "$m")" in "$root" | "$root"/*) ours=1 ;; esac
      done
      if [ -z "$ours" ]; then
        echo "  group $pgid is no longer this checkout's; left alone" >&2
        continue
      fi
      echo "  stopping group $pgid: $(ps -o args= -p "$pgid" 2>/dev/null | cut -c1-60)"
      for m in $members; do
        pids="$pids $(pid_tree "$m" | tr '\n' ' ')"
      done
    done <"$pids_file"
    # shellcheck disable=SC2046,SC2086 # word-split on purpose: a list of pids
    left=$(terminate $(printf '%s\n' $pids | sort -u))
    if [ -n "$left" ]; then
      echo "  would not stop: $(echo "$left" | tr '\n' ' ')" >&2
      return 1
    fi
    rm -f "$pids_file"
  fi
  for p in "$@"; do
    for holder in $(port_pids "$p"); do
      held=1
      echo "  $p held by pid $holder ($(cwd_of "$holder")): $(ps -o args= -p "$holder" 2>/dev/null | cut -c1-60)" >&2
    done
  done
  if [ -n "$held" ]; then
    echo "  not started from here: stop it where it runs before starting anything" >&2
    return 1
  fi
  echo "  this checkout's ports are clear"
}

# Until URL $1 answers, up to $3 seconds (default 180), saying "$2 up".
dev_wait_url() {
  for _ in $(seq 1 $(( ${3:-180} / 3 ))); do
    curl -sf -o /dev/null "$1" && { echo "  $2 up"; return 0; }
    sleep 3
  done
  echo "  $2 never came up" >&2
  return 1
}

# Until log $1 says the Functions emulator has loaded an auth trigger, up to
# 180 seconds. Firestore answers before the functions finish loading; a
# sign-in in that window makes an account onUserCreate never provisions, and
# it never fires twice for one account.
dev_wait_auth_trigger() {
  for _ in $(seq 1 60); do
    grep -q 'auth function initialized' "$1" 2>/dev/null && { echo "  auth trigger registered"; return 0; }
    sleep 3
  done
  echo "  the auth trigger never registered: a seed now would strand its accounts" >&2
  return 1
}
