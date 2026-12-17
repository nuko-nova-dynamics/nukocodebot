#!/bin/bash
# The checks a branch must pass before its PR, from a fresh clone on Ubuntu: format, knip, lint and
# type check of the packages the branch changes, and the tests beside the changed files. It is
# `vp run check:changed`, the same step as CI's lint job, without the regression and upstream
# guards. The fleet Stop hook runs it when a worker thread stops, so it stays fast: CI runs
# nuko/regression-suite, and the full suite runs only through fleet's scripts/nuko-suite.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

# Vite+ manages Node.js and pnpm. Install the version the workspace pins, where CI keeps it.
if ! command -v vp >/dev/null; then
  export VP_HOME=${VP_HOME:-$HOME/.vite-plus}
  if [ ! -x "$VP_HOME/bin/vp" ]; then
    version=$(sed -nE 's/^  vite-plus: ([0-9][^ ]*)$/\1/p' pnpm-workspace.yaml)
    curl -fsSL https://vite.plus | VP_VERSION="$version" bash
  fi
  export PATH="$VP_HOME/bin:$VP_HOME/fallback-bin:$PATH"
  vp env use "$(sed -nE 's/^    "node": "([^"]+)".*/\1/p' package.json)"
fi
[ -d node_modules ] || vp install --frozen-lockfile

vp run check:changed origin/main --compact
