#!/usr/bin/env bash
# ============================================================================
# runtime-local-authority-proof.sh — AIO-136 authority, approval and recovery.
#
# Unmodified Runtime over real HTTP and real PostgreSQL, AION_AUTH_MODE=required,
# with a synthetic provider that counts dispatches outside the Runtime process.
#   init → main → SIGKILL → resume → crash → recover
#
# KNOWN-GAP tests assert today's behaviour where a feature is missing. They are
# printed as GAP and never counted as PASS. Exit 0 means behaviour is unchanged, NOT
# that every requirement is met: docs/evidence lists all of them, including those this
# script does not test. AUTHORITY_PROOF_STRICT=1 exits non-zero while a gap is open.
# ============================================================================
set -euo pipefail
cd "$(dirname "$0")/.."
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/proof-env.sh" fake
ROOT="$(pwd)"

: "${MIGRATION_DATABASE_URL:?}"
: "${DATABASE_URL:?}"
PORT="${PORT:-8110}"
export GIT_SHA="${GIT_SHA:-local}"
export SERVICE_VERSION="${SERVICE_VERSION:-0.1.0}"
export BUILD_TIME="${BUILD_TIME:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
export AION_ENVIRONMENT=local
export AION_AUTH_MODE=required
export DATABASE_SSL="${DATABASE_SSL:-false}"
export AION_RUNTIME_URL="http://127.0.0.1:${PORT}"

# Synthetic gateway tokens and proof state live here, private to this run.
WORK="$(mktemp -d)"
export AUTHORITY_PROOF_STATE="${WORK}/state.json"
export AUTHORITY_PROOF_DISPATCH_LOG="${WORK}/dispatch.jsonl"
: >"$AUTHORITY_PROOF_DISPATCH_LOG"
RT_PID=""

stop_runtime() {
  if [ -n "$1" ] && kill -0 "$1" 2>/dev/null; then kill "-$2" "$1" 2>/dev/null || true; fi
  [ -z "$1" ] || wait "$1" 2>/dev/null || true
}
cleanup() {
  stop_runtime "$RT_PID" TERM
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "[proof-authority] build + migrate"
npm run build >/dev/null
mkdir -p dist/sql
cp sql/grants.sql dist/sql/grants.sql
node dist/migrate.js

phase() {
  echo "[proof-authority] phase: $1"
  AUTHORITY_PROOF_PHASE="$1" node dist/runtime-local-authority-proof-matrix.js
}

start_runtime() { # port log
  env -u MIGRATION_DATABASE_URL \
    AION_GATEWAY_API_KEYS="$(node -p 'JSON.stringify(JSON.parse(fs.readFileSync(process.env.AUTHORITY_PROOF_STATE,"utf8")).keys)')" \
    PORT="$1" RUN_SMOKE_ON_BOOT=false \
    node --import "${ROOT}/scripts/lib/authority-proof-provider.mjs" dist/index.js >"$2" 2>&1 &
  STARTED_PID=$!
  for _ in $(seq 1 50); do
    sleep 0.3
    if [ "$(curl -s --noproxy 127.0.0.1 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$1/health/ready" || true)" = 200 ]; then return; fi
  done
  echo "[proof-authority] NOT READY"
  cat "$2"
  exit 1
}

phase init
start_runtime "$PORT" "${WORK}/runtime.log"; RT_PID="$STARTED_PID"
phase main

echo "[proof-authority] SIGKILL Runtime, start it again"
stop_runtime "$RT_PID" KILL
start_runtime "$PORT" "${WORK}/runtime.log"; RT_PID="$STARTED_PID"
phase resume

echo "[proof-authority] the provider kills Runtime after applying one write"
phase crash
wait "$RT_PID" 2>/dev/null || true
start_runtime "$PORT" "${WORK}/runtime.log"; RT_PID="$STARTED_PID"
phase recover
phase summary
