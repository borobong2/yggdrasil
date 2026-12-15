import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { app } from '../src/server/app.js';
import { Hono } from 'hono';
import type { AppEnv } from '../src/server/auth.js';
import { registerDocumentRoutes } from '../src/server/routes/documents.js';
import { ownerOrPat } from '../src/server/routes/pats.js';
import { SPACE_AWARE } from '../src/server/spaces.js';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());

const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';
const tokenA = 'Bearer test-owner-token';
const tokenB = 'Bearer test-owner-two-token';
const json = { 'content-type': 'application/json' };

function call(authorization: string, path: string, { space, method = 'GET', body }: { space?: string; method?: string; body?: unknown } = {}) {
  return app.request(path, { method, headers: { authorization, ...json, ...(space !== undefined ? { 'X-Yggdrasil-Space': space } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function createSpace(authorization: string, name: string): Promise<string> {
  const response = await call(authorization, '/api/spaces', { method: 'POST', body: { name } });
  expect(response.status).toBe(201);
  return (await response.json()).id;
}
async function createDocument(authorization: string, title: string, space?: string): Promise<string> {
  const response = await call(authorization, '/api/documents', { method: 'POST', space, body: { title } });
  expect(response.status).toBe(201);
  return (await response.json()).id;
}
const titles = async (response: Response) => (await response.json() as { title: string }[]).map((doc) => doc.title);

// Every data route a session reaches; a closed space must answer 404 on all of them.
const dataRoutes = ['/api/documents', '/api/goals', '/api/issues', '/api/epics', '/api/projects', '/api/milestones', '/api/activities',
  '/api/planning/tree', '/api/todos/today', '/api/ticket-prefixes', '/api/search?q=x', '/api/calendar?from=2026-12-01&to=2026-12-02'];
const personalOnly: [string, string, unknown?][] = [['GET', '/api/captures'], ['POST', '/api/captures', { text: 'x' }], ['GET', '/api/pats'], ['POST', '/api/pats', { label: 'x' }],
  ['GET', '/api/github/repos'], ['GET', '/api/briefing/settings'], ['GET', '/api/review/week'],
  ['POST', `/api/delivery-plan-proposals/${crypto.randomUUID()}/accept`], ['GET', `/api/captures/${crypto.randomUUID()}/suggestions`]];

describe('spaces', () => {
  // A run that stopped half-way may have left B a member of A's personal space.
  beforeAll(() => pool.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2 OR space_id = $2 AND user_id = $1', [A, B]));

  it('resolves no header to the personal space (id = user id), created once, with no-store and the space in the response', async () => {
    for (let i = 0; i < 2; i++) {
      const response = await call(tokenA, '/api/spaces/current');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id: A, kind: 'personal', name: '개인 공간', role: 'owner', personal: true });
      expect(response.headers.get('x-yggdrasil-space')).toBe(A);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(response.headers.get('vary')).toContain('X-Yggdrasil-Space');
    }
    const { rows } = await pool.query("SELECT role, scope FROM space_members WHERE space_id = $1 AND user_id = $1", [A]);
    expect(rows).toEqual([{ role: 'owner', scope: 'all' }]);
    // The same data with or without the header naming the personal space.
    const id = await createDocument(tokenA, 'personal doc');
    expect((await call(tokenA, `/api/documents/${id}`, { space: A })).status).toBe(200);
    expect((await call(tokenA, `/api/documents/${id}`)).status).toBe(200);
  });

  it('creates shared spaces the creator owns, lists them after the personal space, and keeps their data apart', async () => {
    expect((await call(tokenA, '/api/spaces', { method: 'POST', body: { name: '  ' } })).status).toBe(400);
    const s1 = await createSpace(tokenA, '팀 1');
    const s2 = await createSpace(tokenA, '팀 2');
    const listed = await (await call(tokenA, '/api/spaces')).json() as { id: string; name: string; role: string; personal: boolean }[];
    expect(listed[0]).toMatchObject({ id: A, personal: true });
    expect(listed.filter((space) => [s1, s2].includes(space.id))).toEqual([
      { id: s1, kind: 'shared', name: '팀 1', role: 'owner', personal: false }, { id: s2, kind: 'shared', name: '팀 2', role: 'owner', personal: false }]);
    expect((await pool.query('SELECT 1 FROM app_owners WHERE owner_id = $1', [s1])).rowCount).toBe(1);

    const inS1 = await createDocument(tokenA, 's1 doc', s1);
    const personal = await createDocument(tokenA, 'personal only');
    expect(await titles(await call(tokenA, '/api/documents', { space: s1 }))).toEqual(['s1 doc']);
    expect(await titles(await call(tokenA, '/api/documents', { space: s2 }))).toEqual([]);
    expect(await titles(await call(tokenA, '/api/documents'))).not.toContain('s1 doc');
    // An id from another space is not found, whichever space the request names.
    expect((await call(tokenA, `/api/documents/${inS1}`)).status).toBe(404);
    expect((await call(tokenA, `/api/documents/${personal}`, { space: s1 })).status).toBe(404);
    expect((await call(tokenA, `/api/documents/${inS1}`, { space: s2 })).status).toBe(404);
    const current = await call(tokenA, '/api/spaces/current', { space: s1 });
    expect(current.headers.get('x-yggdrasil-space')).toBe(s1);
    expect(await current.json()).toMatchObject({ id: s1, role: 'owner', personal: false });
  });

  it('answers 404 to two users crossing into each other\'s spaces, and to forged or unknown space ids', async () => {
    const sA = await createSpace(tokenA, 'A 공간');
    const sB = await createSpace(tokenB, 'B 공간');
    const docB = await createDocument(tokenB, 'B secret', sB);
    for (const [token, space] of [[tokenA, sB], [tokenB, sA], [tokenA, B], [tokenB, A], [tokenA, crypto.randomUUID()]]) {
      expect((await call(token, '/api/spaces/current', { space })).status).toBe(404);
      for (const path of dataRoutes) expect((await call(token, path, { space })).status, path).toBe(404);
      expect((await call(token, '/api/documents', { space, method: 'POST', body: { title: 'x' } })).status).toBe(404);
    }
    expect((await call(tokenA, `/api/documents/${docB}`, { space: sB })).status).toBe(404);
    expect((await call(tokenA, `/api/documents/${docB}`)).status).toBe(404);
    for (const space of ['not-a-uuid', `${sA}x`, sA.replaceAll('-', '')]) expect((await call(tokenA, '/api/documents', { space })).status).toBe(404);
    const listed = await (await call(tokenA, '/api/spaces')).json() as { id: string }[];
    expect(listed.map((space) => space.id)).not.toContain(sB);
  });

  it('opens data to members by role (YG-139); owner-only and personal-only routes stay closed, in shared and personal spaces', async () => {
    const shared = await createSpace(tokenA, '멤버 공간');
    await pool.query("INSERT INTO space_members (space_id, user_id, email, role, scope) VALUES ($1, $2, '', 'editor', 'all'), ($3, $2, '', 'viewer', 'all') ON CONFLICT DO NOTHING", [shared, B, A]);
    await createDocument(tokenA, 'owner doc', shared);
    for (const [space, role] of [[shared, 'editor'], [A, 'viewer']] as const) {
      const current = await call(tokenB, '/api/spaces/current', { space });
      expect(current.status).toBe(200);
      expect(await current.json()).toMatchObject({ id: space, personal: false, role });
      for (const path of dataRoutes) expect((await call(tokenB, path, { space })).status, path).toBe(path === '/api/ticket-prefixes' ? 404 : 200);
      expect((await call(tokenB, '/api/documents', { space, method: 'POST', body: { title: 'x' } })).status).toBe(role === 'editor' ? 201 : 403);
      expect((await call(tokenB, `/files/${crypto.randomUUID()}`, { space })).status).toBe(404);
      // Personal-only routes need the actor's own personal space: being a member of A's personal space is not enough.
      for (const [method, path, body] of personalOnly) expect((await call(tokenB, path, { space, method, body })).status, path).toBe(404);
    }
    expect((await (await call(tokenB, '/api/spaces')).json() as { id: string }[]).map((space) => space.id)).toEqual(expect.arrayContaining([B, shared, A]));
    // Revoked or archived: gone on the next request.
    await pool.query('UPDATE space_members SET revoked_at = now() WHERE space_id = $1 AND user_id = $2', [shared, B]);
    expect((await call(tokenB, '/api/spaces/current', { space: shared })).status).toBe(404);
    await pool.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [A, B]);
    const archived = await createSpace(tokenA, '보관 공간');
    await pool.query('UPDATE spaces SET archived_at = now() WHERE id = $1', [archived]);
    expect((await call(tokenA, '/api/spaces/current', { space: archived })).status).toBe(404);
  });

  it('serves personal-only routes in the actor\'s personal space only', async () => {
    const shared = await createSpace(tokenA, '개인 전용 확인');
    for (const [method, path, body] of personalOnly) expect((await call(tokenA, path, { space: shared, method, body })).status, path).toBe(404);
    expect((await call(tokenA, '/api/captures')).status).toBe(200);
    expect((await call(tokenA, '/api/captures', { space: A })).status).toBe(200);
    expect((await call(tokenA, '/api/pats')).status).toBe(200);
  });

  it('lets a PAT act in its owner\'s personal space only, MCP included', async () => {
    const shared = await createSpace(tokenA, 'PAT 공간');
    const issued = await (await call(tokenA, '/api/pats', { method: 'POST', body: { label: 'spaces' } })).json();
    const pat = `Bearer ${issued.token}`;
    expect((await call(pat, '/api/documents')).status).toBe(200);
    expect((await call(pat, '/api/documents', { space: A })).status).toBe(200);
    expect((await call(pat, '/api/documents', { space: shared })).status).toBe(404);
    expect((await call(pat, '/api/documents', { space: shared, method: 'POST', body: { title: 'x' } })).status).toBe(404);
    expect((await call(pat, '/api/github/repos', { space: shared })).status).toBe(404);
    expect((await call(pat, '/api/spaces')).status).toBe(401);
    expect((await call(pat, '/api/spaces/current')).status).toBe(401);
    const mcp = (space?: string) => app.request('/mcp', { method: 'POST', headers: { authorization: pat, accept: 'application/json, text/event-stream', ...json, ...(space ? { 'X-Yggdrasil-Space': space } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect((await mcp(shared)).status).toBe(404);
    expect((await mcp(B)).status).toBe(404);
    for (const response of [await mcp(A), await mcp()]) {
      expect(response.status).toBe(200);
      expect(response.headers.get('x-yggdrasil-space')).toBe(A);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(response.headers.get('vary')).toContain('X-Yggdrasil-Space');
    }
    // A PAT whose owner is no longer an active member of their personal space opens nothing.
    await pool.query('UPDATE space_members SET revoked_at = now() WHERE space_id = $1 AND user_id = $1', [A]);
    try {
      expect((await mcp()).status).toBe(404);
      expect((await call(pat, '/api/documents')).status).toBe(404);
    } finally { await pool.query('UPDATE space_members SET revoked_at = NULL WHERE space_id = $1 AND user_id = $1', [A]); }
  });

  it('opens bulk todo edits to members who may write (YG-139)', async () => {
    const shared = await createSpace(tokenA, 'bulk 공간');
    const id = (await (await call(tokenA, '/api/todos', { space: shared, method: 'POST', body: { title: 'bulk 할 일' } })).json()).id;
    const status = async () => (await (await call(tokenA, `/api/issues/${id}`, { space: shared })).json()).status;
    const bulk = (token: string, space?: string) => call(token, '/api/todos/bulk', { space, method: 'POST', body: { action: 'complete', ids: [id] } });
    await pool.query("INSERT INTO space_members (space_id, user_id, email, role, scope) VALUES ($1, $2, '', 'editor', 'all')", [shared, B]);
    expect((await bulk(tokenA)).status).toBe(404); // from the personal space the shared todo does not exist
    expect(await status()).not.toBe('done');
    await pool.query("UPDATE space_members SET role = 'viewer' WHERE space_id = $1 AND user_id = $2", [shared, B]);
    expect((await bulk(tokenB, shared)).status).toBe(403);
    expect(await status()).not.toBe('done');
    await pool.query("UPDATE space_members SET role = 'editor' WHERE space_id = $1 AND user_id = $2", [shared, B]);
    expect((await bulk(tokenB, shared)).status).toBe(200);
    expect(await status()).toBe('done');
  });

  it('answers in a shared space only on listed routes: every other authenticated route is 404 there', async () => {
    const shared = await createSpace(tokenA, '전수 공간');
    await pool.query("INSERT INTO space_members (space_id, user_id, email, role, scope) VALUES ($1, $2, '', 'editor', 'all')", [shared, B]);
    const publicRoute = /^\/api\/(health|config|share\/|webhooks\/github|briefing\/run|spaces$)/;
    const routes = [...new Map(app.routes.filter((r) => r.method !== 'ALL' && /^\/(api|files)\//.test(r.path) && !publicRoute.test(r.path))
      .map((r) => [`${r.method} ${r.path}`, r])).values()];
    const keys = new Set(routes.map((r) => `${r.method} ${r.path}`));
    // No stale entries: each listed template is exactly a registered route.
    for (const key of SPACE_AWARE.keys()) expect(keys.has(key), key).toBe(true);
    for (const key of keys) {
      const [method, path] = key.split(' ') as [string, string];
      const concrete = path.replace(/:[^/]+/g, () => crypto.randomUUID());
      const who = SPACE_AWARE.get(key);
      const body = method === 'GET' || method === 'DELETE' ? undefined : {};
      const owner = await call(tokenA, concrete, { space: shared, method, body });
      const member = await call(tokenB, concrete, { space: shared, method, body });
      if (who) {
        // Past the space check (the handler may still say 400/404 for these made-up ids).
        expect(owner.headers.get('x-yggdrasil-space'), key).toBe(shared);
        if (who === 'owner') expect([member.status, member.headers.get('x-yggdrasil-space')], key).toEqual([404, null]);
      } else {
        expect([owner.status, owner.headers.get('x-yggdrasil-space')], key).toEqual([404, null]);
        expect([member.status, member.headers.get('x-yggdrasil-space')], key).toEqual([404, null]);
      }
    }
  });

  it('decides by the route that handles the request: an unlisted static sibling of a listed :id route is 404', async () => {
    const shared = await createSpace(tokenA, '형제 경로');
    const probe = new Hono<AppEnv>();
    probe.get('/api/documents/summary', ownerOrPat, (c) => c.json({ owner: c.get('user').id }));
    registerDocumentRoutes(probe);
    const request = (path: string, space?: string) => probe.request(path, { headers: { authorization: tokenA, ...(space ? { 'X-Yggdrasil-Space': space } : {}) } });
    expect((await request('/api/documents/summary', shared)).status).toBe(404);
    expect((await request('/api/documents/summary')).status).toBe(200); // personal-only by default
    expect((await request(`/api/documents/${crypto.randomUUID()}`, shared)).headers.get('x-yggdrasil-space')).toBe(shared);
  });

  it('answers 404 to a space header on endpoints without a user (webhook, scheduled briefing) before any other check', async () => {
    for (const path of ['/api/webhooks/github', '/api/briefing/run']) {
      expect((await app.request(path, { method: 'POST', headers: { 'X-Yggdrasil-Space': crypto.randomUUID() } })).status, path).toBe(404);
      expect((await app.request(path, { method: 'POST' })).status, path).not.toBe(404);
    }
  });

  it('records the acting user on activity and the space as owner', async () => {
    const shared = await createSpace(tokenA, '활동 공간');
    const created = await call(tokenA, '/api/todos', { space: shared, method: 'POST', body: { title: '공간 할 일' } });
    expect(created.status).toBe(200);
    const { rows } = await pool.query('SELECT owner_id, actor_id FROM activities WHERE subject_id = $1', [(await created.json()).id]);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row).toEqual({ owner_id: shared, actor_id: A });
    expect(await titles(await call(tokenA, '/api/issues'))).not.toContain('공간 할 일');
    expect(await titles(await call(tokenA, '/api/issues', { space: shared }))).toContain('공간 할 일');
  });
});
