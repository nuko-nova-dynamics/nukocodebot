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
exec "$node" "$here/catch-up.ts" "$action" "$@"
