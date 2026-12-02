#!/bin/bash
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
folder="$here/../update"
# A button request is claimed by renaming its mailbox, so exactly one process owns it. The job
# claims one it takes over under the same name.
claim="$folder/claim-$$"
record_failure() {
  local id=$1
  [[ "$id" =~ ^nuko-[a-f0-9-]{36}$ && ! -f "$folder/$id.json" ]] || return 0
  (umask 077; printf '%s\n' '{"status":"failed","commit":null,"step":null,"reason":"The Nuko maintenance job exited before recording a result. Check the service log."}' > "$folder/$id.tmp")
  mv -f "$folder/$id.tmp" "$folder/$id.json"
}
on_exit() {
  local status=$? id=
  if [[ -f "$claim" ]]; then
    if [[ $status != 0 ]]; then
      IFS= read -r id < "$claim" || true
      record_failure "$id"
    fi
    rm -f "$claim"
  fi
}
trap on_exit EXIT
if [[ $# == 0 ]] && mv "$folder/request" "$claim" 2>/dev/null; then
  { IFS= read -r request; IFS= read -r target; } < "$claim"
  if [[ "$request" =~ ^nuko-[a-f0-9-]{36}$ && "$target" =~ ^[a-f0-9]{40}$ ]]; then
    set -- --request "$request" --target "$target"
  fi
fi
source "$here/runtime.sh"
nuko_load_service_env
node=$(nuko_maintenance_node "$here")
"$node" "$here/service.ts" update "$@"
