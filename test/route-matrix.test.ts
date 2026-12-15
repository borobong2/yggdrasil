import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createApp } from '../src/server/app.js';
import { installTestOwner } from '../src/server/auth.js';
import { createCapture } from '../src/server/captures.js';
import { createDatabase, createProperty, createRow } from '../src/server/databases.js';
import { createDocumentFile } from '../src/server/document-files.js';
import { createDocument, linkIssue, shareDocument } from '../src/server/documents.js';
import { createEvidence } from '../src/server/evidence.js';
import { connectRepo } from '../src/server/github.js';
import { createInvite } from '../src/server/invites.js';
import { issuePat } from '../src/server/pats.js';
import { createSpace, SPACE_AWARE } from '../src/server/spaces.js';
import type { FileStorage } from '../src/server/storage.js';
import { createEpic, createGoal, createIssue, createMilestone, createProject } from '../src/server/work.js';

// YG-140: every registered route × every kind of caller, through the real app (auth, space guard, route guards and the
// handler itself), not the policy functions alone. A owns shared spaces S1 and S2 and the personal space PA. In S1, B is
// a viewer and E an editor, both scope selected (granted goal G and page D of the fixture used); C is an editor with
// scope all. In S2, C is a viewer with scope all. In PA (A's personal space) B is a viewer with scope selected.
// D is signed in but a member of none of them. Allowed cells must reach the handler (the response names the space) and
// succeed; denied cells must be the guard's own answer (401, 404 without a space, or a viewer's 403), never data.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const ids = { a: '00000000-0000-4000-8000-0000001400a1', b: '00000000-0000-4000-8000-0000001400b2', c: '00000000-0000-4000-8000-0000001400c3',
  d: '00000000-0000-4000-8000-0000001400d4', e: '00000000-0000-4000-8000-0000001400e5' } as const;
type Who = keyof typeof ids;
for (const [who, id] of Object.entries(ids)) installTestOwner(`yg140m-${who}`, { id });
const objects = new Map<string, ArrayBuffer>();
const storage: FileStorage = { async put(path, bytes) { objects.set(path, bytes.slice().buffer); }, async get(path) { return objects.get(path) ?? null; } };
const plan = { design: { title: '전달 계획', body: '작게 나눈다.' }, lanes: { fe: ['화면'], be: ['검증'], docs: ['문서'] } };
const app = createApp(async () => ({ output: { title: '제안', type: 'project', targetId: null }, model: { provider: 'fake', name: 'fake-1' } }),
  async () => ({ output: plan, model: { provider: 'fake', name: 'fake-1' } }), storage);
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

let S1: string, S2: string;
const PA = ids.a;

/** One fixture in a space: G ▸ P ▸ M, Ep (in P/M) ▸ I with evidence; page D (shared publicly) ▸ D2, a database on D, a file on D. */
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function fixture(space: string) {
  const tag = crypto.randomUUID().slice(0, 8); // area and epic names are unique: POST /api/todos resolves them by name
  const area = `게임 ${tag}`, epic = `보스전 ${tag}`;
  const G = (await createGoal(space, area)).id;
  const P = (await createProject(space, G, '레벨 디자인')).id;
  const M = (await createMilestone(space, P, '1차 마감')).id;
  const Ep = (await createEpic(space, null, epic, { projectId: P, milestoneId: M })).id;
  const I = (await createIssue(space, Ep, '보스 패턴', 'p3', null, null)).id;
  const EV = (await createEvidence(space, I, 'https://example.com/evidence')).id;
  const D = (await createDocument(space, '게임 기획서', '본문', null)).id;
  const D2 = (await createDocument(space, '캐릭터', '', D)).id;
  await linkIssue(space, D, I);
  const DB = (await createDatabase(space, D, '몬스터 표')).id;
  const prop = (await createProperty(space, DB, { name: '메모', type: 'text' })).id;
  const prop2 = (await createProperty(space, DB, { name: '지울 것', type: 'text' })).id;
  const row = (await createRow(space, DB, { title: '슬라임' })).id;
  const F = crypto.randomUUID();
  await createDocumentFile(storage, space, D, F, 'image/png', png);
  const share = (await shareDocument(space, D, true)).shareToken!;
  // Grants of the selected-scope members of this space, to this fixture's goal and page.
  const selected = space === S1 ? [ids.b, ids.e] : space === PA ? [ids.b] : [];
  for (const user of selected) await pool.query(`INSERT INTO space_grants (space_id, user_id, subject_type, subject_id) VALUES ($1, $2, 'goal', $3), ($1, $2, 'document', $4)`, [space, user, G, D]);
  const once = <T>(make: () => Promise<T>) => { let made: Promise<T> | undefined; return () => (made ??= make()); };
  return {
    space, area, epic, G, P, M, E: Ep, I, EV, D, D2, DB, prop, prop2, row, F, share,
    // A disposable member and invite of this space, for the owner's member-management routes.
    member: once(async () => {
      const user = crypto.randomUUID();
      await pool.query(`INSERT INTO space_members (space_id, user_id, email, role, scope) VALUES ($1, $2, $3, 'viewer', 'selected')`, [space, user, `${user}@example.test`]);
      return user;
    }),
    invite: once(async () => (await createInvite(space, ids.a, { email: `${crypto.randomUUID()}@example.test`, role: 'viewer', scope: 'selected', grants: [], expiresInDays: 7 })).invite.id),
    // A's personal-only rows (they key on the actor, whatever the space).
    capture: once(async () => (await createCapture(ids.a, '정원 계획')).id),
    proposal: once(async () => {
      const capture = (await createCapture(ids.a, '정원 계획')).id;
      const response = await app.request(`/api/captures/${capture}/delivery-plan`, { method: 'POST', headers: { authorization: 'Bearer yg140m-a' } });
      return ((await response.json()) as { id: string }).id;
    }),
    pat: once(async () => (await issuePat(ids.a, '행렬')).id),
    repo: once(async () => (await connectRepo(ids.a, `synthetic/repo-${crypto.randomUUID().slice(0, 8)}`, 'SYN')).id)
  };
}

type Request = { path: string; body?: unknown; headers?: Record<string, string> };
const routes: Record<string, (f: Fixture) => Request | Promise<Request>> = {
  'GET /api/health': () => ({ path: '/api/health' }),
  'GET /api/config': () => ({ path: '/api/config' }),
  'GET /api/spaces': () => ({ path: '/api/spaces' }),
  'POST /api/spaces': () => ({ path: '/api/spaces', body: { name: '행렬 공간' } }),
  'GET /api/spaces/current': () => ({ path: '/api/spaces/current' }),
  'POST /api/spaces/invites/accept': () => ({ path: '/api/spaces/invites/accept', body: { token: 'not-a-real-invite-token' } }),
  'GET /api/spaces/current/members': () => ({ path: '/api/spaces/current/members' }),
  'PATCH /api/spaces/current/members/:userId': async (f) => ({ path: `/api/spaces/current/members/${await f.member()}`, body: { role: 'editor' } }),
  'DELETE /api/spaces/current/members/:userId': async (f) => ({ path: `/api/spaces/current/members/${await f.member()}` }),
  'GET /api/spaces/current/invites': () => ({ path: '/api/spaces/current/invites' }),
  'POST /api/spaces/current/invites': () => ({ path: '/api/spaces/current/invites', body: { email: `${crypto.randomUUID()}@example.test`, role: 'viewer' } }),
  'DELETE /api/spaces/current/invites/:id': async (f) => ({ path: `/api/spaces/current/invites/${await f.invite()}` }),
  'GET /api/spaces/current/audit': () => ({ path: '/api/spaces/current/audit' }),
  'GET /api/search': () => ({ path: '/api/search?q=%EA%B2%8C%EC%9E%84' }),
  'ALL /mcp': () => ({ path: '/mcp', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, headers: { accept: 'application/json, text/event-stream' } }),
  'POST /api/captures': () => ({ path: '/api/captures', body: { text: '새 생각' } }),
  'GET /api/captures': () => ({ path: '/api/captures' }),
  'GET /api/captures/:id/suggestions': async (f) => ({ path: `/api/captures/${await f.capture()}/suggestions` }),
  'POST /api/captures/:id/suggestions': async (f) => ({ path: `/api/captures/${await f.capture()}/suggestions` }),
  'GET /api/captures/:id/delivery-plan': async (f) => ({ path: `/api/captures/${await f.capture()}/delivery-plan` }),
  'POST /api/captures/:id/delivery-plan': async (f) => ({ path: `/api/captures/${await f.capture()}/delivery-plan` }),
  'POST /api/delivery-plan-proposals/:id/accept': async (f) => ({ path: `/api/delivery-plan-proposals/${await f.proposal()}/accept` }),
  'POST /api/delivery-plan-proposals/:id/dismiss': async (f) => ({ path: `/api/delivery-plan-proposals/${await f.proposal()}/dismiss` }),
  'POST /api/goals': () => ({ path: '/api/goals', body: { title: '새 영역' } }),
  'GET /api/goals': () => ({ path: '/api/goals' }),
  'GET /api/goals/:id': (f) => ({ path: `/api/goals/${f.G}` }),
  'PATCH /api/goals/:id': (f) => ({ path: `/api/goals/${f.G}`, body: { title: f.area } }),
  'DELETE /api/goals/:id': (f) => ({ path: `/api/goals/${f.G}` }),
  'POST /api/projects': (f) => ({ path: '/api/projects', body: { goalId: f.G, title: '새 프로젝트' } }),
  'GET /api/projects': () => ({ path: '/api/projects' }),
  'PATCH /api/projects/:id': (f) => ({ path: `/api/projects/${f.P}`, body: { title: '레벨 디자인 2' } }),
  'POST /api/milestones': (f) => ({ path: '/api/milestones', body: { projectId: f.P, title: '새 마일스톤' } }),
  'GET /api/milestones': () => ({ path: '/api/milestones' }),
  'PATCH /api/milestones/:id': (f) => ({ path: `/api/milestones/${f.M}`, body: { targetDate: '2027-01-31' } }),
  'POST /api/epics': (f) => ({ path: '/api/epics', body: { projectId: f.P, title: '새 에픽' } }),
  'GET /api/epics': () => ({ path: '/api/epics' }),
  'GET /api/epics/:id': (f) => ({ path: `/api/epics/${f.E}` }),
  'PATCH /api/epics/:id': (f) => ({ path: `/api/epics/${f.E}`, body: { title: f.epic } }),
  'DELETE /api/epics/:id': (f) => ({ path: `/api/epics/${f.E}` }),
  'POST /api/issues': (f) => ({ path: '/api/issues', body: { epicId: f.E, title: '새 이슈' } }),
  'GET /api/issues': () => ({ path: '/api/issues' }),
  'GET /api/issues/:id': (f) => ({ path: `/api/issues/${f.I}` }),
  'PATCH /api/issues/:id': (f) => ({ path: `/api/issues/${f.I}`, body: { priority: 'p2' } }),
  'DELETE /api/issues/:id': (f) => ({ path: `/api/issues/${f.I}` }),
  'POST /api/issues/:issueId/evidence': (f) => ({ path: `/api/issues/${f.I}/evidence`, body: { url: 'https://example.com/more' } }),
  'GET /api/issues/:issueId/evidence': (f) => ({ path: `/api/issues/${f.I}/evidence` }),
  'DELETE /api/issues/:issueId/evidence/:id': (f) => ({ path: `/api/issues/${f.I}/evidence/${f.EV}` }),
  'GET /api/pats': () => ({ path: '/api/pats' }),
  'POST /api/pats': () => ({ path: '/api/pats', body: { label: '새 토큰' } }),
  'POST /api/pats/:id/revoke': async (f) => ({ path: `/api/pats/${await f.pat()}/revoke` }),
  'POST /api/documents': (f) => ({ path: '/api/documents', body: { title: '새 하위 문서', parentId: f.D } }),
  'GET /api/documents': () => ({ path: '/api/documents' }),
  'GET /api/documents/:id': (f) => ({ path: `/api/documents/${f.D}` }),
  'PATCH /api/documents/:id': (f) => ({ path: `/api/documents/${f.D}`, body: { body: '고친 본문' } }),
  'POST /api/documents/:id/move': (f) => ({ path: `/api/documents/${f.D2}/move`, body: { parentId: f.D, index: 0 } }),
  'POST /api/documents/:id/archive': (f) => ({ path: `/api/documents/${f.D2}/archive` }),
  'POST /api/documents/:id/restore': (f) => ({ path: `/api/documents/${f.D2}/restore` }),
  'POST /api/documents/:id/share': (f) => ({ path: `/api/documents/${f.D2}/share` }),
  'DELETE /api/documents/:id/share': (f) => ({ path: `/api/documents/${f.D}/share` }),
  'GET /api/documents/:id/issue-links': (f) => ({ path: `/api/documents/${f.D}/issue-links` }),
  'POST /api/documents/:id/issue-links': (f) => ({ path: `/api/documents/${f.D2}/issue-links`, body: { issueId: f.I } }),
  'POST /api/documents/:id/files': (f) => { const body = new FormData(); body.set('file', new File([png], 'a.png', { type: 'image/png' })); return { path: `/api/documents/${f.D}/files`, body }; },
  'GET /files/:id': (f) => ({ path: `/files/${f.F}` }),
  'GET /api/space-grants/preview': (f) => ({ path: `/api/space-grants/preview?subjects=goal:${f.G}` }),
  'GET /api/space-grants/:userId': async (f) => ({ path: `/api/space-grants/${await f.member()}` }),
  'PUT /api/space-grants/:userId': async (f) => ({ path: `/api/space-grants/${await f.member()}`, body: { grants: [{ type: 'goal', id: f.G }] } }),
  'POST /api/documents/:id/databases': (f) => ({ path: `/api/documents/${f.D}/databases`, body: { title: '새 표' } }),
  'GET /api/databases/:id': (f) => ({ path: `/api/databases/${f.DB}` }),
  'PATCH /api/databases/:id': (f) => ({ path: `/api/databases/${f.DB}`, body: { title: '몬스터 표 2' } }),
  'POST /api/databases/:id/properties': (f) => ({ path: `/api/databases/${f.DB}/properties`, body: { name: '체력', type: 'number' } }),
  'PATCH /api/databases/:id/properties/:propertyId': (f) => ({ path: `/api/databases/${f.DB}/properties/${f.prop}`, body: { name: '메모2' } }),
  'DELETE /api/databases/:id/properties/:propertyId': (f) => ({ path: `/api/databases/${f.DB}/properties/${f.prop2}` }),
  'POST /api/databases/:id/rows': (f) => ({ path: `/api/databases/${f.DB}/rows`, body: {} }),
  'PATCH /api/databases/:id/rows/:rowId': (f) => ({ path: `/api/databases/${f.DB}/rows/${f.row}`, body: { values: { [f.prop]: '값' } } }),
  'GET /api/planning/tree': () => ({ path: '/api/planning/tree' }),
  'PATCH /api/issues/:id/move': (f) => ({ path: `/api/issues/${f.I}/move`, body: { status: 'doing', position: 0 } }),
  'POST /api/todos': (f) => ({ path: '/api/todos', body: { title: '이름으로 만든 할 일', area: f.area, epic: f.epic } }),
  'GET /api/calendar': () => ({ path: '/api/calendar?from=2026-12-01&to=2026-12-31' }),
  'GET /api/todos/today': () => ({ path: '/api/todos/today' }),
  'GET /api/todos/stale': () => ({ path: '/api/todos/stale' }),
  'POST /api/todos/:id/promote': (f) => ({ path: `/api/todos/${f.I}/promote`, body: { prefix: 'MTX' } }),
  'GET /api/ticket-prefixes': () => ({ path: '/api/ticket-prefixes' }),
  'PUT /api/ticket-prefixes/:epicId': (f) => ({ path: `/api/ticket-prefixes/${f.E}`, body: { prefix: 'MTX' } }),
  'POST /api/todos/bulk': (f) => ({ path: '/api/todos/bulk', body: { action: 'hold', ids: [f.I], hold: 'waiting' } }),
  'PATCH /api/todos/:id': (f) => ({ path: `/api/todos/${f.I}`, body: { notes: '메모' } }),
  'POST /api/todos/:id/archive': (f) => ({ path: `/api/todos/${f.I}/archive` }),
  'POST /api/todos/:id/unarchive': (f) => ({ path: `/api/todos/${f.I}/unarchive` }),
  'POST /api/todos/:id/complete': (f) => ({ path: `/api/todos/${f.I}/complete` }),
  'GET /api/activities': () => ({ path: '/api/activities' }),
  'GET /api/github/repos': () => ({ path: '/api/github/repos' }),
  'POST /api/github/repos': () => ({ path: '/api/github/repos', body: { fullName: `synthetic/new-${crypto.randomUUID().slice(0, 8)}`, prefix: 'NEW' } }),
  'DELETE /api/github/repos/:id': async (f) => ({ path: `/api/github/repos/${await f.repo()}` }),
  'POST /api/webhooks/github': () => ({ path: '/api/webhooks/github', body: {} }),
  'GET /api/briefing/settings': () => ({ path: '/api/briefing/settings' }),
  'PUT /api/briefing/settings': () => ({ path: '/api/briefing/settings', body: { enabled: false } }),
  'POST /api/briefing/test': () => ({ path: '/api/briefing/test' }),
  'POST /api/briefing/run': () => ({ path: '/api/briefing/run' }),
  'GET /api/review/week': () => ({ path: '/api/review/week' }),
  'GET /s/:token/files/:id': (f) => ({ path: `/s/${f.share}/files/${f.F}` }),
  'GET /api/share/:token/databases/:id': (f) => ({ path: `/api/share/${f.share}/databases/${f.DB}` }),
  'GET /api/share/:token/:docId?': (f) => ({ path: `/api/share/${f.share}` }),
  'GET /s/:token/:docId?': (f) => ({ path: `/s/${f.share}` })
};

/** A caller: who signs in (none = anonymous) and which space the tab names (none = the personal space). */
type Column = { name: string; who?: Who; space: () => string | undefined; member: boolean; owner: boolean; viewer: boolean; personal: boolean };
const columns: Column[] = [
  { name: 'anonymous', space: () => S1, member: false, owner: false, viewer: false, personal: false },
  { name: 'D non-member S1', who: 'd', space: () => S1, member: false, owner: false, viewer: false, personal: false },
  { name: 'B viewer/selected S1', who: 'b', space: () => S1, member: true, owner: false, viewer: true, personal: false },
  { name: 'E editor/selected S1', who: 'e', space: () => S1, member: true, owner: false, viewer: false, personal: false },
  { name: 'C editor/all S1', who: 'c', space: () => S1, member: true, owner: false, viewer: false, personal: false },
  { name: 'C viewer/all S2', who: 'c', space: () => S2, member: true, owner: false, viewer: true, personal: false },
  { name: 'A owner S1', who: 'a', space: () => S1, member: true, owner: true, viewer: false, personal: false },
  { name: 'A personal', who: 'a', space: () => undefined, member: true, owner: true, viewer: false, personal: true },
  { name: 'B viewer/selected in PA', who: 'b', space: () => PA, member: true, owner: false, viewer: true, personal: false }
];

// Routes outside the session guard, with their own answers (the same for every caller unless a function of the column).
const PUBLIC: Record<string, (column: Column) => number> = {
  'GET /api/health': () => 200,
  'GET /api/config': () => 200,
  'ALL /mcp': () => 401, // PATs only: a session token is not one
  'POST /api/webhooks/github': (column) => column.space() === undefined ? 503 : 404, // a space header is 404; unconfigured here
  'POST /api/briefing/run': (column) => column.space() === undefined ? 503 : 404,
  'GET /s/:token/files/:id': () => 200,
  'GET /api/share/:token/databases/:id': () => 200,
  'GET /api/share/:token/:docId?': () => 200,
  'GET /s/:token/:docId?': () => 200
};
// User-level routes (no space): any signed-in user reaches the handler.
const USER_LEVEL: Record<string, number> = { 'GET /api/spaces': 200, 'POST /api/spaces': 201, 'POST /api/spaces/invites/accept': 404 };
// Handlers that answer other than 2xx to an allowed caller, by design (the response still names the space).
const HANDLER: Record<string, (column: Column) => number | undefined> = {
  'POST /api/goals': (column) => column.member && !column.owner && column.name.includes('selected') ? 404 : undefined, // selected scope: no top level
  'POST /api/briefing/test': () => 503 // no Telegram configured in tests
};

type Outcome = { status: number; space: string | null; body: string };
const NOT_FOUND = JSON.stringify({ error: 'Not found' });
function expected(route: string, column: Column): { status: number; reach: boolean } {
  if (PUBLIC[route]) return { status: PUBLIC[route]!(column), reach: false };
  if (!column.who) return { status: 401, reach: false };
  if (USER_LEVEL[route] !== undefined) return { status: USER_LEVEL[route]!, reach: false };
  const who = SPACE_AWARE.get(route);
  const allowed = column.personal || (who === 'member' && column.member) || (who === 'owner' && column.owner);
  if (!allowed) return { status: 404, reach: false };
  const method = route.split(' ')[0]!;
  if (column.viewer && method !== 'GET' && !route.includes(' /api/spaces/')) return { status: 403, reach: true };
  return { status: HANDLER[route]?.(column) ?? 0, reach: true }; // 0: any 2xx
}

const results: string[] = [];
describe('YG-140 route × caller matrix (HTTP, real handlers)', () => {
  const shared = new Map<string | undefined, Fixture>();
  beforeAll(async () => {
    S1 = (await createSpace({ id: ids.a }, '행렬 공유 1')).id;
    S2 = (await createSpace({ id: ids.a }, '행렬 공유 2')).id;
    await pool.query(`INSERT INTO space_members (space_id, user_id, email, role, scope) VALUES ($1, $2, '', 'viewer', 'selected'), ($1, $3, '', 'editor', 'selected'), ($1, $4, '', 'editor', 'all'), ($5, $4, '', 'viewer', 'all')`, [S1, ids.b, ids.e, ids.c, S2]);
    await app.request('/api/spaces', { headers: { authorization: 'Bearer yg140m-a' } }); // A's personal space and owner row
    // The test DB outlives a run: reset B's membership of PA (scope selected, no grants beyond this run's fixtures).
    await pool.query(`INSERT INTO space_members (space_id, user_id, email, role, scope) VALUES ($1, $2, '', 'viewer', 'selected')
      ON CONFLICT (space_id, user_id) DO UPDATE SET role = 'viewer', scope = 'selected', revoked_at = NULL`, [PA, ids.b]);
    await pool.query('DELETE FROM space_grants WHERE space_id = $1 AND user_id = $2', [PA, ids.b]);
    for (const space of [S1, S2, PA]) shared.set(space, await fixture(space));
  }, 60_000);
  afterAll(async () => {
    if (process.env.YG140_MATRIX) writeFileSync(process.env.YG140_MATRIX, results.join('\n') + '\n');
    await pool.end();
  });

  it('covers every registered route exactly once', () => {
    // app.use middleware registers as ALL; /mcp is the one handler registered with app.all.
    const registered = [...new Set(app.routes.filter((route) => route.method !== 'ALL' || route.path === '/mcp').map((route) => `${route.method} ${route.path}`))];
    expect(registered.filter((route) => !routes[route]).sort()).toEqual([]);
    expect(Object.keys(routes).filter((route) => !registered.includes(route))).toEqual([]);
  });

  it('answers every caller as the policy says', async () => {
    const failures: string[] = [];
    let cells = 0;
    for (const [route, build] of Object.entries(routes)) {
      for (const column of columns) {
        const want = expected(route, column);
        const space = column.space();
        const fixtureSpace = space ?? PA;
        // Allowed writes get a fixture of their own (they change or delete it); everything else reads a shared one.
        const own = want.reach && !route.startsWith('GET ');
        const f = own ? await fixture(fixtureSpace) : shared.get(fixtureSpace)!;
        const { path, body, headers } = await build(f);
        const method = route.startsWith('ALL ') ? 'POST' : route.split(' ')[0]!;
        const form = body instanceof FormData;
        const response = await app.request(path, { method, headers: {
          ...(column.who ? { authorization: `Bearer yg140m-${column.who}` } : {}),
          ...(space ? { 'X-Yggdrasil-Space': space } : {}),
          ...(form || body === undefined ? {} : { 'content-type': 'application/json' }), ...headers
        }, ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }) });
        const got: Outcome = { status: response.status, space: response.headers.get('X-Yggdrasil-Space'), body: await response.text() };
        cells++;
        results.push(`${route}\t${column.name}\t${got.status}`);
        const wrong = (why: string) => failures.push(`${route} · ${column.name}: ${why} (got ${got.status} ${got.body.slice(0, 120)})`);
        if (want.reach) {
          // Reached the handler: the response names the resolved space (the personal space when no header was sent).
          if (got.space !== fixtureSpace) wrong(`expected the handler in ${fixtureSpace}`);
          if (want.status === 0 ? got.status < 200 || got.status >= 300 : got.status !== want.status) wrong(`expected ${want.status || '2xx'}`);
          if (got.status === 403 && got.body !== JSON.stringify({ error: 'Forbidden' })) wrong('a 403 carries nothing else');
        } else {
          if (got.status !== want.status) wrong(`expected ${want.status}`);
          // A guard refusal says nothing about the space or the subject.
          if (got.status === 404 && !PUBLIC[route] && !USER_LEVEL[route] && (got.space !== null || got.body !== NOT_FOUND)) wrong('a refusal must not name the space or carry data');
          if (got.status === 401 && got.body !== JSON.stringify({ error: 'Unauthorized' })) wrong('a 401 carries nothing else');
        }
      }
    }
    expect(failures).toEqual([]);
    expect(cells).toBe(Object.keys(routes).length * columns.length);
    expect(cells).toBeGreaterThanOrEqual(900);
  }, 300_000);
});
