#!/usr/bin/env bash
# Replace the app data (schemas public + drizzle) with a backup dump, all or nothing. Runbook: docs/deploy/cicd.md §8.
#
#   DATABASE_URL=… scripts/backup/restore-db.sh <file.dump>
#
# Exit 0 only if everything below held; otherwise exit 1 and the database is unchanged:
#   1. before connecting: the dump has public tables AND a non-empty drizzle migration history;
#   2. one transaction (psql --single-transaction, ON_ERROR_STOP). Before dropping anything, follow pg_depend from
#      the objects to drop, as CASCADE would: anything reached that is not app-owned (a view, FK, column default,
#      trigger, extension … outside public/drizzle) aborts the restore and is listed;
#   3. drop the objects inside public (the schema itself, its grants and default privileges stay) and the drizzle
#      schema, so objects created after the backup cannot block the restore; load the dump;
#   4. publication membership of the replaced tables (e.g. Supabase realtime) is the database's, not the backup's: it is
#      recorded before and re-added after by table name (same column list / row filter);
#   5. before COMMIT: public tables = the dump's, migration rows = the dump's, and the catalog fingerprint of
#      everything outside the app schemas equals the one taken before (objects, dependencies on app objects,
#      publication membership, every ACL incl. column grants, default privileges, roles and memberships,
#      extensions, event triggers) — any difference is listed and rolls back. Rows of tables in other schemas
#      are not compared.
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
# TOC line: "<id>; <catalog> <oid> TABLE public <name, may contain spaces> <owner>"
tables="$(sed -nE 's/^[0-9]+; [0-9]+ [0-9]+ TABLE public (.+) [^ ]+$/\1/p' "$work/toc" | LC_ALL=C sort)"
[[ -n "$tables" ]] || fail "$dump has no public tables — not an app backup"
grep -Eq '^[0-9]+; [0-9]+ [0-9]+ TABLE DATA drizzle __drizzle_migrations ' "$work/toc" \
  || fail "$dump has no drizzle migration history — not a complete app backup (needs --schema=public --schema=drizzle)"
# Leave out: schema public itself (kept with its ACL and default privileges) and publication membership (step 4).
grep -Ev '^[0-9]+; [0-9]+ [0-9]+ (SCHEMA - public |COMMENT - SCHEMA public |PUBLICATION TABLE |PUBLICATION TABLES IN SCHEMA )' "$work/toc" >"$work/list"
pg_restore --no-owner --no-privileges --use-list="$work/list" --file="$work/restore.sql" "$dump" || fail "cannot read $dump"
migrations="$(awk '/^COPY drizzle\.__drizzle_migrations /{on=1; next} on && /^\\\.$/{on=0} on{n++} END{print n+0}' "$work/restore.sql")"
[[ "$migrations" -gt 0 ]] || fail "$dump has an empty migration history"
expected_tables="ARRAY[$(sed "s/'/''/g; s/.*/'&'/" <<<"$tables" | paste -sd, -)]::text[]"

others="n.nspname NOT IN ('public', 'drizzle', 'pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp)'"
# Everything outside the app schemas that the restore must leave as it was, one line per fact (names, not OIDs).
fingerprint="
  SELECT 'depends: ' || pg_describe_object(d.classid, d.objid, d.objsubid) || ' -> ' || pg_describe_object(d.refclassid, d.refobjid, d.refobjsubid)
  FROM pg_depend d
  WHERE d.classid <> 0 AND d.deptype <> 'e' AND d.classid <> 'pg_publication_rel'::regclass
    AND pg_temp.app_owned(d.refclassid, d.refobjid, d.refobjsubid) AND NOT pg_temp.app_owned(d.classid, d.objid, d.objsubid)
  UNION ALL SELECT 'publication ' || pub || ': ' || nsp || '.' || tbl || coalesce(' (' || cols || ')', '') || coalesce(' WHERE ' || filt, '') FROM pg_temp.restore_publications_now()
  UNION ALL SELECT 'object: ' || pg_describe_object('pg_class'::regclass, c.oid, 0) || coalesce(' acl ' || c.relacl::text, '') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE $others
  UNION ALL SELECT 'column acl: ' || a.attrelid::regclass || '.' || quote_ident(a.attname) || ' ' || a.attacl::text FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE a.attacl IS NOT NULL AND $others
  UNION ALL SELECT 'object: ' || p.oid::regprocedure || coalesce(' acl ' || p.proacl::text, '') FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE $others
  UNION ALL SELECT 'object: type ' || t.oid::regtype || coalesce(' acl ' || t.typacl::text, '') FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE $others
  UNION ALL SELECT 'schema: ' || quote_ident(nspname) || ' acl ' || coalesce(nspacl::text, '(default)') FROM pg_namespace WHERE nspname !~ '^pg_(toast|temp)' AND nspname <> 'drizzle'
  UNION ALL SELECT 'default privileges: ' || defaclrole::regrole || ' in ' || coalesce(defaclnamespace::regnamespace::text, '(all)') || ' on ' || defaclobjtype::text || ' ' || defaclacl::text FROM pg_default_acl
  UNION ALL SELECT 'database acl: ' || coalesce(datacl::text, '(default)') FROM pg_database WHERE datname = current_database()
  UNION ALL SELECT 'language: ' || lanname || ' acl ' || coalesce(lanacl::text, '(default)') FROM pg_language
  UNION ALL SELECT 'fdw: ' || fdwname || ' acl ' || coalesce(fdwacl::text, '(default)') FROM pg_foreign_data_wrapper
  UNION ALL SELECT 'server: ' || srvname || ' acl ' || coalesce(srvacl::text, '(default)') FROM pg_foreign_server
  UNION ALL SELECT 'large object: ' || oid || ' acl ' || coalesce(lomacl::text, '(default)') FROM pg_largeobject_metadata
  UNION ALL SELECT 'parameter: ' || parname || ' acl ' || coalesce(paracl::text, '(default)') FROM pg_parameter_acl
  UNION ALL SELECT 'role: ' || rolname || ' ' || concat_ws(',', rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls) FROM pg_roles
  UNION ALL SELECT 'member: ' || roleid::regrole || ' -> ' || member::regrole || ' ' || admin_option FROM pg_auth_members
  UNION ALL SELECT 'extension: ' || extname || ' ' || extversion FROM pg_extension
  UNION ALL SELECT 'event trigger: ' || evtname || ' ' || evtevent || ' ' || evtfoid::regprocedure || ' ' || evtenabled::text || coalesce(' ' || evttags::text, '') FROM pg_event_trigger"

{
  echo "SET client_min_messages = warning;"
  cat <<'SQL'
-- App-owned: in schema public/drizzle (or one of those schemas), or owned (auto/internal dependency) only by
-- app-owned objects — toast tables, rules of app views, defaults of app columns.
CREATE FUNCTION pg_temp.app_owned(c oid, o oid, s int) RETURNS boolean LANGUAGE plpgsql STABLE AS $f$
BEGIN
  IF (pg_identify_object(c, o, s)).schema IN ('public', 'drizzle')
     OR (c = 'pg_namespace'::regclass AND o IN (SELECT oid FROM pg_namespace WHERE nspname IN ('public', 'drizzle'))) THEN
    RETURN true;
  END IF;
  RETURN EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = c AND d.objid = o AND d.objsubid IN (0, s) AND d.deptype IN ('a', 'i'))
     AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = c AND d.objid = o AND d.objsubid IN (0, s) AND d.deptype IN ('a', 'i')
                     AND NOT pg_temp.app_owned(d.refclassid, d.refobjid, d.refobjsubid));
END $f$;

-- Publication membership of every table the restore replaces (public and drizzle), with column list and row filter.
CREATE FUNCTION pg_temp.restore_publications_now() RETURNS TABLE (pub text, nsp text, tbl text, cols text, filt text) LANGUAGE sql STABLE AS $f$
  SELECT p.pubname::text, n.nspname::text, c.relname::text,
         CASE WHEN r.prattrs IS NOT NULL THEN (SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = r.prrelid AND a.attnum = ANY (r.prattrs)) END,
         pg_get_expr(r.prqual, r.prrelid)
  FROM pg_publication_rel r JOIN pg_publication p ON p.oid = r.prpubid JOIN pg_class c ON c.oid = r.prrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('public', 'drizzle')
$f$;
CREATE TEMP TABLE restore_publications ON COMMIT DROP AS SELECT * FROM pg_temp.restore_publications_now();

-- What the restore removes: every object in public that is not an extension member or owned by another object
-- (column sequences, indexes, partitions, range constructors go with their owner), and schema drizzle.
CREATE TEMP TABLE restore_roots ON COMMIT DROP AS
  SELECT 'pg_class'::regclass AS classid, c.oid AS objid, CASE WHEN c.relkind IN ('v', 'm') THEN 1 ELSE 2 END AS ord,
         format('DROP %s IF EXISTS %I.%I CASCADE',
           CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END,
           n.nspname, c.relname) AS q
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND NOT c.relispartition
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('e', 'a', 'i'))
  UNION ALL
  SELECT 'pg_proc'::regclass, p.oid, 3, format('DROP ROUTINE IF EXISTS %s CASCADE', p.oid::regprocedure)
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype IN ('e', 'i'))
  UNION ALL
  SELECT 'pg_type'::regclass, t.oid, 4, format('DROP TYPE IF EXISTS %I.%I CASCADE', n.nspname, t.typname)
  FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
  WHERE n.nspname = 'public' AND (t.typtype IN ('e', 'd', 'r') OR (t.typtype = 'c' AND (SELECT relkind FROM pg_class WHERE oid = t.typrelid) = 'c'))
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype IN ('e', 'i'))
  UNION ALL
  SELECT 'pg_namespace'::regclass, oid, 5, 'DROP SCHEMA IF EXISTS drizzle CASCADE' FROM pg_namespace WHERE nspname = 'drizzle';

-- Step 2, before anything is dropped: everything CASCADE would reach (pg_depend, any catalog, recursively).
DO $boundary$
DECLARE lost text;
BEGIN
  WITH RECURSIVE reach(classid, objid, objsubid) AS (
    SELECT classid, objid, 0 FROM pg_temp.restore_roots
    UNION
    SELECT d.classid, d.objid, d.objsubid FROM pg_depend d JOIN reach r ON d.refclassid = r.classid AND d.refobjid = r.objid
    WHERE d.deptype <> 'e'
  )
  SELECT string_agg(DISTINCT pg_describe_object(r.classid, r.objid, r.objsubid), '; ') INTO lost FROM reach r
  WHERE r.classid <> 'pg_publication_rel'::regclass   -- step 4 re-adds these
    AND NOT pg_temp.app_owned(r.classid, r.objid, r.objsubid);
  IF lost IS NOT NULL THEN
    RAISE EXCEPTION 'objects outside public/drizzle depend on app objects and would be removed: %', lost
      USING HINT = 'Nothing changed. Drop or rebuild those objects deliberately, then restore again.';
  END IF;
END $boundary$;
SQL
  echo "CREATE TEMP TABLE restore_fingerprint ON COMMIT DROP AS SELECT k FROM ($fingerprint) f(k);"
  cat <<'SQL'
DO $drop$
DECLARE r record;
BEGIN
  FOR r IN SELECT q FROM pg_temp.restore_roots ORDER BY ord LOOP EXECUTE r.q; END LOOP;
END $drop$;
SQL
  # pg_restore 17 writes `SET transaction_timeout = 0;`, which servers before 17 reject; it is the default anyway.
  sed '/^SET transaction_timeout = 0;$/d' "$work/restore.sql"
  cat <<SQL
SET client_min_messages = warning;
DO \$republish\$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM pg_temp.restore_publications LOOP
    EXECUTE format('ALTER PUBLICATION %I ADD TABLE %I.%I%s%s', r.pub, r.nsp, r.tbl, coalesce(' (' || r.cols || ')', ''), coalesce(' WHERE (' || r.filt || ')', ''));
  END LOOP;
END \$republish\$;
DO \$verify\$
DECLARE got text[]; n int; diff text;
BEGIN
  SELECT coalesce(array_agg(tablename::text ORDER BY tablename COLLATE "C"), '{}') INTO got FROM pg_catalog.pg_tables WHERE schemaname = 'public';
  IF got IS DISTINCT FROM $expected_tables THEN
    RAISE EXCEPTION 'restored public tables % differ from the dump %', got, $expected_tables;
  END IF;
  SELECT count(*) INTO n FROM drizzle.__drizzle_migrations;
  IF n <> $migrations THEN RAISE EXCEPTION 'restored % migration rows, the dump has $migrations', n; END IF;
  WITH now(k) AS ($fingerprint)
  SELECT string_agg(k, '; ' ORDER BY k) INTO diff FROM (
    (SELECT 'lost ' || k FROM (SELECT k FROM pg_temp.restore_fingerprint EXCEPT SELECT k FROM now) a(k))
    UNION ALL
    (SELECT 'new ' || k FROM (SELECT k FROM now EXCEPT SELECT k FROM pg_temp.restore_fingerprint) b(k))
  ) x(k);
  IF diff IS NOT NULL THEN
    RAISE EXCEPTION 'state outside public/drizzle changed during the restore: %', diff USING HINT = 'Nothing changed.';
  END IF;
END \$verify\$;
SQL
} | psql -X -q -v ON_ERROR_STOP=1 --single-transaction --dbname="$DATABASE_URL" >/dev/null \
  || fail "restore rolled back — database unchanged"

echo "restore: ok $(basename "$dump") — public tables: $(wc -l <<<"$tables" | tr -d ' '), migrations: $migrations (checked before commit)"
