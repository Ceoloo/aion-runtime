#!/usr/bin/env bash
# Two tenants sharing one Runtime cannot reach each other, and a Runtime with a
# single tenant behaves as before. Runs in auth mode=required.
set -euo pipefail
cd "$(dirname "$0")/.."
source "scripts/lib/proof-env.sh" fake
: "${MIGRATION_DATABASE_URL:?}"
: "${DATABASE_URL:?}"
export PORT="${PORT:-8107}" AION_ENVIRONMENT=local AION_AUTH_MODE=required DATABASE_SSL="${DATABASE_SSL:-false}"
export BASE="http://127.0.0.1:${PORT}"

npm run build >/dev/null
mkdir -p dist/sql && cp sql/grants.sql dist/sql/grants.sql
node dist/migrate.js

uuid() { node -p 'crypto.randomUUID()'; }
ACTOR_A="act_$(uuid)" ACTOR_B="act_$(uuid)" KEY_A="$(uuid)" KEY_B="$(uuid)"
export ACTOR_A ACTOR_B KEY_A KEY_B
key() { printf '{"token":"%s","principalId":"%s","kind":"operator","actorId":"%s","tenantIds":["%s"],"roles":["invoke","approve","register"]}' "$@"; }
A="$(key "$KEY_A" proof-a "$ACTOR_A" tenant-proof-a)"
B="$(key "$KEY_B" proof-b "$ACTOR_B" tenant-proof-b)"

PID=""
trap '[ -z "$PID" ] || kill "$PID" 2>/dev/null || true' EXIT
phase() {
  local log; log="$(mktemp)"
  env -u MIGRATION_DATABASE_URL AION_GATEWAY_API_KEYS="$2" RUN_SMOKE_ON_BOOT=false node dist/index.js >"$log" 2>&1 &
  PID=$!
  for _ in $(seq 1 50); do
    curl -sf "$BASE/health/ready" >/dev/null && break
    sleep 0.3
  done
  PHASE="$1" node scripts/lib/tenant-boundary-proof.mjs || { tail -5 "$log"; exit 1; }
  kill "$PID"; wait "$PID" 2>/dev/null || true; PID=""
}
phase shared "[$A,$B]"
phase single "[$A]"
