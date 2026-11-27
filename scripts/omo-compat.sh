#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
scratch=$(mktemp -d "${TMPDIR:-${RUNNER_TEMP:-/tmp}}/omo-compat.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT

# Neither the package managers nor the test provider inherit credentials or user configuration.
env -i PATH="$PATH" HOME="$scratch/home" TMPDIR="$scratch/tmp" \
  XDG_CONFIG_HOME="$scratch/config" XDG_CACHE_HOME="$scratch/cache" \
  XDG_DATA_HOME="$scratch/data" XDG_STATE_HOME="$scratch/state" \
  npm_config_cache="$scratch/npm-cache" npm_config_registry=https://registry.npmjs.org \
  npm_config_userconfig="$scratch/home/.npmrc" npm_config_globalconfig="$scratch/npmrc" \
  BUN_INSTALL_CACHE_DIR="$scratch/bun-install" NODE_COMPILE_CACHE="$scratch/node-cache" \
  BUN_RUNTIME_TRANSPILER_CACHE_PATH="$scratch/bun-transpiler" \
  bash -s -- "$repo" "$scratch" "$@" <<'ISOLATED'
set -euo pipefail
repo=$1
scratch=$2
shift 2
mkdir -p "$HOME" "$TMPDIR" "$scratch/candidate" "$scratch/checkout"
cd -- "$scratch"

source "$repo/scripts/compat-versions.sh"
mode=${1:-}
case "$#:$mode" in
  1:latest)
    versions=$(npm view oh-my-openagent dist-tags.latest)
    [[ "$versions" =~ ^$stable$ ]] || { echo 'latest is not an exact stable OmO version' >&2; exit 1; }
    ;;
  1:listed) versions= ;;
  2:exact)
    versions=$2
    [[ "$versions" =~ ^$exact$ ]] || { echo 'Expected an exact OmO version' >&2; exit 1; }
    ;;
  *) echo 'Usage: bash scripts/omo-compat.sh latest | exact VERSION | listed' >&2; exit 1 ;;
esac

cd -- "$scratch/checkout"
cp -R "$repo/src" "$repo/tests" "$repo/package.json" "$repo/bun.lock" .
# The copied manifest is the list of record, the same one the copied source reads.
if [[ "$mode" == listed ]]; then
  versions=$(qualified_versions package.json oh-my-openagent)
fi
bun install --frozen-lockfile --ignore-scripts
# Only the OmO module is swapped; in particular, the host and its SDK stay frozen.
mv node_modules/oh-my-openagent "$scratch/frozen-omo"

# Every command is checked: a failing command inside a function called from `||` does not stop it.
check() {
  local version=$1
  local prefix="$scratch/candidate/$1"
  local candidate="$prefix/node_modules/oh-my-openagent"
  printf 'Checking oh-my-openagent@%s\n' "$version"
  mkdir -p "$prefix" || return 1
  npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund \
    --no-save --package-lock=false "oh-my-openagent@$version" || return 1
  test -f "$candidate/package.json" || return 1
  ln -sfn "$candidate" node_modules/oh-my-openagent || return 1
  bun run tests/fixtures/omo-compat.ts "$version" "$candidate" || return 1
  bun test tests/omo-files.test.ts
}

failed=
for version in $versions; do
  check "$version" || failed="$failed $version"
done
if [[ -n "$failed" ]]; then
  printf 'OmO compatibility failed for:%s\n' "$failed" >&2
  exit 1
fi
ISOLATED
