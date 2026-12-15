import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createApp } from '../src/server/app.js';
import { installTestOwner } from '../src/server/auth.js';
import { createDatabase, createProperty, createRow } from '../src/server/databases.js';
import { createDocumentFile } from '../src/server/document-files.js';
import { createDocument, linkIssue } from '../src/server/documents.js';
import { createEvidence } from '../src/server/evidence.js';
import { createSpace, SPACE_AWARE } from '../src/server/spaces.js';
import type { FileStorage } from '../src/server/storage.js';
import { createEpic, createGoal, createIssue, createMilestone, createProject } from '../src/server/work.js';

// YG-139: every member data route, by role and scope. A owns S; B is a viewer and E an editor, both with scope
// selected (goal G1 and page D1 granted); C is an editor with scope all. T is another of A's spaces.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const A = '00000000-0000-4000-8000-0000001390a1', B = '00000000-0000-4000-8000-0000001390b2';
const C = '00000000-0000-4000-8000-0000001390c3', E = '00000000-0000-4000-8000-0000001390e4';
for (const [token, id] of [['yg139-a', A], ['yg139-b', B], ['yg139-c', C], ['yg139-e', E]]) installTestOwner(token!, { id: id! });
const objects = new Map<string, ArrayBuffer>();
const storage: FileStorage = { async put(path, bytes) { objects.set(path, bytes.slice().buffer); }, async get(path) { return objects.get(path) ?? null; } };
const app = createApp(undefined, undefined, storage);
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

type Who = 'a' | 'b' | 'c' | 'e';
function call(who: Who, path: string, { space = S, method = 'GET', body }: { space?: string; method?: string; body?: unknown } = {}) {
  const form = body instanceof FormData;
  return app.request(path, { method, headers: { authorization: `Bearer yg139-${who}`, 'X-Yggdrasil-Space': space, ...(form || body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }) });
}
const json = async (who: Who, path: string) => { const response = await call(who, path); expect(response.status, path).toBe(200); return response.json(); };

/** One set of rows: G ▸ P ▸ M, E (in P/M) ▸ I with evidence; page D ▸ D2, a database on D with two properties and a row, a file on D. */
type World = Awaited<ReturnType<typeof world>>;
async function world(space: string, name: string) {
  const G = (await createGoal(space, `${name} 영역`)).id;
  const P = (await createProject(space, G, `${name} 프로젝트`)).id;
  const M = (await createMilestone(space, P, `${name} 마일스톤`)).id;
  const Ep = (await createEpic(space, null, `${name} 에픽`, { projectId: P, milestoneId: M })).id;
  const I = (await createIssue(space, Ep, `${name} 이슈`, 'p3', null, null)).id;
  const EV = (await createEvidence(space, I, `https://example.com/${name}`)).id;
  const D = (await createDocument(space, `${name} 문서`, `${name} 본문`, null)).id;
  const D2 = (await createDocument(space, `${name} 하위`, '', D)).id;
  const DB = (await createDatabase(space, D, `${name} 표`)).id;
  const prop = (await createProperty(space, DB, { name: '메모', type: 'text' })).id;
  const prop2 = (await createProperty(space, DB, { name: '지울 것', type: 'text' })).id;
  const row = (await createRow(space, DB, { title: `${name} 행` })).id;
  const F = crypto.randomUUID();
  await createDocumentFile(storage, space, D, F, 'image/png', png);
  return { G, P, M, E: Ep, I, EV, D, D2, DB, prop, prop2, row, F, area: `${name} 영역`, epic: `${name} 에픽` };
}

let S: string, T: string;
let inS: World, outS: World, other: World;

// Each case names its route and builds the request for one world. GET cases read, the rest write.
type Case = { route: string; request: (w: World) => { path: string; body?: unknown } };
const cases: Case[] = [
  { route: 'GET /api/goals/:id', request: (w) => ({ path: `/api/goals/${w.G}` }) },
  { route: 'GET /api/epics/:id', request: (w) => ({ path: `/api/epics/${w.E}` }) },
  { route: 'GET /api/issues/:id', request: (w) => ({ path: `/api/issues/${w.I}` }) },
  { route: 'GET /api/issues/:issueId/evidence', request: (w) => ({ path: `/api/issues/${w.I}/evidence` }) },
  { route: 'GET /api/documents', request: (w) => ({ path: `/api/documents?issueId=${w.I}` }) },
  { route: 'GET /api/documents/:id', request: (w) => ({ path: `/api/documents/${w.D}` }) },
  { route: 'GET /api/documents/:id/issue-links', request: (w) => ({ path: `/api/documents/${w.D}/issue-links` }) },
  { route: 'GET /api/databases/:id', request: (w) => ({ path: `/api/databases/${w.DB}` }) },
  { route: 'GET /files/:id', request: (w) => ({ path: `/files/${w.F}` }) },
  { route: 'PATCH /api/goals/:id', request: (w) => ({ path: `/api/goals/${w.G}`, body: { title: `${w.area}` } }) },
  { route: 'PATCH /api/projects/:id', request: (w) => ({ path: `/api/projects/${w.P}`, body: { title: '프로젝트 새 이름' } }) },
  { route: 'PATCH /api/milestones/:id', request: (w) => ({ path: `/api/milestones/${w.M}`, body: { targetDate: '2027-01-31' } }) },
  { route: 'PATCH /api/epics/:id', request: (w) => ({ path: `/api/epics/${w.E}`, body: { title: w.epic } }) },
  { route: 'PATCH /api/issues/:id', request: (w) => ({ path: `/api/issues/${w.I}`, body: { priority: 'p2' } }) },
  { route: 'PATCH /api/issues/:id/move', request: (w) => ({ path: `/api/issues/${w.I}/move`, body: { status: 'doing', position: 0 } }) },
  { route: 'POST /api/issues/:issueId/evidence', request: (w) => ({ path: `/api/issues/${w.I}/evidence`, body: { url: 'https://example.com/more' } }) },
  { route: 'DELETE /api/issues/:issueId/evidence/:id', request: (w) => ({ path: `/api/issues/${w.I}/evidence/${w.EV}` }) },
  { route: 'PATCH /api/todos/:id', request: (w) => ({ path: `/api/todos/${w.I}`, body: { notes: '메모' } }) },
  { route: 'POST /api/todos/:id/promote', request: (w) => ({ path: `/api/todos/${w.I}/promote`, body: { prefix: 'YGT' } }) },
  { route: 'POST /api/todos/:id/archive', request: (w) => ({ path: `/api/todos/${w.I}/archive` }) },
  { route: 'POST /api/todos/:id/unarchive', request: (w) => ({ path: `/api/todos/${w.I}/unarchive` }) },
  { route: 'POST /api/todos/:id/complete', request: (w) => ({ path: `/api/todos/${w.I}/complete` }) },
  { route: 'POST /api/todos/bulk', request: (w) => ({ path: '/api/todos/bulk', body: { action: 'hold', ids: [w.I], hold: 'waiting' } }) },
  { route: 'POST /api/todos', request: (w) => ({ path: '/api/todos', body: { title: '이름으로 만든 할 일', area: w.area, epic: w.epic } }) },
  { route: 'POST /api/projects', request: (w) => ({ path: '/api/projects', body: { goalId: w.G, title: '새 프로젝트' } }) },
  { route: 'POST /api/milestones', request: (w) => ({ path: '/api/milestones', body: { projectId: w.P, title: '새 마일스톤' } }) },
  { route: 'POST /api/epics', request: (w) => ({ path: '/api/epics', body: { projectId: w.P, title: '새 에픽' } }) },
  { route: 'POST /api/issues', request: (w) => ({ path: '/api/issues', body: { epicId: w.E, title: '새 이슈' } }) },
  { route: 'POST /api/documents', request: (w) => ({ path: '/api/documents', body: { title: '새 하위 문서', parentId: w.D } }) },
  { route: 'PATCH /api/documents/:id', request: (w) => ({ path: `/api/documents/${w.D}`, body: { body: '고친 본문' } }) },
  { route: 'POST /api/documents/:id/move', request: (w) => ({ path: `/api/documents/${w.D2}/move`, body: { parentId: w.D, index: 0 } }) },
  { route: 'POST /api/documents/:id/archive', request: (w) => ({ path: `/api/documents/${w.D2}/archive` }) },
  { route: 'POST /api/documents/:id/restore', request: (w) => ({ path: `/api/documents/${w.D2}/restore` }) },
  { route: 'POST /api/documents/:id/issue-links', request: (w) => ({ path: `/api/documents/${w.D}/issue-links`, body: { issueId: w.I } }) },
  { route: 'POST /api/documents/:id/files', request: (w) => { const body = new FormData(); body.set('file', new File([png], 'a.png', { type: 'image/png' })); return { path: `/api/documents/${w.D}/files`, body }; } },
  { route: 'POST /api/documents/:id/databases', request: (w) => ({ path: `/api/documents/${w.D}/databases`, body: { title: '새 표' } }) },
  { route: 'PATCH /api/databases/:id', request: (w) => ({ path: `/api/databases/${w.DB}`, body: { title: '표 새 이름' } }) },
  { route: 'POST /api/databases/:id/properties', request: (w) => ({ path: `/api/databases/${w.DB}/properties`, body: { name: '새 속성', type: 'number' } }) },
  { route: 'PATCH /api/databases/:id/properties/:propertyId', request: (w) => ({ path: `/api/databases/${w.DB}/properties/${w.prop}`, body: { name: '메모2' } }) },
  { route: 'POST /api/databases/:id/rows', request: (w) => ({ path: `/api/databases/${w.DB}/rows`, body: {} }) },
  { route: 'PATCH /api/databases/:id/rows/:rowId', request: (w) => ({ path: `/api/databases/${w.DB}/rows/${w.row}`, body: { values: { [w.prop]: '값' } } }) },
  { route: 'DELETE /api/databases/:id/properties/:propertyId', request: (w) => ({ path: `/api/databases/${w.DB}/properties/${w.prop2}` }) }
];
// Routes without a subject id: covered by the list checks below.
const lists = ['GET /api/activities', 'GET /api/planning/tree', 'GET /api/search', 'GET /api/goals', 'GET /api/projects', 'GET /api/milestones', 'GET /api/epics',
  'GET /api/issues', 'GET /api/todos/today', 'GET /api/todos/stale', 'GET /api/calendar', 'POST /api/goals'];
const matrix: string[] = [];

describe('YG-139 member access on every data route', () => {
  beforeAll(async () => {
    S = (await createSpace({ id: A }, '139 공유')).id;
    T = (await createSpace({ id: A }, '139 다른 공간')).id;
    inS = await world(S, '게임'); outS = await world(S, '공부'); other = await world(T, '비밀');
    await pool.query(`INSERT INTO space_members (space_id, user_id, email, role, scope) VALUES ($1, $2, '', 'viewer', 'selected'), ($1, $3, '', 'editor', 'all'), ($1, $4, '', 'editor', 'selected')`, [S, B, C, E]);
    for (const user of [B, E]) await pool.query(`INSERT INTO space_grants (space_id, user_id, subject_type, subject_id) VALUES ($1, $2, 'goal', $3), ($1, $2, 'document', $4)`, [S, user, inS.G, inS.D]);
    // Links across the scope line: the in-scope issue to the out-of-scope page, and the reverse.
    await linkIssue(S, outS.D, inS.I); await linkIssue(S, inS.D, outS.I);
  });
  afterAll(async () => {
    if (process.env.YG139_MATRIX) writeFileSync(process.env.YG139_MATRIX, ['| route | 허용 (E 범위 안) | 범위 밖 (E) | viewer (B 범위 안) | 다른 공간 id (E/C) |', '|---|---|---|---|---|', ...matrix].join('\n') + '\n');
    await pool.end();
  });

  it('covers every member route of SPACE_AWARE', () => {
    const member = [...SPACE_AWARE].filter(([, who]) => who === 'member').map(([route]) => route).filter((route) => !route.startsWith('GET /api/spaces/'));
    const covered = new Set([...cases.map((item) => item.route), ...lists]);
    expect(member.filter((route) => !covered.has(route))).toEqual([]);
  });

  it('allows in scope, 404 out of scope or in another space, 403 for a viewer\'s write', async () => {
    for (const { route, request } of cases) {
      const method = route.split(' ')[0]!;
      const send = (who: Who, w: World, space = S) => { const { path, body } = request(w); return call(who, path, { method, body, space }); };
      const allowed = (await send('e', inS)).status;
      const out = (await send('e', outS)).status;
      const viewer = (await send('b', inS)).status;
      // POST /api/todos names its place instead of ids: other-space names are new names here (E may not make an area; C may).
      const foreign = [(await send('e', other)).status, route === 'POST /api/todos' ? 404 : (await send('c', other)).status];
      matrix.push(`| \`${route}\` | ${allowed} | ${out} | ${viewer} | ${foreign.join(' / ')} |`);
      expect(allowed, route).toBeGreaterThanOrEqual(200);
      expect(allowed, route).toBeLessThan(300);
      expect(out, route).toBe(404);
      expect(viewer, route).toBe(method === 'GET' ? 200 : 403);
      expect(foreign, route).toEqual([404, 404]);
      if (method === 'GET') expect((await send('c', outS)).status, route).toBe(200); // scope all reads the whole space
    }
  });

  it('lists, counts, searches and activity show nothing out of scope', async () => {
    const out = [outS.G, outS.P, outS.M, outS.E, outS.I, outS.D, outS.D2, outS.DB].map((id) => id);
    const leaks = (value: unknown) => out.filter((id) => JSON.stringify(value).includes(id)).concat(JSON.stringify(value).includes('공부') ? ['공부'] : []);
    const paths = ['/api/goals', '/api/projects', '/api/milestones', '/api/epics', '/api/issues', '/api/planning/tree', '/api/documents', '/api/documents?archived=true',
      '/api/search?q=%EA%B3%B5%EB%B6%80', '/api/search?q=%EC%9D%B4%EC%8A%88', '/api/activities', '/api/todos/today', '/api/todos/stale', `/api/calendar?from=2026-12-01&to=2027-01-31`,
      `/api/documents/${inS.D}/issue-links`, `/api/documents?issueId=${inS.I}`];
    for (const who of ['b', 'e'] as const) for (const path of paths) expect(leaks(await json(who, path)), `${who} ${path}`).toEqual([]);
    // What is in scope is there, with counts over it alone.
    const tree = await json('b', '/api/planning/tree');
    expect(tree.map((goal: { id: string }) => goal.id)).toEqual([inS.G]);
    expect(tree[0].progress.total).toBe((await json('b', '/api/issues')).length);
    expect((await json('e', '/api/search?q=%EA%B2%8C%EC%9E%84')).map((hit: { id: string }) => hit.id)).toEqual(expect.arrayContaining([inS.D, inS.I, inS.E, inS.G]));
    expect((await json('c', '/api/planning/tree')).length).toBe(2); // scope all: both areas
    // Activity: the member's own writes above are there, by the member (actor) in the space (owner).
    const { rows } = await pool.query("SELECT DISTINCT actor_id, owner_id FROM activities WHERE subject_id = $1 AND kind = 'issue.updated'", [inS.I]);
    expect(rows).toEqual([{ actor_id: E, owner_id: S }]);
    expect((await json('b', '/api/activities')).some((event: { subjectId: string }) => event.subjectId === inS.I)).toBe(true);
    expect((await call('e', '/api/goals', { method: 'POST', body: { title: '새 영역' } })).status).toBe(404); // top level: scope all only
    expect((await call('b', '/api/goals', { method: 'POST', body: { title: '새 영역' } })).status).toBe(403);
    expect((await call('c', '/api/goals', { method: 'POST', body: { title: 'C 영역' } })).status).toBe(201);
  });

  it('refuses relation fields that point out of scope or into another space, and creates nothing by name there', async () => {
    const goals = async () => Number((await pool.query('SELECT count(*) FROM goals WHERE owner_id = $1', [S])).rows[0].count);
    const before = await goals();
    const refused: [string, string, unknown][] = [
      ['PATCH', `/api/documents/${inS.D2}`, { parentId: outS.D }], ['PATCH', `/api/documents/${inS.D2}`, { parentId: other.D }], ['PATCH', `/api/documents/${inS.D2}`, { parentId: null }],
      ['POST', `/api/documents/${inS.D2}/move`, { parentId: outS.D, index: 0 }], ['POST', `/api/documents/${inS.D2}/move`, { parentId: null, index: 0 }],
      ['POST', '/api/documents', { title: 'x', parentId: outS.D }], ['POST', '/api/documents', { title: 'x' }],
      ['POST', '/api/issues', { epicId: outS.E, title: 'x' }], ['POST', '/api/issues', { epicId: other.E, title: 'x' }],
      ['POST', '/api/epics', { projectId: outS.P, title: 'x' }], ['POST', '/api/epics', { goalId: outS.G, title: 'x' }], ['POST', '/api/epics', { milestoneId: other.M, title: 'x' }],
      ['PATCH', `/api/epics/${inS.E}`, { projectId: outS.P }], ['PATCH', `/api/epics/${inS.E}`, { milestoneId: outS.M }],
      ['POST', '/api/projects', { goalId: outS.G, title: 'x' }], ['POST', '/api/milestones', { projectId: other.P, title: 'x' }],
      ['POST', `/api/documents/${inS.D}/issue-links`, { issueId: other.I }],
      ['POST', '/api/todos', { title: 'x', area: outS.area }], ['POST', '/api/todos', { title: 'x', area: '없던 영역' }], ['POST', '/api/todos', { title: 'x' }],
      ['PATCH', `/api/todos/${inS.I}`, { area: outS.area }], ['PATCH', `/api/todos/${inS.I}`, { area: '없던 영역' }],
      ['POST', '/api/todos/bulk', { action: 'complete', ids: [inS.I, outS.I] }]
    ];
    for (const [method, path, body] of refused) expect((await call('e', path, { method, body })).status, `${method} ${path} ${JSON.stringify(body)}`).toBe(404);
    expect(await goals()).toBe(before); // no area made by name
    expect((await json('a', `/api/issues/${outS.I}`)).status).not.toBe('done'); // the bulk wrote nothing
    // Inside the scope the same fields work: an epic moved to 미배정 stays in its granted goal; a todo lands by name.
    expect((await call('e', `/api/epics/${inS.E}`, { method: 'PATCH', body: { projectId: null } })).status).toBe(200);
    const made = await call('e', '/api/todos', { method: 'POST', body: { title: '새 에픽에 할 일', area: inS.area, epic: '새로 만든 에픽' } });
    expect(made.status).toBe(200);
    expect((await made.json()).area).toBe(inS.area);
    // A same-named area out of scope is not seen: the name resolves to the readable one, the other's name never echoed.
    await createGoal(S, inS.area);
    const same = await call('e', '/api/todos', { method: 'POST', body: { title: '동명 영역', area: inS.area, epic: '동명 시험' } });
    expect(same.status).toBe(200);
    expect((await call('a', '/api/todos', { method: 'POST', body: { title: '소유자', area: inS.area, epic: '동명 시험 2' } })).status).toBe(400); // the owner sees both
    // Scope all may place at the top level.
    expect((await call('c', `/api/documents/${inS.D2}`, { method: 'PATCH', body: { parentId: null } })).status).toBe(200);
  });

  it('gives members no public link token, no parent they cannot read, and no out-of-scope names in activity', async () => {
    const token = (await (await call('a', `/api/documents/${inS.D}/share`, { method: 'POST' })).json()).shareToken as string;
    expect(token).toBeTruthy();
    expect((await json('a', `/api/documents/${inS.D}`)).shareToken).toBe(token);
    for (const who of ['b', 'e', 'c'] as const) for (const path of [`/api/documents/${inS.D}`, '/api/documents', `/api/documents?issueId=${inS.I}`]) {
      const body = JSON.stringify(await json(who, path));
      expect(body.includes(token), `${who} ${path}`).toBe(false);
    }
    // A page granted without its parent is a root for the member; scope all keeps the real parent.
    await pool.query(`INSERT INTO space_grants (space_id, user_id, subject_type, subject_id) VALUES ($1, $2, 'document', $3)`, [S, B, outS.D2]);
    expect((await json('b', `/api/documents/${outS.D2}`)).parentId).toBeNull();
    expect((await json('b', '/api/documents')).find((doc: { id: string }) => doc.id === outS.D2).parentId).toBeNull();
    expect((await json('c', `/api/documents/${outS.D2}`)).parentId).toBe(outS.D);
    await pool.query(`DELETE FROM space_grants WHERE space_id = $1 AND user_id = $2 AND subject_id = $3`, [S, B, outS.D2]);
    // An in-scope todo that once sat in an out-of-scope area: its history names that area only for those who can see it.
    for (const w of [outS, inS]) expect((await call('a', `/api/todos/${inS.I}`, { method: 'PATCH', body: { area: w.area, epic: w.epic } })).status).toBe(200);
    const moves = async (who: Who) => JSON.stringify((await json(who, '/api/activities')).filter((event: { subjectId: string }) => event.subjectId === inS.I));
    expect(await moves('a')).toContain(outS.area);
    expect(await moves('c')).toContain(outS.area);
    for (const who of ['b', 'e'] as const) {
      const seen = await moves(who);
      expect(seen, who).not.toContain('공부');
      expect(seen, who).toContain('(접근 불가)');
      expect(seen, who).toContain(inS.area); // names in scope stay
    }
  });

  it('keeps sharing to the owner and answers 404 to a member the moment access is revoked', async () => {
    for (const method of ['POST', 'DELETE']) expect((await call('c', `/api/documents/${inS.D}/share`, { method })).status).toBe(404);
    for (const path of ['/api/ticket-prefixes', '/api/captures', '/api/pats']) expect((await call('c', path)).status, path).toBe(404);
    expect((await call('e', `/api/documents/${inS.D}`, { method: 'PATCH', body: { body: '회수 전' } })).status).toBe(200);
    await pool.query('DELETE FROM space_grants WHERE space_id = $1 AND user_id = $2', [S, E]);
    expect((await call('e', `/api/documents/${inS.D}`, { method: 'PATCH', body: { body: '범위 회수 후' } })).status).toBe(404);
    await pool.query('UPDATE space_members SET revoked_at = now() WHERE space_id = $1 AND user_id = $2', [S, C]);
    expect((await call('c', `/api/documents/${inS.D}`, { method: 'PATCH', body: { body: '멤버 회수 후' } })).status).toBe(404);
    expect((await json('a', `/api/documents/${inS.D}`)).body).toBe('회수 전');
  });
});
