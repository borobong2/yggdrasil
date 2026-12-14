// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DocumentsWorkspace } from '../src/client/DocumentsWorkspace';
import type { Document } from '../src/contracts/items';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const database = '11111111-1111-4111-8111-111111111111';
const host = '22222222-2222-4222-8222-222222222222';
const rowA = '33333333-3333-4333-8333-333333333333';
const rowB = '44444444-4444-4444-8444-444444444444';
const other = '55555555-5555-4555-8555-555555555555';
const plain = '66666666-6666-4666-8666-666666666666';
const doc = (changes: Partial<Document>): Document => ({ id: host, title: 'Host', body: 'Host body', format: 'markdown', parentId: null, position: 0, archivedAt: null, icon: null, shareToken: null, databaseId: null, createdAt: '2026-12-01Z', updatedAt: '2026-12-01Z', ...changes });
const patches = (fetcher: ReturnType<typeof vi.fn>) => fetcher.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([path, init]) => [String(path).split('/')[3], JSON.parse(String(init.body))]);

beforeEach(() => { history.replaceState(null, '', '/'); localStorage.clear(); HTMLElement.prototype.hidePopover = () => {}; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function server(options: { failSave?: () => boolean } = {}) {
  let documents = [doc({}), doc({ id: rowA, title: 'Same', body: 'A body', parentId: host, databaseId: database }), doc({ id: rowB, title: 'Same', body: 'B body', parentId: host, databaseId: database, position: 1 }), doc({ id: other, title: 'Other', position: 1 }), doc({ id: plain, title: 'Plain child', parentId: host, position: 2 })];
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/issues') return json([]);
    if (path.endsWith('/issue-links')) return json([]);
    if (init?.method === 'PATCH') {
      if (options.failSave?.()) return json({}, 500);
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
