import { describe, expect, it } from 'vitest';
import pg from 'pg';
import { app } from '../src/server/app.js';
import { issuePat, revokePat } from '../src/server/pats.js';
import type { Database, DatabaseProperty, DatabaseRow } from '../src/contracts/databases.js';
import type { DatabaseView } from '../src/contracts/database-view.js';
import type { Document, SharedDocument } from '../src/contracts/items.js';

const headers = { authorization: 'Bearer test-owner-token', 'content-type': 'application/json' };
const other = { authorization: 'Bearer test-owner-two-token', 'content-type': 'application/json' };
const send = (method: string, path: string, body?: object, requestHeaders: Record<string, string> = headers) =>
  app.request(path, { method, headers: requestHeaders, ...(body ? { body: JSON.stringify(body) } : {}) });
const ok = async <T>(response: Response | Promise<Response>, status = 200): Promise<T> => { const r = await response; expect(r.status).toBe(status); return r.json() as Promise<T>; };

const page = (title = 'Host') => ok<Document>(send('POST', '/api/documents', { title }), 201);
const newDatabase = async (title = 'Host') => { const host = await page(title); return { host, db: await ok<Database>(send('POST', `/api/documents/${host.id}/databases`, { title: 'Tasks' }), 201) }; };
const prop = (dbId: string, body: object) => ok<DatabaseProperty>(send('POST', `/api/databases/${dbId}/properties`, body), 201);
const row = (dbId: string, body: object = {}) => ok<DatabaseRow>(send('POST', `/api/databases/${dbId}/rows`, body), 201);
const values = (dbId: string, rowId: string, patch: object, requestHeaders = headers) => send('PATCH', `/api/databases/${dbId}/rows/${rowId}`, { values: patch }, requestHeaders);
const read = (dbId: string, archived = false) => ok<Database>(send('GET', `/api/databases/${dbId}${archived ? '?archived=true' : ''}`));

describe('document databases', () => {
  it('creates typed properties and rows that are documents under the host page', async () => {
    const { host, db } = await newDatabase();
    expect(db).toMatchObject({ documentId: host.id, title: 'Tasks', properties: [], rows: [] });
    const status = await prop(db.id, { name: '상태', type: 'status' });
    expect(status.options.map((o) => o.group)).toEqual(['todo', 'doing', 'done']);
    const select = await prop(db.id, { name: '분류', type: 'select', options: [{ id: 'a', name: 'A', color: 'purple' }] });
    const [text, date, number, check] = [await prop(db.id, { name: '메모', type: 'text' }), await prop(db.id, { name: '기간', type: 'date' }), await prop(db.id, { name: '점수', type: 'number' }), await prop(db.id, { name: '확인', type: 'checkbox' })];
    const first = await row(db.id, { title: '같은 제목' });
    const second = await row(db.id, { title: '같은 제목', values: { [number.id]: 2 } });
    const all = { [status.id]: status.options[1]!.id, [select.id]: 'a', [text.id]: '메모', [date.id]: { start: '2026-12-14', end: '2026-12-20' }, [number.id]: 3.5, [check.id]: true };
    expect((await ok<DatabaseRow>(values(db.id, first.id, all))).values).toEqual(all);

    const doc = await ok<Document>(send('GET', `/api/documents/${first.id}`));
    expect(doc).toMatchObject({ parentId: host.id, title: '같은 제목', databaseId: db.id });
    const full = await read(db.id);
    expect(full.properties.map((p) => p.name)).toEqual(['상태', '분류', '메모', '기간', '점수', '확인']);
    expect(full.rows.map((r) => [r.id, r.title])).toEqual([[first.id, '같은 제목'], [second.id, '같은 제목']]);
    expect(full.rows[1]!.values).toEqual({ [number.id]: 2 });
  });

  it('keeps the row linked when its document is renamed, and merges value patches', async () => {
    const { db } = await newDatabase();
    const [a, b] = [await prop(db.id, { name: 'A', type: 'text' }), await prop(db.id, { name: 'B', type: 'number' })];
    const r = await row(db.id, { values: { [a.id]: 'x', [b.id]: 1 } });
    expect(r.title).toBe('제목 없음');
    await ok(send('PATCH', `/api/documents/${r.id}`, { title: '새 이름' }));
    expect((await ok<DatabaseRow>(values(db.id, r.id, { [b.id]: 2 }))).values).toEqual({ [a.id]: 'x', [b.id]: 2 });
    expect((await ok<DatabaseRow>(values(db.id, r.id, { [a.id]: null }))).values).toEqual({ [b.id]: 2 });
    expect((await read(db.id)).rows[0]).toMatchObject({ id: r.id, title: '새 이름' });
  });

  it('rejects values that do not match the property type', async () => {
    const { db } = await newDatabase();
    const p = { text: await prop(db.id, { name: 't', type: 'text' }), number: await prop(db.id, { name: 'n', type: 'number' }), date: await prop(db.id, { name: 'd', type: 'date' }),
      select: await prop(db.id, { name: 's', type: 'select', options: [{ id: 'a', name: 'A', color: 'red' }] }), checkbox: await prop(db.id, { name: 'c', type: 'checkbox' }) };
    const r = await row(db.id);
    for (const [id, value] of [[p.text.id, 1], [p.number.id, '1'], [p.date.id, { start: '2026-02-30', end: null }], [p.date.id, { start: '2026-12-10', end: '2026-12-01' }],
      [p.select.id, 'zzz'], [p.checkbox.id, 'yes'], [crypto.randomUUID(), 'x']] as const) {
      expect((await values(db.id, r.id, { [id]: value })).status, JSON.stringify(value)).toBe(400);
    }
    expect((await send('POST', `/api/databases/${db.id}/properties`, { name: ' ', type: 'text' })).status).toBe(400);
    expect((await send('POST', `/api/databases/${db.id}/properties`, { name: 'x', type: 'formula' })).status).toBe(400);
    expect((await send('POST', `/api/databases/${db.id}/rows`, { title: '' })).status).toBe(400);
    expect((await read(db.id)).rows[0]!.values).toEqual({});
  });

  it('renames and retypes properties: a type change or dropped option empties those values', async () => {
    const { db } = await newDatabase();
    const s = await prop(db.id, { name: 's', type: 'select', options: [{ id: 'a', name: 'A', color: 'red' }, { id: 'b', name: 'B', color: 'blue' }] });
    const n = await prop(db.id, { name: 'n', type: 'number' });
    const [r1, r2] = [await row(db.id, { values: { [s.id]: 'a', [n.id]: 1 } }), await row(db.id, { values: { [s.id]: 'b' } })];
    expect(await ok<DatabaseProperty>(send('PATCH', `/api/databases/${db.id}/properties/${s.id}`, { name: '분류', options: [{ id: 'b', name: 'B2', color: 'blue' }] }))).toMatchObject({ name: '분류', options: [{ id: 'b', name: 'B2' }] });
    let rows = (await read(db.id)).rows;
    expect(rows.find((r) => r.id === r1.id)!.values).toEqual({ [n.id]: 1 });
    expect(rows.find((r) => r.id === r2.id)!.values).toEqual({ [s.id]: 'b' });
    expect(await ok<DatabaseProperty>(send('PATCH', `/api/databases/${db.id}/properties/${n.id}`, { type: 'text' }))).toMatchObject({ type: 'text', options: [] });
    rows = (await read(db.id)).rows;
    expect(rows.find((r) => r.id === r1.id)!.values).toEqual({});
    await ok(send('DELETE', `/api/databases/${db.id}/properties/${s.id}`));
    expect((await read(db.id)).rows.find((r) => r.id === r2.id)!.values).toEqual({});
    expect((await read(db.id)).properties.map((p) => p.id)).toEqual([n.id]);
  });

  it('deletes and restores a row through its document, and hides rows from the page tree lists', async () => {
    const { host, db } = await newDatabase();
    const sub = await ok<Document>(send('POST', '/api/documents', { title: 'Sub page', parentId: host.id }), 201);
    const r = await row(db.id, { title: 'Row' });
    expect((await ok<Document[]>(send('GET', '/api/documents'))).find((d) => d.id === r.id)?.databaseId).toBe(db.id);
    await ok(send('POST', `/api/documents/${r.id}/archive`));
    expect((await read(db.id)).rows).toEqual([]);
    expect((await read(db.id, true)).rows.map((x) => x.id)).toEqual([r.id]);
    expect((await values(db.id, r.id, {})).status).toBe(400);
    const restored = await ok<Document>(send('POST', `/api/documents/${r.id}/restore`));
    expect(restored).toMatchObject({ parentId: host.id, databaseId: db.id, archivedAt: null });
    expect((await read(db.id)).rows.map((x) => x.id)).toEqual([r.id]);
    // A row cannot be moved out of its database; the move index counts pages only.
    expect((await send('POST', `/api/documents/${r.id}/move`, { parentId: null, index: 0 })).status).toBe(400);
    expect((await send('PATCH', `/api/documents/${r.id}`, { parentId: null })).status).toBe(400);
    const sibling = await ok<Document>(send('POST', '/api/documents', { title: 'Sibling', parentId: host.id }), 201);
    await ok(send('POST', `/api/documents/${sibling.id}/move`, { parentId: host.id, index: 0 }));
    expect((await ok<Document>(send('GET', `/api/documents/${sub.id}`))).position).toBe(1);
  });

  it('trashes rows with the host page and brings them back with it', async () => {
    const { host, db } = await newDatabase();
    const [kept, deleted] = [await row(db.id, { title: 'kept' }), await row(db.id, { title: 'deleted' })];
    await ok(send('POST', `/api/documents/${deleted.id}/archive`));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await ok(send('POST', `/api/documents/${host.id}/archive`));
    expect((await ok<Document>(send('GET', `/api/documents/${kept.id}`))).archivedAt).not.toBeNull();
    expect((await send('POST', `/api/documents/${kept.id}/restore`)).status).toBe(400); // would cut it from its database
    expect((await send('POST', `/api/databases/${db.id}/rows`, {})).status).toBe(400);
    await ok(send('POST', `/api/documents/${host.id}/restore`));
    expect((await read(db.id)).rows.map((x) => x.id)).toEqual([kept.id]);
    expect((await read(db.id, true)).rows.map((x) => x.id)).toEqual([deleted.id]);
  });

  it('isolates owners: another owner gets 404 everywhere', async () => {
    const { host, db } = await newDatabase();
    const p = await prop(db.id, { name: 't', type: 'text' });
    const r = await row(db.id);
    for (const [method, path, body] of [['GET', `/api/databases/${db.id}`], ['PATCH', `/api/databases/${db.id}`, { title: 'x' }], ['POST', `/api/databases/${db.id}/properties`, { name: 'x', type: 'text' }],
      ['PATCH', `/api/databases/${db.id}/properties/${p.id}`, { name: 'x' }], ['DELETE', `/api/databases/${db.id}/properties/${p.id}`], ['POST', `/api/databases/${db.id}/rows`, {}],
      ['PATCH', `/api/databases/${db.id}/rows/${r.id}`, { values: { [p.id]: 'x' } }], ['POST', `/api/documents/${host.id}/databases`, {}], ['GET', `/api/documents/${r.id}`]] as const) {
      expect((await send(method, path, body, other)).status, `${method} ${path}`).toBe(404);
    }
    expect((await app.request(`/api/databases/${db.id}`)).status).toBe(401);
    // Its own database cannot take a property or row id from someone else's.
    const mine = (await ok<Database>(send('POST', `/api/documents/${(await ok<Document>(send('POST', '/api/documents', { title: 'Other' }, other), 201)).id}/databases`, {}, other), 201));
    expect((await send('PATCH', `/api/databases/${mine.id}/rows/${r.id}`, { values: {} }, other)).status).toBe(404);
    expect((await send('PATCH', `/api/databases/${mine.id}/properties/${p.id}`, { name: 'x' }, other)).status).toBe(404);
    expect((await read(db.id)).properties[0]!.name).toBe('t');
  });

  it('serves a shared database read-only, only inside the link scope', async () => {
    const { host, db } = await newDatabase();
    const p = await prop(db.id, { name: 't', type: 'text' });
    const r = await row(db.id, { title: 'Shared row', values: { [p.id]: 'v' } });
    const hidden = await row(db.id, { title: 'Deleted row' });
    await ok(send('POST', `/api/documents/${hidden.id}/archive`));
    const outside = await newDatabase('Outside');
    const token = (await ok<Document>(send('POST', `/api/documents/${host.id}/share`))).shareToken!;
    const shared = await app.request(`/api/share/${token}/databases/${db.id}`);
    expect(shared.headers.get('cache-control')).toBe('no-store');
    expect(await shared.json()).toMatchObject({ id: db.id, rows: [{ id: r.id, title: 'Shared row', values: { [p.id]: 'v' } }] });
    expect((await app.request(`/api/share/${token}/databases/${outside.db.id}`)).status).toBe(404);
    expect((await app.request(`/api/share/${'x'.repeat(32)}/databases/${db.id}`)).status).toBe(404);
    // The row page opens through the same link; the host view does not list rows as sub pages.
    expect(await ok<SharedDocument>(app.request(`/api/share/${token}/${r.id}`))).toMatchObject({ id: r.id, databaseId: db.id });
    expect((await ok<SharedDocument>(app.request(`/api/share/${token}`))).children).toEqual([]);
    expect((await app.request(`/api/share/${token}/${hidden.id}`)).status).toBe(404);
    // No write path exists without the owner's credentials.
    expect((await app.request(`/api/databases/${db.id}/rows/${r.id}`, { method: 'PATCH', body: JSON.stringify({ values: { [p.id]: 'hacked' } }) })).status).toBe(401);
    expect((await app.request(`/api/share/${token}/databases/${db.id}`, { method: 'PATCH', body: '{}' })).status).toBe(404);
    await ok(send('DELETE', `/api/documents/${host.id}/share`));
    expect((await app.request(`/api/share/${token}/databases/${db.id}`)).status).toBe(404);
  });

  it('creates a row page and its row together, or neither', async () => {
    const { host, db } = await newDatabase();
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    // A failure injected only for this database's rows, so parallel tests are untouched.
    const fn = `yg_fail_${db.id.replace(/-/g, '')}`;
    try {
      await pool.query(`CREATE FUNCTION ${fn}() RETURNS trigger AS $$ BEGIN IF NEW.database_id = '${db.id}' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
      await pool.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON database_rows FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
      const before = (await ok<Document[]>(send('GET', '/api/documents'))).filter((d) => d.parentId === host.id).length;
      expect((await send('POST', `/api/databases/${db.id}/rows`, { title: 'Half' })).status).toBe(500);
      expect((await ok<Document[]>(send('GET', '/api/documents'))).filter((d) => d.parentId === host.id).length).toBe(before);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${fn} ON database_rows`);
      await pool.query(`DROP FUNCTION IF EXISTS ${fn}()`);
      await pool.end();
    }
    expect((await row(db.id, { title: 'Whole' })).title).toBe('Whole');
  });

  it('rejects a database on a missing, foreign or trashed page', async () => {
    const host = await page();
    await ok(send('POST', `/api/documents/${host.id}/archive`));
    expect((await send('POST', `/api/documents/${host.id}/databases`, {})).status).toBe(400);
    expect((await send('POST', `/api/documents/${crypto.randomUUID()}/databases`, {})).status).toBe(404);
    expect((await send('POST', '/api/documents/not-a-uuid/databases', {})).status).toBe(400);
    expect((await send('GET', '/api/databases/not-a-uuid')).status).toBe(404);
  });
  it('takes a PAT as its owner (as the document routes do), and nothing else changes', async () => {
    const { db } = await newDatabase();
    const pat = await issuePat('00000000-0000-4000-8000-000000000001', 'db pat test');
    const otherPat = await issuePat('00000000-0000-4000-8000-000000000002', 'db pat test');
    const as = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
    // Same owner: reads and writes; another owner's PAT: 404, as for a session.
    expect((await send('GET', `/api/databases/${db.id}`, undefined, as(pat.token))).status).toBe(200);
    const made = await ok<DatabaseProperty>(send('POST', `/api/databases/${db.id}/properties`, { name: 'PAT', type: 'text' }, as(pat.token)), 201);
    const r = await ok<DatabaseRow>(send('POST', `/api/databases/${db.id}/rows`, { title: 'PAT row', values: { [made.id]: 'v' } }, as(pat.token)), 201);
    expect((await values(db.id, r.id, { [made.id]: 'w' }, as(pat.token))).status).toBe(200);
    for (const [method, path] of [['GET', `/api/databases/${db.id}`], ['POST', `/api/databases/${db.id}/rows`], ['PATCH', `/api/databases/${db.id}/rows/${r.id}`]] as const) {
      expect((await send(method, path, method === 'GET' ? undefined : { values: {} }, as(otherPat.token))).status, `${method} ${path}`).toBe(404);
    }
    // A revoked PAT, an unknown one, and none at all: 401.
    await revokePat('00000000-0000-4000-8000-000000000001', pat.id);
    expect((await send('GET', `/api/databases/${db.id}`, undefined, as(pat.token))).status).toBe(401);
    expect((await send('GET', `/api/databases/${db.id}`, undefined, as('ygpat_unknown'))).status).toBe(401);
    expect((await app.request(`/api/databases/${db.id}`)).status).toBe(401);
    // The session still works, and the public share route still needs no auth and gives nothing out of scope.
    expect((await read(db.id)).rows.map((x) => x.title)).toEqual(['PAT row']);
    expect((await app.request(`/api/share/not-a-token/databases/${db.id}`)).status).toBe(404);
  });
  it('makes a database once for a caller-chosen id: a replay returns it, any other use of the id is refused alike', async () => {
    const host = await page('Replay host'); const id = crypto.randomUUID();
    const first = await ok<Database>(send('POST', `/api/documents/${host.id}/databases`, { id, title: 'Once' }), 201);
    expect(first.id).toBe(id);
    const p = await prop(id, { name: '메모', type: 'text' }); const r = await row(id, { title: 'kept' });
    // A replay (same owner, same page) returns that database untouched, with 201 as on creation.
    const again = await ok<Database>(send('POST', `/api/documents/${host.id}/databases`, { id, title: 'Other title' }), 201);
    expect(again).toMatchObject({ id, title: 'Once', properties: [{ id: p.id }], rows: [{ id: r.id }] });
    // Two at once: one database.
    const both = crypto.randomUUID();
    const [a, b] = await Promise.all([1, 2].map(() => send('POST', `/api/documents/${host.id}/databases`, { id: both })));
    expect([a!.status, b!.status]).toEqual([201, 201]);
    // Another page of this owner, or another owner's page: the same 400, nothing told apart.
    const elsewhere = await page('Elsewhere');
    const theirs = await ok<Document>(send('POST', '/api/documents', { title: 'Theirs' }, other), 201);
    const refusals = [await send('POST', `/api/documents/${elsewhere.id}/databases`, { id }), await send('POST', `/api/documents/${theirs.id}/databases`, { id }, other)];
    for (const response of refusals) { expect(response.status).toBe(400); expect(await response.json()).toEqual({ error: 'Duplicate database id' }); }
    // Not a uuid: 400. Without an id: a new one each time, as before.
    for (const bad of ['nope', null, '', 7, {}, []]) {
      const response = await send('POST', `/api/documents/${host.id}/databases`, { id: bad });
      expect(response.status, JSON.stringify(bad)).toBe(400); expect(await response.json()).toEqual({ error: 'Invalid ID' });
    }
    const [x, y] = [await newDatabase(), await newDatabase()];
    expect(x.db.id).not.toBe(y.db.id);
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const counts = (await pool.query('SELECT id, document_id FROM databases WHERE id = ANY($1)', [[id, both]])).rows;
      expect(counts.map((c) => [c.id, c.document_id]).sort()).toEqual([[id, host.id], [both, host.id]].sort());
    } finally { await pool.end(); }
  });

  it('saves one view per database; reads clean it against the properties without touching data or the stored copy', async () => {
    const { db } = await newDatabase();
    expect(db.view).toEqual({ sorts: [], filters: [], groupBy: null, hidden: [] });
    const status = await prop(db.id, { name: '상태', type: 'status' });
    const note = await prop(db.id, { name: '메모', type: 'text' });
    const pts = await prop(db.id, { name: '점수', type: 'number' });
    const a = await row(db.id, { title: 'A', values: { [status.id]: status.options[0]!.id, [note.id]: 'x', [pts.id]: 1 } });
    const b = await row(db.id, { title: 'B' });
    const before = await read(db.id);
    const view: DatabaseView = { sorts: [{ property: 'title', direction: 'desc' }, { property: pts.id, direction: 'asc' }],
      filters: [{ property: note.id, operator: 'contains', value: 'x' }, { property: status.id, operator: 'is', value: status.options[0]!.id }, { property: pts.id, operator: 'gt', value: 0 }],
      groupBy: status.id, hidden: [pts.id] };
    expect((await ok<Database>(send('PATCH', `/api/databases/${db.id}`, { view }))).view).toEqual(view);
    // Not a filter on the data: every row and value comes back as before, the title untouched.
    const after = await read(db.id);
    expect(after).toEqual({ ...before, view });
    expect(after.rows.map((r) => r.id)).toEqual([a.id, b.id]);
    // Stale references (a retyped or deleted property, a dropped option, a non-groupable key) and unknown keys are
    // dropped silently on save and on read.
    const dirty = { ...view, filters: [...view.filters, { property: 'gone', operator: 'contains', value: 'x' }, { property: note.id, operator: 'gt', value: 1 }], sorts: [...view.sorts, { property: 'gone', direction: 'asc' }], groupBy: note.id, hidden: [pts.id, 'gone'] };
    expect((await ok<Database>(send('PATCH', `/api/databases/${db.id}`, { view: dirty }))).view).toEqual({ ...view, groupBy: null });
    await ok(send('PATCH', `/api/databases/${db.id}`, { view }));
    await ok(send('PATCH', `/api/databases/${db.id}/properties/${pts.id}`, { type: 'text' })); // gt no longer fits; sorting and hiding still do
    await ok(send('DELETE', `/api/databases/${db.id}/properties/${note.id}`));
    expect((await read(db.id)).view).toEqual({ sorts: view.sorts, filters: [view.filters[1]], groupBy: status.id, hidden: [pts.id] });
    await ok(send('PATCH', `/api/databases/${db.id}/properties/${status.id}`, { options: [status.options[1]] })); // its option is gone: the filter waits for a value
    expect((await read(db.id)).view.filters).toEqual([{ property: status.id, operator: 'is' }]);
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try { // the stored copy is not rewritten by a read
      const stored = (await pool.query('SELECT view FROM databases WHERE id = $1', [db.id])).rows[0].view;
      expect(stored.filters).toHaveLength(3);
    } finally { await pool.end(); }
    // Title and view are independent fields of the same PATCH.
    expect(await ok<Database>(send('PATCH', `/api/databases/${db.id}`, { title: 'Renamed' }))).toMatchObject({ title: 'Renamed', view: { groupBy: status.id } });
  });

  it('refuses a malformed view; last write wins; only the owner (session or PAT) can change it, a share link only reads it', async () => {
    const { host, db } = await newDatabase();
    const p = await prop(db.id, { name: 'n', type: 'number' });
    for (const bad of [{ sorts: [] }, { sorts: 'x', filters: [], groupBy: null, hidden: [] }, { sorts: [], filters: [], groupBy: null, hidden: [], extra: 1 },
      { sorts: Array.from({ length: 4 }, () => ({ property: 'title', direction: 'asc' })), filters: [], groupBy: null, hidden: [] },
      { sorts: [], filters: [{ property: p.id, operator: 'eq', value: { x: 1 } }], groupBy: null, hidden: [] }]) {
      const response = await send('PATCH', `/api/databases/${db.id}`, { view: bad });
      expect(response.status, JSON.stringify(bad)).toBe(400);
      expect(await response.json()).toEqual({ error: 'Invalid view' });
    }
    expect((await send('PATCH', `/api/databases/${db.id}`, {})).status).toBe(400);
    const one: DatabaseView = { sorts: [{ property: p.id, direction: 'asc' }], filters: [], groupBy: null, hidden: [] };
    const two: DatabaseView = { sorts: [], filters: [{ property: p.id, operator: 'lte', value: 3 }], groupBy: null, hidden: [p.id] };
    await Promise.all([send('PATCH', `/api/databases/${db.id}`, { view: one }), send('PATCH', `/api/databases/${db.id}`, { view: two })]);
    expect([one, two]).toContainEqual((await read(db.id)).view); // whole views replace each other, never merge
    await ok(send('PATCH', `/api/databases/${db.id}`, { view: two }));
    expect((await read(db.id)).view).toEqual(two);

    const pat = await issuePat('00000000-0000-4000-8000-000000000001', 'view pat test');
    const otherPat = await issuePat('00000000-0000-4000-8000-000000000002', 'view pat test');
    const as = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
    expect((await ok<Database>(send('PATCH', `/api/databases/${db.id}`, { view: one }, as(pat.token)))).view).toEqual(one);
    expect((await send('PATCH', `/api/databases/${db.id}`, { view: two }, as(otherPat.token))).status).toBe(404);
    expect((await send('PATCH', `/api/databases/${db.id}`, { view: two }, other)).status).toBe(404);
    expect((await app.request(`/api/databases/${db.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ view: two }) })).status).toBe(401);
    const token = (await ok<Document>(send('POST', `/api/documents/${host.id}/share`))).shareToken!;
    expect((await ok<Database>(app.request(`/api/share/${token}/databases/${db.id}`))).view).toEqual(one);
    expect((await app.request(`/api/share/${token}/databases/${db.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ view: two }) })).status).toBe(404);
    expect((await app.request(`/api/databases/${db.id}`, { method: 'PATCH', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ view: two }) })).status).toBe(401);
    expect((await read(db.id)).view).toEqual(one);
    await revokePat('00000000-0000-4000-8000-000000000001', pat.id);
    await revokePat('00000000-0000-4000-8000-000000000002', otherPat.id);
  });
});
