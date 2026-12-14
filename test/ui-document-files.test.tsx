// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DocumentsWorkspace } from '../src/client/DocumentsWorkspace';
import type { Document } from '../src/contracts/items';

const id = '00000000-0000-4000-8000-000000000001';
const fileId = '00000000-0000-4000-8000-0000000000aa';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const png = new File(['x'], 'cat [1].png', { type: 'image/png' });
const pdf = new File(['x'], 'spec.pdf', { type: 'application/pdf' });

beforeEach(() => {
  history.replaceState(null, '', `/#document-${id}`);
  HTMLElement.prototype.hidePopover = () => {};
  URL.createObjectURL = vi.fn(() => 'blob:file');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// Documents keep their saved bodies like the server. With `hold`, uploads answer only when `finish` is called.
function server({ body = 'Hello', status = 201, hold = false } = {}) {
  const base = { format: 'markdown' as const, parentId: null, position: 0, archivedAt: null, icon: null, shareToken: null, databaseId: null, createdAt: '2026-10-01Z', updatedAt: '2026-10-01Z' };
  const saved: Document[] = [{ ...base, id, title: 'Doc A', body }, { ...base, id: 'b', title: 'Doc B', body: 'Other', position: 1 }];
  const sent: string[] = [];
  const waiting: (() => void)[] = [];
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/issues' || path.endsWith('/issue-links')) return json([]);
    if (path.endsWith('/files') && init?.method === 'POST') {
      sent.push(String((init.body as FormData).get('id')));
      if (hold) await new Promise<void>((resolve) => waiting.push(resolve));
      return status === 201 ? json({}, 201) : json({ error: 'File too large' }, status);
    }
    if (path.startsWith('/files/')) return new Response('bytes');
    const target = saved.find((d) => path === `/api/documents/${d.id}`);
    if (target) { if (init?.method === 'PATCH') Object.assign(target, JSON.parse(String(init.body))); return json(target); }
    return json(saved.map((d) => ({ ...d })));
  });
  vi.stubGlobal('fetch', fetcher);
  const view = render(<DocumentsWorkspace token="owner" />);
  return { fetcher, saved, sent, view, finish: () => waiting.splice(0).forEach((resolve) => resolve()) };
}
type Server = ReturnType<typeof server>;
const bodyOfA = (s: Server) => s.saved[0]!.body;
const image = (s: Server) => `![cat  1 .png](/files/${s.sent[0]})`;
const openPage = async (title: string) => {
  fireEvent.click((await screen.findAllByRole('button', { name: title }))[0]!);
  await waitFor(() => expect((screen.getByLabelText('제목') as HTMLInputElement).value).toBe(title));
};
const paste = async (files: File[] = [png]) => {
  fireEvent.click(await screen.findByText('Hello'));
  fireEvent.paste(screen.getByRole('textbox', { name: 'p 블록' }), { clipboardData: { files, getData: () => '' } });
};

it('loads images with the session token and downloads other files on click', async () => {
  const s = server({ body: `![cat](/files/${fileId})\n\n[spec.pdf](/files/${fileId})` });
  await waitFor(() => expect(screen.getByRole('img', { name: 'cat' }).getAttribute('src')).toBe('blob:file'));
  expect(s.fetcher).toHaveBeenCalledWith(`/files/${fileId}`, { headers: { authorization: 'Bearer owner' } });
  const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  fireEvent.click(screen.getByRole('button', { name: 'spec.pdf' }));
  await waitFor(() => expect(clicked).toHaveBeenCalled());
  clicked.mockRestore();
});

it('writes pasted and dropped files into the body under the id it uploads them with', async () => {
  const s = server();
  await paste();
  await waitFor(() => expect(bodyOfA(s)).toBe(`Hello\n\n${image(s)}`), { timeout: 3000 });
  fireEvent.drop(screen.getByText('Hello'), { dataTransfer: { files: [pdf], types: ['Files'] } });
  await waitFor(() => expect(bodyOfA(s)).toContain(`Hello\n\n[spec.pdf](/files/${s.sent[1]})`), { timeout: 3000 });
});

it('uploads from the slash command', async () => {
  const s = server({ body: '' });
  const textarea = await screen.findByRole('textbox', { name: 'p 블록' });
  fireEvent.change(textarea, { target: { value: '/파일', selectionStart: 3 } });
  fireEvent.click(screen.getByRole('option', { name: /파일/ }));
  fireEvent.change(screen.getByLabelText('파일 선택'), { target: { files: [pdf] } });
  await waitFor(() => expect(bodyOfA(s)).toBe(`[spec.pdf](/files/${s.sent[0]})`), { timeout: 3000 });
});

it('does not ask for the file before its upload finished', async () => {
  const s = server({ hold: true });
  await paste();
  fireEvent.blur(screen.getAllByRole('textbox', { name: 'p 블록' })[0]!);
  await screen.findByText(/불러오는 중…/);
  expect(s.fetcher.mock.calls.some(([path]) => path.startsWith('/files/'))).toBe(false);
  s.finish();
  await screen.findByRole('img');
});

it('saves the reference to its document even when the user leaves before the upload answers', async () => {
  const s = server({ hold: true });
  await paste();
  await openPage('Doc B');
  expect(bodyOfA(s)).toBe(`Hello\n\n${image(s)}`);
  expect(s.saved[1]!.body).toBe('Other');
  s.finish();
});

it('never overwrites edits made after returning, whenever the upload answers', async () => {
  const s = server({ hold: true });
  await paste();
  await openPage('Doc B');
  await openPage('Doc A');
  fireEvent.click(screen.getByText('Hello'));
  fireEvent.change(screen.getByRole('textbox', { name: 'p 블록' }), { target: { value: 'Newer edit', selectionStart: 10 } });
  await openPage('Doc B');
  s.finish();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(bodyOfA(s)).toBe(`Newer edit\n\n${image(s)}`);
});

it('keeps the reference after the whole workspace was closed', async () => {
  const s = server({ hold: true });
  await paste();
  s.view.unmount();
  await waitFor(() => expect(bodyOfA(s)).toBe(`Hello\n\n${image(s)}`));
  s.finish();
});

it('removes the reference and reports a rejected upload', async () => {
  const s = server({ status: 413, hold: true });
  await paste();
  await waitFor(() => expect(bodyOfA(s)).toContain('/files/'), { timeout: 3000 });
  s.finish();
  await screen.findByText(/파일을 올리지 못했습니다.*cat \[1\]\.png.*File too large/);
  await waitFor(() => expect(bodyOfA(s)).toBe('Hello'), { timeout: 3000 });
  fireEvent.click(screen.getByRole('button', { name: '업로드 오류 닫기' }));
});

it('keeps a failure notice across pages and remounts until dismissed', async () => {
  const s = server({ status: 413, hold: true });
  await paste();
  await openPage('Doc B');
  s.finish();
  await screen.findByText(/파일을 올리지 못했습니다/);
  s.view.unmount();
  render(<DocumentsWorkspace token="owner" />);
  await screen.findByText(/파일을 올리지 못했습니다/);
  fireEvent.click(screen.getByRole('button', { name: '업로드 오류 닫기' }));
  expect(screen.queryByText(/파일을 올리지 못했습니다/)).toBeNull();
});

it('does not re-send a closed workspace’s old body later', async () => {
  const s = server();
  fireEvent.click(await screen.findByText('Hello'));
  fireEvent.change(screen.getByRole('textbox', { name: 'p 블록' }), { target: { value: 'Old edit', selectionStart: 8 } });
  s.view.unmount();
  await waitFor(() => expect(bodyOfA(s)).toBe('Old edit'));
  s.saved[0]!.body = 'Newer edit from the next workspace';
  await new Promise((resolve) => setTimeout(resolve, 900)); // past the 700 ms autosave delay
  expect(bodyOfA(s)).toBe('Newer edit from the next workspace');
});
