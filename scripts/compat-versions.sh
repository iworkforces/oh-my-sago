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

# run_with_timeout SECONDS COMMAND [ARG...]: run COMMAND with no input and kill it once it outlives
# SECONDS, which ends with status 124. npm's fetch timeout does not cover a connection that never
# opens, and macOS has no timeout(1), so Node, which npm always runs on, keeps the time.
run_with_timeout() {
  node -e '
    const [seconds, command, ...args] = process.argv.slice(1);
    const run = require("node:child_process").spawnSync(command, args, {
      stdio: ["ignore", "inherit", "inherit"], timeout: seconds * 1000, killSignal: "SIGKILL" });
    if (run.status === null) console.error(command + " " + args[0] + " stopped: " + (run.error?.message ?? run.signal));
    process.exit(run.status ?? 124);
  ' "$@"
}

# registry_view NAME: one `npm view NAME versions --json` request, killed after
# registry_attempt_seconds.
registry_view() {
  run_with_timeout "$registry_attempt_seconds" npm view "$1" versions --json --fetch-retries=0 \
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

# Installs and registry reads fail for two kinds of reason. A transient one, a connection that
# drops or a registry that answers 429 or 5xx, passes by itself. Any other one, such as a peer
# dependency that cannot be met, a version the registry lists but cannot serve or a lockfile that
# no longer matches, is the release's or the checkout's own and fails the same way again, so
# another attempt could only hide it behind a lucky pass.
# retry_transient makes at most install_attempts attempts, the number of attempts of a registry
# listing, and kills each after install_attempt_seconds, so a connection that hangs is tried again.
# The retries of a whole leg share one budget: retry_deadline is the instant install_budget_seconds
# after the leg sourced this file. Every subshell of the leg, such as the $(...) of
# check_host_types, reads the same clock, so no call has a budget of its own.
install_attempts=$registry_attempts
install_attempt_seconds=100
install_budget_seconds=300
retry_deadline=$(( SECONDS + install_budget_seconds ))
# The private status retry_transient ends with once every attempt failed with a transient error.
# The scripts translate it into the verdict cause `infrastructure` and never forward it.
transient_status=75

# The output of a failure that another attempt cannot change. It wins over transient_error: npm
# and bun report each package on its own, so a download that failed can sit beside a conflict that
# did not. Both patterns are the messages of npm 11 and bun 1.4; output they do not name is never
# retried.
candidate_error='^(npm (error|ERR!) (code (ERESOLVE|ETARGET|E404)|notarget|peer dep)'
candidate_error+='|error: (lockfile had changes|No version matching|GET .* - 404$))'
# The output of a failure that the network or the registry causes. Only errors count: bun prints a
# warning for each optional package it could not download and still passes.
transient_error='^(npm (error|ERR!) code (E429|E50[0-9]|ECONNRESET|ECONNREFUSED|ETIMEDOUT'
transient_error+='|ESOCKETTIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|EHOSTUNREACH|ENETUNREACH|FETCH_ERROR)'
transient_error+='|error: ([A-Za-z]+ downloading (package manifest|tarball)|GET .* - (429|5[0-9][0-9])$))'

# transient_failure FILE...: succeed when FILE..., the output of a failed command, shows a
# transient error and no failure that another attempt cannot change.
transient_failure() {
  ! grep -Eq -- "$candidate_error" "$@" && grep -Eq -- "$transient_error" "$@"
}

# retry_transient COMMAND [ARG...]: run an install or a registry read again while it fails with a
# transient error, after a pause of 2 s and then 4 s. An attempt that outlives
# install_attempt_seconds counts as transient. The first attempt of every call runs. A further one
# runs only while retry_deadline leaves room for the pause before it, and takes at most the time
# that is left, so the retries of all the calls of a leg end by retry_deadline, give or take the
# second that SECONDS counts in. Once it has passed, each later call gets exactly one attempt. The
# worst case of a leg is therefore install_budget_seconds plus one install_attempt_seconds attempt
# for each call after the first: 300 s + 3 x 100 s = 600 s for a leg of four calls, the most a leg
# has when it checks one candidate and half of the 20 minutes of each canary job. The output of
# every failed attempt goes to stderr and the log keeps it, while stdout gets that of the attempt
# that passed. The status is 0 for a pass, transient_status when the attempts or the time ran out,
# and the command's own status for any other failure, which is never retried.
retry_transient() {
  local attempt made=0 code status limit pause why dir
  (( $# > 0 )) || { echo 'Usage: retry_transient COMMAND [ARG...]' >&2; return 1; }
  dir=$(mktemp -d "${TMPDIR:-/tmp}/retry.XXXXXXXX") || return 1
  # Unless an attempt passes or fails for good, what ran out is the attempts or the time.
  status=$transient_status
  for (( attempt = 1; attempt <= install_attempts; attempt++ )); do
    limit=$install_attempt_seconds
    if (( attempt > 1 )); then
      limit=$(( retry_deadline - SECONDS < limit ? retry_deadline - SECONDS : limit ))
      (( limit > 0 )) || break
    fi
    made=$attempt
    code=0
    run_with_timeout "$limit" "$@" > "$dir/out" 2> "$dir/err" || code=$?
    if (( code == 0 )); then
      cat -- "$dir/out"
      cat -- "$dir/err" >&2
      (( attempt == 1 )) ||
        printf '%s %s passed on attempt %d of %d\n' "$1" "${2:-}" "$attempt" "$install_attempts" >&2
      status=0
      break
    fi
    cat -- "$dir/out" "$dir/err" >&2
    if (( code != 124 )) && ! transient_failure "$dir/out" "$dir/err"; then
      printf '%s %s failed (attempt %d of %d), not a transient error: not retried\n' \
        "$1" "${2:-}" "$attempt" "$install_attempts" >&2
      status=$code
      break
    fi
    printf '%s %s failed (attempt %d of %d), a transient error\n' \
      "$1" "${2:-}" "$attempt" "$install_attempts" >&2
    pause=$(( attempt * 2 ))
    (( attempt < install_attempts && retry_deadline - SECONDS > pause )) || break
    sleep "$pause"
  done
  rm -rf -- "$dir"
  if (( status == transient_status )); then
    why=
    (( made == install_attempts )) || why=": the retry budget of $install_budget_seconds s for the whole run is spent"
    printf '%s %s gave up on transient errors after %d of %d attempts%s\n' \
      "$1" "${2:-}" "$made" "$install_attempts" "$why" >&2
  fi
  return "$status"
}

# check_host_types SOURCE_DIR HOST_VERSION SCRATCH_DIR: type-check the production sources of
# SOURCE_DIR against the published @opencode/* packages of a candidate host that they import and
# the Effect its @opencode/plugin pins. The check installs them in its own copy under SCRATCH_DIR,
# never in a scenario checkout, whose SDK the scenarios keep. tsc emits declarations into
# SCRATCH_DIR/out, because isolatedDeclarations errors only appear then; `bun run typecheck` is no
# substitute, as it also covers tests and uses the repository's own Effect. The registry read and
# the install go through retry_transient: when they ran out of attempts or of the leg's retry time,
# the status is transient_status.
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
  effect=$(retry_transient npm view "@opencode/plugin@$host" dependencies.effect) || return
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
      retry_transient bun install --ignore-scripts &&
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
#  "cause":null|CAUSE,"checks":[{"host":CLI,"omo":OMO,"qualified":BOOLEAN,"stage":null|STAGE,
#  "cause":null|CAUSE,"result":"pass"|"fail"}]}
# Each check is one pair of CLI and OmO versions the leg ran. STAGE is where a check failed:
# install, identity, types, scenario or notices. CAUSE is why: infrastructure when an install or a
# registry read failed with a transient error on every attempt (retry_transient), and candidate for
# any other failure, so a scenario, identity or notices failure is never infrastructure. The leg
# fails when any check fails, at the stage and for the cause of the first one. `qualified` is true
# when the manifest the leg ran with lists both versions.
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

# verdict_cause STATUS: the cause of a check that failed with STATUS, the status of its failing
# command: infrastructure for the one retry_transient ends with after transient errors only, and
# candidate for any other.
verdict_cause() {
  if (( $1 == transient_status )); then
    echo infrastructure
  else
    echo candidate
  fi
}

# verdict_record HOST OMO [STAGE [STATUS]]: a planned pair ended, failing at STAGE when one is
# given, for the cause that the STATUS of its failing command names (candidate without one).
verdict_record() {
  local qualified=false
  if jq -e --arg host "$1" --arg omo "$2" '
    any(.qualified["@opencode/cli"][]?; . == $host)
    and any(.qualified["oh-my-opencode"][]?; . == $omo)' "$verdict_manifest" > /dev/null; then
    qualified=true
  fi
  verdict_checks=$(jq -c --arg host "$1" --arg omo "$2" --arg stage "${3:-}" \
    --arg cause "$(verdict_cause "${4:-1}")" --argjson qualified "$qualified" \
    '. + [{$host, $omo, $qualified,
      stage: (if $stage == "" then null else $stage end),
      cause: (if $stage == "" then null else $cause end),
      result: (if $stage == "" then "pass" else "fail" end)}]' <<< "$verdict_checks")
  verdict_pending=$(jq -c --arg host "$1" --arg omo "$2" \
    'map(select(. != {$host, $omo}))' <<< "$verdict_pending")
}

# verdict_end STATUS: the leg's EXIT trap. A failed leg records each pair that has not ended as
# failing at the stage the leg reached, for the cause its STATUS names. The trap writes and prints
# the verdict, then exits 0 for a passing leg and 1 for any failure, whatever happens to the file.
verdict_end() {
  local status=$1 pending host omo verdict
  set +e
  if (( status != 0 )); then
    pending=$(jq -r '.[] | "\(.host) \(.omo)"' <<< "$verdict_pending")
    while read -r host omo; do
      if [[ -n "$host" ]]; then
        verdict_record "$host" "$omo" "$verdict_stage" "$status"
      fi
    done <<< "$pending"
  fi
  verdict=$(jq -nc --arg canary "$verdict_canary" --arg stage "$verdict_stage" \
    --arg cause "$(verdict_cause "$status")" \
    --argjson status "$status" --argjson checks "$verdict_checks" '
    (first($checks[] | select(.result == "fail")) // null) as $failed
    | {schema: 1, canary: $canary,
      result: (if $failed == null and $status == 0 then "pass" else "fail" end),
      stage: (if $failed != null then $failed.stage elif $status != 0 then $stage else null end),
      cause: (if $failed != null then $failed.cause elif $status != 0 then $cause else null end),
      checks: $checks}')
  if [[ -n "$verdict_file" ]] && ! printf '%s\n' "$verdict" > "$verdict_file"; then
    printf 'Could not write the verdict to %s\n' "$verdict_file" >&2
  fi
  printf '%s\n' "$verdict"
  exit $(( status == 0 ? 0 : 1 ))
}
