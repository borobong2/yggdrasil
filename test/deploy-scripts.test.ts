import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { dropScratch, SCRATCH_DROP_BUDGET_MS, tolerateScratchDrop } from './scratch-db.js';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

// Every test here runs real bash/git/curl subprocesses (2–4.5 s each on a loaded machine), close to vitest's 5 s
// default; a slow host must not turn a correct run red.
vi.setConfig({ testTimeout: 30_000 });

// Release logic of scripts/ci/deploy-cloud-run.sh against fake gcloud/git/curl (no GCP, no network),
// and scripts/ci/smoke.sh against the real app. Async exec: the smoke target server runs in this process.
const run = promisify(execFile);
const deploy = resolve('scripts/ci/deploy-cloud-run.sh');
const smoke = resolve('scripts/ci/smoke.sh');
const SHA = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const PREV = 'yggdrasil-00001-old';
const NEW = 'yggdrasil-00002-new';

const fakeGcloud = `#!/usr/bin/env bash
echo "gcloud $*" >>"$FAKE_DIR/calls"
fail() { [[ ",$FAKE_FAIL," == *",$1,"* ]]; }
case "$*" in
  *"jobs execute"*) fail backup && exit 1; exit 0 ;;
  *"run deploy"*) fail deploy && exit 1; exit 0 ;;
  *"status.traffic.percent=100"*) printf '%s\\n' \${FAKE_PREV:-${PREV}}; exit 0 ;;
  *latestReadyRevisionName*) echo ${NEW}; exit 0 ;;
  *"status.traffic.tag="*) echo "https://candidate.test"; exit 0 ;;
  *"value(status.url)"*) echo "https://live.test"; exit 0 ;;
  *"--remove-tags"*) exit 0 ;;
  *"--to-revisions ${NEW}=100"*) fail promote && exit 1; echo new >"$FAKE_DIR/serving"; exit 0 ;;
  *"--to-revisions ${PREV}=100"*) fail rollback && exit 1; echo old >"$FAKE_DIR/serving"; exit 0 ;;
esac
echo "unexpected gcloud call: $*" >&2; exit 99
`;
const fakeGit = `#!/usr/bin/env bash
echo "git $*" >>"$FAKE_DIR/calls"
[[ -n "$FAKE_HEAD" ]] && printf '%s\\trefs/heads/main\\n' "$FAKE_HEAD"
exit 0
`;
// Serves the app's real smoke answers unless the scenario breaks the target being smoked.
const fakeCurl = `#!/usr/bin/env bash
while [[ $# -gt 0 ]]; do case "$1" in -o) out="$2"; shift 2 ;; -w|--max-time|--retry|--retry-delay) shift 2 ;; http*) url="$1"; shift ;; *) shift ;; esac; done
echo "curl $url" >>"$FAKE_DIR/calls"
serving="$(cat "$FAKE_DIR/serving" 2>/dev/null || echo old)"
fail() { [[ ",$FAKE_FAIL," == *",$1,"* ]]; }
broken=0
[[ "$url" == https://candidate.test* ]] && fail candidate-smoke && broken=1
[[ "$url" == https://live.test* && $serving == new ]] && fail live-smoke && broken=1
[[ "$url" == https://live.test* && $serving == old ]] && fail old-broken && broken=1
if [[ $broken == 1 ]]; then echo 'oops' >"$out"; printf 500; exit 0; fi
transport=0; fail transport && transport=18
case "$url" in
  */api/health) echo '{"ok":true}' >"$out"; printf 200 ;;
  */api/config) echo '{"supabaseUrl":"https://x.supabase.co","supabaseAnonKey":"anon"}' >"$out"; printf 200 ;;
  */api/todos/today) echo '{"error":"Unauthorized"}' >"$out"; printf 401 ;;
  */api/share/*) echo '{"error":"Not found"}' >"$out"; printf 404 ;;
  */) echo '<div id="root"></div>' >"$out"; printf 200 ;;
esac
exit $transport
`;

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'yg-deploy-'));
  for (const [name, body] of [['gcloud', fakeGcloud], ['git', fakeGit], ['curl', fakeCurl]] as const) {
    writeFileSync(join(dir, name), body);
    chmodSync(join(dir, name), 0o755);
  }
  writeFileSync(join(dir, 'calls'), '');
  return dir;
}

async function release(scenario: { fail?: string; head?: string; prev?: string; image?: string; mode?: string } = {}) {
  const dir = sandbox();
  const env = {
    PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, FAKE_FAIL: scenario.fail ?? '', FAKE_HEAD: scenario.head ?? SHA,
    ...(scenario.prev ? { FAKE_PREV: scenario.prev } : {}),
    GITHUB_OUTPUT: join(dir, 'output'), GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    PROJECT_ID: 'test-project', SHA, IMAGE: scenario.image ?? `asia-northeast3-docker.pkg.dev/test-project/yggdrasil/yggdrasil:${SHA}`,
    BACKUP_JOB: 'yggdrasil-backup', DATABASE_URL: 'postgres://u:SECRET-MARKER@db.invalid/x'
  };
  const result = await run('bash', [deploy, scenario.mode ?? 'release'], { env }).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code as number, stdout: e.stdout as string, stderr: e.stderr as string }));
  const calls = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean);
  const output = existsSync(env.GITHUB_OUTPUT) ? readFileSync(env.GITHUB_OUTPUT, 'utf8') : '';
  return { ...result, calls, gcloud: calls.filter((call) => call.startsWith('gcloud')), output, serving: existsSync(join(dir, 'serving')) ? readFileSync(join(dir, 'serving'), 'utf8').trim() : 'old' };
}
const did = (calls: string[], fragment: string) => calls.some((call) => call.includes(fragment));

// Subprocess environment without any GIT_* variable. A git hook (pre-push runs npm test) exports GIT_DIR,
// GIT_WORK_TREE, GIT_INDEX_FILE …; inherited, they make `git init`/`remote add` below act on the real repository.
// GIT_CEILING_DIRECTORIES stops discovery from climbing out of the temp dir into a surrounding checkout.
const hostEnv = (extra: Record<string, string> = {}) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CEILING_DIRECTORIES: realpathSync(tmpdir()), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...extra
});

// Real git: a bare "origin" with main/develop, so the guard's HEAD and release-lineage checks run for real.
function repo() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'yg-guard-'));
  const env = hostEnv({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: join(dir, 'work'), env, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(dir, 'origin.git')], { env });
  execFileSync('git', ['init', '-q', '-b', 'main', join(dir, 'work')], { env });
  git('remote', 'add', 'origin', join(dir, 'origin.git'));
  const commit = (message: string) => { git('commit', '-q', '--allow-empty', '-m', message); return git('rev-parse', 'HEAD'); };
  const merge = (branch: string) => { git('merge', '-q', '--no-ff', '-m', `merge ${branch}`, branch); return git('rev-parse', 'HEAD'); };
  commit('base');
  git('switch', '-q', '-c', 'develop'); commit('feature work'); git('switch', '-q', 'main');
  const push = () => git('push', '-q', '-f', 'origin', 'main', 'develop');
  return { dir, git, commit, merge, push };
}
async function guard(r: ReturnType<typeof repo>, sha: string) {
  const output = join(mkdtempSync(join(r.dir, "out-")), "output");
  const result = await run('bash', [deploy, 'guard'], { cwd: join(r.dir, 'work'), env: hostEnv({ SHA: sha, REMOTE: join(r.dir, 'origin.git'), GITHUB_OUTPUT: output }) })
    .then((x) => ({ code: 0, ...x }), (e) => ({ code: e.code as number, stdout: e.stdout as string, stderr: e.stderr as string }));
  return { ...result, output: existsSync(output) ? readFileSync(output, 'utf8') : '' };
}

it('guard: a develop release merge at main HEAD deploys; an older main commit skips; unreadable main fails', async () => {
  const r = repo();
  const release1 = r.merge('develop'); r.push();
  expect(await guard(r, release1)).toMatchObject({ code: 0, output: 'deploy=true\n' });
  r.git('switch', '-q', 'develop'); r.commit('more work'); r.git('switch', '-q', 'main');
  const release2 = r.merge('develop'); r.push();
  expect(await guard(r, release1)).toMatchObject({ code: 0, output: 'deploy=false\n' });
  expect((await guard(r, release2)).output).toBe('deploy=true\n');
  const broken = await run('bash', [deploy, 'guard'], { cwd: join(r.dir, 'work'), env: hostEnv({ SHA: release2, REMOTE: join(r.dir, 'missing.git') }) }).catch((e) => e);
  expect(broken.code).toBe(1);
});

it('git in these tests never touches a repository named by inherited GIT_* variables (as a pre-push hook sets them)', async () => {
  const sentinel = mkdtempSync(join(realpathSync(tmpdir()), 'yg-sentinel-'));
  const plain = hostEnv({ GIT_AUTHOR_NAME: 's', GIT_AUTHOR_EMAIL: 's@s', GIT_COMMITTER_NAME: 's', GIT_COMMITTER_EMAIL: 's@s' });
  const sg = (...args: string[]) => execFileSync('git', args, { cwd: sentinel, env: plain, encoding: 'utf8' }).trim();
  sg('init', '-q', '-b', 'main'); writeFileSync(join(sentinel, 'file'), 'x'); sg('add', 'file'); sg('commit', '-q', '-m', 'sentinel');
  const state = () => [sg('config', '--local', '--list'), sg('for-each-ref'), sg('ls-files', '-s'), sg('write-tree')].join('\n---\n');
  const before = state();
  const hook = { GIT_DIR: join(sentinel, '.git'), GIT_WORK_TREE: sentinel, GIT_INDEX_FILE: join(sentinel, '.git', 'index') };
  Object.assign(process.env, hook);
  try {
    const r = repo();
    const release1 = r.merge('develop'); r.push();
    expect(await guard(r, release1)).toMatchObject({ code: 0, output: 'deploy=true\n' });
  } finally {
    for (const key of Object.keys(hook)) delete process.env[key];
  }
  expect(state()).toBe(before);
  expect(sg('config', '--local', '--get', 'core.bare')).toBe('false');
});

it('guard refuses main commits that are not a merge of develop, whatever the PR checks said', async () => {
  const r = repo();
  r.git('switch', '-q', '-c', 'feat/x'); r.commit('unreleased feature'); r.git('switch', '-q', 'main');
  const featureMerge = r.merge('feat/x'); r.push();
  const refused = await guard(r, featureMerge);
  expect(refused.code).toBe(1);
  expect(refused.stdout).toContain('which is not on develop');
  const direct = r.commit('direct push'); r.push();
  const notMerge = await guard(r, direct);
  expect(notMerge.code).toBe(1);
  expect(notMerge.stdout).toContain('not a two-parent merge commit');
});

it('success: backup → candidate without traffic → smoke → promote → live smoke, in that order', async () => {
  const result = await release();
  expect(result.code).toBe(0);
  expect(result.serving).toBe('new');
  const order = ['jobs execute yggdrasil-backup', `run deploy yggdrasil --region asia-northeast3 --image asia-northeast3-docker.pkg.dev/test-project/yggdrasil/yggdrasil:${SHA} --no-traffic --tag c-aaaaaaaaaaaa`, `--to-revisions ${NEW}=100`];
  const positions = order.map((fragment) => result.calls.findIndex((call) => call.includes(fragment)));
  expect(positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1]!))).toBe(true);
  expect(result.calls.findIndex((call) => call.startsWith('curl https://candidate.test'))).toBeLessThan(positions[2]!);
  expect(did(result.calls, `${PREV}=100`)).toBe(false);
  expect(result.output).toContain(`revision=${NEW}`);
  expect(`${result.stdout}${result.stderr}`).not.toContain('SECRET-MARKER');
});

it('a run that became stale inside the deploy job fails as not deployed (never a green deployment) without touching GCP', async () => {
  const result = await release({ head: NEWER });
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('NOT deployed');
  expect(result.output).toContain('deployed=false');
  expect(result.gcloud).toEqual([]);
});

it('a curl transport error after a matching status fails the smoke, so the candidate never gets traffic', async () => {
  const result = await release({ fail: 'transport' });
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('curl exit 18');
  expect(did(result.calls, 'update-traffic')).toBe(false);
});

it('backup failure stops before any revision (and so any migration) starts', async () => {
  const result = await release({ fail: 'backup' });
  expect(result.code).toBe(1);
  expect(did(result.calls, 'run deploy')).toBe(false);
  expect(did(result.calls, 'update-traffic')).toBe(false);
});

it('a failed migration/startup of the candidate leaves traffic on the previous revision', async () => {
  const result = await release({ fail: 'deploy' });
  expect(result.code).toBe(1);
  expect(result.stdout).toContain(`traffic stays on ${PREV}`);
  expect(did(result.calls, 'update-traffic')).toBe(false);
});

it('a failed candidate smoke never shifts traffic', async () => {
  const result = await release({ fail: 'candidate-smoke' });
  expect(result.code).toBe(1);
  expect(did(result.calls, 'update-traffic')).toBe(false);
  expect(result.serving).toBe('old');
});

it('a failed live smoke after promotion rolls traffic back to the previous revision and re-checks it', async () => {
  const result = await release({ fail: 'live-smoke' });
  expect(result.code).toBe(1);
  expect(result.serving).toBe('old');
  const promote = result.calls.findIndex((call) => call.includes(`${NEW}=100`));
  const rollback = result.calls.findIndex((call) => call.includes(`${PREV}=100`));
  expect(promote).toBeGreaterThan(-1);
  expect(rollback).toBeGreaterThan(promote);
  expect(result.calls.slice(rollback).some((call) => call.startsWith('curl https://live.test'))).toBe(true);
  expect(result.stdout).toContain(`rolled back to ${PREV}`);
});

it('a failed promotion also rolls back', async () => {
  const result = await release({ fail: 'promote' });
  expect(result.code).toBe(1);
  expect(did(result.calls, `${PREV}=100`)).toBe(true);
});

it('a rollback that fails, or whose re-check fails, is reported as exit 2, never as success', async () => {
  const failedCall = await release({ fail: 'live-smoke,rollback' });
  expect(failedCall.code).toBe(2);
  expect(failedCall.stdout).toContain('ROLLBACK FAILED');
  const stillBroken = await release({ fail: 'live-smoke,old-broken' });
  expect(stillBroken.code).toBe(2);
});

it('refuses split traffic and images not tagged with the commit', async () => {
  const split = await release({ prev: `${PREV} yggdrasil-00000-older` });
  expect(split.code).toBe(1);
  expect(did(split.calls, 'jobs execute')).toBe(false);
  const untagged = await release({ image: 'asia-northeast3-docker.pkg.dev/test-project/yggdrasil/yggdrasil:latest' });
  expect(untagged.code).toBe(1);
  expect(untagged.gcloud).toEqual([]);
});

// ---- smoke.sh against the real app ----
// The app under test gets its own scratch database: this file breaks the documents table on purpose, and the
// shared test DB may be in use by another run at the same time (e.g. a pre-push hook in another checkout).
const sharedUrl = process.env.DATABASE_URL!;
type Scratch = { name: string; admin: Pool; pool?: Pool; server?: ReturnType<typeof serve>; getDb?: typeof import('../src/server/db.js').getDb };
const smokeDb: Scratch = { name: `yggdrasil_test_smoke_${crypto.randomUUID().slice(0, 8)}`, admin: new Pool({ connectionString: sharedUrl }) };
let base = '';

// Releases whatever setup got to, each step on its own, and always drops the scratch DB — also when setup failed
// half-way (e.g. migration error before the server existed).
async function teardown(state: Scratch) {
  // Releasing app resources may hang (a stuck socket): those steps get 5 s each, and the next one runs anyway.
  const release: Array<() => unknown> = [
    () => state.server && new Promise<void>((done) => state.server!.close(() => done())),
    () => state.getDb?.().$client.end(),
    () => state.pool?.end()
  ];
  const errors: unknown[] = [];
  const within = (work: Promise<unknown>) => Promise.race([work, new Promise((_, fail) => setTimeout(() => fail(new Error('teardown step timed out')), 5_000).unref())]);
  for (const step of release) await within(Promise.resolve().then(() => step())).catch((error) => errors.push(error));
  // No outer timer on the drop: dropScratch bounds itself (wall-clock wait, statement_timeout) and settles only once
  // the DROP finished or failed, so the admin connection is closed strictly after it. The test/hook timeout
  // (sized from SCRATCH_DROP_BUDGET_MS) is the last safety net.
  await dropScratch(state.admin, state.name).catch((error) => errors.push(error));
  await state.admin.end().catch((error) => errors.push(error));
  if (errors.length) throw new AggregateError(errors, 'scratch DB teardown');
}

beforeAll(async () => {
  await smokeDb.admin.query(`CREATE DATABASE ${smokeDb.name}`);
  const url = Object.assign(new URL(sharedUrl), { pathname: `/${smokeDb.name}` }).toString();
  smokeDb.pool = tolerateScratchDrop(new Pool({ connectionString: url }));
  await smokeDb.pool.query('GRANT USAGE ON SCHEMA public TO PUBLIC');
  await migrate(drizzle(smokeDb.pool), { migrationsFolder: 'drizzle' });
  process.env.DATABASE_URL = url; // server modules call getDb() at import time, so import the app only now
  const { createApp } = await import('../src/server/app.js');
  ({ getDb: smokeDb.getDb } = await import('../src/server/db.js'));
  process.env.SUPABASE_URL = 'https://smoke.supabase.co';
  process.env.SUPABASE_ANON_KEY = 'anon-smoke';
  const app = createApp();
  const shell = readFileSync('index.html', 'utf8');
  const server = serve({ port: 0, fetch: (request) => new URL(request.url).pathname === '/' ? new Response(shell, { headers: { 'content-type': 'text/html' } }) : app.fetch(request) });
  smokeDb.server = server;
  await new Promise((done) => server.once('listening', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);
afterAll(async () => {
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  process.env.DATABASE_URL = sharedUrl;
  await teardown(smokeDb);
}, SCRATCH_DROP_BUDGET_MS + 20_000);

it('scratch DB teardown finishes and drops the database when setup stopped before the server existed, even with a session left open', async () => {
  const half: Scratch = { name: `yggdrasil_test_smoke_${crypto.randomUUID().slice(0, 8)}`, admin: new Pool({ connectionString: sharedUrl }) };
  await half.admin.query(`CREATE DATABASE ${half.name}`);
  half.pool = tolerateScratchDrop(new Pool({ connectionString: Object.assign(new URL(sharedUrl), { pathname: `/${half.name}` }).toString() }));
  await half.pool.query('SELECT 1'); // then "migration failed": open pool, no app, no server
  // A session that never closes (here a second pool nobody ends): the drop waits SCRATCH_SESSION_WAIT_MS, then FORCE
  // ends it — the outer step limit must not cut that short.
  const stuck = tolerateScratchDrop(new Pool({ connectionString: Object.assign(new URL(sharedUrl), { pathname: `/${half.name}` }).toString() }));
  await stuck.query('SELECT 1');
  await teardown(half);
  await stuck.end().catch(() => {});
  const check = new Pool({ connectionString: sharedUrl });
  try {
    expect((await check.query('SELECT 1 FROM pg_database WHERE datname = $1', [half.name])).rowCount).toBe(0);
  } finally { await check.end(); }
}, SCRATCH_DROP_BUDGET_MS + 20_000);

it('smoke.sh passes against the real app and fails when the documents table is really unavailable', async () => {
  const ok = await run('bash', [smoke, base], { env: hostEnv() }).catch((error) => error);
  expect(ok.stdout.split('\n').filter((line: string) => line.includes('FAIL'))).toEqual([]); // full lines on failure
  expect(ok.stdout.match(/smoke: ok/g)).toHaveLength(5);
  // Break the table the share lookup reads — in this file's scratch DB only — and put it back.
  await smokeDb.pool!.query('ALTER TABLE documents RENAME TO documents_smoke_off');
  let failed;
  try { failed = await run('bash', [smoke, base], { env: hostEnv() }).catch((error) => error); }
  finally { await smokeDb.pool!.query('ALTER TABLE documents_smoke_off RENAME TO documents'); }
  expect(failed.code).toBe(1);
  expect(failed.stdout).toContain('FAIL db-share-lookup');
  expect(failed.stdout).not.toContain('smoke.supabase.co');
}, 60_000);

it('smoke.sh fails on an empty anon key', async () => {
  const anon = process.env.SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_ANON_KEY;
  try {
    const noKey = await run('bash', [smoke, base], { env: hostEnv() }).catch((error) => error);
    expect(noKey.code).toBe(1);
    expect(noKey.stdout).toContain('FAIL config');
  } finally {
    if (anon === undefined) delete process.env.SUPABASE_ANON_KEY; else process.env.SUPABASE_ANON_KEY = anon;
  }
});

it('GCP setup plan: WIF limited to this repo/main/production, least-privilege roles, backup job runs the repo script', async () => {
  const { stderr } = await run('bash', [resolve('scripts/ci/setup-gcp-cicd.sh'), 'example-project'], { env: hostEnv({ DRY_RUN: '1' }) });
  expect(stderr).toContain(`--attribute-condition assertion.repository=='borobong2/yggdrasil' && assertion.ref=='refs/heads/main' && assertion.environment=='production'`);
  expect(stderr).toContain('principalSet://iam.googleapis.com/projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/github/attribute.repository/borobong2/yggdrasil');
  const roles = [...stderr.matchAll(/--role (\S+)/g)].map((match) => match[1]).sort();
  expect(roles).toEqual(['roles/artifactregistry.writer', 'roles/iam.serviceAccountUser', 'roles/iam.workloadIdentityUser', 'roles/run.developer',
    'roles/run.jobsExecutor', 'roles/run.viewer', 'roles/secretmanager.secretAccessor', 'roles/storage.objectCreator', 'roles/storage.objectViewer']);
  // Nothing project-wide: run roles sit on the service / backup job only.
  expect(stderr).not.toMatch(/projects add-iam-policy-binding/);
  expect(stderr).toMatch(/run services add-iam-policy-binding yggdrasil --region asia-northeast3 .*roles\/run\.developer/);
  for (const role of ['jobsExecutor', 'viewer']) expect(stderr).toMatch(new RegExp(`run jobs add-iam-policy-binding yggdrasil-backup .*roles/run\\.${role}`));
  expect(stderr).toMatch(/iam service-accounts add-iam-policy-binding yggdrasil-run@example-project\.iam\.gserviceaccount\.com .*roles\/iam\.serviceAccountUser/);
  const encoded = stderr.match(/--args=-c,echo (\S+) \| base64 -d \| sh/)![1]!;
  expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(readFileSync('scripts/backup/cloud-run-backup.sh', 'utf8'));
});
