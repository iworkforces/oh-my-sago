#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
scratch=$(mktemp -d "${TMPDIR:-${RUNNER_TEMP:-/tmp}}/joint-compat.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
scratch=$(cd -- "$scratch" && pwd -P)

# Do not inherit provider credentials, user config or shared package caches.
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
mkdir -p "$HOME" "$TMPDIR" "$scratch/checkout" "$scratch/candidate"
cd -- "$scratch"

number='(0|[1-9][0-9]*)'
stable="$number\.$number\.$number"
id='(0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)'
exact="$stable(-$id(\.$id)*)?(\+[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?"
case "$#:${1:-}" in
  1:latest)
    host=$(npm view @opencode/cli dist-tags.latest)
    omo=$(npm view oh-my-openagent dist-tags.latest)
    [[ "$host" =~ ^$stable$ && "$omo" =~ ^$stable$ ]] || {
      echo 'Expected both npm latest tags to be exact stable versions' >&2; exit 1
    }
    ;;
  3:exact)
    host=$2
    omo=$3
    [[ "$host" =~ ^$exact$ && "$omo" =~ ^$exact$ ]] || {
      echo 'Expected exact CLI and OmO versions' >&2; exit 1
    }
    ;;
  *) echo 'Usage: bash scripts/joint-compat.sh latest | exact CLI_VERSION OMO_VERSION' >&2; exit 1 ;;
esac

cd -- "$scratch/checkout"
cp "$repo/package.json" "$repo/bun.lock" .
if [[ "$1" == latest ]]; then
  pinned_host=$(bun -p 'require("./package.json").devDependencies["@opencode/cli"]')
  pinned_omo=$(bun -p 'require("./package.json").dependencies["oh-my-openagent"]')
  [[ "$pinned_host" =~ ^$exact$ && "$pinned_omo" =~ ^$exact$ ]] || {
    echo 'Expected exact CLI and OmO checkout pins' >&2; exit 1
  }
  if [[ "$host" == "$pinned_host" && "$omo" == "$pinned_omo" ]]; then
    printf 'No upstream drift: @opencode/cli@%s and oh-my-openagent@%s match pins.\n' "$host" "$omo"
    exit 0
  fi
  printf 'Upstream drift: CLI %s -> %s; OmO %s -> %s\n' "$pinned_host" "$host" "$pinned_omo" "$omo"
fi

printf 'Checking @opencode/cli@%s and oh-my-openagent@%s\n' "$host" "$omo"
cp -R "$repo/src" "$repo/tests" "$repo/skills" .
bun install --frozen-lockfile --ignore-scripts
cd -- "$scratch"
npm install --prefix "$scratch/candidate" --ignore-scripts --strict-peer-deps --no-audit --no-fund \
  --no-save --package-lock=false "@opencode/cli@$host" "oh-my-openagent@$omo"

export OMSAGO_HOST_PREFIX="$scratch/candidate"
cd -- "$scratch/checkout"
# All other checkout dependencies remain frozen; only the direct OmO import changes.
mv node_modules/oh-my-openagent "$scratch/frozen-omo"
ln -s "$OMSAGO_HOST_PREFIX/node_modules/oh-my-openagent" node_modules/oh-my-openagent
bun run tests/fixtures/joint-compat.ts "$host" "$omo"
ISOLATED
