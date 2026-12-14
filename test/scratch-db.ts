import type { Pool, PoolClient } from 'pg';

// Throwaway databases created by tests (yggdrasil_test_*_<random>) on the shared test server.

// pool.end() resolves before its sockets are closed (pg-pool only *starts* client.end()). Dropping WITH (FORCE) in
// that window terminates our own closing backend: FATAL 57P01 reaches the pool's idle listener, the pool has no
// 'error' listener, and the test run dies with an uncaught exception. So wait until the database has no sessions
// left, then drop; FORCE only matters for a session that never went away.
export const SCRATCH_SESSION_WAIT_MS = 5_000;
// Server-side limit for each statement dropScratch sends (a poll, the DROP): a slow or stuck server ends the
// statement instead of the call hanging.
export const SCRATCH_STATEMENT_TIMEOUT_MS = 10_000;
// Upper bound for a whole dropScratch call: polling stops at the wall-clock deadline, the last poll and the DROP are
// each capped by statement_timeout. Callers size test/hook timeouts from this; nothing should cut a drop short.
export const SCRATCH_DROP_BUDGET_MS = SCRATCH_SESSION_WAIT_MS + 2 * SCRATCH_STATEMENT_TIMEOUT_MS + 1_000;

type SessionCount = (client: PoolClient, name: string) => Promise<number>;
const countSessions: SessionCount = async (client, name) =>
  (await client.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [name])).rows[0].n;

// The wait is a wall-clock deadline (poll round trips count). Whatever happens while waiting — deadline reached or a
// poll failing (e.g. statement timeout 57014) — the DROP is still sent. Settles only after the DROP finished or
// failed on the server, so the caller may close the admin pool right after; a poll or DROP error is rethrown then.
export async function dropScratch(admin: Pool, name: string, options: { waitMs?: number; sessions?: SessionCount } = {}) {
  const { waitMs = SCRATCH_SESSION_WAIT_MS, sessions = countSessions } = options;
  const deadline = Date.now() + waitMs;
  const limit = `SET statement_timeout = ${SCRATCH_STATEMENT_TIMEOUT_MS}`;
  const client = await admin.connect();
  const errors: unknown[] = [];
  try {
    try {
      await client.query(limit);
      while (Date.now() < deadline && (await sessions(client, name)) > 0) {
        await new Promise((done) => setTimeout(done, Math.min(50, Math.max(0, deadline - Date.now()))));
      }
    } catch (error) {
      errors.push(error); // stop waiting, drop anyway
    }
    try {
      await client.query(limit); // a failed or odd poll may have changed it
      await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    } catch (error) {
      errors.push(error);
    }
  } finally {
    client.release(errors.length > 0); // a connection that saw an error is discarded, not returned to the pool
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, `dropping ${name}`);
}

// A pool on a scratch database: the session terminations its own teardown may cause (57P01) are expected and
// ignored; any other idle-client error is rethrown so it still fails the run.
export function tolerateScratchDrop(pool: Pool) {
  pool.on('error', (error: Error & { code?: string }) => {
    if (error.code !== '57P01') throw error;
  });
  return pool;
}
