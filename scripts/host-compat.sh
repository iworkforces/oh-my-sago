#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# The leg also writes its verdict to this optional absolute path, outside the scratch tree.
# `env -i` drops every variable, so the isolated leg receives it as an argument.
verdict=${OMSAGO_COMPAT_VERDICT:-}
[[ -z "$verdict" || "$verdict" == /* ]] || {
  echo 'OMSAGO_COMPAT_VERDICT must be an absolute path' >&2; exit 1
}
scratch=$(mktemp -d "${TMPDIR:-${RUNNER_TEMP:-/tmp}}/host-compat.XXXXXXXX")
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
  bash -s -- "$repo" "$scratch" "$verdict" "$@" <<'ISOLATED'
set -euo pipefail
repo=$1
scratch=$2
verdict=$3
shift 3
mkdir -p "$HOME" "$TMPDIR" "$scratch/host"
cd -- "$scratch"

source "$repo/scripts/compat-versions.sh"
# listed: a host the manifest lists, run from the workspace checkout.
# unlisted: a candidate host run from the workspace checkout, which keeps the fallbacks of an
# unqualified host covered. promoted: the same candidate run from a scratch copy of the checkout
# whose manifest lists it, as it will once promoted, after a source type check against it.
mode=${1:-}
version=${2:-}
case "$#:$mode" in
  2:listed | 2:unlisted | 2:promoted) ;;
  *) echo 'Usage: bash scripts/host-compat.sh listed | unlisted | promoted CLI_VERSION' >&2; exit 1 ;;
esac
[[ "$version" =~ ^$exact$ ]] || { echo 'Expected an exact CLI version' >&2; exit 1; }
listed=$(qualified_versions "$repo/package.json" @opencode/cli)
if is_member "$listed" "$version"; then
  [[ "$mode" == listed ]] || {
    printf '@opencode/cli@%s is qualified: check it as listed\n' "$version" >&2; exit 1
  }
elif [[ "$mode" == listed ]]; then
  printf '@opencode/cli@%s is not qualified: check it as unlisted and promoted\n' "$version" >&2
  exit 1
fi
require_published @opencode/cli "$version"
# OmO stays at the checkout's frozen pin.
omo=$(jq -er '.dependencies["oh-my-opencode"]' "$repo/package.json")
checkout=$repo
if [[ "$mode" == promoted ]]; then
  checkout="$scratch/checkout"
fi
printf 'Checking %s @opencode/cli@%s from %s\n' "$mode" "$version" "$checkout"

# From here on, every exit writes the leg's verdict.
verdict_begin host "$verdict" "$checkout/package.json"
trap 'verdict_end $?' EXIT
verdict_plan "$version" "$omo"
if [[ "$mode" == promoted ]]; then
  mkdir -p "$checkout"
  # The packed scenario stages the README and license, which the package ships, from the checkout.
  cp -R "$repo/src" "$repo/tests" "$repo/package.json" "$repo/bun.lock" \
    "$repo"/tsconfig*.json "$repo/README.md" "$repo/LICENSE" "$checkout/"
fi
cd -- "$checkout"
# A workspace leg only refreshes node_modules; the frozen install leaves the manifest unchanged.
retry_transient bun install --frozen-lockfile --ignore-scripts
if [[ "$mode" == promoted ]]; then
  promote_qualified package.json @opencode/cli "$version"
  jq -r '"Qualified in the scratch checkout: \(.qualified | tojson)"' package.json
fi
retry_transient npm install --prefix "$scratch/host" --ignore-scripts --no-audit --no-fund \
  --no-save --package-lock=false "@opencode/cli@$version"
if [[ "$mode" == promoted ]]; then
  verdict_stage=types
  check_host_types "$repo" "$version" "$scratch/types"
fi
verdict_stage=scenario
status=0
OMSAGO_HOST_PREFIX="$scratch/host" bun run tests/fixtures/host-compat.ts "$version" || status=$?
if (( status != 0 )); then
  verdict_record "$version" "$omo" "$(runner_stage "$status")"
  printf 'Host compatibility failed for %s @opencode/cli@%s\n' "$mode" "$version" >&2
  exit 1
fi
verdict_record "$version" "$omo"
ISOLATED
