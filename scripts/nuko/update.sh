#!/bin/bash
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
folder="$here/../update"
request=
if [[ $# == 0 && -f "$folder/request" ]]; then
  { IFS= read -r request; IFS= read -r target; } < "$folder/request"
  rm -f "$folder/request"
  if [[ "$request" =~ ^nuko-[a-f0-9-]{36}$ && "$target" =~ ^[a-f0-9]{40}$ ]]; then
    set -- --request "$request" --target "$target"
    trap 'status=$?; if [[ $status != 0 && ! -f "$folder/$request.json" ]]; then
      (umask 077; printf "%s\n" '"'"'{"status":"failed","commit":null,"step":null,"reason":"The Nuko maintenance job exited before recording a result. Check the service log."}'"'"' > "$folder/$request.tmp")
      mv -f "$folder/$request.tmp" "$folder/$request.json"
    fi' EXIT
  fi
fi
source "$here/runtime.sh"
nuko_load_service_env
node=$(nuko_maintenance_node "$here")
"$node" "$here/service.ts" update "$@"
