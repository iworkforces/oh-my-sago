#!/usr/bin/env bash
# Network canary: use the real npm resolver, never a link into the checkout's node_modules.
# Usage: qualify-consumer.sh EFFECT OPENTUI SOLID, or qualify-consumer.sh host OPENCODE_VERSION
# for the peers that OpenCode release ships.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd -P)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/omsago-consumer.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
# The host names its default location by its working directory's real path, so name the workspace
# the same way, or a symlinked TMPDIR (macOS /var) makes one workspace two locations.
scratch=$(cd -- "$scratch" && pwd -P)
export HOME="$scratch/home" OPENCODE_TEST_HOME="$scratch/home" TMPDIR="$scratch/tmp"
export XDG_CACHE_HOME="$scratch/cache" XDG_CONFIG_HOME="$scratch/config"
export XDG_STATE_HOME="$scratch/state" XDG_DATA_HOME="$scratch/data"
export BUN_INSTALL_CACHE_DIR="$scratch/bun-install" NODE_COMPILE_CACHE="$scratch/node-cache"
export BUN_RUNTIME_TRANSPILER_CACHE_PATH="$scratch/bun-transpiler" npm_config_cache="$scratch/npm-cache"
mkdir -p "$HOME" "$TMPDIR" "$scratch/source" "$scratch/consumer" "$scratch/workspace"

source "$repo/scripts/compat-versions.sh"
if [[ ${1:-} == host ]]; then
  host=${2:?OpenCode version required}
  [[ "$host" =~ ^$exact$ ]] || { echo "Expected an exact OpenCode version: $host" >&2; exit 1; }
  # A release pins Effect through its plugin SDK, and OpenTUI through the theme that SDK requires.
  effect=$(npm view "@opencode/plugin@$host" dependencies.effect)
  theme=$(npm view "@opencode/plugin@$host" peerDependencies.@opencode/theme)
  [[ "$theme" =~ ^$exact$ ]] || { echo "Expected an exact @opencode/theme peer: '$theme'" >&2; exit 1; }
  opentui=$(npm view "@opencode/theme@$theme" dependencies.@opentui/core)
  # Its packages accept any solid-js 1.9, so check the oldest one omsago accepts.
  solid=$(jq -er '.peerDependencies["solid-js"] | split("||") | map(gsub("\\s"; ""))
    | min_by(split(".") | map(tonumber))' "$repo/package.json")
  echo "OpenCode $host peers: effect $effect, @opentui $opentui, solid-js $solid"
else
  effect=${1:?Effect version required}
  opentui=${2:?OpenTUI version required}
  solid=${3:?Solid version required}
fi
for version in "$effect" "$opentui" "$solid"; do
  [[ "$version" =~ ^$exact$ ]] || { echo "Expected an exact peer version: '$version'" >&2; exit 1; }
done

cd "$repo"
cp -R src tests scripts LICENSE README.md package.json bun.lock tsconfig*.json "$scratch/source/"
cd "$scratch/source"
bun install --frozen-lockfile --ignore-scripts
# Vary only the compiler/test install. Pack the checkout's original manifest below.
npm pkg set "devDependencies.effect=$effect" "devDependencies.@opentui/core=$opentui" \
  "devDependencies.@opentui/solid=$opentui" "devDependencies.solid-js=$solid"
bun install --ignore-scripts
EFFECT_VERSION="$effect" OPENTUI_VERSION="$opentui" SOLID_VERSION="$solid" node <<'JS'
const assert = require('node:assert/strict');
const expected = {
  effect: process.env.EFFECT_VERSION,
  '@opentui/core': process.env.OPENTUI_VERSION,
  '@opentui/solid': process.env.OPENTUI_VERSION,
  'solid-js': process.env.SOLID_VERSION,
};
for (const [peer, version] of Object.entries(expected)) {
  assert.equal(require(`./node_modules/${peer}/package.json`).version, version, peer);
}
JS
# tsc checks every production source with the selected peers before emitting the tarball.
bun run build
bun test tests/tui.test.ts
cp "$repo/package.json" package.json
bun pm pack --ignore-scripts --filename "$scratch/omsago.tgz" --quiet

cd "$scratch/consumer"
printf '{"private":true}\n' > package.json
npm_flags=(--strict-peer-deps --ignore-scripts --no-audit --no-fund --save-exact)
npm install "${npm_flags[@]}" "$scratch/omsago.tgz" "effect@$effect"
expected_version=$(node -p 'require("./node_modules/omsago/package.json").version')
actual_version=$(cd "$scratch/workspace" && "$scratch/consumer/node_modules/.bin/omsago" --version)
[[ "$actual_version" == "$expected_version" ]] || {
  printf 'omsago --version: expected %s, got %s\n' "$expected_version" "$actual_version" >&2
  exit 1
}
printf 'Packed omsago --version: %s\n' "$actual_version"
# A server consumer supplies no renderer peers. OmO can still install its own renderer.
EFFECT_VERSION="$effect" bun -e '
  import assert from "node:assert/strict";
  const plugin = import.meta.resolve("omsago/server");
  const manifest = await Bun.file("node_modules/omsago/package.json").json();
  for (const hook of ["preinstall", "install", "postinstall"]) {
    assert.equal(manifest.scripts?.[hook], undefined, `omsago must install without a ${hook} hook`);
  }
  for (const peer of ["@opentui/core", "@opentui/solid", "solid-js"]) {
    assert.ok(manifest.peerDependencies[peer], peer);
    assert.equal(manifest.peerDependenciesMeta[peer].optional, true, peer);
    assert.equal(manifest.dependencies[peer], undefined, peer);
  }
  assert.equal(import.meta.resolve("effect", plugin), import.meta.resolve("effect"));
  assert.equal((await import("effect/package.json")).default.version, process.env.EFFECT_VERSION);
  const { default: server } = await import("omsago/server");
  assert.equal(typeof server.setup, "function");
  console.log("Packed server imported with host Effect and no consumer TUI peers");'
npm install "${npm_flags[@]}" "@opentui/core@$opentui" "@opentui/solid@$opentui" "solid-js@$solid"
npm ls --depth=0
# Resolve from inside the installed plugin, not from a sibling test's dependency tree.
EFFECT_VERSION="$effect" bun -e '
  import assert from "node:assert/strict";
  const plugin = import.meta.resolve("omsago/tui");
  for (const peer of ["effect", "@opentui/core", "@opentui/solid", "solid-js"]) {
    assert.equal(import.meta.resolve(peer, plugin), import.meta.resolve(peer), peer);
  }
  assert.equal((await import("effect/package.json")).default.version, process.env.EFFECT_VERSION);
  const { default: tui } = await import("omsago/tui");
  assert.equal(typeof tui.setup, "function");
  console.log("Packed TUI imported with host peers");'

cd "$scratch/source"
bun run tests/fixtures/packaged-plugin-scenario.ts "$scratch/workspace" "$scratch/consumer/node_modules/omsago"
