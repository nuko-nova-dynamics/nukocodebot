#!/bin/bash
set -euo pipefail
base="$HOME/.nuko"
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
source "$here/runtime.sh"
nuko_load_service_env
build=$(cd -- "$base/current" && pwd -P)
cd "$build"
node=$(nuko_node "$build")
export PATH="$(dirname -- "$node"):$PATH"
exec "$node" apps/server/dist/bin.mjs serve --base-dir "$base" --host 127.0.0.1 --port 4773 --no-browser >/dev/null
