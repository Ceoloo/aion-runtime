#!/usr/bin/env bash
set -euo pipefail
# Exact isolated local PG16 proof, no existing DB, credentials or network IdP.
# Run via reviewed disposable CI/scratch (non-root), after exact deps/build.
[[ $# == 2 ]] || { echo 'usage: bash scripts/run-assistant-disposable-proof.sh /trusted/pg16/bin /trusted/node22' >&2; exit 1; }
PG_BIN="$(realpath "$1")"
NODE="$(realpath "$2")"
[[ "$("$PG_BIN/postgres" --version)" =~ 'PostgreSQL) 16.' ]]
[[ "$("$NODE" --version)" =~ ^v22\. ]]
ROOT_PATH="$(cd -- "$(dirname -- "$0")/.." && pwd)"
umask 077
D="$(mktemp -d /tmp/aion-assistant-disposable.XXXXXXXX)"
mkdir -m700 "$D/socket"
export LD_LIBRARY_PATH="$(dirname "$PG_BIN")/lib"
STARTED=0
finish() {
  if [[ "$STARTED" == 1 ]]; then "$PG_BIN/pg_ctl" -D "$D/db" -m immediate -w stop >/dev/null; fi
  rm -rf -- "$D"
}
trap finish EXIT
"$PG_BIN/initdb" -D "$D/db" -U fixture_admin --auth-local=trust --auth-host=reject --no-locale >/dev/null
"$PG_BIN/pg_ctl" -D "$D/db" -l "$D/postgres.log" -o "-c listen_addresses= -k $D/socket -p 5432 -c unix_socket_permissions=0700" -w start >/dev/null || {
  sed -E 's#/tmp/aion-assistant-disposable\.[A-Za-z0-9]+#[fresh-fixture]#g' "$D/postgres.log"; exit 1;
}
STARTED=1
env -i PATH=/usr/bin:/bin ASSISTANT_DISPOSABLE_ROOT="$D" ASSISTANT_TEST_ONLY=1 \
  "$NODE" --test "$ROOT_PATH/scripts/lib/assistant-read-proof-postgres.integration.test.mjs"
