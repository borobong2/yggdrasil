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
// a backup restores even after objects were created since, and a broken dump changes nothing.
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
    const restored = await run('bash', [resolve('scripts/backup/restore-db.sh'), dump], { env });
    expect(restored.stdout).toMatch(/restore: ok backup\.dump — public tables: \d+, migrations: \d+/);
    expect(await one(`SELECT to_regclass('public.post_backup_feature') IS NULL AS gone`)).toEqual({ gone: true });
    expect(await one(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'app_owners' AND column_name = 'post_backup'`)).toEqual({ n: 0 });
    expect((await db.query('SELECT owner_id FROM app_owners')).rows).toEqual([{ owner_id: marker }]);
    expect(await one('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).toEqual({ n: migrations });

    // A dump that fails half-way through (bad row in the uncompressed data, after the schemas were dropped):
    // the single transaction rolls back and the database stays exactly as it was.
    const bytes = readFileSync(dump);
    const at = bytes.indexOf(marker);
    expect(at).toBeGreaterThan(0);
    bytes.write('z'.repeat(marker.length), at);
    writeFileSync(join(dir, 'broken.dump'), bytes);
    await db.query('CREATE TABLE keep_me (id int)');
    const broken = await run('bash', [resolve('scripts/backup/restore-db.sh'), join(dir, 'broken.dump')], { env }).catch((error) => error);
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
