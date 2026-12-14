#!/usr/bin/env bash
# Replace the app data (schemas public + drizzle) with a backup dump, all or nothing. Runbook: docs/deploy/cicd.md §8.
#
#   DATABASE_URL=… scripts/backup/restore-db.sh <file.dump>
#
# Exit 0 only if everything below held; otherwise exit 1 and the database is unchanged:
#   1. before connecting: the dump has public tables AND a non-empty drizzle migration history;
#   2. in one transaction (psql --single-transaction, ON_ERROR_STOP): drop the objects inside public (the schema
#      itself, its grants and default privileges stay) and the drizzle schema, so objects created after the
#      backup cannot block the restore;
#   3. nothing outside public/drizzle may disappear with them (a view, FK, trigger or policy elsewhere that depends
#      on app objects): CASCADE never reaches past the app schemas — the restore aborts and lists those objects;
#   4. load the dump, then before COMMIT: public tables = the dump's, migration rows = the dump's.
# A dump with fewer migrations than the database is allowed on purpose: undoing a bad migration is a reason to
# restore. Stop app writes first (§8) — writes after the backup are lost.
set -euo pipefail
umask 077

dump="${1:?usage: restore-db.sh <file.dump>}"
: "${DATABASE_URL:?DATABASE_URL is required}"
fail() { echo "restore: FAIL $*" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
pg_restore --list "$dump" >"$work/toc" || fail "cannot read $dump"
tables="$(awk '$4 == "TABLE" && $5 == "public" { print $6 }' "$work/toc" | LC_ALL=C sort)"
[[ -n "$tables" ]] || fail "$dump has no public tables — not an app backup"
grep -Eq '^[0-9]+; [0-9]+ [0-9]+ TABLE DATA drizzle __drizzle_migrations ' "$work/toc" \
  || fail "$dump has no drizzle migration history — not a complete app backup (needs --schema=public --schema=drizzle)"
# Keep schema public itself (with its ACL and default privileges): leave its CREATE SCHEMA / COMMENT out.
grep -Ev '^[0-9]+; [0-9]+ [0-9]+ (SCHEMA - public|COMMENT - SCHEMA public) ' "$work/toc" >"$work/list"
pg_restore --no-owner --no-privileges --use-list="$work/list" --file="$work/restore.sql" "$dump" || fail "cannot read $dump"
migrations="$(awk '/^COPY drizzle\.__drizzle_migrations /{on=1; next} on && /^\\\.$/{on=0} on{n++} END{print n+0}' "$work/restore.sql")"
[[ "$migrations" -gt 0 ]] || fail "$dump has an empty migration history"
expected_tables="ARRAY[$(sed "s/'/''/g; s/.*/'&'/" <<<"$tables" | paste -sd, -)]::text[]"

# Objects outside the app schemas, by name. Snapshot before the drop, compared after it (same transaction).
others="n.nspname NOT IN ('public', 'drizzle', 'pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp)'"
outside="
  SELECT 'relation ' || c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE $others
  UNION ALL SELECT 'function ' || p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE $others
  UNION ALL SELECT 'type ' || t.oid::regtype FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE $others
  UNION ALL SELECT 'constraint ' || x.conname || ' on ' || coalesce(x.conrelid::regclass::text, x.contypid::regtype::text) FROM pg_constraint x JOIN pg_namespace n ON n.oid = x.connamespace WHERE $others
  UNION ALL SELECT 'trigger ' || t.tgname || ' on ' || t.tgrelid::regclass FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE $others
  UNION ALL SELECT 'policy ' || p.polname || ' on ' || p.polrelid::regclass FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE $others
  UNION ALL SELECT 'extension ' || extname FROM pg_extension"

{
  echo "SET client_min_messages = warning;"
  echo "CREATE TEMP TABLE restore_outside ON COMMIT DROP AS $outside;"
  # Drop what lives in public — not extension members, not objects owned by another (column sequences,
  # range constructors, partitions) — then the drizzle schema.
  cat <<'SQL'
DO $drop$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT format('DROP %s IF EXISTS %I.%I CASCADE',
             CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END,
             n.nspname, c.relname) AS q
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND NOT c.relispartition
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('e', 'a', 'i'))
    ORDER BY c.relkind IN ('v', 'm') DESC
  LOOP EXECUTE r.q; END LOOP;
  FOR r IN
    SELECT format('DROP ROUTINE IF EXISTS %s CASCADE', p.oid::regprocedure) AS q
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype IN ('e', 'i'))
  LOOP EXECUTE r.q; END LOOP;
  FOR r IN
    SELECT format('DROP TYPE IF EXISTS %I.%I CASCADE', n.nspname, t.typname) AS q
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND (t.typtype IN ('e', 'd', 'r') OR (t.typtype = 'c' AND (SELECT relkind FROM pg_class WHERE oid = t.typrelid) = 'c'))
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype IN ('e', 'i'))
  LOOP EXECUTE r.q; END LOOP;
END $drop$;
DROP SCHEMA IF EXISTS drizzle CASCADE;
SQL
  cat <<SQL
DO \$boundary\$
DECLARE lost text;
BEGIN
  SELECT string_agg(k, ', ' ORDER BY k) INTO lost FROM (SELECT * FROM pg_temp.restore_outside EXCEPT SELECT * FROM ($outside) now(k)) gone(k);
  IF lost IS NOT NULL THEN
    RAISE EXCEPTION 'objects outside public/drizzle depend on app objects and would be removed: %', lost
      USING HINT = 'Nothing changed. Drop or rebuild those objects deliberately, then restore again.';
  END IF;
END \$boundary\$;
SQL
  # pg_restore 17 writes `SET transaction_timeout = 0;`, which servers before 17 reject; it is the default anyway.
  sed '/^SET transaction_timeout = 0;$/d' "$work/restore.sql"
  cat <<SQL
DO \$verify\$
DECLARE got text[]; n int;
BEGIN
  SELECT coalesce(array_agg(tablename::text ORDER BY tablename COLLATE "C"), '{}') INTO got FROM pg_catalog.pg_tables WHERE schemaname = 'public';
  IF got IS DISTINCT FROM $expected_tables THEN
    RAISE EXCEPTION 'restored public tables % differ from the dump %', got, $expected_tables;
  END IF;
  SELECT count(*) INTO n FROM drizzle.__drizzle_migrations;
  IF n <> $migrations THEN RAISE EXCEPTION 'restored % migration rows, the dump has $migrations', n; END IF;
END \$verify\$;
SQL
} | psql -X -q -v ON_ERROR_STOP=1 --single-transaction --dbname="$DATABASE_URL" >/dev/null \
  || fail "restore rolled back — database unchanged"

echo "restore: ok $(basename "$dump") — public tables: $(wc -l <<<"$tables" | tr -d ' '), migrations: $migrations (checked before commit)"
