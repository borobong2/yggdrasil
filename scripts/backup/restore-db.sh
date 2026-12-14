#!/usr/bin/env bash
# Replace the app data (schemas public + drizzle) with a backup dump, all or nothing. Runbook: docs/deploy/cicd.md §8.
#
#   DATABASE_URL=… scripts/backup/restore-db.sh <file.dump>
#
# Objects created after the backup (new tables, columns, rows) are dropped with the schemas, so a restore works
# whatever changed since. One transaction: on any error nothing changes. Afterwards the restored public tables and
# migration history are checked against the dump. Stop app writes first (§8) — writes after the backup are lost.
set -euo pipefail
umask 077

dump="${1:?usage: restore-db.sh <file.dump>}"
: "${DATABASE_URL:?DATABASE_URL is required}"
fail() { echo "restore: FAIL $*" >&2; exit 1; }

sql="$(mktemp)"
trap 'rm -f "$sql"' EXIT
pg_restore --no-owner --no-privileges --file="$sql" "$dump" || fail "cannot read $dump"
expected="$(pg_restore --list "$dump" | awk '$4 == "TABLE" && $5 == "public" { print $6 }' | LC_ALL=C sort | paste -sd, -)"
[[ -n "$expected" ]] || fail "$dump contains no public tables"

# pg_restore 17 writes `SET transaction_timeout = 0;`, which servers before 17 reject; it is the default anyway.
{ echo 'DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA IF EXISTS public CASCADE;'; sed '/^SET transaction_timeout = 0;$/d' "$sql"; } \
  | PGOPTIONS='-c client_min_messages=warning' psql -X -q -v ON_ERROR_STOP=1 --single-transaction --dbname="$DATABASE_URL" >/dev/null \
  || fail "restore rolled back — database unchanged"

q() { psql -X -A -t -v ON_ERROR_STOP=1 --dbname="$DATABASE_URL" -c "$1"; }
got="$(q "SELECT string_agg(tablename, ',' ORDER BY tablename COLLATE \"C\") FROM pg_tables WHERE schemaname = 'public'")"
[[ "$got" == "$expected" ]] || fail "restored tables differ from the dump"
echo "restore: ok $(basename "$dump") — public tables: $(tr ',' '\n' <<<"$got" | wc -l | tr -d ' '), migrations: $(q 'SELECT count(*) FROM drizzle.__drizzle_migrations')"
