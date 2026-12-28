#!/usr/bin/env bash
# One approval starts at most one piece of work, in time, and only while the
# requesting agent may still act. Two Runtime processes share one PostgreSQL;
# runs in auth mode=required with the fake CRM backend.
set -euo pipefail
cd "$(dirname "$0")/.."
source "scripts/lib/proof-env.sh" fake
: "${MIGRATION_DATABASE_URL:?}"
: "${DATABASE_URL:?}"
export PORT="${PORT:-8112}" AION_ENVIRONMENT=local AION_AUTH_MODE=required DATABASE_SSL="${DATABASE_SSL:-false}"
PEER_PORT="${PEER_PORT:-$((PORT + 1))}"
[ "$PORT" != "$PEER_PORT" ] || { echo "PEER_PORT must differ from PORT: this proof needs two processes" >&2; exit 2; }
export BASE="http://127.0.0.1:${PORT}" PEER="http://127.0.0.1:${PEER_PORT}"

npm run build >/dev/null
mkdir -p dist/sql && cp sql/grants.sql dist/sql/grants.sql
node dist/migrate.js

uuid() { node -p 'crypto.randomUUID()'; }
AGENT="act_$(uuid)" OPERATOR="act_$(uuid)" AGENT_KEY="$(uuid)" OPERATOR_KEY="$(uuid)"
export AGENT OPERATOR AGENT_KEY OPERATOR_KEY
key() { printf '{"token":"%s","principalId":"%s","kind":"%s","actorId":"%s","tenantIds":["aion-proof-synthetic"],"roles":[%s]}' "$@"; }
KEYS="[$(key "$AGENT_KEY" proof-agent agent-worker "$AGENT" '"invoke"'),$(key "$OPERATOR_KEY" proof-operator operator "$OPERATOR" '"invoke","approve","register"')]"

LOGS="$(mktemp -d)"
PIDS=()
trap 'kill "${PIDS[@]}" 2>/dev/null || true; rm -rf "$LOGS"' EXIT
for port in "$PORT" "$PEER_PORT"; do
  env -u MIGRATION_DATABASE_URL AION_GATEWAY_API_KEYS="$KEYS" PORT="$port" RUN_SMOKE_ON_BOOT=false \
    node dist/index.js >"$LOGS/$port.log" 2>&1 &
  PIDS+=($!)
done
for port in "$PORT" "$PEER_PORT"; do
  for _ in $(seq 1 50); do
    curl -sf --noproxy 127.0.0.1 "http://127.0.0.1:$port/health/ready" >/dev/null && break
    sleep 0.3
  done
done
node scripts/lib/approval-use-proof.mjs || { tail -n 5 "$LOGS"/*.log; exit 1; }
