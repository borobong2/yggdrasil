import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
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
  const db = new Pool({ connectionString: url });
  const dir = mkdtempSync(join(tmpdir(), 'yg-restore-'));
  const env = { ...process.env, PATH, DATABASE_URL: url };
  const one = async (sql: string) => (await db.query(sql)).rows[0];
  try {
    await db.query('GRANT USAGE ON SCHEMA public TO PUBLIC');
    await migrate(drizzle(db), { migrationsFolder: 'drizzle' });
    const marker = crypto.randomUUID();
    await db.query('INSERT INTO app_owners (owner_id) VALUES ($1)', [marker]);
    const migrations = (await one('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).n;
    const dump = join(dir, 'backup.dump');
    await run('pg_dump', ['--format=custom', '-Z0', '--no-owner', '--no-privileges', '--schema=public', '--schema=drizzle', `--dbname=${url}`, `--file=${dump}`], { env });

    // After the backup: a new table, a new column and a new row (the case where `pg_restore --clean` fails).
    await db.query('CREATE TABLE post_backup_feature (id int); ALTER TABLE app_owners ADD COLUMN post_backup int');
    await db.query('INSERT INTO app_owners (owner_id) VALUES ($1)', [crypto.randomUUID()]);
    const acl = await one(`SELECT nspacl::text AS acl FROM pg_namespace WHERE nspname = 'public'`);
    const restored = await run('bash', [resolve('scripts/backup/restore-db.sh'), dump], { env });
    expect(restored.stdout).toMatch(/restore: ok backup\.dump — public tables: \d+, migrations: \d+/);
    expect(await one(`SELECT to_regclass('public.post_backup_feature') IS NULL AS gone`)).toEqual({ gone: true });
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
    expect(dependent.stderr).toContain('objects outside public/drizzle depend on app objects and would be removed: relation outside_app.owner_view');
    expect(dependent.stderr).toContain('restore: FAIL restore rolled back — database unchanged');
    expect(await one(`SELECT to_regclass('outside_app.owner_view') IS NOT NULL AS view, to_regclass('public.keep_me') IS NOT NULL AS kept`)).toEqual({ view: true, kept: true });
    await db.query('DROP SCHEMA outside_app CASCADE');

    // A dump that fails half-way through (bad row in the uncompressed data, after the schemas were dropped):
    // the single transaction rolls back and the database stays exactly as it was.
    const bytes = readFileSync(dump);
    const at = bytes.indexOf(marker);
    expect(at).toBeGreaterThan(0);
    bytes.write('z'.repeat(marker.length), at);
    writeFileSync(join(dir, 'broken.dump'), bytes);
    const broken = await restore(join(dir, 'broken.dump'));
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain('restore: FAIL restore rolled back — database unchanged');
    expect(await one(`SELECT to_regclass('public.keep_me') IS NOT NULL AS kept`)).toEqual({ kept: true });
    expect((await db.query('SELECT owner_id FROM app_owners')).rows).toEqual([{ owner_id: marker }]);
  } finally {
    await db.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  }
}, 120_000);
