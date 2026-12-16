#!/bin/bash
# Starts the console against one bench: console/run.sh [NAME] reads console/doors/NAME.env
# (default pgrdf-localhost) and runs the server, building it first when the source changed.
# Set CONSOLE_RELEASE=1 for the optimised build (the UI is then built into the binary).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
door="${1:-pgrdf-localhost}"
file="$here/doors/$door.env"
if [ ! -f "$file" ]; then
  echo "no settings for '$door': copy $here/doors/example.env to $file and fill it in" >&2
  exit 1
fi
set -a
. "$file"
set +a
profile=()
[ "${CONSOLE_RELEASE:-}" = 1 ] && profile=(--release)
exec cargo run -q "${profile[@]+"${profile[@]}"}" --manifest-path "$here/Cargo.toml"
