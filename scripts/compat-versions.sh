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
