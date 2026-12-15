import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { app } from '../src/server/app.js';
import { installTestOwner } from '../src/server/auth.js';
import { createDocument, linkIssue, shareDocument } from '../src/server/documents.js';
import { createSpace } from '../src/server/spaces.js';
import { createEpic, createGoal, createIssue, createProject } from '../src/server/work.js';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';
const C = '00000000-0000-4000-8000-0000000138c0';
const tokenA = 'Bearer test-owner-token', tokenB = 'Bearer test-owner-two-token', tokenC = 'Bearer test-138-c-token';
installTestOwner('test-138-c-token', { id: C });

let S: string, T: string;
const id: Record<string, string> = {};
function call(authorization: string, path: string, { space, method = 'GET', body }: { space?: string; method?: string; body?: unknown } = {}) {
  return app.request(path, { method, headers: { authorization, 'content-type': 'application/json', ...(space ? { 'X-Yggdrasil-Space': space } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const put = (grants: unknown, userId = B, space = S, token = tokenA) => call(token, `/api/space-grants/${userId}`, { space, method: 'PUT', body: { grants } });
const saved = async () => (await pool.query('SELECT subject_type, subject_id FROM space_grants WHERE space_id = $1 AND user_id = $2 ORDER BY subject_type', [S, B])).rows;

describe('space grants API (owner only)', () => {
  beforeAll(async () => {
    S = (await createSpace({ id: A }, 'grants S')).id;
    T = (await createSpace({ id: A }, 'grants T')).id;
    await pool.query("INSERT INTO space_members (space_id, user_id, email, role, scope) VALUES ($1, $2, 'b@example.test', 'editor', 'selected'), ($1, $3, 'c@example.test', 'viewer', 'selected')", [S, B, C]);
    id.G1 = (await createGoal(S, '게임')).id; id.G2 = (await createGoal(S, '공부')).id;
    id.P1 = (await createProject(S, id.G1, '같은 이름')).id; id.P2 = (await createProject(S, id.G1, '같은 이름')).id;
    id.E1 = (await createEpic(S, null, 'E1', { projectId: id.P1 })).id; id.E4 = (await createEpic(S, id.G2, 'E4')).id;
    id.I1 = (await createIssue(S, id.E1, 'I1', 'p3', null, null)).id; id.I4 = (await createIssue(S, id.E4, 'I4', 'p3', null, null)).id;
    id.D1 = (await createDocument(S, 'D1', '', null)).id; id.D2 = (await createDocument(S, 'D2', '', id.D1)).id; id.X = (await createDocument(S, 'X', '', null)).id;
    await shareDocument(S, id.D2, true); await shareDocument(S, id.X, true);
    await linkIssue(S, id.X, id.I1); await linkIssue(S, id.D2, id.I4);
    id.TG = (await createGoal(T, '게임')).id;
  });
  afterAll(async () => {
    await pool.query('DELETE FROM space_members WHERE space_id = $1 AND user_id = $2', [A, B]);
    await pool.query('DELETE FROM space_grants WHERE space_id = $1', [A]);
    await pool.end();
  });

  it('replaces a member\'s grants by stable id and returns what they open, with links and public links called out', async () => {
    const response = await put([{ type: 'project', id: id.P1 }, { type: 'document', id: id.D1!.toUpperCase() }]);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.grants).toEqual([{ type: 'document', id: id.D1 }, { type: 'project', id: id.P1 }]);
    expect(body.preview.subjects).toEqual([{ type: 'document', id: id.D1, title: 'D1', path: [] }, { type: 'project', id: id.P1, title: '같은 이름', path: ['게임'] }]);
    const { included } = body.preview;
    expect(included.projects).toEqual({ count: 1, items: [{ id: id.P1, title: '같은 이름' }] }); // the same-named P2 stays out
    expect(included.goals.count).toBe(0);
    expect(included.issues.items.map((item: { title: string }) => item.title)).toEqual(['I1']);
    expect(included.documents.items.map((item: { title: string }) => item.title)).toEqual(['D1', 'D2']);
    expect(body.preview.publicLinks).toEqual([{ id: id.D2, title: 'D2' }]); // X has a link too but is out of scope
    // Owner-only: the linked items outside are named so the owner sees what is not followed (contract v1.3).
    expect(body.preview.excludedLinks.items).toEqual(expect.arrayContaining([{ id: id.X, title: 'X' }, { id: id.I4, title: 'I4' }]));
    expect(body.preview.excludedLinks.count).toBe(2);
    expect(await saved()).toEqual([{ subject_type: 'document', subject_id: id.D1 }, { subject_type: 'project', subject_id: id.P1 }]);
    const audit = await pool.query("SELECT actor_id, target_user_id, payload FROM space_audit WHERE space_id = $1 AND kind = 'member.grant'", [S]);
    expect(audit.rows.at(-1)).toMatchObject({ actor_id: A, target_user_id: B });
    // Reading back gives the same; a share token is untouched by grants.
    const read = await (await call(tokenA, `/api/space-grants/${B}`, { space: S })).json();
    expect(read.grants).toEqual(body.grants);
    expect((await pool.query('SELECT share_token FROM documents WHERE id = $1', [id.D2])).rows[0].share_token).toBeTruthy();
  });

  it('counts databases and files on live pages only: trash and restore move them out and back', async () => {
    const child = (await createDocument(S, 'child with db', '', id.D1!)).id;
    for (const page of [id.D1!, child]) {
      await pool.query('INSERT INTO databases (id, owner_id, document_id) VALUES ($1, $2, $3)', [crypto.randomUUID(), S, page]);
      const file = crypto.randomUUID();
      await pool.query("INSERT INTO document_files (id, owner_id, document_id, path, mime, size) VALUES ($1, $2, $3, $4, 'text/plain', 1)", [file, S, page, `test/${file}`]);
    }
    const counts = async () => { const { included } = await (await call(tokenA, `/api/space-grants/preview?subjects=document:${id.D1}`, { space: S })).json();
      return [included.documents.count, included.databases, included.files]; };
    expect(await counts()).toEqual([3, 2, 2]);
    expect((await call(tokenA, `/api/documents/${child}/archive`, { space: S, method: 'POST' })).status).toBe(200);
    expect(await counts()).toEqual([2, 1, 1]);
    expect((await call(tokenA, `/api/documents/${child}/restore`, { space: S, method: 'POST' })).status).toBe(200);
    expect(await counts()).toEqual([3, 2, 2]);
    await pool.query('DELETE FROM document_files WHERE owner_id = $1', [S]); await pool.query('DELETE FROM databases WHERE owner_id = $1', [S]);
    await pool.query('DELETE FROM documents WHERE id = $1', [child]);
  });

  it('rejects names, other spaces\' ids, unknown types and oversize lists, and keeps the saved grants', async () => {
    const before = await saved();
    for (const bad of [[{ type: 'goal', id: '게임' }], [{ type: 'goal', id: id.TG }], [{ type: 'issue', id: id.I1 }], [{ type: 'project', id: id.G1 }],
      Array.from({ length: 201 }, () => ({ type: 'goal', id: crypto.randomUUID() })), 'goal', [null]]) {
      expect((await put(bad)).status).toBe(400);
    }
    expect((await call(tokenA, `/api/space-grants/${B}`, { space: S, method: 'PUT', body: {} })).status).toBe(400);
    expect(await saved()).toEqual(before);
    // An empty list clears; duplicates collapse.
    expect((await (await put([])).json()).grants).toEqual([]);
    expect((await (await put([{ type: 'goal', id: id.G1 }, { type: 'goal', id: id.G1 }])).json()).grants).toEqual([{ type: 'goal', id: id.G1 }]);
    // Another member's grants are separate.
    expect((await (await call(tokenA, `/api/space-grants/${C}`, { space: S })).json()).grants).toEqual([]);
  });

  it('previews an unsaved selection without saving it', async () => {
    const before = await saved();
    const response = await call(tokenA, `/api/space-grants/preview?subjects=goal:${id.G2},epic:${id.E1}`, { space: S });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.included.goals.items).toEqual([{ id: id.G2, title: '공부' }]);
    expect(body.included.issues.items.map((item: { title: string }) => item.title).sort()).toEqual(['I1', 'I4']);
    expect(body.included.documents.count).toBe(0);
    expect((await call(tokenA, '/api/space-grants/preview', { space: S })).status).toBe(200);
    expect((await call(tokenA, `/api/space-grants/preview?subjects=goal:${id.TG}`, { space: S })).status).toBe(400);
    expect((await call(tokenA, '/api/space-grants/preview?subjects=goal:게임', { space: S })).status).toBe(400);
    expect(await saved()).toEqual(before);
  });

  it('answers 404 to members, non-members, the owner row and unknown users; members get only their scope (YG-139)', async () => {
    await put([{ type: 'document', id: id.D1 }]);
    const before = await saved();
    for (const token of [tokenB, tokenC]) {
      expect((await call(token, `/api/space-grants/${B}`, { space: S })).status).toBe(404);
      expect((await put([{ type: 'goal', id: id.G1 }], B, S, token)).status).toBe(404);
      expect((await call(token, `/api/space-grants/preview?subjects=goal:${id.G1}`, { space: S })).status).toBe(404);
    }
    const nonMember = (await createSpace({ id: C }, 'C only')).id;
    expect((await call(tokenB, `/api/space-grants/${B}`, { space: nonMember })).status).toBe(404);
    expect((await call(tokenA, `/api/space-grants/${A}`, { space: S })).status).toBe(404);
    expect((await call(tokenA, `/api/space-grants/${crypto.randomUUID()}`, { space: S })).status).toBe(404);
    expect((await call(tokenA, '/api/space-grants/not-a-user', { space: S })).status).toBe(404);
    expect((await call(tokenA, `/api/space-grants/${B}`, { space: T })).status).toBe(404); // B is not a member of T
    expect(await saved()).toEqual(before);
    // B (editor, document D1 granted) reads D1's tree and nothing of the planning side; C (viewer, nothing granted) reads nothing.
    expect((await (await call(tokenB, '/api/documents', { space: S })).json()).map((doc: { id: string }) => doc.id)).toEqual(expect.arrayContaining([id.D1, id.D2]));
    expect((await (await call(tokenB, '/api/documents', { space: S })).json()).some((doc: { id: string }) => doc.id === id.X)).toBe(false);
    expect((await call(tokenB, `/api/documents/${id.D1}`, { space: S })).status).toBe(200);
    expect((await call(tokenB, `/api/documents/${id.X}`, { space: S })).status).toBe(404);
    expect(await (await call(tokenB, '/api/issues', { space: S })).json()).toEqual([]);
    expect((await call(tokenB, `/api/issues/${id.I1}`, { space: S })).status).toBe(404);
    expect(await (await call(tokenB, '/api/planning/tree', { space: S })).json()).toEqual([]);
    for (const path of ['/api/documents', '/api/issues', '/api/planning/tree', '/api/search?q=D'])
      expect(await (await call(tokenC, path, { space: S })).json(), path).toEqual([]);
  });

  it('works in the owner\'s personal space for a member invited there (default selected, nothing granted)', async () => {
    expect((await call(tokenA, '/api/spaces/current')).status).toBe(200); // creates A's personal space
    await pool.query("INSERT INTO space_members (space_id, user_id, email, role) VALUES ($1, $2, 'b@example.test', 'viewer') ON CONFLICT DO NOTHING", [A, B]);
    const { rows } = await pool.query('SELECT scope FROM space_members WHERE space_id = $1 AND user_id = $2', [A, B]);
    expect(rows[0].scope).toBe('selected');
    const empty = await (await call(tokenA, `/api/space-grants/${B}`)).json();
    expect(empty.grants).toEqual([]);
    expect(empty.preview.included.issues.count + empty.preview.included.documents.count).toBe(0);
    const mine = (await createDocument(A, 'personal page', '', null)).id;
    expect((await put([{ type: 'document', id: mine }], B, A)).status).toBe(200);
    expect((await put([{ type: 'document', id: id.D1 }], B, A)).status).toBe(400); // S's page is not in A's personal space
    expect((await call(tokenB, `/api/space-grants/${B}`, { space: A })).status).toBe(404);
  });
});
