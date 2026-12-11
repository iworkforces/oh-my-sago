#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
# A leg also writes its verdict to this optional absolute path, outside the scratch tree.
# `env -i` drops every variable, so the isolated leg receives it as an argument.
verdict=${OMSAGO_COMPAT_VERDICT:-}
[[ -z "$verdict" || "$verdict" == /* ]] || {
  echo 'OMSAGO_COMPAT_VERDICT must be an absolute path' >&2; exit 1
}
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
  bash -s -- "$repo" "$scratch" "$verdict" "$@" <<'ISOLATED'
set -euo pipefail
repo=$1
scratch=$2
verdict=$3
shift 3
mkdir -p "$HOME" "$TMPDIR" "$scratch/checkout" "$scratch/candidate"
cd -- "$scratch"

source "$repo/scripts/compat-versions.sh"
mode=${1:-}
case "$#:$mode" in
  1:candidates)
    # Selection only: one JSON array of {host, omo} pairs on stdout, diagnostics on stderr, no
    # install. Each new release meets every listed one of the other package, and the newest new
    # host meets the newest new OmO. The cap applies to each package before pairing.
    new_hosts=$(candidate_versions "$repo/package.json" @opencode/cli)
    new_omos=$(candidate_versions "$repo/package.json" oh-my-opencode)
    listed_hosts=$(qualified_versions "$repo/package.json" @opencode/cli)
    listed_omos=$(qualified_versions "$repo/package.json" oh-my-opencode)
    pairs=$(jq -nc --argjson new_hosts "$new_hosts" --argjson new_omos "$new_omos" \
      --arg listed_hosts "$listed_hosts" --arg listed_omos "$listed_omos" '
      [ ($new_hosts[] as $host | $listed_omos | split("\n")[] | {$host, omo: .}),
        ($new_omos[] as $omo | $listed_hosts | split("\n")[] | {host: ., $omo}),
        if ($new_hosts | length) > 0 and ($new_omos | length) > 0
        then {host: $new_hosts[-1], omo: $new_omos[-1]} else empty end ]
      | reduce .[] as $pair ([]; if any(.[]; . == $pair) then . else . + [$pair] end)')
    if [[ "$pairs" == '[]' ]]; then
      echo 'No upstream drift: no stable @opencode/cli or oh-my-opencode release is above the qualified ones.' >&2
    else
      printf 'Upstream drift: %s unqualified pairs to check.\n' "$(jq length <<< "$pairs")" >&2
    fi
    printf '%s\n' "$pairs"
    exit
    ;;
  1:listed) ;;
  3:exact)
    hosts=$2
    omos=$3
    [[ "$hosts" =~ ^$exact$ && "$omos" =~ ^$exact$ ]] || {
      echo 'Expected exact CLI and OmO versions' >&2; exit 1
    }
    require_published @opencode/cli "$hosts"
    require_published oh-my-opencode "$omos"
    ;;
  *) echo 'Usage: bash scripts/joint-compat.sh candidates | exact CLI_VERSION OMO_VERSION | listed' >&2; exit 1 ;;
esac

cd -- "$scratch/checkout"
# The copied manifest is the list of record, the same one the copied source reads.
cp "$repo/package.json" "$repo/bun.lock" .
# The hosts the original manifest lists. Any other host is a candidate whose types are checked.
listed_hosts=$(qualified_versions package.json @opencode/cli)
if [[ "$mode" == listed ]]; then
  hosts=$listed_hosts
  omos=$(qualified_versions package.json oh-my-opencode)
fi

# From here on, every exit writes the leg's verdict.
verdict_begin joint "$verdict" "$scratch/checkout/package.json"
trap 'verdict_end $?' EXIT
for host in $hosts; do
  for omo in $omos; do
    verdict_plan "$host" "$omo"
  done
done
cp -R "$repo/src" "$repo/tests" .
retry_transient bun install --frozen-lockfile --ignore-scripts
# The leg runs promoted: the copied manifest lists each candidate, as it will once promoted.
for host in $hosts; do
  promote_qualified package.json @opencode/cli "$host"
done
for omo in $omos; do
  promote_qualified package.json oh-my-opencode "$omo"
done
jq -r '"Qualified in the scratch checkout: \(.qualified | tojson)"' package.json
# All other checkout dependencies remain frozen; only the direct OmO import changes.
mv node_modules/oh-my-opencode "$scratch/frozen-omo"

# Every command is checked: a failing command inside a function called from `if` does not stop it.
# Each check moves verdict_stage along, so a failure names the stage it reached.
check() {
  local host=$1 omo=$2
  local prefix="$scratch/candidate/$1/$2"
  local status=0
  printf 'Checking @opencode/cli@%s and oh-my-opencode@%s\n' "$host" "$omo"
  verdict_stage=install
  mkdir -p "$prefix" || return 1
  retry_transient npm install --prefix "$prefix" --ignore-scripts --strict-peer-deps --no-audit \
    --no-fund --no-save --package-lock=false "@opencode/cli@$host" "oh-my-opencode@$omo" || return
  ln -sfn "$prefix/node_modules/oh-my-opencode" node_modules/oh-my-opencode || return 1
  if ! is_member "$listed_hosts" "$host"; then
    verdict_stage=types
    check_host_types "$repo" "$host" "$scratch/types/$host" || return
  fi
  verdict_stage=scenario
  OMSAGO_HOST_PREFIX="$prefix" bun run tests/fixtures/joint-compat.ts "$host" "$omo" || status=$?
  if (( status != 0 )); then
    verdict_stage=$(runner_stage "$status")
    return 1
  fi
}

failed=
for host in $hosts; do
  for omo in $omos; do
    if check "$host" "$omo"; then
      verdict_record "$host" "$omo"
    else
      # `$?` is the status check ended with, which names the cause of its failure.
      verdict_record "$host" "$omo" "$verdict_stage" "$?"
      failed="$failed $host+$omo"
    fi
  done
done
if [[ -n "$failed" ]]; then
  printf 'Joint compatibility failed for (CLI+OmO):%s\n' "$failed" >&2
  exit 1
fi
ISOLATED
