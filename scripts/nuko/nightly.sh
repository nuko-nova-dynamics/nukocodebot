#!/bin/bash
set -euo pipefail
# Older installed timers pass --scheduled; catch-up.ts decides whether this cycle still needs a run.
if [[ ${1:-} == --scheduled ]]; then shift; fi
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
source "$here/runtime.sh"
nuko_load_service_env
node=$(nuko_maintenance_node "$here")
exec "$node" "$here/catch-up.ts" fallback "$@"
