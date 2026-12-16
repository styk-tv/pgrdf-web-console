#!/bin/bash
# Starts the console against one bench: console/run.sh [NAME] reads console/doors/NAME.env
# (default pgrdf-localhost) and runs the server, building it first when the source changed.
# Set CONSOLE_RELEASE=1 for the optimised build (the UI is then built into the binary).
# Front-end work: run this, then `npm run dev` in web/ for live reload on :5173.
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
# The UI is built by Vite into web/dist, which the binary serves (and embeds in release builds).
# Rebuilt here when it is missing or older than its sources; Node is needed only for this step.
web="$here/../web"
if [ -z "${CONSOLE_UI_DIR:-}" ] && [ -f "$web/package.json" ]; then
  if [ ! -d "$web/node_modules" ]; then (cd "$web" && npm ci --silent); fi
  if [ ! -f "$web/dist/index.html" ] || [ -n "$(find "$web/src" "$web/index.html" "$web/public" -newer "$web/dist/index.html" -print -quit)" ]; then
    (cd "$web" && npm run --silent build >/dev/null)
  fi
fi
profile=()
[ "${CONSOLE_RELEASE:-}" = 1 ] && profile=(--release)
exec cargo run -q "${profile[@]+"${profile[@]}"}" --manifest-path "$here/Cargo.toml"
