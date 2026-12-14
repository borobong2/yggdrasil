import type { Pool } from 'pg';

// Throwaway databases created by tests (yggdrasil_test_*_<random>) on the shared test server.

// pool.end() resolves before its sockets are closed (pg-pool only *starts* client.end()). Dropping WITH (FORCE) in
// that window terminates our own closing backend: FATAL 57P01 reaches the pool's idle listener, the pool has no
// 'error' listener, and the test run dies with an uncaught exception. So wait until the database has no sessions
// left (≤ SCRATCH_SESSION_WAIT_MS), then drop; FORCE only matters for a session that never went away.
export const SCRATCH_SESSION_WAIT_MS = 5_000;
// Upper bound for a whole dropScratch call: the session wait plus room for the DROP itself. A caller that puts its
// own time limit around dropScratch must allow at least this much, or it closes the admin connection mid-drop.
export const SCRATCH_DROP_BUDGET_MS = SCRATCH_SESSION_WAIT_MS + 10_000;
export async function dropScratch(admin: Pool, name: string) {
  for (let waited = 0; waited < SCRATCH_SESSION_WAIT_MS; waited += 50) {
    const { rows } = await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [name]);
    if (rows[0].n === 0) break;
    await new Promise((done) => setTimeout(done, 50));
  }
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}

// A pool on a scratch database: the session terminations its own teardown may cause (57P01) are expected and
// ignored; any other idle-client error is rethrown so it still fails the run.
export function tolerateScratchDrop(pool: Pool) {
  pool.on('error', (error: Error & { code?: string }) => {
    if (error.code !== '57P01') throw error;
  });
  return pool;
}
