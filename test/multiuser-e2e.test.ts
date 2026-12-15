import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { createApp } from '../src/server/app.js';
import { installTestOwner } from '../src/server/auth.js';
import type { FileStorage } from '../src/server/storage.js';

// YG-140: several people, start to finish, through HTTP only. A (allowlisted) owns a personal space and shared spaces
// S1 and S2. B (invite only) is a viewer of one project and one page tree of S1, and of one page of A's personal space.
// C (invite only) edits all of S1 and views all of S2. D (allowlisted) is a member of nothing of A's.
// Everything is created through the routes, invites included; nothing is seeded in SQL.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const run = crypto.randomUUID().slice(0, 8);
const people = {
  a: { id: crypto.randomUUID(), email: `owner-a-${run}@example.test` },
  b: { id: crypto.randomUUID(), email: `viewer-b-${run}@example.test` },
  c: { id: crypto.randomUUID(), email: `editor-c-${run}@example.test` },
  d: { id: crypto.randomUUID(), email: `outsider-d-${run}@example.test` }
} as const;
type Who = keyof typeof people;
for (const [who, user] of Object.entries(people)) installTestOwner(`e2e-${run}-${who}`, user);
const objects = new Map<string, ArrayBuffer>();
const storage: FileStorage = { async put(path, bytes) { objects.set(path, bytes.slice().buffer); }, async get(path) { return objects.get(path) ?? null; } };
const app = createApp(undefined, undefined, storage);

type Options = { space?: string; method?: string; body?: unknown };
async function api(who: Who | null, path: string, { space, method = 'GET', body }: Options = {}) {
  const form = body instanceof FormData;
  const response = await app.request(path, { method, headers: {
    ...(who ? { authorization: `Bearer e2e-${run}-${who}` } : {}), ...(space ? { 'X-Yggdrasil-Space': space } : {}),
    ...(form || body === undefined ? {} : { 'content-type': 'application/json' })
  }, ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }) });
  const text = await response.text();
  let json: any = undefined;
  try { json = JSON.parse(text); } catch { /* files and HTML */ }
  return { status: response.status, space: response.headers.get('X-Yggdrasil-Space'), cache: response.headers.get('Cache-Control'), text, json };
}
async function ok(who: Who, path: string, options: Options = {}) {
  const response = await api(who, path, options);
  expect(response.status, `${who} ${options.method ?? 'GET'} ${path}`).toBeLessThan(300);
  return response.json;
}
const file = (name: string, bytes: Uint8Array<ArrayBuffer>) => { const body = new FormData(); body.set('file', new File([bytes], name, { type: 'image/png' })); return body; };
const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n, n, n, n]);

let S1: string, S2: string;
const PA = people.a.id;
// S1: 게임 ▸ 레벨 디자인 (B's project) ▸ 보스전 ▸ 보스 패턴, 게임 ▸ 퍼즐 ▸ 퍼즐 에픽 ▸ 퍼즐 이슈, 공부 ▸ 알고리즘 ▸ 정렬 ▸ 퀵정렬;
// pages 게임 기획서 (B's tree) ▸ 캐릭터 설정 with a database and a file, and 공부 노트 with its own file.
const s1 = {} as Record<string, string>;
const s2 = {} as Record<string, string>;
const pa = {} as Record<string, string>;
// Titles B must never see, whatever the route.
const hidden = ['퍼즐', '공부', '알고리즘', '퀵정렬', '정렬', '비밀 일기', '스터디 계획', '읽을 책'];

async function seed() {
  S1 = (await ok('a', '/api/spaces', { method: 'POST', body: { name: '팀 게임' } })).id;
  S2 = (await ok('a', '/api/spaces', { method: 'POST', body: { name: '스터디' } })).id;
  const post = (space: string, path: string, body: unknown) => ok('a', path, { space, method: 'POST', body }).then((row) => row.id as string);
  s1.game = await post(S1, '/api/goals', { title: '게임' });
  s1.level = await post(S1, '/api/projects', { goalId: s1.game, title: '레벨 디자인' });
  s1.boss = await post(S1, '/api/epics', { projectId: s1.level, title: '보스전' });
  s1.pattern = await post(S1, '/api/issues', { epicId: s1.boss, title: '보스 패턴' });
  s1.puzzle = await post(S1, '/api/projects', { goalId: s1.game, title: '퍼즐' });
  s1.puzzleEpic = await post(S1, '/api/epics', { projectId: s1.puzzle, title: '퍼즐 에픽' });
  s1.puzzleIssue = await post(S1, '/api/issues', { epicId: s1.puzzleEpic, title: '퍼즐 이슈' });
  s1.study = await post(S1, '/api/goals', { title: '공부' });
  s1.algo = await post(S1, '/api/projects', { goalId: s1.study, title: '알고리즘' });
  s1.sort = await post(S1, '/api/epics', { projectId: s1.algo, title: '정렬' });
  s1.quick = await post(S1, '/api/issues', { epicId: s1.sort, title: '퀵정렬' });
  s1.plan = await post(S1, '/api/documents', { title: '게임 기획서', body: '보스전 개요' });
  s1.character = await post(S1, '/api/documents', { title: '캐릭터 설정', parentId: s1.plan });
  s1.monsters = await post(S1, `/api/documents/${s1.plan}/databases`, { title: '몬스터 표' });
  s1.slime = await post(S1, `/api/databases/${s1.monsters}/rows`, { title: '슬라임' });
  s1.notes = await post(S1, '/api/documents', { title: '공부 노트', body: '정렬 정리' });
  s1.planFile = (await ok('a', `/api/documents/${s1.plan}/files`, { space: S1, method: 'POST', body: file('boss.png', png(1)) })).id;
  s1.notesFile = (await ok('a', `/api/documents/${s1.notes}/files`, { space: S1, method: 'POST', body: file('notes.png', png(2)) })).id;
  // Links across B's scope line: they are not followed.
  await post(S1, `/api/documents/${s1.notes}/issue-links`, { issueId: s1.pattern });
  await post(S1, `/api/documents/${s1.plan}/issue-links`, { issueId: s1.quick });
  s1.share = (await ok('a', `/api/documents/${s1.plan}/share`, { space: S1, method: 'POST' })).shareToken;
  s2.goal = await post(S2, '/api/goals', { title: '스터디 계획' });
  s2.doc = await post(S2, '/api/documents', { title: '읽을 책' });
  pa.diary = await ok('a', '/api/documents', { method: 'POST', body: { title: '비밀 일기' } }).then((row) => row.id);
  pa.shared = await ok('a', '/api/documents', { method: 'POST', body: { title: '같이 볼 메모' } }).then((row) => row.id);
  await ok('a', '/api/captures', { method: 'POST', body: { text: 'A만 보는 생각' } });
}

async function invite(space: string | undefined, who: Who, role: string, scope: string, grants: { type: string; id: string }[] = []) {
  return (await ok('a', '/api/spaces/current/invites', { space, method: 'POST', body: { email: people[who].email, role, scope, grants } })).token as string;
}
const accept = (who: Who, token: string) => api(who, '/api/spaces/invites/accept', { method: 'POST', body: { token } });

describe('YG-140 several people, several spaces, through HTTP', () => {
  let previous: string | undefined;
  let bToken: string;
  beforeAll(async () => {
    previous = process.env.YGGDRASIL_ALLOWED_EMAILS;
    process.env.YGGDRASIL_ALLOWED_EMAILS = `${people.a.email},${people.d.email}`;
    await seed();
    bToken = await invite(S1, 'b', 'viewer', 'selected', [{ type: 'project', id: s1.level! }, { type: 'document', id: s1.plan! }]);
  }, 30_000);
  afterAll(async () => {
    if (previous === undefined) delete process.env.YGGDRASIL_ALLOWED_EMAILS; else process.env.YGGDRASIL_ALLOWED_EMAILS = previous;
    await pool.end();
  });

  it('lets only the named, signed-in invitee accept; outsiders get the same answer as a made-up token', async () => {
    expect((await api(null, '/api/spaces/invites/accept', { method: 'POST', body: { token: bToken } })).status).toBe(401);
    const other = await accept('d', bToken);
    const fake = await accept('d', 'made-up');
    expect([other.status, other.text]).toEqual([fake.status, fake.text]);
    expect(other.status).toBe(404);
    expect((await accept('b', bToken)).status).toBeLessThan(300);
    expect((await accept('b', bToken)).status).toBe(404); // once only
    expect((await accept('c', await invite(S1, 'c', 'editor', 'all'))).status).toBeLessThan(300);
    expect((await accept('c', await invite(S2, 'c', 'viewer', 'all'))).status).toBeLessThan(300);
    expect((await accept('b', await invite(undefined, 'b', 'viewer', 'selected', [{ type: 'document', id: pa.shared! }]))).status).toBeLessThan(300);
  });

  it('lists to each person only their own spaces, with their role', async () => {
    const spaces = async (who: Who) => (await ok(who, '/api/spaces')).map((space: { id: string; role: string }) => `${space.id}:${space.role}`).sort();
    expect(await spaces('a')).toEqual([`${PA}:owner`, `${S1}:owner`, `${S2}:owner`].sort());
    expect(await spaces('b')).toEqual([`${PA}:viewer`, `${S1}:viewer`].sort()); // invite only: no personal space of B's own
    expect(await spaces('c')).toEqual([`${S1}:editor`, `${S2}:viewer`].sort());
    expect(await spaces('d')).toEqual([`${people.d.id}:owner`]);
  });

  it('shows B exactly the granted project and page tree; titles only for their ancestors; nothing else anywhere', async () => {
    const tree = JSON.stringify(await ok('b', '/api/planning/tree', { space: S1 }));
    for (const title of ['게임', '레벨 디자인', '보스전', '보스 패턴']) expect(tree).toContain(title);
    const docs = (await ok('b', '/api/documents', { space: S1 })).map((doc: { title: string }) => doc.title).sort();
    expect(docs).toEqual(['게임 기획서', '슬라임', '캐릭터 설정'].sort());
    // The goal above the project is a path title, not a readable subject.
    expect((await api('b', `/api/goals/${s1.game}`, { space: S1 })).status).toBe(404);
    // Every list, search, count and the activity feed, read as B: no hidden title, no hidden id.
    const out = [s1.puzzle, s1.puzzleEpic, s1.puzzleIssue, s1.study, s1.algo, s1.sort, s1.quick, s1.notes, s1.notesFile, s2.goal, s2.doc, pa.diary];
    const paths = ['/api/planning/tree', '/api/goals', '/api/projects', '/api/milestones', '/api/epics', '/api/issues', '/api/documents', '/api/documents?archived=true',
      '/api/activities', '/api/todos/today', '/api/todos/stale', '/api/calendar?from=2026-01-01&to=2026-03-01', `/api/documents/${s1.plan}`,
      `/api/documents/${s1.plan}/issue-links`, `/api/issues/${s1.pattern}`, `/api/databases/${s1.monsters}`,
      ...['퍼즐', '공부', '정렬', '일기', '책', '게임', '보스'].map((q) => `/api/search?q=${encodeURIComponent(q)}`)];
    for (const path of paths) {
      const text = JSON.stringify(await ok('b', path, { space: S1 }));
      expect(hidden.filter((title) => text.includes(title)), path).toEqual([]);
      expect(out.filter((id) => text.includes(id!)), path).toEqual([]);
      expect(text, path).not.toContain(s1.share); // the public link's token is the owner's
    }
  });

  it('answers a direct URL (a reload or a pasted link) out of B\'s scope with a bare 404', async () => {
    const urls = [`/api/projects/${s1.puzzle}`, `/api/issues/${s1.quick}`, `/api/issues/${s1.puzzleIssue}`, `/api/epics/${s1.sort}`, `/api/documents/${s1.notes}`,
      `/api/documents/${s1.notes}/issue-links`, `/files/${s1.notesFile}`, `/api/issues/${s1.quick}/evidence`];
    for (const url of urls) {
      const response = await api('b', url, { space: S1 });
      expect([response.status, response.text], url).toEqual([404, url.startsWith('/api/projects/') ? response.text : JSON.stringify({ error: 'Not found' })]);
    }
    // In scope, a reload is the same answer twice, and private to this user and space.
    const first = await api('b', `/api/documents/${s1.character}`, { space: S1 });
    const again = await api('b', `/api/documents/${s1.character}`, { space: S1 });
    expect([first.status, first.space, first.cache]).toEqual([200, S1, 'private, no-store']);
    expect(again.json).toEqual(first.json);
  });

  it('lets B read but not change; the attachment in scope comes back byte for byte, the other one not at all', async () => {
    const image = await app.request(`/files/${s1.planFile}`, { headers: { authorization: `Bearer e2e-${run}-b`, 'X-Yggdrasil-Space': S1 } });
    expect(image.status).toBe(200);
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(png(1));
    expect((await api('b', `/files/${s1.notesFile}`, { space: S1 })).status).toBe(404);
    for (const [method, path, body] of [['PATCH', `/api/documents/${s1.plan}`, { title: '바꾼 제목' }], ['POST', `/api/documents/${s1.plan}/files`, file('x.png', png(3))],
      ['POST', '/api/documents', { title: '새 문서', parentId: s1.plan }], ['PATCH', `/api/issues/${s1.pattern}`, { priority: 'p1' }], ['POST', `/api/documents/${s1.plan}/share`, undefined]] as const) {
      expect((await api('b', path, { space: S1, method, body })).status, `${method} ${path}`).toBe(path.endsWith('/share') ? 404 : 403);
    }
    expect((await ok('a', `/api/documents/${s1.plan}`, { space: S1 })).title).toBe('게임 기획서');
    // The public link stays separate from scopes: anyone with it reads the page and its file, nothing else.
    expect((await api(null, `/api/share/${s1.share}`)).status).toBe(200);
    expect((await api(null, `/s/${s1.share}/files/${s1.planFile}`)).status).toBe(200);
    expect((await api(null, `/s/${s1.share}/files/${s1.notesFile}`)).status).toBe(404);
  });

  it('keeps B in A\'s personal space to the one page, and every personal-only route closed', async () => {
    expect((await ok('b', '/api/documents', { space: PA })).map((doc: { title: string }) => doc.title)).toEqual(['같이 볼 메모']);
    expect((await api('b', `/api/documents/${pa.diary}`, { space: PA })).status).toBe(404);
    for (const path of ['/api/captures', '/api/pats', '/api/github/repos', '/api/briefing/settings', '/api/review/week', '/api/ticket-prefixes', '/api/spaces/current/members']) {
      expect((await api('b', path, { space: PA })).status, path).toBe(404);
      expect((await api('c', path, { space: S1 })).status, path).toBe(404);
    }
    // Invite-only people have no personal space at all; D has one, and it is D's own.
    expect((await api('b', '/api/documents')).status).toBe(404);
    expect((await api('c', '/api/captures')).status).toBe(404);
    expect((await ok('d', '/api/documents')).length).toBe(0);
    expect((await api('d', '/mcp', { space: PA, method: 'POST', body: {} })).status).toBe(401);
  });

  it('gives D nothing of A\'s: every space header and every id is a bare 404', async () => {
    for (const space of [S1, S2, PA]) for (const path of ['/api/spaces/current', '/api/documents', '/api/planning/tree', '/api/search?q=%EA%B2%8C%EC%9E%84', '/api/activities', `/api/documents/${s1.plan}`, `/files/${s1.planFile}`]) {
      const response = await api('d', path, { space });
      expect([response.status, response.space, response.text], `${space} ${path}`).toEqual([404, null, JSON.stringify({ error: 'Not found' })]);
    }
    // Without a header D is in D's own space: A's ids are simply not there.
    expect((await api('d', `/api/documents/${s1.plan}`)).status).toBe(404);
    expect((await api('d', `/api/issues/${s1.pattern}`)).status).toBe(404);
  });

  it('lets C edit all of S1 (files included) and only read S2', async () => {
    const issue = await ok('c', '/api/issues', { space: S1, method: 'POST', body: { epicId: s1.sort, title: 'C가 만든 이슈' } });
    await ok('c', `/api/documents/${s1.notes}`, { space: S1, method: 'PATCH', body: { body: 'C가 고친 본문' } });
    const upload = await ok('c', `/api/documents/${s1.notes}/files`, { space: S1, method: 'POST', body: file('c.png', png(4)) });
    expect((await api('a', `/files/${upload.id}`, { space: S1 })).status).toBe(200);
    // Activity: the actor is C, the space is S1.
    await ok('c', `/api/issues/${issue.id}/evidence`, { space: S1, method: 'POST', body: { url: 'https://example.com/c' } });
    const { rows } = await pool.query('SELECT kind, owner_id, actor_id FROM activities WHERE subject_id = $1', [issue.id]);
    expect(rows).toEqual([{ kind: 'evidence.added', owner_id: S1, actor_id: people.c.id }]);
    expect((await ok('c', '/api/documents', { space: S2 })).map((doc: { title: string }) => doc.title)).toEqual(['읽을 책']);
    expect((await api('c', `/api/documents/${s2.doc}`, { space: S2, method: 'PATCH', body: { title: '바꿈' } })).status).toBe(403);
    expect((await api('c', '/api/goals', { space: S2, method: 'POST', body: { title: '새 영역' } })).status).toBe(403);
    // S1's ids do not open in S2, and the other way around.
    expect((await api('c', `/api/documents/${s1.plan}`, { space: S2 })).status).toBe(404);
    expect((await api('c', `/api/documents/${s2.doc}`, { space: S1 })).status).toBe(404);
  });

  it('keeps two tabs of one person in two spaces apart, even interleaved', async () => {
    const calls = Array.from({ length: 20 }, (_, n) => n % 2 ? S1 : S2).map(async (space) => ({ space, response: await api('c', '/api/documents', { space }) }));
    for (const { space, response } of await Promise.all(calls)) {
      expect(response.space).toBe(space);
      const titles = response.json.map((doc: { title: string }) => doc.title);
      if (space === S2) expect(titles).toEqual(['읽을 책']);
      else expect(titles).not.toContain('읽을 책');
    }
  });

  it('revokes at once: B loses S1 but keeps A\'s page, then loses sign-in with the last membership', async () => {
    const members = await ok('a', '/api/spaces/current/members', { space: S1 });
    expect(members.map((member: { userId: string }) => member.userId)).toContain(people.b.id);
    expect((await api('a', `/api/spaces/current/members/${people.b.id}`, { space: S1, method: 'DELETE' })).status).toBeLessThan(300);
    for (const path of ['/api/spaces/current', '/api/documents', `/api/documents/${s1.plan}`, `/files/${s1.planFile}`]) {
      expect((await api('b', path, { space: S1 })).status, path).toBe(404);
    }
    expect((await api('b', `/api/documents/${pa.shared}`, { space: PA })).status).toBe(200);
    expect((await api('a', `/api/spaces/current/members/${people.b.id}`, { method: 'DELETE' })).status).toBeLessThan(300);
    for (const space of [S1, PA, undefined]) expect((await api('b', '/api/documents', { space })).status).toBe(401);
    expect((await api('b', '/api/spaces')).status).toBe(401);
    // The old invite link does not bring B back.
    expect((await accept('b', bToken)).status).toBe(401);
  });

  it('re-invites B from a clean slate: only the new grant, never the old project', async () => {
    expect((await accept('b', await invite(S1, 'b', 'viewer', 'selected', [{ type: 'document', id: s1.notes! }]))).status).toBeLessThan(300);
    expect((await ok('b', '/api/documents', { space: S1 })).map((doc: { title: string }) => doc.title)).toEqual(['공부 노트']);
    expect((await api('b', `/api/documents/${s1.plan}`, { space: S1 })).status).toBe(404);
    expect((await api('b', `/api/issues/${s1.pattern}`, { space: S1 })).status).toBe(404);
    expect(JSON.stringify(await ok('b', '/api/planning/tree', { space: S1 }))).not.toContain('보스');
    expect((await api('b', `/files/${s1.notesFile}`, { space: S1 })).status).toBe(200);
    // A's personal page stays closed: that membership was revoked and not re-invited.
    expect((await api('b', `/api/documents/${pa.shared}`, { space: PA })).status).toBe(404);
  });

  it('turns an editor into a viewer and narrows scope on the next request; the owner keeps the audit trail', async () => {
    await ok('a', `/api/spaces/current/members/${people.c.id}`, { space: S1, method: 'PATCH', body: { role: 'viewer' } });
    expect((await api('c', `/api/documents/${s1.notes}`, { space: S1, method: 'PATCH', body: { body: '다시' } })).status).toBe(403);
    await ok('a', `/api/spaces/current/members/${people.c.id}`, { space: S1, method: 'PATCH', body: { scope: 'selected' } });
    expect(await ok('c', '/api/documents', { space: S1 })).toEqual([]);
    const audit = JSON.stringify(await ok('a', '/api/spaces/current/audit', { space: S1 }));
    for (const kind of ['invite.create', 'invite.accept', 'member.revoke', 'member.role', 'member.scope']) expect(audit).toContain(kind);
    expect((await api('c', '/api/spaces/current/audit', { space: S1 })).status).toBe(404);
  });
});
