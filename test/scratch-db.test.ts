import { Pool, type PoolClient } from 'pg';
import { expect, it } from 'vitest';
import { dropScratch, tolerateScratchDrop } from './scratch-db.js';

// Regression for the intermittent uncaught 57P01: closing a pool and dropping its database right away must not
// terminate the pool's still-closing connections.
it('dropScratch right after pool.end() never terminates the closing connections', async () => {
  const admin = new Pool({ connectionString: process.env.DATABASE_URL });
  const errors: unknown[] = [];
  const names: string[] = [];
  try {
    for (let round = 0; round < 20; round++) {
      const name = `yggdrasil_test_drop_${crypto.randomUUID().slice(0, 8)}`;
      names.push(name);
      await admin.query(`CREATE DATABASE ${name}`);
      const pool = new Pool({ connectionString: Object.assign(new URL(process.env.DATABASE_URL!), { pathname: `/${name}` }).toString(), max: 5 });
      pool.on('error', (error) => errors.push(error)); // count what would otherwise be an uncaught exception
      await Promise.all(Array.from({ length: 5 }, () => pool.query('SELECT 1')));
      await pool.end();
      await dropScratch(admin, name);
    }
    await new Promise((done) => setTimeout(done, 200)); // late FATAL messages would arrive here
    expect(errors).toEqual([]);
    const { rows } = await admin.query('SELECT count(*)::int AS n FROM pg_database WHERE datname = ANY ($1)', [names]);
    expect(rows[0].n).toBe(0);
  } finally {
    for (const name of names) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
}, 60_000);

// The wait is a wall-clock deadline, not a count of polls: with slow polls (each 120 ms of server time here) and a
// session that never leaves, dropScratch stops waiting on time, still sends the DROP (FORCE), and only then settles.
it('dropScratch keeps its wall-clock deadline when polls are slow and a session never leaves', async () => {
  const admin = new Pool({ connectionString: process.env.DATABASE_URL });
  const name = `yggdrasil_test_drop_${crypto.randomUUID().slice(0, 8)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = Object.assign(new URL(process.env.DATABASE_URL!), { pathname: `/${name}` }).toString();
  const stuck = tolerateScratchDrop(new Pool({ connectionString: url, idleTimeoutMillis: 0 }));
  try {
    await stuck.query('SELECT 1');
    const slow = async (client: PoolClient, db: string) =>
      (await client.query('SELECT pg_sleep(0.12), count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [db])).rows[0].n;
    const started = Date.now();
    await dropScratch(admin, name, { waitMs: 2_000, sessions: slow });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(2_000);
    expect(elapsed).toBeLessThan(3_500); // counting 40 polls of 50 ms instead would take ~6.8 s
    expect((await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount).toBe(0);
  } finally {
    await stuck.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
}, 30_000);

// A poll that fails (here a real statement timeout, 57014, after it lowered the limit) still ends in a DROP, and its
// error is reported, not swallowed.
it('dropScratch still drops when a session poll fails, and reports the poll error', async () => {
  const admin = new Pool({ connectionString: process.env.DATABASE_URL });
  const name = `yggdrasil_test_drop_${crypto.randomUUID().slice(0, 8)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  try {
    const failing = async (client: PoolClient) => {
      await client.query('SET statement_timeout = 100');
      await client.query('SELECT pg_sleep(1)');
      return 1;
    };
    const outcome = await dropScratch(admin, name, { sessions: failing }).then(() => undefined, (error) => error);
    expect(outcome).toMatchObject({ code: '57014' });
    expect((await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount).toBe(0);
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
}, 30_000);
