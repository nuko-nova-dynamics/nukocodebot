#!/bin/bash
set -euo pipefail
if [[ ${1:-} == --scheduled ]]; then
  local_time=$(date +%H%M)
  if (( 10#$local_time < 630 )); then exit 0; fi
  shift
fi
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
source "$here/runtime.sh"
nuko_load_service_env
node=$(nuko_maintenance_node "$here")
exec "$node" "$here/catch-up.ts" fallback "$@"
