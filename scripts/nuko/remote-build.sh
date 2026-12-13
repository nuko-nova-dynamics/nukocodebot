# Runs on a build host, sent over SSH by a machine that installs Nuko (remoteBuild in
# maintenance.ts sends it after runtime.sh and build-manifest.ts). It builds one commit at most
# once, keeps the result for every machine that asks for it, and prints
#   nuko-build <manifest sha256> <folder>
# The caller copies the folder and checks the hash. Exit 3: this host cannot build for the caller.
# Every other line of output goes to stderr, which the caller keeps in its update log.
set -euo pipefail

# A checkout stopped part way leaves a locked registration that `git worktree prune` keeps. A
# relative gitdir (worktree.useRelativePaths) is relative to its registration folder.
drop_stale_registrations() {
  local dir registered
  for dir in "$1"/worktrees/*/; do
    [[ -f "$dir/gitdir" ]] || continue
    registered=$(cat "$dir/gitdir")
    [[ "$registered" == /* ]] || registered="$dir$registered"
    [[ -e "$registered" ]] || rm -rf -- "$dir"
  done
}

# The script arrives on stdin, so bash reads all of main before it runs anything that could read
# stdin itself.
main() {
  local commit=$1 origin=$2 platform=$3 node_version=$4
  if [[ ! "$commit" =~ ^[a-f0-9]{40}$ || ! "$node_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Invalid build request." >&2
    exit 2
  fi
  local here node vp_bin
  here="$(uname -s) $(uname -m)"
  if [[ "$here" != "$platform" ]]; then
    echo "This build host is $here; the caller needs $platform." >&2
    exit 3
  fi
  nuko_load_service_env || exit 3
  node=$(nuko_resolve_node "$node_version") || exit 3
  vp_bin=${VITE_PLUS_BIN_DIR:-$HOME/.local/share/vite-plus/bin}
  if [[ ! -x "$vp_bin/vp" ]]; then
    echo "This build host has no Vite+ at $vp_bin." >&2
    exit 3
  fi
  export PATH="$(dirname -- "$node"):$vp_bin:$PATH"

  local cache=${NUKO_BUILD_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/nuko-builds}
  # A host whose cache cannot be set up cannot build; the caller asks another.
  mkdir -p -- "$cache" && chmod 700 -- "$cache" || exit 3
  # One build at a time on this host. A second caller for the same commit waits, then reuses it.
  exec 9>"$cache/lock" || exit 3
  flock 9 || exit 3
  local repo="$cache/repo.git" out="$cache/$commit" stage="$cache/stage-$commit" dir hash
  # --git-dir keeps Git from finding another repository above the cache. A clone whose creation
  # stopped part way is made again.
  git() { command git --git-dir="$repo" "$@"; }
  if [[ "$(git rev-parse --is-bare-repository 2>/dev/null)" != true ]]; then
    rm -rf -- "$repo" && command git init --quiet --bare "$repo" || exit 3
  fi
  # Only a fetch this lock excluded can have left its lock file.
  rm -f -- "$repo/shallow.lock"
  # A finished build has its hash; anything else under these names is left from a run that stopped.
  if [[ ! -f "$out/.nuko-build/hash" ]]; then
    for dir in "$out" "$stage"; do
      [[ -e "$dir" ]] || continue
      git worktree remove --force --force "$dir" 2>/dev/null || rm -rf -- "$dir"
    done
    drop_stale_registrations "$repo"
    git worktree prune
    # The build needs no history. A host that cannot fetch or check out the commit cannot build
    # it; the caller asks another.
    if ! git cat-file -e "$commit^{commit}" 2>/dev/null; then
      git fetch --quiet --no-tags --depth=1 "$origin" "$commit" >&2 || exit 3
    fi
    git worktree add --quiet --detach "$stage" "$commit" >&2 || exit 3
    (
      cd "$stage"
      # Agents and other jobs on this host keep priority over a build.
      nice -n 10 vp i --frozen-lockfile
      nice -n 10 vp run --filter t3 build
    ) >&2
    for file in apps/server/dist/bin.mjs apps/server/dist/client/index.html; do
      if [[ ! -f "$stage/$file" ]]; then
        echo "The build did not produce $file." >&2
        exit 1
      fi
    done
    mkdir -p -- "$stage/.nuko-build"
    printf '%s\n' "$manifest_source" > "$cache/build-manifest.ts"
    printf '{"commit":"%s","platform":"%s","node":"%s"}\n' "$commit" "$here" "$node_version" \
      > "$stage/.nuko-build/info.json"
    hash=$("$node" "$cache/build-manifest.ts" "$stage")
    git worktree move "$stage" "$out" >&2
    # Written last: its presence marks a complete build.
    printf '%s\n' "$hash" > "$out/.nuko-build/hash.tmp"
    mv -f -- "$out/.nuko-build/hash.tmp" "$out/.nuko-build/hash"
  fi
  touch -- "$out"
  # Keep the newest three builds and any other used in the last two days.
  { ls -1dt -- "$cache"/[0-9a-f]*/ 2>/dev/null || true; } | tail -n +4 | while IFS= read -r dir; do
    dir=${dir%/}
    [[ -n "$(find "$dir" -maxdepth 0 -mtime +2 2>/dev/null)" ]] || continue
    git worktree remove --force "$dir" 2>/dev/null || rm -rf -- "$dir"
  done
  git worktree prune
  printf 'nuko-build %s %s\n' "$(cat "$out/.nuko-build/hash")" "$out"
}

# NUKO_REMOTE_BUILD_LIBRARY: tests load the functions without building.
[[ -n "${NUKO_REMOTE_BUILD_LIBRARY:-}" ]] || main "$@" </dev/null
