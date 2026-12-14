import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../src/server/app.js';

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
case "$url" in
  */api/health) echo '{"ok":true}' >"$out"; printf 200 ;;
  */api/config) echo '{"supabaseUrl":"https://x.supabase.co","supabaseAnonKey":"anon"}' >"$out"; printf 200 ;;
  */api/todos/today) echo '{"error":"Unauthorized"}' >"$out"; printf 401 ;;
  */api/share/*) echo '{"error":"Not found"}' >"$out"; printf 404 ;;
  */) echo '<div id="root"></div>' >"$out"; printf 200 ;;
esac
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

it('guard reports whether the commit is still main HEAD and fails closed when HEAD is unreadable', async () => {
  expect((await release({ mode: 'guard' })).output).toContain('deploy=true');
  const stale = await release({ mode: 'guard', head: NEWER });
  expect(stale).toMatchObject({ code: 0 });
  expect(stale.output).toContain('deploy=false');
  expect((await release({ mode: 'guard', head: '' })).code).toBe(1);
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

it('a stale run (main moved on) skips without touching GCP', async () => {
  const result = await release({ head: NEWER });
  expect(result.code).toBe(0);
  expect(result.output).toContain('deployed=false');
  expect(result.gcloud).toEqual([]);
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
let server: ReturnType<typeof serve>;
let base = '';
let breakShare = false;
beforeAll(async () => {
  process.env.SUPABASE_URL = 'https://smoke.supabase.co';
  const app = createApp();
  const shell = readFileSync('index.html', 'utf8');
  server = serve({ port: 0, fetch: (request) => {
    const path = new URL(request.url).pathname;
    if (path === '/') return new Response(shell, { headers: { 'content-type': 'text/html' } });
    if (breakShare && path.startsWith('/api/share/')) return new Response('db down', { status: 500 });
    return app.fetch(request);
  } });
  await new Promise((done) => server.once('listening', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  delete process.env.SUPABASE_URL;
  await new Promise((done) => server.close(done));
});

it('smoke.sh passes against the real app and fails when the DB-backed check breaks', async () => {
  const ok = await run('bash', [smoke, base]).catch((error) => error);
  expect(ok.stdout).not.toContain('FAIL');
  expect(ok.stdout.match(/smoke: ok/g)).toHaveLength(5);
  breakShare = true;
  const failed = await run('bash', [smoke, base]).catch((error) => error);
  breakShare = false;
  expect(failed.code).toBe(1);
  expect(failed.stdout).toContain('FAIL db-share-lookup');
  expect(failed.stdout).not.toContain('smoke.supabase.co');
}, 60_000);

it('GCP setup plan: WIF limited to this repo/main/production, least-privilege roles, backup job runs the repo script', async () => {
  const { stderr } = await run('bash', [resolve('scripts/ci/setup-gcp-cicd.sh'), 'example-project'], { env: { ...process.env, DRY_RUN: '1' } });
  expect(stderr).toContain(`--attribute-condition assertion.repository=='borobong2/yggdrasil' && assertion.ref=='refs/heads/main' && assertion.environment=='production'`);
  expect(stderr).toContain('principalSet://iam.googleapis.com/projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/github/attribute.repository/borobong2/yggdrasil');
  const roles = [...stderr.matchAll(/--role (\S+)/g)].map((match) => match[1]).sort();
  expect(roles).toEqual(['roles/artifactregistry.writer', 'roles/iam.serviceAccountUser', 'roles/iam.workloadIdentityUser', 'roles/run.developer',
    'roles/secretmanager.secretAccessor', 'roles/storage.objectCreator', 'roles/storage.objectViewer']);
  expect(stderr).toMatch(/iam service-accounts add-iam-policy-binding yggdrasil-run@example-project\.iam\.gserviceaccount\.com .*roles\/iam\.serviceAccountUser/);
  const encoded = stderr.match(/--args=-c,echo (\S+) \| base64 -d \| sh/)![1]!;
  expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(readFileSync('scripts/backup/cloud-run-backup.sh', 'utf8'));
});
