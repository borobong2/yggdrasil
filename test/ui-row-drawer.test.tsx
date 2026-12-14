// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DocumentsWorkspace } from '../src/client/DocumentsWorkspace';
import { PublicShare } from '../src/client/PublicShare';
import { notifyDatabaseChanged, retryUnsaved } from '../src/client/database-api';
import type { Database } from '../src/contracts/databases';
import { emptyView } from '../src/contracts/database-view';
import type { Document, SharedDocument } from '../src/contracts/items';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const database = '11111111-1111-4111-8111-111111111111';
const host = '22222222-2222-4222-8222-222222222222';
const rowA = '33333333-3333-4333-8333-333333333333';
const rowB = '44444444-4444-4444-8444-444444444444';
const other = '55555555-5555-4555-8555-555555555555';
const plain = '66666666-6666-4666-8666-666666666666';
const fresh = '77777777-7777-4777-8777-777777777777';
const doc = (changes: Partial<Document>): Document => ({ id: host, title: 'Host', body: 'Host body', format: 'markdown', parentId: null, position: 0, archivedAt: null, icon: null, shareToken: null, databaseId: null, createdAt: '2026-12-01Z', updatedAt: '2026-12-01Z', ...changes });
const patches = (fetcher: ReturnType<typeof vi.fn>) => fetcher.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([path, init]) => [String(path).split('/')[3], JSON.parse(String(init.body))]);

beforeEach(() => { history.replaceState(null, '', '/'); localStorage.clear(); HTMLElement.prototype.hidePopover = () => {}; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); retryUnsaved('11111111-1111-4111-8111-111111111111', []); }); // the cell store is module-wide: drop what a test left failed

function server(options: { failSave?: () => boolean; gone?: () => boolean; withTable?: boolean; upload?: Promise<void>; holdValues?: () => Promise<void> | undefined; view?: Database['view'] } = {}) {
  const values: Record<string, Record<string, unknown>> = { [rowA]: { 'p-note': 'A note' }, [rowB]: {} };
  const table = (): Database => ({ id: database, documentId: host, title: '작업',
    properties: [{ id: 'p-note', name: '메모', type: 'text', options: [], position: 0 }, { id: 'p-ok', name: '확인', type: 'checkbox', options: [], position: 1 }],
    rows: documents.filter((d) => d.databaseId && !(options.gone?.() && d.id === rowA)).map((d) => ({ id: d.id, title: d.title, icon: null, position: d.position, values: values[d.id] as Database['rows'][number]['values'], archivedAt: null, updatedAt: d.updatedAt })), view: options.view ?? emptyView() });
  let documents = [doc(options.withTable ? { body: `Intro\n\n\`\`\`database\n${database}\n\`\`\`` } : {}), doc({ id: rowA, title: 'Same', body: 'A body', parentId: host, databaseId: database }), doc({ id: rowB, title: 'Same', body: 'B body', parentId: host, databaseId: database, position: 1 }), doc({ id: other, title: 'Other', position: 1 }), doc({ id: plain, title: 'Plain child', parentId: host, position: 2 })];
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/issues') return json([]);
    if (path.endsWith('/files') && init?.method === 'POST') { await options.upload; return json({}, 201); }
    if (path.endsWith('/issue-links')) return json([]);
    if (path.startsWith(`/api/databases/${database}`) && !init?.method) return json(table());
    if (path === `/api/databases/${database}/rows` && init?.method === 'POST') {
      const created = doc({ id: fresh, title: '제목 없음', body: 'Fresh body', parentId: host, databaseId: database, position: 9 });
      documents.push(created); values[fresh] = {};
      return json(table().rows.find((row) => row.id === fresh), 201);
    }
    if (path === `/api/documents/${fresh}`) return json(documents.find((d) => d.id === fresh));
    if (init?.method === 'PATCH' && options.failSave?.()) return json({}, 500);
    if (init?.method === 'PATCH' && path.startsWith('/api/databases/')) {
      await options.holdValues?.();
      const target = path.split('/')[5]!;
      values[target] = { ...values[target], ...JSON.parse(String(init.body)).values };
      return json(table().rows.find((row) => row.id === target));
    }
    if (init?.method === 'PATCH') {
      const target = path.split('/')[3];
      documents = documents.map((d) => d.id === target ? { ...d, ...JSON.parse(String(init.body)) } : d);
      return json(documents.find((d) => d.id === target));
    }
    return json(documents);
  });
}
const drawer = () => screen.getByRole('complementary', { name: /^행 문서/ });
const rowTitle = () => within(drawer()).getByLabelText('행 제목') as HTMLInputElement;
const go = (hash: string) => act(() => { location.hash = hash; });

it('opens a row from the link beside its page, edits it through the save queue and closes with Escape', async () => {
  const fetcher = server(); vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', `#document-${host}/row-${rowA}`);
  render(<DocumentsWorkspace token="" />);
  await waitFor(() => expect(rowTitle().value).toBe('Same'));
  expect((screen.getByLabelText('제목') as HTMLInputElement).value).toBe('Host'); // the page stays under the panel
  fireEvent.change(rowTitle(), { target: { value: 'Renamed row' } });
  await within(drawer()).findByText('저장됨');
  expect(patches(fetcher)).toEqual([[rowA, { title: 'Renamed row' }]]);

  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('complementary', { name: /^행 문서/ })).toBeNull());
  expect(location.hash).toBe(`#document-${host}`);
});

it('ignores Escape that an editor already handled and toggles full screen', async () => {
  vi.stubGlobal('fetch', server());
  history.replaceState(null, '', `#document-${host}/row-${rowA}`);
  render(<DocumentsWorkspace token="" />);
  await waitFor(() => expect(rowTitle().value).toBe('Same'));
  const handled = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  handled.preventDefault(); document.dispatchEvent(handled);
  expect(drawer()).toBeTruthy();
  fireEvent.click(within(drawer()).getByText('전체 화면'));
  expect(drawer().dataset.rowDrawer).toBe('full');
  fireEvent.click(within(drawer()).getByText('옆 패널로'));
  expect(drawer().dataset.rowDrawer).toBe('side');
});

it('switches A→B only after A is saved, and keeps A open with its edit when that save fails', async () => {
  let fail = true;
  const fetcher = server({ failSave: () => fail }); vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', `#document-${host}/row-${rowA}`);
  render(<DocumentsWorkspace token="" />);
  await waitFor(() => expect(rowTitle().value).toBe('Same'));
  fireEvent.change(rowTitle(), { target: { value: 'A edit' } });

  go(`#document-${host}/row-${rowB}`);
  await within(drawer()).findByText('저장 실패 · 다시 시도');
  expect(rowTitle().value).toBe('A edit');
  fireEvent.click(within(drawer()).getByLabelText('행 문서 닫기')); // closing must not drop it either
  await waitFor(() => expect(patches(fetcher).length).toBeGreaterThan(1));
  expect(rowTitle().value).toBe('A edit');

  fail = false;
  go(`#document-${host}/row-${rowA}`); go(`#document-${host}/row-${rowB}`);
  await waitFor(() => expect(rowTitle().value).toBe('Same'));
  expect(within(drawer()).getByText('B body')).toBeTruthy();
  expect(patches(fetcher).at(-1)).toEqual([rowA, { title: 'A edit' }]);
  expect(patches(fetcher).every(([target]) => target === rowA)).toBe(true); // nothing of A ever went to B
});

it.each([['another page', other], ['a plain child page', plain]])('refuses %s as a row of the open page', async (_, target) => {
  vi.stubGlobal('fetch', server());
  history.replaceState(null, '', `#document-${host}/row-${target}`);
  render(<DocumentsWorkspace token="" />);
  expect(await screen.findByText('행 문서를 찾을 수 없습니다. 삭제되었거나 이 표의 행이 아닙니다.')).toBeTruthy();
  expect(screen.queryByLabelText('행 제목')).toBeNull();
});

it('closes the panel when another page is opened', async () => {
  vi.stubGlobal('fetch', server());
  history.replaceState(null, '', `#document-${host}/row-${rowA}`);
  render(<DocumentsWorkspace token="" />);
  await waitFor(() => expect(rowTitle().value).toBe('Same'));
  fireEvent.click(within(screen.getByLabelText('페이지 트리')).getByText('Other'));
  await waitFor(() => expect(screen.queryByRole('complementary', { name: /^행 문서/ })).toBeNull());
  expect(location.hash).toBe(`#document-${other}`);
});

const tableOf = async () => within(await screen.findByRole('table', { name: '작업' }));
const valuePatches = (fetcher: ReturnType<typeof vi.fn>) => fetcher.mock.calls.filter(([path, init]) => init?.method === 'PATCH' && String(path).startsWith('/api/databases/')).map(([path, init]) => [String(path).split('/')[5], JSON.parse(String(init.body))]);

it('opens a row from the table, keeps the table, marks the row and returns focus to its open button', async () => {
  vi.stubGlobal('fetch', server({ withTable: true }));
  history.replaceState(null, '', `#document-${host}`);
  render(<DocumentsWorkspace token="" />);
  const table = await tableOf();
  const button = (await table.findAllByLabelText('Same 열기'))[1]!;
  fireEvent.click(button);
  await waitFor(() => expect(location.hash).toBe(`#document-${host}/row-${rowB}`));
  await waitFor(() => expect(rowTitle().value).toBe('Same'));
  expect(within(drawer()).getByText('B body')).toBeTruthy();
  expect(screen.getByRole('table', { name: '작업' })).toBeTruthy(); // the table stays mounted beside the panel
  expect(button.closest('tr')!.getAttribute('aria-current')).toBe('true');

  fireEvent.change(rowTitle(), { target: { value: 'B renamed' } });
  expect(within(screen.getByRole('table', { name: '작업' })).getByText('B renamed')).toBeTruthy(); // one title source

  fireEvent.click(within(drawer()).getByLabelText('행 문서 닫기'));
  await waitFor(() => expect(screen.queryByRole('complementary', { name: /^행 문서/ })).toBeNull());
  await waitFor(() => expect(document.activeElement?.getAttribute('data-open-row')).toBe(rowB));
});

it('saves property edits through the store shared with the table and lets the table show them', async () => {
  const fetcher = server({ withTable: true }); vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', `#document-${host}/row-${rowA}`);
  render(<DocumentsWorkspace token="" />);
  const properties = within(await screen.findByLabelText('속성'));
  const note = properties.getByLabelText('메모') as HTMLInputElement;
  expect(note.value).toBe('A note');
  expect(document.activeElement).not.toBe(note); // the panel does not jump into a field
  fireEvent.change(note, { target: { value: 'New note' } }); fireEvent.blur(note);
  fireEvent.click(properties.getByLabelText('확인'));
  await within(drawer()).findByText('저장됨');
  expect(valuePatches(fetcher)).toEqual([[rowA, { values: { 'p-note': 'New note' } }], [rowA, { values: { 'p-ok': true } }]]);
  await waitFor(() => expect((within(screen.getByRole('table', { name: '작업' })).getAllByLabelText('확인')[0] as HTMLInputElement).checked).toBe(true));
});

it('does not switch rows while a property edit fails to save', async () => {
  let fail = true;
  const fetcher = server({ failSave: () => fail }); vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', `#document-${host}/row-${rowA}`);
  render(<DocumentsWorkspace token="" />);
  const note = await screen.findByLabelText('메모') as HTMLInputElement;
  fireEvent.change(note, { target: { value: 'Unsaved' } }); fireEvent.blur(note);
  go(`#document-${host}/row-${rowB}`);
  await within(drawer()).findByText('저장 실패 · 다시 시도');
  expect((within(drawer()).getByLabelText('메모') as HTMLInputElement).value).toBe('Unsaved');
  act(() => notifyDatabaseChanged(database)); // a reload of the table (server still has the old value) keeps the draft
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect((within(drawer()).getByLabelText('메모') as HTMLInputElement).value).toBe('Unsaved');
  fail = false;
  fireEvent.click(within(drawer()).getByText('저장 실패 · 다시 시도'));
  await within(drawer()).findByText('저장됨');
  expect(valuePatches(fetcher).at(-1)).toEqual([rowA, { values: { 'p-note': 'Unsaved' } }]);
});

it('closes the panel when its row is deleted from the table', async () => {
  let gone = false;
  vi.stubGlobal('fetch', server({ withTable: true, gone: () => gone }));
  history.replaceState(null, '', `#document-${host}/row-${rowA}`);
  render(<DocumentsWorkspace token="" />);
  await screen.findByLabelText('메모');
  gone = true;
  fireEvent.click((await (await tableOf()).findAllByLabelText('Same 행 삭제'))[0]!);
  await waitFor(() => expect(screen.queryByRole('complementary', { name: /^행 문서/ })).toBeNull());
});

it('opens a row added after the page loaded by reading it once', async () => {
  const fetcher = server({ withTable: true }); vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', `#document-${host}`);
  render(<DocumentsWorkspace token="" />);
  await tableOf(); fireEvent.click(screen.getByText('새 행'));
  fireEvent.keyDown(await (await tableOf()).findByLabelText('제목'), { key: 'Escape' }); // the new row starts in title editing
  expect(screen.queryByRole('complementary', { name: /^행 문서/ })).toBeNull(); // that Escape belongs to the cell
  fireEvent.click(await (await tableOf()).findByLabelText('제목 없음 열기'));
  await waitFor(() => expect(within(drawer()).getByText('Fresh body')).toBeTruthy());
  expect(fetcher.mock.calls.filter(([path]) => path === `/api/documents/${fresh}`)).toHaveLength(1);
});

it('shows rows read only on a public link: open buttons on the table, values without inputs on the row page', async () => {
  const token = 'T'.repeat(32);
  const data: Database = { id: database, documentId: host, title: '작업', properties: [{ id: 'p-note', name: '메모', type: 'text', options: [], position: 0 }, { id: 'p-ok', name: '확인', type: 'checkbox', options: [], position: 1 }],
    rows: [{ id: rowA, title: 'Same', icon: null, position: 0, values: { 'p-note': 'A note', 'p-ok': true }, archivedAt: null, updatedAt: '2026-12-01Z' }], view: emptyView() };
  const page = (changes: Partial<SharedDocument>): SharedDocument => ({ id: host, rootId: host, title: 'Host', icon: null, format: 'markdown', databaseId: null, body: `\`\`\`database\n${database}\n\`\`\``, path: [], children: [], ...changes });
  const fetcher = vi.fn(async (path: string, _init?: RequestInit) => json(path.includes('/databases/') ? data : path.endsWith(rowA) ? page({ id: rowA, title: 'Same', body: 'Row body', databaseId: database, path: [{ id: host, title: 'Host', icon: null }] }) : page({})));
  vi.stubGlobal('fetch', fetcher);

  history.replaceState(null, '', `/s/${token}`);
  const { unmount } = render(<PublicShare />);
  expect(await screen.findByLabelText('Same 열기')).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
  unmount();

  history.replaceState(null, '', `/s/${token}/${rowA}`);
  render(<PublicShare />);
  const properties = within(await screen.findByLabelText('속성'));
  expect(properties.getByText('A note')).toBeTruthy();
  expect((properties.getByLabelText('확인') as HTMLInputElement).disabled).toBe(true);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(fetcher).toHaveBeenCalledWith(`/api/share/${token}/databases/${database}`, {});
  expect(fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true); // nothing but reads
});

it('saves a file reference with its row when the panel closes before the upload answers', async () => {
  let finish!: () => void;
  const fetcher = server({ upload: new Promise<void>((resolve) => { finish = resolve; }) }); vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', `#document-${host}/row-${rowA}`);
  render(<DocumentsWorkspace token="" />);
  fireEvent.click(await within(await screen.findByRole('complementary', { name: /^행 문서/ })).findByText('A body'));
  fireEvent.paste(within(drawer()).getByRole('textbox', { name: 'p 블록' }), { clipboardData: { files: [new File(['x'], 'spec.pdf', { type: 'application/pdf' })], getData: () => '' } });
  fireEvent.click(within(drawer()).getByLabelText('행 문서 닫기'));
  await waitFor(() => expect(screen.queryByRole('complementary', { name: /^행 문서/ })).toBeNull());
  expect(patches(fetcher)).toHaveLength(1);
  expect(patches(fetcher)[0]![0]).toBe(rowA);
  expect(patches(fetcher)[0]![1].body).toMatch(/^A body\n\n\[spec\.pdf\]\(\/files\/[0-9a-f-]{36}\)$/);
  finish();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(patches(fetcher)).toHaveLength(1); // the finished upload writes nothing more
});

it('sends one property save at a time, so a slow answer never lands after a newer edit', async () => {
  let release!: () => void;
  let held: Promise<void> | undefined = new Promise<void>((resolve) => { release = resolve; });
  const fetcher = server({ withTable: true, holdValues: () => { const wait = held; held = undefined; return wait; } }); vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', `#document-${host}/row-${rowA}`);
  render(<DocumentsWorkspace token="" />);
  const note = () => within(screen.getByLabelText('속성')).getByLabelText('메모') as HTMLInputElement;
  await screen.findByLabelText('속성');
  fireEvent.change(note(), { target: { value: 'first' } }); fireEvent.blur(note());
  await waitFor(() => expect(valuePatches(fetcher)).toHaveLength(1), { timeout: 2000 }); // in flight, held
  fireEvent.change(note(), { target: { value: 'second' } }); fireEvent.blur(note());
  await new Promise((resolve) => setTimeout(resolve, 900));
  expect(valuePatches(fetcher)).toHaveLength(1); // the newer edit waits for the older answer
  expect(note().value).toBe('second');
  release();
  await waitFor(() => expect(valuePatches(fetcher)).toEqual([[rowA, { values: { 'p-note': 'first' } }], [rowA, { values: { 'p-note': 'second' } }]]), { timeout: 2000 });
  await within(drawer()).findByText('저장됨');
  await waitFor(() => expect(within(screen.getByRole('table', { name: '작업' })).getAllByText('second')).toHaveLength(1));
  expect(note().value).toBe('second');
});

it.each([['Back to the page', `#document-${host}`], ['another app tab', '#/board']])('commits a property draft that still has focus when leaving by %s', async (_, hash) => {
  const fetcher = server({ withTable: true }); vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', `#document-${host}/row-${rowA}`);
  render(<DocumentsWorkspace token="" />);
  const note = within(await screen.findByLabelText('속성')).getByLabelText('메모') as HTMLInputElement;
  note.focus();
  fireEvent.change(note, { target: { value: 'Typed, never blurred' } });
  go(hash);
  await waitFor(() => expect(valuePatches(fetcher)).toEqual([[rowA, { values: { 'p-note': 'Typed, never blurred' } }]]), { timeout: 2000 });
});

it.each([400, 404, 503])('closes the panel when its row is deleted while a property save is on the way (answer %i)', async (status) => {
  let release!: () => void;
  let gone = false;
  let held: Promise<void> | undefined = new Promise<void>((resolve) => { release = resolve; });
  const base = server({ withTable: true, gone: () => gone, holdValues: () => { const wait = held; held = undefined; return wait; } });
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    const response = await base(path, init);
    return gone && init?.method === 'PATCH' && path.startsWith('/api/databases/') ? json({ error: 'Not found' }, status) : response;
  });
  vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', `#document-${host}/row-${rowA}`);
  render(<DocumentsWorkspace token="" />);
  fireEvent.click(within(await screen.findByLabelText('속성')).getByLabelText('확인'));
  await waitFor(() => expect(valuePatches(fetcher)).toHaveLength(1), { timeout: 2000 });
  gone = true;
  fireEvent.click((await (await tableOf()).findAllByLabelText('Same 행 삭제'))[0]!);
  release();
  await waitFor(() => expect(screen.queryByRole('complementary', { name: /^행 문서/ })).toBeNull());
  expect(location.hash).toBe(`#document-${host}`);
  expect(screen.getAllByRole('alert').some((alert) => alert.textContent?.includes('행이 삭제되어 저장하지 못한 속성 값이 있습니다.'))).toBe(true);
  gone = false; // restoring the row brings the unsaved value back, ready to retry
  act(() => notifyDatabaseChanged(database));
  fireEvent.click((await (await tableOf()).findAllByLabelText('Same 열기'))[0]!);
  await waitFor(() => expect((within(screen.getByLabelText('속성')).getByLabelText('확인') as HTMLInputElement).checked).toBe(true));
});

it('returns focus to the open row, not a refused target, and puts the URL back when Back cannot save', async () => {
  let fail = false;
  vi.stubGlobal('fetch', server({ withTable: true, failSave: () => fail }));
  history.replaceState(null, '', `#document-${host}`);
  render(<DocumentsWorkspace token="" />);
  const [openA, openB] = await (await tableOf()).findAllByLabelText('Same 열기');
  fireEvent.click(openA!);
  await waitFor(() => expect(location.hash).toBe(`#document-${host}/row-${rowA}`));
  await waitFor(() => expect(rowTitle().value).toBe('Same'));
  fail = true;
  fireEvent.change(rowTitle(), { target: { value: 'A edit' } });
  fireEvent.click(openB!);
  await within(drawer()).findByText('저장 실패 · 다시 시도');
  go(`#document-${host}`); // Back while the save still fails
  await waitFor(() => expect(location.hash).toBe(`#document-${host}/row-${rowA}`));
  expect(rowTitle().value).toBe('A edit');
  fail = false;
  fireEvent.click(within(drawer()).getByLabelText('행 문서 닫기'));
  await waitFor(() => expect(screen.queryByRole('complementary', { name: /^행 문서/ })).toBeNull());
  await waitFor(() => expect(document.activeElement?.getAttribute('data-open-row')).toBe(rowA));
});

it('keeps the panel\'s later edit when an older table save of the same cell answers last', async () => {
  let release!: () => void;
  let held: Promise<void> | undefined = new Promise<void>((resolve) => { release = resolve; });
  const fetcher = server({ withTable: true, holdValues: () => { const wait = held; held = undefined; return wait; } }); vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', `#document-${host}/row-${rowA}`);
  render(<DocumentsWorkspace token="" />);
  const panelBox = () => within(screen.getByLabelText('속성')).getByLabelText('확인') as HTMLInputElement;
  const tableBox = () => within(screen.getByRole('table', { name: '작업' })).getAllByLabelText('확인')[0] as HTMLInputElement;
  await screen.findByLabelText('속성'); await tableOf();
  fireEvent.click(tableBox()); // true, held on the way
  await waitFor(() => expect(valuePatches(fetcher)).toHaveLength(1));
  await waitFor(() => expect(panelBox().checked).toBe(true)); // the panel shows the table's unsaved edit
  fireEvent.click(panelBox()); // then false from the panel
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(valuePatches(fetcher)).toHaveLength(1); // waits behind the table's request
  release();
  await waitFor(() => expect(valuePatches(fetcher)).toEqual([[rowA, { values: { 'p-ok': true } }], [rowA, { values: { 'p-ok': false } }]]));
  await waitFor(() => { expect(panelBox().checked).toBe(false); expect(tableBox().checked).toBe(false); });
  const saved = await (await fetcher(`/api/databases/${database}`)).json() as Database;
  expect(saved.rows.find((row) => row.id === rowA)!.values['p-ok']).toBe(false);
});

it('guards a deleted row again once it is restored: a 503 keeps the panel and the draft until a retry saves', async () => {
  let gone = false;
  let fail = false;
  const base = server({ withTable: true, gone: () => gone });
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH' && path.startsWith('/api/databases/') && (fail || gone)) return json({}, fail ? 503 : 404);
    return base(path, init);
  });
  vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', `#document-${host}/row-${rowA}`);
  render(<DocumentsWorkspace token="" />);
  await screen.findByLabelText('속성');
  gone = true;
  fireEvent.click((await (await tableOf()).findAllByLabelText('Same 행 삭제'))[0]!);
  await waitFor(() => expect(screen.queryByRole('complementary', { name: /^행 문서/ })).toBeNull());

  gone = false; // restored, then reopened in the same workspace
  act(() => notifyDatabaseChanged(database));
  fireEvent.click((await (await tableOf()).findAllByLabelText('Same 열기'))[0]!);
  await waitFor(() => expect(location.hash).toBe(`#document-${host}/row-${rowA}`));
  fail = true;
  const note = () => within(screen.getByLabelText('속성')).getByLabelText('메모') as HTMLInputElement;
  await screen.findByLabelText('속성');
  fireEvent.change(note(), { target: { value: 'After restore' } }); fireEvent.blur(note());
  await within(drawer()).findByText('저장 실패 · 다시 시도');
  fireEvent.click(within(drawer()).getByLabelText('행 문서 닫기'));
  go(`#document-${host}`); // and Back
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(drawer()).toBeTruthy();
  expect(location.hash).toBe(`#document-${host}/row-${rowA}`);
  act(() => notifyDatabaseChanged(database)); // the table reloads: the draft stays on top of the server value
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(note().value).toBe('After restore');

  fail = false;
  fireEvent.click(within(drawer()).getByText('저장 실패 · 다시 시도'));
  await within(drawer()).findByText('저장됨');
  expect(valuePatches(fetcher).at(-1)).toEqual([rowA, { values: { 'p-note': 'After restore' } }]);
  fireEvent.click(within(drawer()).getByLabelText('행 문서 닫기'));
  await waitFor(() => expect(screen.queryByRole('complementary', { name: /^행 문서/ })).toBeNull());
});

it('keeps the open row in a filtered table while a panel edit takes it out of the filter; closing leaves the view as saved', async () => {
  const fetcher = server({ withTable: true, view: { ...emptyView(), filters: [{ property: 'p-note', operator: 'contains', value: 'note' }] } }); vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', `#document-${host}`);
  render(<DocumentsWorkspace token="" />);
  const table = await tableOf();
  const rowIds = () => [...document.querySelectorAll('table[data-database] tbody tr[data-row-id]')].map((tr) => tr.getAttribute('data-row-id'));
  await waitFor(() => expect(rowIds()).toEqual([rowA]));
  fireEvent.click(table.getByLabelText('Same 열기'));
  await waitFor(() => expect(location.hash).toBe(`#document-${host}/row-${rowA}`));
  const note = within(await screen.findByLabelText('속성')).getByLabelText('메모');
  fireEvent.change(note, { target: { value: 'Zed' } }); fireEvent.blur(note);
  await within(drawer()).findByText('저장됨');
  expect(valuePatches(fetcher)).toEqual([[rowA, { values: { 'p-note': 'Zed' } }]]);
  // Still the same row document in the panel and in the table, flagged as outside the view.
  expect(within(drawer()).getByText('A body')).toBeTruthy();
  expect(rowIds()).toEqual([rowA]);
  expect(document.querySelector(`tr[data-row-id="${rowA}"]`)!.hasAttribute('data-outside-view')).toBe(true);
  fireEvent.click(within(drawer()).getByLabelText('행 문서 닫기'));
  await waitFor(() => expect(screen.queryByRole('complementary', { name: /^행 문서/ })).toBeNull());
  expect(location.hash).toBe(`#document-${host}`);
  await waitFor(() => expect(rowIds()).toEqual([]));
  expect(within(screen.getByRole('toolbar', { name: '보기 설정' })).getByRole('button', { name: /^필터/ }).textContent).toBe('필터1');
  expect(fetcher.mock.calls.filter(([path, init]) => path === `/api/databases/${database}` && init?.method === 'PATCH')).toEqual([]); // opening rows never touches the view
});

it('applies a title filter to the title edited in the panel: the row stays while open and leaves when it closes', async () => {
  vi.stubGlobal('fetch', server({ withTable: true, view: { ...emptyView(), filters: [{ property: 'title', operator: 'is', value: 'Same' }] } }));
  history.replaceState(null, '', `#document-${host}`);
  render(<DocumentsWorkspace token="" />);
  const table = await tableOf();
  const rowIds = () => [...document.querySelectorAll('table[data-database] tbody tr[data-row-id]')].map((tr) => tr.getAttribute('data-row-id'));
  await waitFor(() => expect(rowIds()).toEqual([rowA, rowB]));
  fireEvent.click((await table.findAllByLabelText('Same 열기'))[0]!);
  await waitFor(() => expect(rowTitle().value).toBe('Same'));
  fireEvent.change(rowTitle(), { target: { value: 'drawer-outside' } });
  await within(drawer()).findByText('저장됨');
  expect(rowIds()).toEqual([rowA, rowB]);
  expect(document.querySelector(`tr[data-row-id="${rowA}"]`)!.hasAttribute('data-outside-view')).toBe(true);
  fireEvent.click(within(drawer()).getByLabelText('행 문서 닫기'));
  await waitFor(() => expect(screen.queryByRole('complementary', { name: /^행 문서/ })).toBeNull());
  await waitFor(() => expect(rowIds()).toEqual([rowB]));
  cleanup(); // reload: the same rows as right after closing
  render(<DocumentsWorkspace token="" />);
  await tableOf();
  await waitFor(() => expect(rowIds()).toEqual([rowB]));
});

it('re-sorts on the title edited in the panel, the same order a reload gives', async () => {
  vi.stubGlobal('fetch', server({ withTable: true, view: { ...emptyView(), sorts: [{ property: 'title', direction: 'asc' }] } }));
  history.replaceState(null, '', `#document-${host}`);
  render(<DocumentsWorkspace token="" />);
  const table = await tableOf();
  const rowIds = () => [...document.querySelectorAll('table[data-database] tbody tr[data-row-id]')].map((tr) => tr.getAttribute('data-row-id'));
  await waitFor(() => expect(rowIds()).toEqual([rowA, rowB]));
  fireEvent.click((await table.findAllByLabelText('Same 열기'))[0]!);
  await waitFor(() => expect(rowTitle().value).toBe('Same'));
  fireEvent.change(rowTitle(), { target: { value: 'zzzz-final' } });
  await within(drawer()).findByText('저장됨');
  fireEvent.click(within(drawer()).getByLabelText('행 문서 닫기'));
  await waitFor(() => expect(screen.queryByRole('complementary', { name: /^행 문서/ })).toBeNull());
  expect(rowIds()).toEqual([rowB, rowA]);
  cleanup();
  render(<DocumentsWorkspace token="" />);
  await tableOf();
  await waitFor(() => expect(rowIds()).toEqual([rowB, rowA]));
});
