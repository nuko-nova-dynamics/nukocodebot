#!/bin/bash
set -euo pipefail
# Timers pass --scheduled; catch-up.ts decides whether tonight still needs a run. A timer can fire
# late after the machine wakes, so a scheduled start outside the night does nothing.
if [[ ${1:-} == --scheduled ]]; then
  shift
  hour=$((10#$(date +%H)))
  if ((hour < 1 || hour > 7)); then exit 0; fi
fi
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
source "$here/runtime.sh"
nuko_load_service_env
node=$(nuko_maintenance_node "$here")
exec "$node" "$here/catch-up.ts" fallback "$@"
