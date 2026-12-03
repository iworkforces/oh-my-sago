# Shared by the compatibility canaries. Source it; do not run it.
# `exact` and `stable` are the version patterns every canary validates input against.
number='(0|[1-9][0-9]*)'
stable="$number\.$number\.$number"
id='(0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)'
exact="$stable(-$id(\.$id)*)?(\+[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?"

# qualified_versions PACKAGE_JSON NAME: print the versions of NAME in the manifest's `qualified`
# list, one per line. Fails unless the list is not empty and every entry is an exact version.
qualified_versions() {
  local versions version
  versions=$(jq -er --arg name "$2" '.qualified[$name] | select(length > 0) | .[]' "$1") || {
    echo "No qualified $2 versions in $1" >&2
    return 1
  }
  while IFS= read -r version; do
    [[ "$version" =~ ^$exact$ ]] || {
      echo "Qualified $2 version is not exact: $version" >&2
      return 1
    }
  done <<< "$versions"
  printf '%s\n' "$versions"
}

# is_member LIST VERSION: succeed when VERSION is one line of LIST, an exact match.
is_member() {
  grep -Fxq -- "$2" <<< "$1"
}

# The registry helpers below fail with a distinct message and status: 1 for invalid input, 2 for a
# package that is not on the registry, 3 for a version that was never published, and 4 when the
# registry still fails after every attempt. Absence from a list the registry returned is the only
# evidence of a missing version; a failed request never counts as one.

# The most releases of one package a canary selects: the oldest candidates and the newest release.
candidate_cap=6
# Each attempt is one request without npm's own retries, stopped after registry_attempt_seconds,
# so three attempts and the 2 s and 4 s pauses between them end within 90 s.
registry_attempts=3
registry_attempt_seconds=25

# registry_view NAME: one `npm view NAME versions --json` request. npm's fetch timeout does not
# cover a connection that never opens, so Node, which npm always runs on, kills a request that
# outlives registry_attempt_seconds.
registry_view() {
  node -e '
    const [seconds, ...args] = process.argv.slice(1);
    const run = require("node:child_process").spawnSync("npm", args, {
      stdio: ["ignore", "inherit", "inherit"], timeout: seconds * 1000, killSignal: "SIGKILL" });
    if (run.status === null) console.error("npm " + args[0] + " stopped: " + (run.error?.message ?? run.signal));
    process.exit(run.status ?? 124);
  ' "$registry_attempt_seconds" view "$1" versions --json --fetch-retries=0 \
    --fetch-timeout="$(( registry_attempt_seconds * 1000 ))" --loglevel=silent
}

# published_versions NAME: print every version of NAME on the registry as one JSON array.
published_versions() {
  local name=$1 attempt answer status verdict
  for (( attempt = 1; attempt <= registry_attempts; attempt++ )); do
    status=0
    answer=$(registry_view "$name") || status=$?
    # With --json, npm prints the list (a bare string for one version) or its error on stdout.
    verdict=$(jq -rs --argjson status "$status" '
      if length != 1 then "unavailable no single JSON answer (npm exit \($status))"
      else .[0]
        | if $status == 0 and type == "string" then "versions \([.] | tojson)"
          elif $status == 0 and type == "array" and all(.[]; type == "string") then
            "versions \(tojson)"
          elif type == "object" and (.error | type) == "object" then
            (.error.code // "no code" | tostring) as $code
            | (.error.summary // "" | tostring | gsub("\\s+"; " ")) as $summary
            | if $code != "E404" then "unavailable \($code) \($summary)"
              elif $summary | startswith("No match found for version ") then
                "version-missing \($summary | ltrimstr("No match found for version "))"
              else "package-missing \($summary)" end
          else "unavailable an unexpected answer (npm exit \($status))" end
      end' <<< "$answer") || verdict="unavailable an answer that is not JSON (npm exit $status)"
    case "$verdict" in
      versions\ *) printf '%s\n' "${verdict#versions }"; return 0 ;;
      package-missing\ *)
        printf 'Package %s is not on the npm registry: %s\n' "$name" "${verdict#package-missing }" >&2
        return 2
        ;;
      version-missing\ *)
        printf '%s@%s was never published to the npm registry\n' "$name" "${verdict#version-missing }" >&2
        return 3
        ;;
    esac
    printf 'npm view %s failed (attempt %d of %d): %s\n' \
      "$name" "$attempt" "$registry_attempts" "${verdict#unavailable }" >&2
    if (( attempt < registry_attempts )); then
      sleep $(( attempt * 2 ))
    fi
  done
  printf 'The npm registry did not answer for %s after %d attempts\n' "$name" "$registry_attempts" >&2
  return 4
}

# require_published NAME VERSION: succeed when NAME@VERSION is on the registry.
require_published() {
  local published
  (( $# == 2 )) || { echo 'Usage: require_published NAME VERSION' >&2; return 1; }
  published=$(published_versions "$1") || return
  jq -e --arg version "$2" 'any(.[]; . == $version)' <<< "$published" > /dev/null || {
    printf '%s@%s was never published to the npm registry\n' "$1" "$2" >&2
    return 3
  }
}

# candidate_versions PACKAGE_JSON NAME [CAP]: print, as one JSON array in ascending semver order,
# the published stable versions of NAME above the highest one in the manifest's `qualified` list.
# Prereleases and development snapshots never match `stable`. A stable version is above a
# qualified prerelease with the same numbers. When more than CAP (at least 2, by default
# candidate_cap) remain, keep the oldest CAP - 1 and the newest.
candidate_versions() {
  local qualified published cap=${3:-$candidate_cap}
  if (( $# < 2 || $# > 3 )) || ! [[ "$cap" =~ ^$number$ ]] || (( cap < 2 )); then
    echo 'Usage: candidate_versions PACKAGE_JSON NAME [CAP], with a CAP of at least 2' >&2
    return 1
  fi
  qualified=$(qualified_versions "$1" "$2") || return 1
  published=$(published_versions "$2") || return
  jq -c --arg qualified "$qualified" --arg stable "^$stable$" --argjson cap "$cap" '
    # Semver precedence without build metadata: the numbers, then 1 for stable, 0 for prerelease.
    def precedence: capture("^(?<core>[0-9]+\\.[0-9]+\\.[0-9]+)(?<pre>-[^+]*)?")
      | (.core | split(".") | map(tonumber)) + [if .pre then 0 else 1 end];
    ($qualified | split("\n") | map(precedence) | max) as $floor
    | map(select(test($stable) and precedence > $floor)) | sort_by(precedence)
    | if length > $cap then .[:$cap - 1] + .[-1:] else . end' <<< "$published"
}

# promote_qualified PACKAGE_JSON NAME VERSION: append VERSION to the manifest's `qualified` list of
# NAME unless the list has it, keeping the order. The canaries call it only on the copied manifest
# of a scratch checkout, after its frozen install, so the copied sources read the candidate as
# listed, exactly as they will once it is promoted. The real manifest and lockfile never change.
promote_qualified() {
  local promoted
  (( $# == 3 )) || { echo 'Usage: promote_qualified PACKAGE_JSON NAME VERSION' >&2; return 1; }
  promoted=$(mktemp "$1.XXXXXXXX") || return 1
  if ! jq --arg name "$2" --arg version "$3" \
    '.qualified[$name] |= if any(.[]?; . == $version) then . else . + [$version] end' \
    "$1" > "$promoted" || ! mv -- "$promoted" "$1"; then
    rm -f -- "$promoted"
    return 1
  fi
}

# check_host_types SOURCE_DIR HOST_VERSION SCRATCH_DIR: type-check the production sources of
# SOURCE_DIR against the published @opencode/* packages of a candidate host that they import and
# the Effect its @opencode/plugin pins. The check installs them in its own copy under SCRATCH_DIR,
# never in a scenario checkout, whose SDK the scenarios keep. tsc emits declarations into
# SCRATCH_DIR/out, because isolatedDeclarations errors only appear then; `bun run typecheck` is no
# substitute, as it also covers tests and uses the repository's own Effect.
check_host_types() {
  local source=$1 host=$2 dir=$3 imports effect name section
  local -a settings
  if (( $# != 3 )) || ! [[ "$host" =~ ^$exact$ ]]; then
    echo 'Usage: check_host_types SOURCE_DIR HOST_VERSION SCRATCH_DIR, with an exact host version' >&2
    return 1
  fi
  mkdir -p "$dir/source" || return 1
  cp -R "$source/src" "$source/tsconfig.json" "$source/tsconfig.build.json" \
    "$source/package.json" "$source/bun.lock" "$dir/source/" || return 1
  # A subpath import counts as its package.
  imports=$(grep -rhoE 'from "@opencode/[a-z-]+' "$dir/source/src" | sort -u) || {
    echo "No @opencode/* import found in $source/src" >&2
    return 1
  }
  # Read the pin as tests/fixtures/qualify-consumer.sh does.
  effect=$(npm view "@opencode/plugin@$host" dependencies.effect) || return 1
  [[ "$effect" =~ ^$exact$ ]] || {
    printf 'Expected an exact effect dependency of @opencode/plugin@%s: %s\n' "$host" "$effect" >&2
    return 1
  }
  settings=("devDependencies.effect=$effect" "peerDependencies.effect=$effect")
  while IFS= read -r name; do
    name=${name#from \"}
    section=devDependencies
    if jq -e --arg name "$name" '.dependencies | has($name)' "$dir/source/package.json" > /dev/null
    then
      section=dependencies
    fi
    settings+=("$section.$name=$host")
  done <<< "$imports"
  printf 'Checking the source types against @opencode/cli@%s: %s\n' "$host" "${settings[*]}"
  (
    cd -- "$dir/source" &&
      npm pkg set "${settings[@]}" &&
      bun install --ignore-scripts &&
      bunx tsc -p tsconfig.build.json --outDir "$dir/out"
  )
}

# runner_stage STATUS: the verdict stage of a failed tests/fixtures compat runner, by the private
# runner-to-script contract (compatExit in tests/fixtures/compat-notices.ts): 20 is an identity
# failure, 21 a notices failure, and any other status a scenario failure. The scripts translate
# the status and never forward it: only the registry helpers above use statuses 1 to 4.
runner_stage() {
  case $1 in
    20) echo identity ;;
    21) echo notices ;;
    *) echo scenario ;;
  esac
}

# Every canary leg ends with one JSON verdict, also printed as the last line on stdout:
# {"schema":1,"canary":"host"|"omo"|"joint","result":"pass"|"fail","stage":null|STAGE,
#  "checks":[{"host":CLI,"omo":OMO,"qualified":BOOLEAN,"stage":null|STAGE,"result":"pass"|"fail"}]}
# Each check is one pair of CLI and OmO versions the leg ran. STAGE is where a check failed:
# install, identity, types, scenario or notices. The leg fails when any check fails, at the stage
# of the first one. `qualified` is true when the manifest the leg ran with lists both versions.
# A leg starts its verdict once its versions are resolved, so `candidates` and a failed version
# resolution write none.

# verdict_begin CANARY FILE MANIFEST: start the verdict of one CANARY leg, then set
# `trap 'verdict_end $?' EXIT`. A nonempty FILE is an absolute path outside the scratch tree that
# also receives the verdict. MANIFEST is the package.json the leg runs with.
verdict_begin() {
  verdict_canary=$1
  verdict_file=$2
  verdict_manifest=$3
  verdict_pending='[]'
  verdict_checks='[]'
  # Where the leg is: each check moves it along, and a failure outside a check reports it.
  verdict_stage=install
}

# verdict_plan HOST OMO: the leg is going to check this pair.
verdict_plan() {
  verdict_pending=$(jq -c --arg host "$1" --arg omo "$2" '. + [{$host, $omo}]' <<< "$verdict_pending")
}

# verdict_record HOST OMO [STAGE]: a planned pair ended, failing at STAGE when one is given.
verdict_record() {
  local qualified=false
  if jq -e --arg host "$1" --arg omo "$2" '
    any(.qualified["@opencode/cli"][]?; . == $host)
    and any(.qualified["oh-my-openagent"][]?; . == $omo)' "$verdict_manifest" > /dev/null; then
    qualified=true
  fi
  verdict_checks=$(jq -c --arg host "$1" --arg omo "$2" --arg stage "${3:-}" \
    --argjson qualified "$qualified" '. + [{$host, $omo, $qualified,
      stage: (if $stage == "" then null else $stage end),
      result: (if $stage == "" then "pass" else "fail" end)}]' <<< "$verdict_checks")
  verdict_pending=$(jq -c --arg host "$1" --arg omo "$2" \
    'map(select(. != {$host, $omo}))' <<< "$verdict_pending")
}

# verdict_end STATUS: the leg's EXIT trap. A failed leg records each pair that has not ended as
# failing at the stage the leg reached. The trap writes and prints the verdict, then exits 0 for a
# passing leg and 1 for any failure, whatever happens to the file.
verdict_end() {
  local status=$1 pending host omo verdict
  set +e
  if (( status != 0 )); then
    pending=$(jq -r '.[] | "\(.host) \(.omo)"' <<< "$verdict_pending")
    while read -r host omo; do
      if [[ -n "$host" ]]; then
        verdict_record "$host" "$omo" "$verdict_stage"
      fi
    done <<< "$pending"
  fi
  verdict=$(jq -nc --arg canary "$verdict_canary" --arg stage "$verdict_stage" \
    --argjson status "$status" --argjson checks "$verdict_checks" '
    (first($checks[] | select(.result == "fail")) // null) as $failed
    | {schema: 1, canary: $canary,
      result: (if $failed == null and $status == 0 then "pass" else "fail" end),
      stage: (if $failed != null then $failed.stage elif $status != 0 then $stage else null end),
      checks: $checks}')
  if [[ -n "$verdict_file" ]] && ! printf '%s\n' "$verdict" > "$verdict_file"; then
    printf 'Could not write the verdict to %s\n' "$verdict_file" >&2
  fi
  printf '%s\n' "$verdict"
  exit $(( status == 0 ? 0 : 1 ))
}
