#!/bin/bash
set -euo pipefail
# Timers pass --scheduled; catch-up.ts decides whether tonight still needs a run. A timer can fire
# late after the machine wakes, so a scheduled start outside the night does nothing.
action=fallback
if [[ ${1:-} == accept ]]; then
  action=accept
  shift
elif [[ ${1:-} == --scheduled ]]; then
  shift
  # Minutes since midnight: 1:00 through the 7:00 start, with 10 minutes of timer delay.
  read -r hour minute < <(date '+%H %M')
  now=$((10#$hour * 60 + 10#$minute))
  if ((now < 60 || now > 430)); then exit 0; fi
fi
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
source "$here/runtime.sh"
nuko_load_service_env
node=$(nuko_maintenance_node "$here")
exec "$node" "$here/catch-up.ts" "$action" "$@"
