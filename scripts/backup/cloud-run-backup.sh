#!/bin/sh
# Pre-deploy DB backup with a restore check. Runs as the Cloud Run Job `yggdrasil-backup` (image postgres:17-alpine,
# GCS bucket mounted at /backup, DATABASE_URL from Secret Manager); the deploy workflow starts it and waits.
# Also runnable locally for drills: DATABASE_URL=… BACKUP_DIR=… PG_BIN=<dir with initdb/pg_ctl/postgres> sh cloud-run-backup.sh
#
# Writes the dump to BACKUP_DIR only after it was restored into a throwaway local server and that copy matched the
# source (same public tables, same drizzle migration history). Any failure → non-zero exit, nothing written,
# and the deploy stops before a new revision (and its migrations) starts.
# shellcheck disable=SC2015 # `A && B || fail` is meant: fail when either part fails.
set -eu
umask 077

: "${DATABASE_URL:?DATABASE_URL is required}"
out_dir="${BACKUP_DIR:-/backup}"
bin="${PG_BIN:+$PG_BIN/}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
work="$(mktemp -d)"
dump="$work/yggdrasil-$stamp.dump"
sock="$work/sock"
pgdata="$work/pgdata"
port=55432

# initdb/postgres refuse to run as root (the job container's default user).
# The official image ships gosu or su-exec depending on its version.
as_pg() {
  if [ "$(id -u)" != 0 ]; then "$@"
  elif command -v gosu >/dev/null; then gosu postgres "$@"
  else su-exec postgres "$@"; fi
}
cleanup() { as_pg "${bin}pg_ctl" -D "$pgdata" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT
fail() { echo "backup: FAIL $*" >&2; exit 1; }

[ -d "$out_dir" ] || fail "BACKUP_DIR $out_dir does not exist"
# Same scope as scripts/backup/backup.sh: app data + migration journal. Supabase-managed schemas are not dumped.
pg_dump --format=custom --no-owner --no-privileges --schema=public --schema=drizzle --dbname="$DATABASE_URL" --file="$dump" \
  || fail "pg_dump"

mkdir -p "$sock"
[ "$(id -u)" != 0 ] || chown -R postgres "$work"
as_pg "${bin}initdb" -D "$pgdata" -U restore --auth=trust >/dev/null || fail "initdb"
as_pg "${bin}pg_ctl" -D "$pgdata" -w -l "$work/restore.log" -o "-p $port -k $sock -c listen_addresses=''" start >/dev/null || fail "restore server start"
local_db="host=$sock port=$port user=restore dbname=postgres"
# The dump recreates schema public itself, so restore into a server without one.
psql -X -q -v ON_ERROR_STOP=1 --dbname="$local_db" -c 'DROP SCHEMA public CASCADE' || fail "restore check: prepare"
pg_restore --exit-on-error --no-owner --no-privileges --dbname="$local_db" "$dump" || fail "restore check: pg_restore"

q() { psql -X -A -t -v ON_ERROR_STOP=1 --dbname="$1" -c "$2"; }
tables="SELECT coalesce(string_agg(tablename, ',' ORDER BY tablename), '') FROM pg_tables WHERE schemaname = 'public'"
migrations="SELECT count(*) || ':' || coalesce(max(created_at), 0) || ':' || coalesce(string_agg(hash, ',' ORDER BY id), '') FROM drizzle.__drizzle_migrations"
src_tables="$(q "$DATABASE_URL" "$tables")" && got_tables="$(q "$local_db" "$tables")" || fail "restore check: table query"
src_migrations="$(q "$DATABASE_URL" "$migrations")" && got_migrations="$(q "$local_db" "$migrations")" || fail "restore check: migration query"
[ -n "$src_tables" ] && [ "$src_tables" = "$got_tables" ] || fail "restore check: public tables differ"
[ "${src_migrations%%:*}" -gt 0 ] && [ "$src_migrations" = "$got_migrations" ] || fail "restore check: migration history differs"

cp "$dump" "$out_dir/yggdrasil-$stamp.dump" || fail "copy to $out_dir"
echo "backup: ok yggdrasil-$stamp.dump ($(wc -c <"$dump" | tr -d ' ') bytes, restore-checked, ${src_migrations%%:*} migrations)"
