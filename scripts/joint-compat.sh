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

source "$repo/scripts/compat-versions.sh"
mode=${1:-}
case "$#:$mode" in
  1:latest)
    hosts=$(npm view @opencode/cli dist-tags.latest)
    omos=$(npm view oh-my-openagent dist-tags.latest)
    [[ "$hosts" =~ ^$stable$ && "$omos" =~ ^$stable$ ]] || {
      echo 'Expected both npm latest tags to be exact stable versions' >&2; exit 1
    }
    ;;
  1:listed) ;;
  3:exact)
    hosts=$2
    omos=$3
    [[ "$hosts" =~ ^$exact$ && "$omos" =~ ^$exact$ ]] || {
      echo 'Expected exact CLI and OmO versions' >&2; exit 1
    }
    ;;
  *) echo 'Usage: bash scripts/joint-compat.sh latest | exact CLI_VERSION OMO_VERSION | listed' >&2; exit 1 ;;
esac

cd -- "$scratch/checkout"
# The copied manifest is the list of record, the same one the copied source reads.
cp "$repo/package.json" "$repo/bun.lock" .
if [[ "$mode" != exact ]]; then
  listed_hosts=$(qualified_versions package.json @opencode/cli)
  listed_omos=$(qualified_versions package.json oh-my-openagent)
fi
if [[ "$mode" == listed ]]; then
  hosts=$listed_hosts
  omos=$listed_omos
elif [[ "$mode" == latest ]]; then
  if is_member "$listed_hosts" "$hosts" && is_member "$listed_omos" "$omos"; then
    printf 'No upstream drift: @opencode/cli@%s and oh-my-openagent@%s are both qualified.\n' \
      "$hosts" "$omos"
    exit 0
  fi
  printf 'Upstream drift: @opencode/cli@%s or oh-my-openagent@%s is not qualified.\n' "$hosts" "$omos"
fi

cp -R "$repo/src" "$repo/tests" "$repo/skills" .
bun install --frozen-lockfile --ignore-scripts
# All other checkout dependencies remain frozen; only the direct OmO import changes.
mv node_modules/oh-my-openagent "$scratch/frozen-omo"

# Every command is checked: a failing command inside a function called from `||` does not stop it.
check() {
  local host=$1 omo=$2
  local prefix="$scratch/candidate/$1/$2"
  printf 'Checking @opencode/cli@%s and oh-my-openagent@%s\n' "$host" "$omo"
  mkdir -p "$prefix" || return 1
  npm install --prefix "$prefix" --ignore-scripts --strict-peer-deps --no-audit --no-fund \
    --no-save --package-lock=false "@opencode/cli@$host" "oh-my-openagent@$omo" || return 1
  ln -sfn "$prefix/node_modules/oh-my-openagent" node_modules/oh-my-openagent || return 1
  OMSAGO_HOST_PREFIX="$prefix" bun run tests/fixtures/joint-compat.ts "$host" "$omo"
}

failed=
for host in $hosts; do
  for omo in $omos; do
    check "$host" "$omo" || failed="$failed $host+$omo"
  done
done
if [[ -n "$failed" ]]; then
  printf 'Joint compatibility failed for (CLI+OmO):%s\n' "$failed" >&2
  exit 1
fi
ISOLATED
