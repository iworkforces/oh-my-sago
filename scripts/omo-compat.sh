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

number='(0|[1-9][0-9]*)'
stable="$number\.$number\.$number"
id='(0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)'
exact="$stable(-$id(\.$id)*)?(\+[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?"
case "$#:${1:-}" in
  1:latest)
    version=$(npm view oh-my-openagent dist-tags.latest)
    [[ "$version" =~ ^$stable$ ]] || { echo 'latest is not an exact stable OmO version' >&2; exit 1; }
    ;;
  2:exact)
    version=$2
    [[ "$version" =~ ^$exact$ ]] || { echo 'Expected an exact OmO version' >&2; exit 1; }
    ;;
  *) echo 'Usage: bash scripts/omo-compat.sh latest | exact VERSION' >&2; exit 1 ;;
esac

npm install --prefix "$scratch/candidate" --ignore-scripts --no-audit --no-fund \
  --no-save --package-lock=false "oh-my-openagent@$version"
candidate="$scratch/candidate/node_modules/oh-my-openagent"
test -f "$candidate/package.json"

cd -- "$scratch/checkout"
cp -R "$repo/src" "$repo/tests" "$repo/package.json" "$repo/bun.lock" .
bun install --frozen-lockfile --ignore-scripts
# Only the OmO module is swapped; in particular, the host and its SDK stay frozen.
mv node_modules/oh-my-openagent "$scratch/frozen-omo"
ln -s "$candidate" node_modules/oh-my-openagent
bun run tests/fixtures/omo-compat.ts "$version" "$candidate"
bun test tests/omo-files.test.ts
ISOLATED
