#!/usr/bin/env bash
# The pre-attest boot gate (PROVENANCE.md, rule 3).
#
# Boots the image that is about to be published against a fresh PostgreSQL with pgRDF
# installed, the way a downstream bundle runs it, and refuses unless every check passes:
#   - the labels, `--version` and the door all report the version being released;
#   - the door answers from the database as the expected role, read-only;
#   - /mcp answers from the database with no session, and refuses a write;
#   - it runs with a read-only root filesystem, as an arbitrary user id, with no CA
#     certificates, and `--health` still passes;
#   - the binary needs only the C library, and its glibc floor is recorded.
# Nothing is pushed or attested unless this script exits 0, on both architectures.
#
# Needs docker, curl and jq; readelf for the binary facts (skipped with a note without it).
#
#   IMAGE=pgrdf-console:gate VERSION=0.5.4 PGRDF_FILES=/path/to/bundle ci/boot-gate.sh
#
# Environment:
#   IMAGE          the image to gate (required)
#   VERSION        the version it must report, X.Y.Z (required)
#   PGRDF_FILES    a folder holding lib/pgrdf.so and share/extension/{pgrdf.control,pgrdf--*.sql}
#                  (the layout of the attested pgrdf-bundle tarball; required)
#   PGRDF_VERSION  the pgRDF version in PGRDF_FILES (required)
#   REVISION       the full commit the image must be labelled with (checked when set)
#   PG_IMAGE       the PostgreSQL image (default: postgres:18-trixie)
#   GATE_PORT      host port for the console during the gate (default 33303)
#   GATE_OUT       a file to write the measured facts to, as key=value lines (optional)
set -euo pipefail

: "${IMAGE:?IMAGE is required}"
: "${VERSION:?VERSION is required}"
: "${PGRDF_FILES:?PGRDF_FILES is required}"
: "${PGRDF_VERSION:?PGRDF_VERSION is required}"
REVISION="${REVISION:-}"
PG_IMAGE="${PG_IMAGE:-postgres:18-trixie}"
GATE_PORT="${GATE_PORT:-33303}"
GATE_OUT="${GATE_OUT:-}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
PG=gate-pg-$$
CONSOLE=gate-console-$$
ROLE=pgrdf_mcp__gate
BASE="http://127.0.0.1:${GATE_PORT}"
WORK="$(mktemp -d)"

cleanup() {
  docker rm -f "$CONSOLE" "$PG" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

ok() { echo "ok    $*"; }
fail() {
  echo "FAIL  $*" >&2
  if docker inspect "$CONSOLE" >/dev/null 2>&1; then
    echo "--- console log" >&2
    docker logs "$CONSOLE" 2>&1 | tail -20 >&2 || true
  fi
  exit 1
}
fact() {
  echo "fact  $1=$2"
  if [ -n "$GATE_OUT" ]; then echo "$1=$2" >> "$GATE_OUT"; fi
}
# same <what> <got> <want>
same() {
  if [ "$2" = "$3" ]; then ok "$1: $2"; else fail "$1: got '$2', want '$3'"; fi
}
mcp() {
  curl -sS -m 30 -X POST "$BASE/mcp" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d "$1"
}

[ -f "$PGRDF_FILES/lib/pgrdf.so" ] || { echo "FAIL  no lib/pgrdf.so under PGRDF_FILES=$PGRDF_FILES" >&2; exit 1; }
[ -f "$PGRDF_FILES/share/extension/pgrdf.control" ] || { echo "FAIL  no share/extension/pgrdf.control under PGRDF_FILES" >&2; exit 1; }

echo "== 1. what the image says about itself"
same "label version" "$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$IMAGE")" "$VERSION"
LABEL_REV="$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$IMAGE")"
case "$LABEL_REV" in
  [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ok "label revision is a full commit: $LABEL_REV" ;;
  *) fail "label revision is not a full 40-hex commit: '$LABEL_REV'" ;;
esac
if [ -n "$REVISION" ]; then same "label revision" "$LABEL_REV" "$REVISION"; fi
same "--version" "$(docker run --rm "$IMAGE" --version)" "pgrdf-web-console $VERSION"
same "the binary path" "$(docker inspect -f '{{index .Config.Entrypoint 0}}' "$IMAGE")" "/pgrdf-console"
fact revision "$LABEL_REV"
fact arch "$(docker inspect -f '{{.Architecture}}' "$IMAGE")"

echo "== 2. the binary: what it needs from the system"
CID="$(docker create "$IMAGE")"
docker cp "$CID:/pgrdf-console" "$WORK/pgrdf-console" >/dev/null
docker rm "$CID" >/dev/null
if command -v sha256sum >/dev/null 2>&1; then
  fact binary_sha256 "$(sha256sum "$WORK/pgrdf-console" | cut -d' ' -f1)"
else
  fact binary_sha256 "$(shasum -a 256 "$WORK/pgrdf-console" | cut -d' ' -f1)"
fi
if command -v readelf >/dev/null 2>&1; then
  NEEDED="$(readelf -d "$WORK/pgrdf-console" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p' | sort | tr '\n' ' ' | sed 's/ $//')"
  for lib in $NEEDED; do
    case "$lib" in
      libc.so.6|libm.so.6|libgcc_s.so.1|ld-linux-x86-64.so.2|ld-linux-aarch64.so.1) ;;
      *) fail "the binary needs a library outside the C runtime: $lib" ;;
    esac
  done
  ok "needs only the C runtime: $NEEDED"
  FLOOR="$(readelf --dyn-syms -W "$WORK/pgrdf-console" | grep -o 'GLIBC_[0-9][0-9.]*' | sort -u -t_ -k2 -V | tail -1)"
  [ -n "$FLOOR" ] || fail "no GLIBC symbol version found in the binary"
  fact glibc_floor "$FLOOR"
else
  echo "note  readelf not found: the binary's libraries and glibc floor were not measured here"
fi

echo "== 3. a fresh PostgreSQL with pgRDF $PGRDF_VERSION"
docker run -d --name "$PG" -p "127.0.0.1:${GATE_PORT}:3303" \
  -e POSTGRES_PASSWORD=gate "$PG_IMAGE" >/dev/null
# Wait on a real query: pg_isready also answers for the bootstrap server initdb starts first.
for _ in $(seq 1 60); do
  if docker exec "$PG" psql -U postgres -tAc 'SELECT 1' >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$PG" psql -U postgres -tAc 'SELECT 1' >/dev/null 2>&1 || { docker logs "$PG" 2>&1 | tail -20 >&2; echo "FAIL  PostgreSQL did not accept a query in 60 s" >&2; exit 1; }
PGLIB="$(docker exec "$PG" pg_config --pkglibdir)"
PGSHARE="$(docker exec "$PG" pg_config --sharedir)"
docker cp "$PGRDF_FILES/lib/pgrdf.so" "$PG:$PGLIB/pgrdf.so" >/dev/null
for f in "$PGRDF_FILES"/share/extension/pgrdf.control "$PGRDF_FILES"/share/extension/pgrdf--*.sql; do
  docker cp "$f" "$PG:$PGSHARE/extension/$(basename "$f")" >/dev/null
done
docker exec "$PG" psql -U postgres -v ON_ERROR_STOP=1 -q -c "CREATE EXTENSION pgrdf VERSION '$PGRDF_VERSION';"
same "pgrdf.version()" "$(docker exec "$PG" psql -U postgres -tAc 'SELECT pgrdf.version();')" "$PGRDF_VERSION"
# The role, from the same SQL the README hands to people.
docker exec -i "$PG" psql -U postgres -v ON_ERROR_STOP=1 -q -v role="$ROLE" -f - < "$HERE/console/doors/role-read-only.sql"
ok "role $ROLE created from console/doors/role-read-only.sql"

echo "== 4. the console, the way a bundle runs it"
# Same network namespace as PostgreSQL (it connects to 127.0.0.1, where pg_hba trusts), no
# password, read-only root filesystem, an arbitrary user id, and no CA certificates.
docker run -d --name "$CONSOLE" --network "container:$PG" --read-only --user 12345:12345 \
  --tmpfs /etc/ssl/certs \
  -e PGRDF_INSTANCE=gate -e PGRDF_POSTURE=read-only -e CONSOLE_ALLOW_REMOTE=1 \
  "$IMAGE" >/dev/null
DOOR=""
for _ in $(seq 1 60); do
  DOOR="$(curl -sS -m 5 "$BASE/api/door" 2>/dev/null || true)"
  if [ "$(echo "$DOOR" | jq -r '.outcome // empty' 2>/dev/null || true)" = "result" ]; then break; fi
  sleep 1
done
same "door outcome" "$(echo "$DOOR" | jq -r '.outcome')" "result"
same "door: console version" "$(echo "$DOOR" | jq -r '.data.core.version')" "$VERSION"
same "door: posture" "$(echo "$DOOR" | jq -r '.data.posture')" "read-only"
same "door: role" "$(echo "$DOOR" | jq -r '.data.role.connected_as')" "$ROLE"
same "door: role verdict" "$(echo "$DOOR" | jq -r '.data.role.verdict')" "confirmed"
same "door: engine" "$(echo "$DOOR" | jq -r '.data.engine.version')" "$PGRDF_VERSION"
same "door: engine citable" "$(echo "$DOOR" | jq -r '.data.engine.citable')" "true"
same "door: engine floor met" "$(echo "$DOOR" | jq -r '.data.floor.met')" "true"
same "health" "$(curl -sS -m 5 "$BASE/api/health")" '{"ok":true}'
same "the page" "$(curl -sS -m 5 -o /dev/null -w '%{http_code}' "$BASE/")" "200"
same "catalogue outcome" "$(curl -sS -m 30 "$BASE/api/graphs" | jq -r '.outcome')" "result"
same "a foreign host name is refused" "$(curl -sS -m 5 -o /dev/null -w '%{http_code}' -H 'Host: elsewhere.example' "$BASE/api/health")" "403"
same "a published port under another number is answered" "$(curl -sS -m 5 -o /dev/null -w '%{http_code}' -H 'Host: localhost:8080' "$BASE/api/health")" "200"

echo "== 5. /mcp, no session"
STATUS="$(mcp '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"pgrdf_status","arguments":{}}}')"
same "pgrdf_status isError" "$(echo "$STATUS" | jq -r '.result.isError')" "false"
STATUS_TEXT="$(echo "$STATUS" | jq -r '.result.content[0].text')"
case "$STATUS_TEXT" in
  *"server $VERSION"*) ok "pgrdf_status names server $VERSION" ;;
  *) fail "pgrdf_status does not name server $VERSION: $(echo "$STATUS_TEXT" | head -1)" ;;
esac
case "$STATUS_TEXT" in
  *"$ROLE · confirmed · posture read-only"*) ok "pgrdf_status: $ROLE confirmed, read-only" ;;
  *) fail "pgrdf_status does not confirm the role read-only" ;;
esac
TOOLS="$(mcp '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | jq -r '[.result.tools[].name] | length')"
[ "$TOOLS" -ge 1 ] || fail "tools/list returned no tools"
ok "tools/list: $TOOLS tools"
QUERY="$(mcp '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"pgrdf_query","arguments":{"query":"SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }"}}}')"
same "pgrdf_query isError" "$(echo "$QUERY" | jq -r '.result.isError')" "false"
WRITE="$(mcp '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"pgrdf_graph_create","arguments":{"iri":"urn:gate:must-be-refused"}}}')"
same "a write is refused in read-only posture" "$(echo "$WRITE" | jq -r '.result.isError')" "true"
same "the refused write created nothing" "$(docker exec "$PG" psql -U postgres -tAc "SELECT count(*) FROM pgrdf.graph_inventory() WHERE iri = 'urn:gate:must-be-refused';")" "0"

echo "== 6. the health probe, with no CA certificates"
docker exec "$CONSOLE" /pgrdf-console --health || fail "--health failed"
ok "--health exit 0 (read-only root, uid 12345, /etc/ssl/certs empty)"
same "it wrote nothing" "$(docker diff "$CONSOLE" | grep -v -e '^C /etc$' -e '^C /etc/ssl$' -e '/etc/ssl/certs' | wc -l | tr -d ' ')" "0"

echo "PASS  boot gate: $IMAGE is pgrdf-web-console $VERSION on pgRDF $PGRDF_VERSION"
