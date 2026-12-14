import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { dropScratch } from './scratch-db.js';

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
