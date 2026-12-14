// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DatabaseTable } from '../src/client/DatabaseTable';
import { notifyDatabaseChanged, unsavedCells, updateRowValue, updateRowValues } from '../src/client/database-api';
import { BlockEditor } from '../src/client/BlockEditor';
import { parseMarkdown, serializeMarkdown } from '../src/client/blocks';
import type { Database } from '../src/contracts/databases';
import { emptyView } from '../src/contracts/database-view';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const dbId = '11111111-1111-4111-8111-111111111111';
const rowA = '33333333-3333-4333-8333-333333333333';
const rowB = '44444444-4444-4444-8444-444444444444';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function fixture(): Database {
  return { id: dbId, documentId: '22222222-2222-4222-8222-222222222222', title: '작업', properties: [
    { id: 'p-status', name: '상태', type: 'status', position: 0, options: [{ id: 'o-todo', name: '시작 전', color: 'gray', group: 'todo' }, { id: 'o-done', name: '완료', color: 'green', group: 'done' }] },
    { id: 'p-due', name: '기간', type: 'date', position: 1, options: [] },
    { id: 'p-pts', name: '점수', type: 'number', position: 2, options: [] },
    { id: 'p-ok', name: '확인', type: 'checkbox', position: 3, options: [] },
    { id: 'p-note', name: '메모', type: 'text', position: 4, options: [] }],
  rows: [
    { id: rowA, title: '같은 제목', icon: null, position: 0, archivedAt: null, updatedAt: '2026-12-14Z', values: { 'p-status': 'o-done', 'p-due': { start: '2026-12-14', end: '2026-12-20' }, 'p-pts': 1200, 'p-ok': true, 'p-note': '메모' } },
    { id: rowB, title: '같은 제목', icon: null, position: 1, archivedAt: null, updatedAt: '2026-12-14Z', values: {} }], view: emptyView() };
}

/** Owner API over one in-memory database; records every write. */
function server(failures = 0) {
  const db = fixture();
  const trash: Database['rows'] = [];
  const writes: { method: string; path: string; body: any }[] = [];
  const fetcher = vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    if (method !== 'GET') writes.push({ method, path, body });
    if (path.startsWith('/api/share/')) return path.includes('/databases/') ? json(db) : json({ error: 'Not found' }, 404);
    if (path === `/api/databases/${dbId}?archived=true`) return json({ ...db, rows: trash });
    if (path === `/api/databases/${dbId}` && method === 'GET') return json(db);
    let m: RegExpMatchArray | null;
    if (method === 'PATCH' && failures > 0) { failures--; return json({ error: 'unavailable' }, 503); }
    if (path === `/api/databases/${dbId}` && method === 'PATCH') { if (body.view) db.view = body.view; if (body.title !== undefined) db.title = body.title; return json(db); }
    if ((m = path.match(/rows\/(.+)$/)) && method === 'PATCH') { const row = db.rows.find((r) => r.id === m![1])!; for (const [k, v] of Object.entries(body.values)) { if (v === null) delete row.values[k]; else row.values[k] = v as never; } return json(row); }
    if (path.endsWith('/rows') && method === 'POST') { const row = { id: '55555555-5555-4555-8555-555555555555', title: '제목 없음', icon: null, position: 2, archivedAt: null, updatedAt: '', values: {} }; db.rows.push(row); return json(row, 201); }
    if ((m = path.match(/^\/api\/documents\/(.+)\/archive$/))) { const i = db.rows.findIndex((r) => r.id === m![1]); trash.push(...db.rows.splice(i, 1)); return json({}); }
    if ((m = path.match(/^\/api\/documents\/(.+)\/restore$/))) { const i = trash.findIndex((r) => r.id === m![1]); db.rows.push(...trash.splice(i, 1)); return json({}); }
    if ((m = path.match(/^\/api\/documents\/([^/]+)$/)) && method === 'PATCH') { db.rows.find((r) => r.id === m![1])!.title = body.title; return json({}); }
    if (path.endsWith('/properties') && method === 'POST') { const p = { id: 'p-new', position: 9, options: [], ...body }; db.properties.push(p); return json(p, 201); }
    if ((m = path.match(/properties\/(.+)$/)) && method === 'PATCH') { const p = db.properties.find((x) => x.id === m![1])!; Object.assign(p, body); return json(p); }
    if (path === `/api/documents/doc/databases`) return json({ ...fixture(), id: '66666666-6666-4666-8666-666666666666', rows: [], properties: [] }, 201);
    return json({ error: 'Not found' }, 404);
  });
  vi.stubGlobal('fetch', fetcher);
  return { db, writes, fetcher };
}
const headers = { authorization: 'Bearer t' };
const table = async () => { const result = render(<DatabaseTable databaseId={dbId} headers={headers} onOpenRow={vi.fn()} />); await screen.findByRole('table', { name: '작업' }); return result; };

it('renders a typed database table, apart from the markdown table, with duplicate titles kept', async () => {
  server();
  const { container } = await table();
  expect(container.querySelector('[data-database] table')).toBeTruthy();
  expect(container.querySelector('[data-table]')).toBeNull();
  expect(screen.getAllByRole('columnheader').map((th) => th.textContent)).toEqual(['제목', '상태', '기간', '점수', '확인', '메모', '', '행 작업']);
  const first = within(screen.getAllByRole('row')[1]!);
  expect(first.getByText('완료').getAttribute('data-color')).toBe('green');
  expect(first.getByText('2026-12-14 → 2026-12-20')).toBeTruthy();
  expect(first.getByText('1,200')).toBeTruthy();
  expect((first.getByRole('checkbox', { name: '확인' }) as HTMLInputElement).checked).toBe(true);
  expect(screen.getAllByRole('button', { name: '같은 제목 열기' })).toHaveLength(2);
});

it('edits a cell on click and keeps opening the row a separate action', async () => {
  const { writes } = server();
  const onOpenRow = vi.fn();
  render(<DatabaseTable databaseId={dbId} headers={headers} onOpenRow={onOpenRow} openRowId={rowB} />);
  await screen.findByRole('table');
  expect(screen.getAllByRole('row')[2]!.getAttribute('aria-current')).toBe('true');
  fireEvent.click(screen.getAllByRole('button', { name: '같은 제목 · 메모' })[1]!);
  expect(onOpenRow).not.toHaveBeenCalled();
  const input = screen.getByRole('textbox', { name: '메모' });
  fireEvent.change(input, { target: { value: '새 메모' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(writes).toContainEqual({ method: 'PATCH', path: `/api/databases/${dbId}/rows/${rowB}`, body: { values: { 'p-note': '새 메모' } } }));
  // Escape drops the draft and tells an outer panel it was handled.
  fireEvent.click(screen.getAllByRole('button', { name: '같은 제목 · 점수' })[1]!);
  const number = screen.getByRole('spinbutton', { name: '점수' });
  fireEvent.change(number, { target: { value: '7' } });
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  act(() => { number.dispatchEvent(escape); });
  expect(escape.defaultPrevented).toBe(true);
  expect(writes.filter((w) => JSON.stringify(w.body).includes('p-pts'))).toEqual([]);
  // Open: the button, or Ctrl/Cmd+Enter on a cell, with the button as the focus-return trigger.
  const open = screen.getAllByRole('button', { name: '같은 제목 열기' })[0]!;
  fireEvent.click(open);
  expect(onOpenRow).toHaveBeenLastCalledWith(rowA, open);
  fireEvent.keyDown(screen.getAllByRole('button', { name: '같은 제목 · 상태' })[0]!, { key: 'Enter', metaKey: true });
  expect(onOpenRow).toHaveBeenLastCalledWith(rowA, open);
  expect(onOpenRow).toHaveBeenCalledTimes(2);
});

it('saves select, date range and checkbox values as typed values', async () => {
  const { writes } = server();
  await table();
  fireEvent.click(screen.getAllByRole('button', { name: '같은 제목 · 상태' })[1]!);
  fireEvent.change(screen.getByRole('combobox', { name: '상태' }), { target: { value: 'o-todo' } });
  fireEvent.click(screen.getAllByRole('button', { name: '같은 제목 · 기간' })[1]!);
  fireEvent.change(screen.getByLabelText('기간 시작'), { target: { value: '2026-12-01' } });
  fireEvent.click(screen.getAllByRole('checkbox', { name: '확인' })[1]!);
  await waitFor(() => expect(writes.map((w) => w.body.values)).toEqual([{ 'p-status': 'o-todo' }, { 'p-due': { start: '2026-12-01', end: null } }, { 'p-ok': true }]));
});

it('renames a row through the document, adds, deletes and restores rows', async () => {
  const { writes } = server();
  await table();
  fireEvent.click(screen.getAllByRole('button', { name: /^같은 제목$/ })[0]!);
  const title = screen.getByRole('textbox', { name: '제목' });
  fireEvent.change(title, { target: { value: '새 이름' } });
  fireEvent.blur(title);
  await waitFor(() => expect(writes).toContainEqual({ method: 'PATCH', path: `/api/documents/${rowA}`, body: { title: '새 이름' } }));
  fireEvent.click(screen.getByRole('button', { name: '새 행' }));
  expect(await screen.findByRole('textbox', { name: '제목' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '새 이름 행 삭제' }));
  await waitFor(() => expect(writes).toContainEqual({ method: 'POST', path: `/api/documents/${rowA}/archive`, body: undefined }));
  fireEvent.click(screen.getByRole('button', { name: '삭제된 행' }));
  fireEvent.click(await screen.findByRole('button', { name: '새 이름 복구' }));
  await waitFor(() => expect(writes).toContainEqual({ method: 'POST', path: `/api/documents/${rowA}/restore`, body: undefined }));
  await waitFor(() => expect(screen.getAllByRole('button', { name: '새 이름 열기' })).toHaveLength(1));
});

it('sends title edits to the page queue when given, and shows its titles', async () => {
  const { writes } = server();
  const onEditTitle = vi.fn();
  render(<DatabaseTable databaseId={dbId} headers={headers} onEditTitle={onEditTitle} titles={{ [rowA]: '드로어 제목' }} />);
  fireEvent.click(await screen.findByRole('button', { name: '드로어 제목' }));
  const title = screen.getByRole('textbox', { name: '제목' });
  fireEvent.change(title, { target: { value: '큐로' } });
  fireEvent.keyDown(title, { key: 'Enter' });
  expect(onEditTitle).toHaveBeenCalledWith(rowA, '큐로');
  expect(writes.filter((w) => w.path.startsWith('/api/documents/'))).toEqual([]);
});

it('adds and edits properties from the header', async () => {
  const { writes } = server();
  await table();
  fireEvent.click(screen.getByRole('button', { name: '속성 추가' }));
  const dialog = screen.getByRole('dialog', { name: '속성 추가' });
  fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: '마감' } });
  fireEvent.change(within(dialog).getByRole('combobox', { name: '속성 종류' }), { target: { value: 'date' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '추가' }));
  await waitFor(() => expect(writes).toContainEqual({ method: 'POST', path: `/api/databases/${dbId}/properties`, body: { name: '마감', type: 'date' } }));
  fireEvent.click(await screen.findByRole('button', { name: '상태' }));
  const menu = screen.getByRole('dialog', { name: '상태 속성' });
  fireEvent.click(within(menu).getByRole('button', { name: '선택지' }));
  await waitFor(() => expect(writes.at(-1)!.body.options).toHaveLength(3));
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  act(() => { within(menu).getAllByRole('textbox')[0]!.dispatchEvent(escape); });
  expect(escape.defaultPrevented).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('is read-only through a share link', async () => {
  const { fetcher } = server();
  render(<DatabaseTable databaseId={dbId} shareToken={'T'.repeat(32)} />);
  await screen.findByRole('table');
  expect(fetcher.mock.calls[0]![0]).toBe(`/api/share/${'T'.repeat(32)}/databases/${dbId}`);
  expect(screen.queryByRole('button', { name: '새 행' })).toBeNull();
  expect(screen.queryByRole('button', { name: '속성 추가' })).toBeNull();
  expect(screen.queryByRole('button', { name: /열기$/ })).toBeNull();
  for (const checkbox of screen.getAllByRole('checkbox')) expect((checkbox as HTMLInputElement).disabled).toBe(true);
  for (const button of screen.getAllByRole('button')) expect((button as HTMLButtonElement).disabled).toBe(true);
});

it('round-trips a database block and leaves other fences as code', () => {
  const markdown = `Intro\n\n\`\`\`database\n${dbId}\n\`\`\`\n\n| a |\n| --- |\n| b |\n\n\`\`\`database\nnot an id\n\`\`\``;
  const blocks = parseMarkdown(markdown);
  expect(blocks.map((b) => b.type)).toEqual(['p', 'database', 'table', 'code']);
  expect(blocks[1]!.text).toBe(dbId);
  expect(serializeMarkdown(blocks)).toBe(markdown);
});

it('creates a database from the slash menu only with a page context', async () => {
  server();
  const changed = vi.fn();
  render(<BlockEditor initial="" issues={[]} onChange={changed} onMention={() => {}} onUpload={() => ({ markdown: '', done: Promise.resolve(true) })} database={{ documentId: 'doc', headers }} />);
  const input = screen.getByRole('textbox');
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: '/데이터', selectionStart: 4, selectionEnd: 4 } });
  fireEvent.click(screen.getByRole('option', { name: /^데이터베이스/ }));
  await waitFor(() => expect(changed.mock.lastCall![0]).toBe('```database\n66666666-6666-4666-8666-666666666666\n```'));
  cleanup();
  render(<BlockEditor initial="" issues={[]} onChange={() => {}} onMention={() => {}} onUpload={() => ({ markdown: '', done: Promise.resolve(true) })} />);
  const plain = screen.getByRole('textbox');
  fireEvent.focus(plain);
  fireEvent.change(plain, { target: { value: '/데이터', selectionStart: 4, selectionEnd: 4 } });
  expect(screen.queryByRole('option', { name: /^데이터베이스/ })).toBeNull();
});

it('hides database rows from the page tree and sub page list', async () => {
  const { DocumentsWorkspace } = await import('../src/client/DocumentsWorkspace');
  const page = (id: string, title: string, extra: object = {}) => ({ id, title, body: '', format: 'markdown', parentId: null, position: 0, archivedAt: null, icon: null, shareToken: null, databaseId: null, createdAt: '2026-10-01Z', updatedAt: '2026-10-01Z', ...extra });
  const docs = [page('host', 'Host'), page('sub', 'Sub page', { parentId: 'host' }), page(rowA, 'Row page', { parentId: 'host', databaseId: dbId })];
  vi.stubGlobal('fetch', vi.fn(async (path: string) => json(path === '/api/documents' ? docs : [])));
  render(<DocumentsWorkspace token="" />);
  const tree = await screen.findByLabelText('페이지 트리');
  fireEvent.click(within(tree).getByLabelText('하위 페이지 펼치기'));
  expect(within(tree).getByText('Sub page')).toBeTruthy();
  expect(screen.queryByText('Row page')).toBeNull();
});

it('keeps a value whose save failed, across reloads, until a retry saves it', async () => {
  const { writes, db } = server(2);
  await table();
  fireEvent.click(screen.getAllByRole('button', { name: '같은 제목 · 메모' })[1]!);
  const input = screen.getByRole('textbox', { name: '메모' });
  fireEvent.change(input, { target: { value: '잃으면 안 됨' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(await screen.findByText(/저장하지 못한 값 1개/)).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button', { name: /^같은 제목$/ })[1]!);
  const title = screen.getByRole('textbox', { name: '제목' });
  fireEvent.change(title, { target: { value: '제목도' } });
  fireEvent.blur(title);
  expect(await screen.findByText(/저장하지 못한 값 2개/)).toBeTruthy();
  // Another table's save reloads this one: the drafts stay on top of the server's older values.
  act(() => notifyDatabaseChanged(dbId));
  await waitFor(() => expect(writes.length).toBe(2));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const cell = screen.getByRole('button', { name: '제목도 · 메모' });
  expect(cell.textContent).toBe('잃으면 안 됨');
  expect(cell.closest('td')!.hasAttribute('data-unsaved')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
  await waitFor(() => expect(screen.queryByText(/저장하지 못한 값/)).toBeNull());
  expect(db.rows[1]!.values['p-note']).toBe('잃으면 안 됨');
  expect(db.rows[1]!.title).toBe('제목도');
  expect(screen.getByRole('button', { name: '제목도 · 메모' }).closest('td')!.hasAttribute('data-unsaved')).toBe(false);
});

it('never lets a slow earlier save of a cell land after a newer one', async () => {
  const { writes } = server();
  const real = globalThis.fetch as ReturnType<typeof vi.fn>;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH' && first) { first = false; await held; }
    return real(path, init);
  }));
  await table();
  const type = (value: string) => {
    fireEvent.click(screen.getAllByRole('button', { name: '같은 제목 · 메모' })[1]!);
    const input = screen.getByRole('textbox', { name: '메모' });
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: 'Enter' });
  };
  type('first');
  await new Promise((resolve) => setTimeout(resolve, 10)); // 'first' is on the wire (held)
  type('last');
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(writes.map((w) => w.body.values['p-note'])).toEqual([]); // 'last' waits for 'first'
  release();
  await waitFor(() => expect(writes.map((w) => w.body.values['p-note'])).toEqual(['first', 'last']));
});

it('opens the row with Ctrl/Cmd+Enter from any cell, the checkbox included', async () => {
  server();
  const onOpenRow = vi.fn();
  render(<DatabaseTable databaseId={dbId} headers={headers} onOpenRow={onOpenRow} />);
  await screen.findByRole('table');
  fireEvent.keyDown(screen.getAllByRole('checkbox', { name: '확인' })[1]!, { key: 'Enter', ctrlKey: true });
  expect(onOpenRow).toHaveBeenCalledWith(rowB, screen.getAllByRole('button', { name: '같은 제목 열기' })[1]);
  expect(document.querySelector(`table[data-database="${dbId}"]`)).toBeTruthy();
});

it('sends value updates for one row in call order, whichever component calls', async () => {
  const sent: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  vi.stubGlobal('fetch', vi.fn(async (_path: string, init: RequestInit) => {
    const value = JSON.parse(init.body as string).values.n;
    sent.push(`start ${value}`);
    if (value === 'table') await held;
    sent.push(`end ${value}`);
    return json({ id: rowA });
  }));
  const fromTable = updateRowValues(dbId, rowA, { n: 'table' }, { headers });
  const fromPanel = updateRowValues(dbId, rowA, { n: 'panel' }, { headers });
  const otherRow = updateRowValues(dbId, rowB, { n: 'other' }, { headers });
  await otherRow;
  expect(sent).toEqual(['start table', 'start other', 'end other']); // other rows do not wait
  release();
  expect(await fromPanel).toEqual({ id: rowA });
  await fromTable;
  expect(sent).toEqual(['start table', 'start other', 'end other', 'end table', 'start panel', 'end panel']);
});

const editMemo = (value: string, index = 1) => {
  fireEvent.click(screen.getAllByRole('button', { name: /· 메모$/ })[index]!);
  const input = screen.getByRole('textbox', { name: '메모' });
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: 'Enter' });
};

it('keeps a failed edit and its retry when the page switches away and back', async () => {
  const { db } = server(1);
  const first = await table();
  editMemo('전환 전 입력');
  expect(await screen.findByText(/저장하지 못한 값 1개/)).toBeTruthy();
  first.unmount(); // page A -> page B
  await table(); // back to page A: a new table instance
  expect(screen.getByText(/저장하지 못한 값 1개/)).toBeTruthy();
  expect(screen.getAllByRole('button', { name: /· 메모$/ })[1]!.textContent).toBe('전환 전 입력');
  fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
  await waitFor(() => expect(screen.queryByText(/저장하지 못한 값/)).toBeNull());
  expect(db.rows[1]!.values['p-note']).toBe('전환 전 입력');
  expect(unsavedCells(dbId)).toEqual([]);
});

it('lets the last edit win across a page switch and the row panel, even when an older request is slow', async () => {
  const { db, writes } = server();
  const real = globalThis.fetch as ReturnType<typeof vi.fn>;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH' && first) { first = false; await held; }
    return real(path, init);
  }));
  const before = await table();
  editMemo('old-delayed');
  await new Promise((resolve) => setTimeout(resolve, 10)); // on the wire, held
  before.unmount();
  await table();
  editMemo('table-newer');
  void updateRowValue(dbId, rowB, 'p-note', 'panel-last', { headers }); // the row panel edits the same property
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(writes.map((w) => w.body.values['p-note'])).toEqual([]); // nothing overtakes the held request
  release();
  await waitFor(() => expect(unsavedCells(dbId)).toEqual([]));
  expect(writes.map((w) => w.body.values['p-note'])).toEqual(['old-delayed', 'panel-last']);
  expect(db.rows[1]!.values['p-note']).toBe('panel-last');
  await waitFor(() => expect(screen.getAllByRole('button', { name: /· 메모$/ })[1]!.textContent).toBe('panel-last'));
});

// View settings (sort, filter, group, hidden properties)
const shownRows = (container: HTMLElement) => [...container.querySelectorAll('tbody tr[data-row-id]')].map((tr) => tr.getAttribute('data-row-id'));
const toolbar = () => within(screen.getByRole('toolbar', { name: '보기 설정' }));
const viewWrites = (writes: { path: string; body: any }[]) => writes.filter((w) => w.path === `/api/databases/${dbId}`).map((w) => w.body.view);

it('filters, sorts, groups and hides from the toolbar, opens rows by document id, and brings every row back on reset', async () => {
  const { db, writes } = server();
  const onOpenRow = vi.fn();
  const { container } = render(<DatabaseTable databaseId={dbId} headers={headers} onOpenRow={onOpenRow} />);
  await screen.findByRole('table', { name: '작업' });
  fireEvent.click(toolbar().getByRole('button', { name: /^필터/ }));
  fireEvent.click(screen.getByRole('button', { name: '필터 추가' }));
  fireEvent.change(screen.getByRole('combobox', { name: '필터 1 속성' }), { target: { value: 'p-status' } });
  fireEvent.change(screen.getByRole('combobox', { name: '필터 1 조건' }), { target: { value: 'is_empty' } });
  expect(shownRows(container)).toEqual([rowB]);
  // Both rows are titled alike: the open button still carries the row's document id, never a display index.
  fireEvent.click(screen.getByRole('button', { name: '같은 제목 열기' }));
  expect(onOpenRow).toHaveBeenCalledWith(rowB, expect.any(HTMLElement));
  fireEvent.change(screen.getByRole('combobox', { name: '필터 1 조건' }), { target: { value: 'is_not_empty' } });
  expect(shownRows(container)).toEqual([rowA]);
  fireEvent.click(screen.getByRole('button', { name: '필터 1 삭제' }));
  // Sort: rowB has no score, so it goes last either way.
  fireEvent.click(toolbar().getByRole('button', { name: /^정렬/ }));
  fireEvent.click(screen.getByRole('button', { name: '정렬 추가' }));
  fireEvent.change(screen.getByRole('combobox', { name: '정렬 1 속성' }), { target: { value: 'p-pts' } });
  fireEvent.change(screen.getByRole('combobox', { name: '정렬 1 방향' }), { target: { value: 'desc' } });
  expect(shownRows(container)).toEqual([rowA, rowB]);
  fireEvent.click(toolbar().getByRole('button', { name: /^그룹/ }));
  fireEvent.change(screen.getByRole('combobox', { name: '그룹 기준' }), { target: { value: 'p-status' } });
  expect([...container.querySelectorAll('tr[data-group]')].map((tr) => tr.textContent)).toEqual(['완료1', '값 없음1']);
  fireEvent.click(toolbar().getByRole('button', { name: /^속성/ }));
  fireEvent.click(screen.getByRole('checkbox', { name: '메모' }));
  expect(screen.queryByRole('columnheader', { name: /메모/ })).toBeNull();
  await waitFor(() => expect(db.view).toEqual({ sorts: [{ property: 'p-pts', direction: 'desc' }], filters: [], groupBy: 'p-status', hidden: ['p-note'] }));
  fireEvent.click(toolbar().getByRole('button', { name: '보기 초기화' }));
  expect(shownRows(container)).toEqual([rowA, rowB]);
  expect(screen.getByRole('columnheader', { name: /메모/ })).toBeTruthy();
  await waitFor(() => expect(db.view).toEqual(emptyView()));
  // Only the view was ever written: rows, values and titles are what they were.
  expect(writes.every((w) => w.method === 'PATCH' && w.path === `/api/databases/${dbId}` && Object.keys(w.body).join() === 'view')).toBe(true);
  expect(db.rows).toEqual(fixture().rows);
});

it('keeps a row that an edit moves out of the filter, with the edit saved, until the view changes or the page reopens', async () => {
  const { db } = server();
  db.view = { ...emptyView(), filters: [{ property: 'p-status', operator: 'is', value: 'o-done' }] };
  const first = render(<DatabaseTable databaseId={dbId} headers={headers} onOpenRow={vi.fn()} />);
  await screen.findByRole('table', { name: '작업' });
  expect(shownRows(first.container)).toEqual([rowA]);
  fireEvent.click(screen.getByRole('button', { name: '같은 제목 · 상태' }));
  fireEvent.change(screen.getByRole('combobox', { name: '상태' }), { target: { value: 'o-todo' } });
  await waitFor(() => expect(db.rows[0]!.values['p-status']).toBe('o-todo'));
  expect(shownRows(first.container)).toEqual([rowA]);
  expect(first.container.querySelector(`tr[data-row-id="${rowA}"]`)!.hasAttribute('data-outside-view')).toBe(true);
  expect(unsavedCells(dbId)).toEqual([]);
  first.unmount();
  // Reopened: the saved view applies again; the row panel's open row (by id) stays in the table, marked.
  const panel = render(<DatabaseTable databaseId={dbId} headers={headers} onOpenRow={vi.fn()} openRowId={rowA} />);
  await screen.findByRole('table', { name: '작업' });
  expect(shownRows(panel.container)).toEqual([rowA]);
  expect(panel.container.querySelector(`tr[aria-current="true"]`)!.getAttribute('data-row-id')).toBe(rowA);
  panel.rerender(<DatabaseTable databaseId={dbId} headers={headers} onOpenRow={vi.fn()} openRowId={null} />); // panel closed
  expect(shownRows(panel.container)).toEqual([]);
  expect(screen.getByText('보기 조건에 맞는 행이 없습니다')).toBeTruthy();
  fireEvent.click(toolbar().getByRole('button', { name: '보기 초기화' }));
  expect(shownRows(panel.container)).toEqual([rowA, rowB]);
  expect(db.rows[0]!.values['p-status']).toBe('o-todo');
});

it('applies the saved view read only on a share link: a summary, no controls', async () => {
  const { db, writes } = server();
  db.view = { sorts: [], filters: [{ property: 'p-status', operator: 'is', value: 'o-done' }], groupBy: null, hidden: ['p-note'] };
  const { container } = render(<DatabaseTable databaseId={dbId} shareToken={'T'.repeat(32)} />);
  await screen.findByRole('table', { name: '작업' });
  expect(shownRows(container)).toEqual([rowA]);
  expect(screen.queryByRole('toolbar', { name: '보기 설정' })).toBeNull();
  expect(screen.getByText('보기: 필터 1개 · 숨긴 속성 1개')).toBeTruthy();
  expect(screen.queryByRole('columnheader', { name: /메모/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /필터|정렬|보기 초기화/ })).toBeNull();
  expect(writes).toEqual([]);
});

it('falls back to the saved view when saving a change fails, and the view outlives the table', async () => {
  const { db } = server(1);
  const first = render(<DatabaseTable databaseId={dbId} headers={headers} />);
  await screen.findByRole('table', { name: '작업' });
  fireEvent.click(toolbar().getByRole('button', { name: /^그룹/ }));
  fireEvent.change(screen.getByRole('combobox', { name: '그룹 기준' }), { target: { value: 'p-ok' } });
  expect(first.container.querySelectorAll('tr[data-group]')).toHaveLength(2);
  expect(await screen.findByText('보기 설정을 저장하지 못했습니다.')).toBeTruthy();
  await waitFor(() => expect(first.container.querySelectorAll('tr[data-group]')).toHaveLength(0));
  fireEvent.change(screen.getByRole('combobox', { name: '그룹 기준' }), { target: { value: 'p-ok' } });
  await waitFor(() => expect(db.view.groupBy).toBe('p-ok'));
  first.unmount();
  const again = render(<DatabaseTable databaseId={dbId} headers={headers} />);
  await screen.findByRole('table', { name: '작업' });
  expect([...again.container.querySelectorAll('tr[data-group]')].map((tr) => tr.textContent)).toEqual(['체크됨1', '체크 안 됨1']);
});

it('sends view changes one at a time, the latest last', async () => {
  const { db, writes } = server();
  const real = globalThis.fetch as ReturnType<typeof vi.fn>;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH' && first) { first = false; await held; }
    return real(path, init);
  }));
  render(<DatabaseTable databaseId={dbId} headers={headers} />);
  await screen.findByRole('table', { name: '작업' });
  fireEvent.click(toolbar().getByRole('button', { name: /^그룹/ }));
  const group = screen.getByRole('combobox', { name: '그룹 기준' });
  fireEvent.change(group, { target: { value: 'p-ok' } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  fireEvent.change(group, { target: { value: 'p-status' } });
  fireEvent.change(group, { target: { value: '' } });
  fireEvent.change(group, { target: { value: 'p-status' } });
  release();
  await waitFor(() => expect(viewWrites(writes).map((v) => v.groupBy)).toEqual(['p-ok', 'p-status']));
  expect(db.view.groupBy).toBe('p-status');
});

it('keeps a row whose title edit (through the page save queue) takes it out of a title filter, and filters on the page title', async () => {
  const { db } = server();
  db.rows[1]!.title = '다른 행';
  db.view = { ...emptyView(), filters: [{ property: 'title', operator: 'is', value: '같은 제목' }], sorts: [{ property: 'title', direction: 'asc' }] };
  const onEditTitle = vi.fn();
  const view = render(<DatabaseTable databaseId={dbId} headers={headers} onOpenRow={vi.fn()} onEditTitle={onEditTitle} />);
  await screen.findByRole('table', { name: '작업' });
  expect(shownRows(view.container)).toEqual([rowA]);
  fireEvent.click(screen.getByRole('button', { name: '같은 제목' }));
  const input = screen.getByRole('textbox', { name: '제목' });
  fireEvent.change(input, { target: { value: 'changed-outside' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onEditTitle).toHaveBeenCalledWith(rowA, 'changed-outside');
  expect(shownRows(view.container)).toEqual([rowA]);
  expect(view.container.querySelector(`tr[data-row-id="${rowA}"]`)!.hasAttribute('data-outside-view')).toBe(true);
  view.unmount();
  // A title changed elsewhere (the row panel) arrives through `titles`: the filter and sort use it.
  const page = render(<DatabaseTable databaseId={dbId} headers={headers} titles={{ [rowA]: 'zz', [rowB]: '같은 제목' }} />);
  await screen.findByRole('table', { name: '작업' });
  expect(shownRows(page.container)).toEqual([rowB]);
});

it('lets a view change from another block of the same database drop the rows this block was keeping', async () => {
  const { db } = server();
  db.view = { ...emptyView(), filters: [{ property: 'title', operator: 'is', value: '같은 제목' }] };
  const { container } = render(<><DatabaseTable databaseId={dbId} headers={headers} /><DatabaseTable databaseId={dbId} headers={headers} /></>);
  await waitFor(() => expect(screen.getAllByRole('table', { name: '작업' })).toHaveLength(2));
  const [first, second] = [...container.querySelectorAll<HTMLElement>('[data-database]:not(table)')];
  const rowsOf = (block: HTMLElement) => [...block.querySelectorAll('tbody tr[data-row-id]')].map((tr) => tr.getAttribute('data-row-id'));
  fireEvent.click(within(first!).getAllByRole('button', { name: '같은 제목' })[0]!);
  const input = within(first!).getByRole('textbox', { name: '제목' });
  fireEvent.change(input, { target: { value: 'outside' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(db.rows[0]!.title).toBe('outside'));
  await waitFor(() => expect(rowsOf(second!)).toEqual([rowB]));
  expect(rowsOf(first!)).toEqual([rowA, rowB]); // kept here: just edited in this block
  fireEvent.click(within(within(second!).getByRole('toolbar', { name: '보기 설정' })).getByRole('button', { name: /^정렬/ }));
  fireEvent.click(within(second!).getByRole('button', { name: '정렬 추가' }));
  await waitFor(() => expect(db.view.sorts).toHaveLength(1));
  await waitFor(() => expect(rowsOf(first!)).toEqual([rowB]));
  expect(rowsOf(second!)).toEqual([rowB]);
  expect(first!.querySelector('[data-outside-view]')).toBeNull();
  cleanup(); // reload: both blocks show what they showed right after the view change
  const again = render(<><DatabaseTable databaseId={dbId} headers={headers} /><DatabaseTable databaseId={dbId} headers={headers} /></>);
  await waitFor(() => expect(again.container.querySelectorAll('tbody tr[data-row-id]')).toHaveLength(2));
  expect([...again.container.querySelectorAll<HTMLElement>('[data-database]:not(table)')].map(rowsOf)).toEqual([[rowB], [rowB]]);
});
