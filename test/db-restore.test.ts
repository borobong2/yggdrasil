import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { dropScratch, tolerateScratchDrop } from './scratch-db.js';
import { expect, it } from 'vitest';

// scripts/backup/restore-db.sh (runbook docs/deploy/cicd.md §8) against a scratch database on the test server:
// a backup restores even after objects were created since; an incomplete dump, a dump that fails half-way and
// objects outside the app schemas that depend on app objects all stop the restore with the database unchanged.
const run = promisify(execFile);
const PATH = ['/opt/homebrew/opt/libpq/bin', '/usr/local/opt/libpq/bin', process.env.PATH].join(':');
const hasTools = ['pg_dump', 'pg_restore', 'psql'].every((tool) => spawnSync(tool, ['--version'], { env: { ...process.env, PATH } }).status === 0);

it.skipIf(!hasTools && !process.env.CI)('restore-db.sh replaces app data with the dump, whatever was created after it, all or nothing', async () => {
  const admin = new Pool({ connectionString: process.env.DATABASE_URL });
  const name = `yggdrasil_test_restore_${crypto.randomUUID().slice(0, 8)}`;
  const url = Object.assign(new URL(process.env.DATABASE_URL!), { pathname: `/${name}` }).toString();
  await admin.query(`CREATE DATABASE ${name}`);
  const db = tolerateScratchDrop(new Pool({ connectionString: url }));
  const dir = mkdtempSync(join(tmpdir(), 'yg-restore-'));
  const env = { ...process.env, PATH, DATABASE_URL: url };
  const one = async (sql: string) => (await db.query(sql)).rows[0];
  try {
    await db.query('GRANT USAGE ON SCHEMA public TO PUBLIC');
    await migrate(drizzle(db), { migrationsFolder: 'drizzle' });
    const marker = crypto.randomUUID();
    await db.query('INSERT INTO app_owners (owner_id) VALUES ($1)', [marker]);
    await db.query('CREATE TABLE "spaced name" (id int)'); // TOC names may contain spaces
    const migrations = (await one('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).n;
    const dump = join(dir, 'backup.dump');
    await run('pg_dump', ['--format=custom', '-Z0', '--no-owner', '--no-privileges', '--schema=public', '--schema=drizzle', `--dbname=${url}`, `--file=${dump}`], { env });

    // After the backup: a new table, a new column and a new row (the case where `pg_restore --clean` fails).
    await db.query('CREATE TABLE post_backup_feature (id int); ALTER TABLE app_owners ADD COLUMN post_backup int');
    await db.query('INSERT INTO app_owners (owner_id) VALUES ($1)', [crypto.randomUUID()]);
    const acl = await one(`SELECT nspacl::text AS acl FROM pg_namespace WHERE nspname = 'public'`);
    const restored = await run('bash', [resolve('scripts/backup/restore-db.sh'), dump], { env });
    expect(restored.stdout).toMatch(/restore: ok backup\.dump — public tables: \d+, migrations: \d+/);
    expect(await one(`SELECT to_regclass('public.post_backup_feature') IS NULL AS gone, to_regclass('public."spaced name"') IS NOT NULL AS spaced`)).toEqual({ gone: true, spaced: true });
    expect(await one(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'app_owners' AND column_name = 'post_backup'`)).toEqual({ n: 0 });
    expect((await db.query('SELECT owner_id FROM app_owners')).rows).toEqual([{ owner_id: marker }]);
    expect(await one('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).toEqual({ n: migrations });
    expect(await one(`SELECT nspacl::text AS acl FROM pg_namespace WHERE nspname = 'public'`)).toEqual(acl); // schema grants kept

    const restore = (file: string) => run('bash', [resolve('scripts/backup/restore-db.sh'), file], { env }).catch((error) => error);

    // A public-only dump (no migration history) is refused before anything is touched.
    const publicOnly = join(dir, 'public-only.dump');
    await run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--schema=public', `--dbname=${url}`, `--file=${publicOnly}`], { env });
    await db.query('CREATE TABLE keep_me (id int)');
    const incomplete = await restore(publicOnly);
    expect(incomplete.code).toBe(1);
    expect(incomplete.stderr).toContain('has no drizzle migration history');
    expect(incomplete.stdout).not.toContain('restore: ok');
    expect(await one(`SELECT to_regclass('public.keep_me') IS NOT NULL AS kept, to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS history`)).toEqual({ kept: true, history: true });

    // A view in another schema that reads an app table: CASCADE would delete it, so the restore aborts and names it.
    await db.query('CREATE SCHEMA outside_app; CREATE VIEW outside_app.owner_view AS SELECT owner_id FROM public.app_owners');
    const dependent = await restore(dump);
    expect(dependent.code).toBe(1);
    expect(dependent.stderr).toContain('objects outside public/drizzle depend on app objects and would be removed:');
    expect(dependent.stderr).toContain('view outside_app.owner_view');
    expect(dependent.stderr).toContain('restore: FAIL restore rolled back — database unchanged');
    expect(await one(`SELECT to_regclass('outside_app.owner_view') IS NOT NULL AS view, to_regclass('public.keep_me') IS NOT NULL AS kept`)).toEqual({ view: true, kept: true });
    await db.query('DROP SCHEMA outside_app CASCADE');

    // A dependency that is not an object of another schema: a column default there using a public sequence.
    await db.query(`CREATE SEQUENCE public.verify_seq; CREATE SCHEMA outside_app;
      CREATE TABLE outside_app.audit (id bigint DEFAULT nextval('public.verify_seq'))`);
    const hidden = await restore(dump);
    expect(hidden.code).toBe(1);
    expect(hidden.stderr).toContain('default value for column id of table outside_app.audit');
    expect(await one(`SELECT pg_get_expr(adbin, adrelid) AS def FROM pg_attrdef WHERE adrelid = 'outside_app.audit'::regclass`)).toEqual({ def: `nextval('verify_seq'::regclass)` });
    await db.query('DROP SCHEMA outside_app CASCADE; DROP SEQUENCE public.verify_seq');

    // Publication membership (Supabase realtime) belongs to the database: kept across the restore for both replaced
    // schemas, with its column list and row filter.
    await db.query(`CREATE PUBLICATION restore_pub FOR TABLE public.app_owners (owner_id) WHERE (owner_id IS NOT NULL), drizzle.__drizzle_migrations WITH (publish = 'insert')`);
    const published = await restore(dump);
    expect(published.stdout).toContain('restore: ok');
    expect((await db.query(`SELECT schemaname, tablename, attnames::text AS cols, rowfilter FROM pg_publication_tables WHERE pubname = 'restore_pub' ORDER BY schemaname`)).rows).toEqual([
      { schemaname: 'drizzle', tablename: '__drizzle_migrations', cols: '{id,hash,created_at}', rowfilter: null },
      { schemaname: 'public', tablename: 'app_owners', cols: '{owner_id}', rowfilter: '(owner_id IS NOT NULL)' },
    ]);
    await db.query('DROP PUBLICATION restore_pub');

    // Anything else outside the app schemas that changes while restoring (here an event trigger granting on another
    // schema during DDL, table-level or column-level) is caught by the before/after fingerprint and rolls back.
    await db.query('CREATE TABLE keep_me_2 (id int)');
    for (const [grant, expected] of [['GRANT SELECT ON outside_app.t TO PUBLIC', 'object: table outside_app.t'], ['GRANT SELECT (a) ON outside_app.t TO PUBLIC', 'column acl: outside_app.t.a']]) {
      await db.query(`CREATE SCHEMA outside_app; CREATE TABLE outside_app.t (a int);
        CREATE FUNCTION outside_app.on_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN
          IF EXISTS (SELECT 1 FROM pg_event_trigger_ddl_commands() WHERE schema_name = 'public')
             AND NOT has_column_privilege('public', 'outside_app.t', 'a', 'SELECT') THEN ${grant}; END IF; END $$;
        CREATE EVENT TRIGGER restore_side_effect ON ddl_command_end EXECUTE FUNCTION outside_app.on_ddl()`);
      const changed = await restore(dump);
      expect(changed.code).toBe(1);
      expect(changed.stderr).toContain('state outside public/drizzle changed during the restore:');
      expect(changed.stderr).toContain(expected);
      expect(await one(`SELECT to_regclass('public.keep_me_2') IS NOT NULL AS kept, has_column_privilege('public', 'outside_app.t', 'a', 'SELECT') AS granted`)).toEqual({ kept: true, granted: false });
      await db.query('DROP EVENT TRIGGER restore_side_effect; DROP SCHEMA outside_app CASCADE');
    }

    // A dump that fails half-way through (bad row in the uncompressed data, after the schemas were dropped):
    // the single transaction rolls back and the database stays exactly as it was.
    const bytes = readFileSync(dump);
    const at = bytes.indexOf(marker);
    expect(at).toBeGreaterThan(0);
    bytes.write('z'.repeat(marker.length), at);
    writeFileSync(join(dir, 'broken.dump'), bytes);
    await db.query('CREATE TABLE IF NOT EXISTS keep_me (id int)');
    const broken = await restore(join(dir, 'broken.dump'));
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain('restore: FAIL restore rolled back — database unchanged');
    expect(await one(`SELECT to_regclass('public.keep_me') IS NOT NULL AS kept`)).toEqual({ kept: true });
    expect((await db.query('SELECT owner_id FROM app_owners')).rows).toEqual([{ owner_id: marker }]);
  } finally {
    await db.end();
    await dropScratch(admin, name);
    await admin.end();
  }
}, 120_000);
