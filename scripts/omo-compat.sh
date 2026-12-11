#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# A leg also writes its verdict to this optional absolute path, outside the scratch tree.
# `env -i` drops every variable, so the isolated leg receives it as an argument.
verdict=${OMSAGO_COMPAT_VERDICT:-}
[[ -z "$verdict" || "$verdict" == /* ]] || {
  echo 'OMSAGO_COMPAT_VERDICT must be an absolute path' >&2; exit 1
}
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
  bash -s -- "$repo" "$scratch" "$verdict" "$@" <<'ISOLATED'
set -euo pipefail
repo=$1
scratch=$2
verdict=$3
shift 3
mkdir -p "$HOME" "$TMPDIR" "$scratch/candidate" "$scratch/checkout"
cd -- "$scratch"

source "$repo/scripts/compat-versions.sh"
mode=${1:-}
case "$#:$mode" in
  1:candidates)
    # Selection only: one JSON array of versions on stdout, diagnostics on stderr, no install.
    candidate_versions "$repo/package.json" oh-my-opencode
    exit
    ;;
  1:listed) versions= ;;
  2:exact)
    versions=$2
    [[ "$versions" =~ ^$exact$ ]] || { echo 'Expected an exact OmO version' >&2; exit 1; }
    require_published oh-my-opencode "$versions"
    ;;
  *) echo 'Usage: bash scripts/omo-compat.sh candidates | exact VERSION | listed' >&2; exit 1 ;;
esac

cd -- "$scratch/checkout"
# The copied manifest is the list of record, the same one the copied source reads.
cp "$repo/package.json" .
if [[ "$mode" == listed ]]; then
  versions=$(qualified_versions package.json oh-my-opencode)
fi
# The OpenCode CLI stays at the checkout's frozen pin.
host=$(jq -er '.devDependencies["@opencode/cli"]' package.json)

# From here on, every exit writes the leg's verdict.
verdict_begin omo "$verdict" "$scratch/checkout/package.json"
trap 'verdict_end $?' EXIT
for version in $versions; do
  verdict_plan "$host" "$version"
done
cp -R "$repo/src" "$repo/tests" "$repo/bun.lock" .
retry_transient bun install --frozen-lockfile --ignore-scripts
# The leg runs promoted: the copied manifest lists each candidate, as it will once promoted.
for version in $versions; do
  promote_qualified package.json oh-my-opencode "$version"
done
jq -r '"Qualified in the scratch checkout: \(.qualified | tojson)"' package.json
# Only the OmO module is swapped; in particular, the host and its SDK stay frozen.
mv node_modules/oh-my-opencode "$scratch/frozen-omo"

# Every command is checked: a failing command inside a function called from `if` does not stop it.
# Each check moves verdict_stage along, so a failure names the stage it reached.
check() {
  local version=$1
  local prefix="$scratch/candidate/$1"
  local candidate="$prefix/node_modules/oh-my-opencode"
  local status=0
  printf 'Checking oh-my-opencode@%s\n' "$version"
  verdict_stage=install
  mkdir -p "$prefix" || return 1
  retry_transient npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund \
    --no-save --package-lock=false "oh-my-opencode@$version" || return
  test -f "$candidate/package.json" || return 1
  ln -sfn "$candidate" node_modules/oh-my-opencode || return 1
  verdict_stage=scenario
  bun run tests/fixtures/omo-compat.ts "$version" "$candidate" || status=$?
  if (( status != 0 )); then
    verdict_stage=$(runner_stage "$status")
    return 1
  fi
  bun test tests/omo-files.test.ts
}

failed=
for version in $versions; do
  if check "$version"; then
    verdict_record "$host" "$version"
  else
    # `$?` is the status check ended with, which names the cause of its failure.
    verdict_record "$host" "$version" "$verdict_stage" "$?"
    failed="$failed $version"
  fi
done
if [[ -n "$failed" ]]; then
  printf 'OmO compatibility failed for:%s\n' "$failed" >&2
  exit 1
fi
ISOLATED
