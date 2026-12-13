#!/usr/bin/env bash
# What listens on the app's ports: the process, its directory and its command.
#
#   sabeel-ci listeners              every port of the app and Metro's, the held ones
#   sabeel-ci listeners web 8081     these only, free ones too: a name from
#                                    `sabeel-ci ports`, or a port number
#
# The directory tells a checkout's own server from a sibling checkout's on a
# shared port (Metro's), and a leftover from a running suite. It looks, and
# stops nothing: free-emulator-ports stops leftovers, Ctrl-C the rest.
set -euo pipefail
: "${CI_TOOLS:?run this as sabeel-ci listeners}"
# shellcheck source-path=SCRIPTDIR source=lib/procs.sh
. "$CI_TOOLS/scripts/lib/procs.sh"
[ -n "$PORT_TOOL" ] || { echo "listeners: neither ss nor lsof found; cannot see who holds a port" >&2; exit 1; }

all=$(node "$CI_TOOLS/scripts/ports.mjs") # "<port> <name>" lines
wanted=()
if [ "$#" -eq 0 ]; then
  show_free=false
  while read -r port name; do wanted+=("$port $name"); done <<<"$all"
else
  show_free=true
  for arg in "$@"; do
    case "$arg" in
      '' | *[!0-9]*)
        port=$(node "$CI_TOOLS/scripts/ports.mjs" "$arg") || exit 2
        wanted+=("$port $arg") ;;
      *)
        name=$(awk -v p="$arg" '$1 == p { print $2 }' <<<"$all")
        wanted+=("$arg ${name:--}") ;;
    esac
  done
fi

held=0
for entry in "${wanted[@]}"; do
  read -r port name <<<"$entry"
  pids=$(port_pids "$port")
  if [ -z "$pids" ]; then
    $show_free && printf '%-6s %-18s free\n' "$port" "$name"
    continue
  fi
  held=$((held + 1))
  for pid in $pids; do
    printf '%-6s %-18s pid %-8s %s  %s\n' "$port" "$name" "$pid" "$(cwd_of "$pid")" \
      "$(ps -o args= -p "$pid" 2>/dev/null | cut -c1-80)"
  done
done
if [ "$#" -eq 0 ] && [ "$held" -eq 0 ]; then echo "nothing listens on this app's ports or Metro's"; fi
exit 0
