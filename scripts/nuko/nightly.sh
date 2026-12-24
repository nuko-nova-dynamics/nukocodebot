#!/bin/bash
set -euo pipefail
# Timers pass --scheduled; catch-up.ts decides whether tonight still needs a run and logs why not.
action=fallback
if [[ ${1:-} == accept ]]; then
  action=accept
  shift
fi
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
source "$here/runtime.sh"
nuko_load_service_env
node=$(nuko_maintenance_node "$here")
# The installed copy changes only with an update, so a catch-up fix on main can miss the night.
if [[ $action == fallback && -f "$here/config.json" ]]; then
  if latest=$("$node" "$here/latest-scripts.ts" "$@") && latest_node=$(nuko_maintenance_node "$latest"); then
    here=$latest
    node=$latest_node
  else
    echo "Could not use main's catch-up scripts; running the installed ones." >&2
  fi
fi
exec "$node" "$here/catch-up.ts" "$action" "$@"
