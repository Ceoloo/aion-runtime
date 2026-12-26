#!/usr/bin/env bash
# ============================================================================
# rehearse-data-upgrade.sh — try a Runtime/Data upgrade on a throwaway copy.
# ============================================================================
# Run on the Docker host that runs AION. Copies the live database into a
# temporary Postgres container, upgrades the copy, checks it, boots the new and
# the previous Runtime against it, then deletes everything.
#
# The live database is only read (one pg_dump, the same as a backup). The copy
# lives in memory, has no network at all, and is removed on exit, so neither
# Runtime can reach a CRM, a webhook or the live database.
#
# Usage:
#   NEW_IMAGE=ghcr.io/ceoloo/aion-runtime:<sha> scripts/ops/rehearse-data-upgrade.sh
# Optional:
#   OLD_IMAGE   previous Runtime (default: the image the live container runs)
#   LIVE_PG     live Postgres container (default: aion-postgres-1)
#   PG_IMAGE    default postgres:16-alpine     COPY_SIZE  default 1g (memory)
# Exit code 0 only when every check passes.
set -uo pipefail
umask 077

: "${NEW_IMAGE:?set NEW_IMAGE to the exact Runtime image to rehearse}"
case "${NEW_IMAGE}" in *:latest) echo "refusing :latest; pin a commit or digest" >&2; exit 2 ;; esac
LIVE_PG="${LIVE_PG:-aion-postgres-1}"
PG_IMAGE="${PG_IMAGE:-postgres:16-alpine}"
COPY_SIZE="${COPY_SIZE:-1g}"
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
CHECKS="${HERE}/../fixtures/phase1-runtime-candidate-acl.sql"
[ -s "${CHECKS}" ] || { echo "missing ${CHECKS}" >&2; exit 2; }

if [ -z "${OLD_IMAGE:-}" ]; then
  live_rt="$(docker ps -q --filter label=com.docker.compose.service=aion-runtime | head -n1)"
  [ -n "${live_rt}" ] && OLD_IMAGE="$(docker inspect -f '{{.Image}}' "${live_rt}")"
fi
: "${OLD_IMAGE:?could not find the running Runtime; set OLD_IMAGE}"

COPY="aion-upgrade-rehearsal-$$"
RT="${COPY}-runtime"
WORK="$(mktemp -d)"
PW="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
FAILED=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; FAILED=$((FAILED + 1)); }
stop() { fail "$*"; exit 1; }
cleanup() {
  docker rm -fv "${RT}" "${COPY}" >/dev/null 2>&1
  rm -rf "${WORK}"
  if [ "${FAILED}" = 0 ] && [ "${DONE:-0}" = 1 ]; then echo "RESULT: rehearsal passed; the copy is deleted"; exit 0; fi
  echo "RESULT: rehearsal FAILED (${FAILED}); the copy is deleted, the live system was not changed"; exit 1
}
trap cleanup EXIT
trap 'fail interrupted; exit 1' INT TERM HUP

live() { docker exec "${LIVE_PG}" "$@"; }
sql() { docker exec -i "${COPY}" psql -h 127.0.0.1 -U postgres -d aion_data -v ON_ERROR_STOP=1 -qAt "$@"; }
migrate() { # $1 = image; prints the final log lines, returns the job's exit code
  docker run --rm --name "${RT}" --network "container:${COPY}" --memory 512m --cpus 1 \
    -e DATABASE_SSL=false -e AION_ENVIRONMENT=staging \
    -e MIGRATION_DATABASE_URL="postgresql://aion_migrator:${PW}@127.0.0.1:5432/aion_data" \
    "$1" node dist/migrate.js > "${WORK}/migrate.log" 2>&1
}
works() { # $1 = image; true when the Runtime is ready AND can save, run and approve real commands
  # Readiness alone is not enough: a Runtime older than tenant row security is
  # "ready" on an upgraded database but cannot save an execution.
  docker rm -fv "${RT}" >/dev/null 2>&1
  docker run -d --name "${RT}" --network "container:${COPY}" --memory 512m --cpus 1 \
    -e DATABASE_SSL=false -e AION_ENVIRONMENT=local -e AION_AUTH_MODE=open -e PORT=8080 -e GHL_BACKEND=fake -e RUN_SMOKE_ON_BOOT=false \
    -e DATABASE_URL="postgresql://aion_app:${PW}@127.0.0.1:5432/aion_data" \
    "$1" node dist/index.js >/dev/null || return 1
  local i ready=0
  for i in $(seq 1 30); do
    docker exec "${RT}" node -e "fetch('http://127.0.0.1:8080/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1 && { ready=1; break; }
    sleep 1
  done
  [ "${ready}" = 1 ] || { echo "      never became ready:"; docker logs --tail 3 "${RT}" 2>&1 | cut -c1-300; return 1; }
  docker exec -e PROOF_MODE=full -e AION_RUNTIME_URL=http://127.0.0.1:8080 \
    "${RT}" node dist/mission001-proof-matrix.js > "${WORK}/proof.log" 2>&1 && return 0
  echo "      ready, but real commands failed: $(grep -m1 -E 'FAIL|fatal' "${WORK}/proof.log" | cut -c1-200)"
  return 1
}
tables() { # one line per table: name, a tab, then its columns (so new columns do not count as changed data)
  sql -F $'\t' -c "SELECT format('%I.%I', n.nspname, c.relname), string_agg(format('%I', a.attname), ',' ORDER BY a.attnum)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE c.relkind = 'r' AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema' AND c.relname <> 'schema_migrations'
    GROUP BY 1 ORDER BY 1"
}
fingerprint() { # row count and content checksum of the listed columns of every table in $1
  local t cols
  while IFS=$'\t' read -r t cols; do
    printf '%s %s\n' "$t" "$(sql -c "SELECT count(*) || ' ' || coalesce(md5(string_agg(h, '' ORDER BY h)), '-') FROM (SELECT md5(ROW(${cols})::text) AS h FROM ${t}) s" </dev/null || echo unreadable)"
  done < "$1"
}

echo "new Runtime: ${NEW_IMAGE}"
echo "old Runtime: ${OLD_IMAGE}"
for i in "${PG_IMAGE}" "${NEW_IMAGE}" "${OLD_IMAGE}"; do
  docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i" >/dev/null || stop "image not available: $i"
done
live pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 || stop "live Postgres container ${LIVE_PG} is not ready"

# ── 1. Copy ────────────────────────────────────────────────────────────────
docker run -d --name "${COPY}" --network none --memory 1536m --cpus 1 \
  --tmpfs "/var/lib/postgresql/data:rw,size=${COPY_SIZE}" \
  -e POSTGRES_PASSWORD="${PW}" "${PG_IMAGE}" >/dev/null || stop "could not start the copy"
# TCP, not the socket: the image's temporary init server only uses the socket.
for i in $(seq 1 60); do docker exec "${COPY}" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break; sleep 1; done
docker exec "${COPY}" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 || stop "the copy never became ready"

# Every live role name (no passwords) so ownership and grants restore exactly.
live psql -U postgres -d aion_data -qAtc "SELECT format('CREATE ROLE %I;', rolname) FROM pg_roles WHERE rolname !~ '^pg_' AND rolname <> 'postgres'" > "${WORK}/roles.sql" \
  && [ -s "${WORK}/roles.sql" ] || stop "could not read the live role names"
{ cat "${WORK}/roles.sql"
  echo "ALTER ROLE aion_migrator LOGIN PASSWORD '${PW}'; ALTER ROLE aion_app LOGIN PASSWORD '${PW}';"
  echo "CREATE DATABASE aion_data OWNER aion_migrator;"
} | docker exec -i "${COPY}" psql -h 127.0.0.1 -U postgres -v ON_ERROR_STOP=1 -q || stop "could not prepare the copy"
live pg_dump -U postgres -d aion_data -F c | docker exec -i "${COPY}" pg_restore -h 127.0.0.1 -U postgres -d aion_data --exit-on-error \
  || stop "copying the live database failed"
tables > "${WORK}/tables"
[ -s "${WORK}/tables" ] || stop "the copy has no tables"
fingerprint "${WORK}/tables" > "${WORK}/before"
before="$(sql -c 'SELECT count(*) FROM schema_migrations')"
pass "copied the live database: $(wc -l < "${WORK}/tables") tables, ${before} migrations"

# ── 2. Upgrade ─────────────────────────────────────────────────────────────
t0="$(date +%s)"
migrate "${NEW_IMAGE}" || { tail -n 3 "${WORK}/migrate.log" | cut -c1-400; stop "the upgrade failed"; }
after="$(sql -c 'SELECT count(*) FROM schema_migrations')"
pass "upgraded in $(( $(date +%s) - t0 ))s: ${before} -> ${after} migrations"
migrate "${NEW_IMAGE}" && [ "$(sql -c 'SELECT count(*) FROM schema_migrations')" = "${after}" ] \
  && pass "running it again changes nothing" || fail "a second run failed or applied something"

# ── 3. Check ───────────────────────────────────────────────────────────────
fingerprint "${WORK}/tables" > "${WORK}/after"
if diff "${WORK}/before" "${WORK}/after" > "${WORK}/diff"; then
  pass "every existing row is unchanged"
else
  fail "existing data changed in: $(sed -n 's/^< \([^ ]*\).*/\1/p' "${WORK}/diff" | tr '\n' ' ')"
fi
sql < "${CHECKS}" >/dev/null && pass "migration checksums and permissions are exactly as expected" || fail "migration checksum or permission check"
works "${NEW_IMAGE}" && pass "new Runtime saves, runs and approves commands on the upgraded copy" || fail "new Runtime does not work on the upgraded copy"

# ── 4. Roll back ───────────────────────────────────────────────────────────
works "${OLD_IMAGE}" && pass "previous Runtime saves, runs and approves commands on the upgraded copy" \
  || fail "NO WAY BACK by image: the previous Runtime does not work on the upgraded copy"
docker rm -fv "${RT}" >/dev/null 2>&1
if migrate "${OLD_IMAGE}"; then
  if sql < "${CHECKS}" >/dev/null 2>&1; then
    pass "previous Runtime's own migrate step keeps permissions correct"
  else
    echo "NOTE  previous Runtime's migrate step loosens permissions; after such a rollback, rerun the new image's migrate step"
  fi
  migrate "${NEW_IMAGE}" && sql < "${CHECKS}" >/dev/null && pass "rerunning the new migrate step restores permissions" || fail "permissions were not restored"
else
  echo "NOTE  previous Runtime's migrate step refuses the upgraded database, so redeploying the old version cannot roll back"
  tail -n 1 "${WORK}/migrate.log" | cut -c1-300
fi
DONE=1
