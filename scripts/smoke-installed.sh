#!/usr/bin/env bash
# Run from the source checkout. Optionally pass an existing .tgz to qualify those exact bytes.
set -euo pipefail

# npm run prepends checkout-local bins, including the pinned dev copy of Pi.
IFS=: read -ra dirs <<< "$PATH"
host_path=()
for dir in "${dirs[@]}"; do
  case "$dir" in
    */node_modules/.bin|*/node_modules/.bin/) ;;
    /*) host_path+=("$dir") ;;
  esac
done
PATH=$(IFS=:; printf '%s' "${host_path[*]}")
pi=$(command -v pi) || { printf 'Install Pi on PATH before running this smoke.\n' >&2; exit 1; }

scratch=$(mktemp -d "${TMPDIR:-/tmp}/pi-smoke.XXXXXX")
scratch=$(cd "$scratch" && pwd -P)
printf 'Installed Pi: %s\nSmoke evidence: %s\n' "$pi" "$scratch"
mkdir -p "$scratch"/{home,config,data,cache,state,runtime,tmp,agent/npm,cwd,bin}
chmod 700 "$scratch/runtime"
for cli in claude muse agy antigravity; do
  printf '#!/bin/sh\nexit 1\n' > "$scratch/bin/$cli"
  chmod +x "$scratch/bin/$cli"
done
clean=(env -i "PATH=$scratch/bin:$PATH" "HOME=$scratch/home" "TMPDIR=$scratch/tmp"
  "XDG_CONFIG_HOME=$scratch/config" "XDG_CONFIG_DIRS=$scratch/config"
  "XDG_DATA_HOME=$scratch/data" "XDG_DATA_DIRS=$scratch/data"
  "XDG_CACHE_HOME=$scratch/cache" "XDG_STATE_HOME=$scratch/state" "XDG_RUNTIME_DIR=$scratch/runtime"
  "PI_CODING_AGENT_DIR=$scratch/agent" "PI_CODING_AGENT_SESSION_DIR=$scratch/agent/sessions"
  PI_OFFLINE=1 PI_TELEMETRY=0 PI_SKIP_VERSION_CHECK=1 CI=1)

if (( $# > 1 )); then
  printf 'Usage: %s [package.tgz]\n' "$0" >&2
  exit 1
elif (( $# == 1 )); then
  archive=$(cd "$(dirname "$1")" && printf '%s/%s' "$PWD" "$(basename "$1")")
else
  "${clean[@]}" npm pack --ignore-scripts --json --pack-destination "$scratch" > "$scratch/pack.json"
  archive="$scratch/$(node -p 'require(process.argv[1])[0].filename' "$scratch/pack.json")"
fi
name=$(tar -xOzf "$archive" package/package.json |
  node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).name')
node -p 'JSON.stringify({packages: [`npm:${process.argv[1]}`]})' "$name" > "$scratch/agent/settings.json"

cd "$scratch/cwd"
# Match Pi's managed npm layout and leave Pi peer dependencies to the host loader.
"${clean[@]}" npm install --prefix "$scratch/agent/npm" --omit=dev --legacy-peer-deps \
  --ignore-scripts --no-audit --no-fund "$archive"
if [[ -e "$scratch/agent/npm/node_modules/@earendil-works/pi-ai" ]]; then
  printf 'A local pi-ai install would hide host-loader failures.\n' >&2
  exit 1
fi
"${clean[@]}" "$pi" --version | tee "$scratch/pi.version"
status=0
"${clean[@]}" "$pi" -ns -np -nc --no-mcp --no-session --list-models "$name" \
  </dev/null > "$scratch/load.stdout" 2> "$scratch/load.stderr" || status=$?
printf '%s\n' "$status" > "$scratch/pi.exit"
tee < "$scratch/load.stderr" >&2
# --list-models can exit successfully even when the requested extension failed to load.
if (( status != 0 )) || grep -q '^Error:' "$scratch/load.stderr" ||
  ! awk -v name="$name" '$1 == name { found = 1; print } END { exit !found }' "$scratch/load.stdout"; then
  printf 'Installed extension smoke failed for %s\n' "$name" >&2
  exit 1
fi
