// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DocumentsWorkspace } from '../src/client/DocumentsWorkspace';
import { PublicShare } from '../src/client/PublicShare';
import type { Document, SharedDocument } from '../src/contracts/items';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const token = 'T'.repeat(32);
const view = (changes: Partial<SharedDocument> = {}): SharedDocument => ({ id: 'page', rootId: 'root', title: 'Shared page', icon: '📘', format: 'markdown', databaseId: null,
  body: '# Heading\n\n- [x] done @Ship it\n\n| a |\n| --- |\n| cell |\n\n<details>\n<summary>More</summary>\n\nhidden text\n</details>',
  path: [{ id: 'root', title: 'Root', icon: null }], children: [{ id: 'kid', title: 'Kid', icon: null }], ...changes });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); history.replaceState(null, '', '/'); });

it('renders a shared page read only, with links that stay inside the share', async () => {
  history.replaceState(null, '', `/s/${token}/page`);
  const fetcher = vi.fn(async () => json(view())); vi.stubGlobal('fetch', fetcher);
  render(<PublicShare />);
  await screen.findByRole('heading', { name: 'Shared page' });
  expect(fetcher).toHaveBeenCalledWith(`/api/share/${token}/page`);
  for (const text of ['Heading', 'done @Ship it', 'cell', 'More', 'hidden text']) expect(screen.getByText(text)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Root' }).getAttribute('href')).toBe(`/s/${token}`);
  expect(within(screen.getByRole('list', { name: '하위 페이지' })).getByRole('link', { name: 'Kid' }).getAttribute('href')).toBe(`/s/${token}/kid`);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect((screen.getByRole('checkbox') as HTMLInputElement).disabled).toBe(true);
});

it('keeps HTML pages inside the sandboxed preview', async () => {
  history.replaceState(null, '', `/s/${token}`);
  vi.stubGlobal('fetch', vi.fn(async () => json(view({ format: 'html', body: '<h1>Hi</h1><script>alert(1)</script>', path: [], children: [] }))));
  render(<PublicShare />);
  const frame = await screen.findByTitle('HTML 문서 읽기');
  expect(frame.getAttribute('sandbox')).toBe('');
  expect(frame.getAttribute('srcdoc')).toContain('<h1>Hi</h1>');
  expect(frame.getAttribute('srcdoc')).not.toContain('<script>');
  expect(document.querySelector('script')).toBeNull();
});

it('says so when the link is gone', async () => {
  history.replaceState(null, '', `/s/${token}`);
  vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'Not found' }, 404)));
  render(<PublicShare />);
  await screen.findByText('공유가 해제되었거나 없는 페이지입니다.');
});

it('turns sharing on, copies the link and turns it off', async () => {
  const page: Document = { id: '00000000-0000-4000-8000-000000000001', title: 'Parent', body: '', format: 'markdown', parentId: null, position: 0, archivedAt: null, icon: null, shareToken: null, databaseId: null, createdAt: '2026-10-01Z', updatedAt: '2026-10-01Z' };
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => path.endsWith('/share') ? json({ ...page, shareToken: init?.method === 'POST' ? token : null })
    : json(path === '/api/documents' ? [page] : []));
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('fetch', fetcher); vi.stubGlobal('navigator', { clipboard: { writeText } });
  history.replaceState(null, '', `#document-${page.id}`);
  render(<DocumentsWorkspace token="owner" />);
  const toggle = await screen.findByRole('button', { name: '공유' });
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
  expect(screen.queryByText('링크 복사')).toBeNull();
  fireEvent.click(toggle);
  fireEvent.click(await screen.findByText('링크 복사'));
  await screen.findByText('복사됨');
  expect(writeText).toHaveBeenCalledWith(`${location.origin}/s/${token}`);
  fireEvent.click(screen.getByRole('button', { name: '공유' }));
  await waitFor(() => expect(screen.queryByText('복사됨')).toBeNull());
  expect(fetcher.mock.calls.some(([path, init]) => path.endsWith('/share') && init?.method === 'DELETE')).toBe(true);
});

it('turns sharing off even when autosave is failing, and reports a failed unshare', async () => {
  const page: Document = { id: '00000000-0000-4000-8000-000000000001', title: 'Parent', body: '', format: 'markdown', parentId: null, position: 0, archivedAt: null, icon: null, shareToken: token, databaseId: null, createdAt: '2026-10-01Z', updatedAt: '2026-10-01Z' };
  let offline = true;
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return json({}, 500);
    if (init?.method === 'DELETE') { if (offline) throw new TypeError('offline'); return json({ ...page, shareToken: null }); }
    return json(path === '/api/documents' ? [page] : []);
  });
  vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', `#document-${page.id}`);
  render(<DocumentsWorkspace token="owner" />);
  const toggle = await screen.findByRole('button', { name: '공유' });
  fireEvent.change(screen.getByLabelText('제목'), { target: { value: 'Unsaved' } });
  fireEvent.click(toggle);
  expect((await screen.findByRole('alert')).textContent).toBe('공유를 해제하지 못했습니다. 링크가 아직 열려 있습니다.');
  offline = false;
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('false'));
  await screen.findByText('저장 실패 · 다시 시도'); // the unsaved edit is still there to retry
});
