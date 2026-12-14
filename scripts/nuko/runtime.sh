#!/bin/bash

nuko_load_service_env() {
  local file="$HOME/.nuko/service.env" mode line key
  if [[ -e "$file" ]]; then
    case "$OSTYPE" in
      darwin*) mode=$(stat -f '%Lp' "$file") || return ;;
      *) mode=$(stat -c '%a' "$file") || return ;;
    esac
    if [[ ! -f "$file" || ! -O "$file" || "$mode" != 600 ]]; then
      printf 'Nuko requires an owned, mode-600 file at %s.\n' "$file" >&2
      return 1
    fi
    while IFS= read -r line || [[ -n "$line" ]]; do
      line=${line%$'\r'}
      if [[ "$line" =~ ^[[:space:]]*(#|$) ]]; then continue; fi
      key=${line%%=*}
      if [[ "$line" != *=* || ! "$key" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]]; then
        printf 'Use KEY=value lines in %s.\n' "$file" >&2
        return 1
      fi
      export "$line" || return
    done < "$file"
  fi
  export PATH="$PATH:$HOME/.local/bin"
}

nuko_resolve_node() {
  local version="$1" candidate fnm_dir
  candidate=${NUKO_NODE:-}
  if nuko_matches_node "$candidate" "$version"; then printf '%s\n' "$candidate"; return; fi
  candidate=$(command -v node) || candidate=
  if nuko_matches_node "$candidate" "$version"; then printf '%s\n' "$candidate"; return; fi
  if command -v mise >/dev/null 2>&1; then
    candidate=$(mise which --tool "node@$version" node 2>/dev/null) || candidate=
    if nuko_matches_node "$candidate" "$version"; then printf '%s\n' "$candidate"; return; fi
  fi
  for fnm_dir in "${FNM_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/fnm}" "${FNM_DIR:-$HOME/Library/Application Support/fnm}"; do
    candidate="$fnm_dir/node-versions/v$version/installation/bin/node"
    if nuko_matches_node "$candidate" "$version"; then printf '%s\n' "$candidate"; return; fi
  done
  printf 'Nuko needs Node %s. Set NUKO_NODE in %s/.nuko/service.env.\n' "$version" "$HOME" >&2
  return 1
}

nuko_matches_node() {
  [[ "$1" == /* && -x "$1" && "$("$1" -p 'process.versions.node' 2>/dev/null)" == "$2" ]]
}

nuko_node() {
  local version
  version=$(awk '
    { json = json $0 }
    END {
      if (match(json, /"engines"[[:space:]]*:[[:space:]]*\{[^}]*"node"[[:space:]]*:[[:space:]]*"[0-9]+\.[0-9]+\.[0-9]+"/)) {
        pin = substr(json, RSTART, RLENGTH)
        sub(/^.*:[[:space:]]*"/, "", pin)
        sub(/"$/, "", pin)
        print pin
      }
    }
  ' "$1/package.json") || return
  if [[ -z "$version" ]]; then
    printf 'Nuko needs an exact engines.node version in %s/package.json.\n' "$1" >&2
    return 1
  fi
  nuko_resolve_node "$version"
}

nuko_maintenance_node() {
  if [[ -f "$1/package.json" ]]; then
    nuko_node "$1"
  else
    nuko_node "$1/../.."
  fi
}
