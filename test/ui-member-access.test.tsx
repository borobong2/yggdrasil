// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DocumentsWorkspace } from '../src/client/DocumentsWorkspace';
import { TodoDetail } from '../src/client/TodoDetail';
import { SpaceMembers } from '../src/client/SpaceMembers';
import { SpaceScopes } from '../src/client/SpaceScopes';
import { setRole } from '../src/client/space';
import { draftFor, dropDraft, keepDraft, setDraftUser } from '../src/client/drafts';
import { todo } from './ui-fixtures';
import type { Document } from '../src/contracts/items';

// YG-139: what a member's screens do with their role and with a refused save.
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const page = (changes: Partial<Document>): Document => ({ id: 'root', title: 'Root', body: '# 읽기 전용 본문', format: 'markdown', parentId: null, position: 0, archivedAt: null, icon: null, shareToken: 'tok', databaseId: null, createdAt: '2026-12-01Z', updatedAt: '2026-12-01Z', ...changes });
// A granted page whose parent is outside the member's scope (not listed), with its child.
const docs = [page({ id: 'granted', title: '받은 문서', parentId: 'hidden-parent' }), page({ id: 'kid', title: '하위', parentId: 'granted' })];
beforeEach(() => { history.replaceState(null, '', '/'); localStorage.clear(); HTMLElement.prototype.hidePopover = () => {}; HTMLDialogElement.prototype.showModal = function () { this.open = true; }; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setRole('owner'); });

it('shows a viewer the scope as read-only: granted pages at the top, no editing, no sharing', async () => {
  setRole('viewer');
  vi.stubGlobal('fetch', vi.fn(async (path: string) => json(path === '/api/issues' ? [] : path.endsWith('/issue-links') ? [] : docs)));
  render(<DocumentsWorkspace token="" />);
  const tree = await screen.findByLabelText('페이지 트리');
  fireEvent.click(within(tree).getByText('받은 문서')); // its parent is not listed: shown at the top level
  expect((await screen.findByLabelText('제목') as HTMLInputElement).readOnly).toBe(true);
  expect(screen.getByText('읽기 전용 본문')).toBeTruthy(); // the body, rendered as text
  expect(screen.queryByRole('textbox', { name: 'p 블록' })).toBeNull();
  for (const name of ['새 페이지', '공유', '링크 복사']) expect(screen.queryByText(name), name).toBeNull();
  expect(screen.queryByLabelText('받은 문서 하위 페이지 추가')).toBeNull();
  expect(tree.querySelector('[draggable="true"]')).toBeNull();
});

it('keeps an editor\'s text and says access is gone when a save is refused (404)', async () => {
  setRole('editor');
  let refuse = false;
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return refuse ? json({ error: 'Not found' }, 404) : json(docs[0]);
    return json(path === '/api/issues' ? [] : path.endsWith('/issue-links') ? [] : docs);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<DocumentsWorkspace token="" />);
  fireEvent.click(within(await screen.findByLabelText('페이지 트리')).getByText('받은 문서'));
  refuse = true;
  fireEvent.change(await screen.findByLabelText('제목'), { target: { value: '회수 직전 입력' } });
  await screen.findByText('접근 권한이 없어졌습니다 · 쓴 내용은 남아 있음', {}, { timeout: 3000 });
  expect((screen.getByLabelText('제목') as HTMLInputElement).value).toBe('회수 직전 입력');
  expect(screen.queryByText('공유')).toBeNull(); // sharing stays the owner's
});

it('disables a viewer\'s todo fields; a refused save keeps the dialog and its draft', async () => {
  setRole('viewer');
  const { unmount } = render(<TodoDetail issue={todo()} area="게임" headers={{}} onClose={() => {}} onSaved={() => {}} />);
  expect(screen.getByLabelText('제목').matches(':disabled')).toBe(true); // its fieldset is disabled
  expect(screen.queryByText('저장')).toBeNull();
  unmount();
  setRole('editor');
  vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'Forbidden' }, 403)));
  const onClose = vi.fn();
  render(<TodoDetail issue={todo()} area="게임" headers={{}} onClose={onClose} onSaved={() => {}} />);
  fireEvent.change(screen.getByLabelText('제목'), { target: { value: '고친 제목' } });
  fireEvent.click(screen.getByText('저장'));
  await screen.findByText('접근 권한이 없어졌습니다. 입력한 내용은 이 창에 남아 있습니다.');
  expect((screen.getByLabelText('제목') as HTMLInputElement).value).toBe('고친 제목');
  expect(onClose).not.toHaveBeenCalled();
});

it('refreshes the member list\'s item count right after the scope panel saves', async () => {
  let count = 0;
  const empty = { count: 0, items: [] };
  const preview = { subjects: [], included: { goals: empty, projects: empty, milestones: empty, epics: empty, issues: empty, documents: empty, databases: 0, rows: 0, files: 0 }, publicLinks: [], excludedLinks: empty };
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/spaces/current/members') return json([{ userId: 'a', email: 'a@x', role: 'owner', scope: 'all', grantCount: 0, createdAt: '2026-12-01Z' },
      { userId: 'b', email: 'b@x', role: 'viewer', scope: 'selected', grantCount: count, createdAt: '2026-12-01Z' }]);
    if (path === '/api/planning/tree') return json([{ id: 'g', title: '게임', projects: [], epics: [], progress: { done: 0, total: 0, ratio: 0 }, createdAt: '', updatedAt: '' }]);
    if (init?.method === 'PUT') { count = 1; return json({ grants: [{ type: 'goal', id: 'g' }], preview }); }
    if (path.startsWith('/api/space-grants/')) return json(path.includes('preview') ? preview : { grants: [], preview });
    return json([]);
  }));
  render(<Wired />);
  await waitFor(() => expect(document.body.textContent).toContain('선택한 항목 0개'));
  fireEvent.click(await screen.findByRole('button', { name: '범위 편집' }));
  await screen.findByText('선택한 항목이 없어 아무것도 보이지 않습니다.');
  fireEvent.click(screen.getAllByRole('checkbox')[0]!);
  fireEvent.click(screen.getByRole('button', { name: '범위 저장' }));
  await screen.findByText('저장했습니다.');
  await waitFor(() => expect(document.body.textContent).toContain('선택한 항목 1개')); // no reload needed
});

// As main.tsx wires them: saving grants bumps the member list's revision.
function Wired() {
  const [grants, setGrants] = useState(0);
  return <><SpaceMembers token="" space={{ id: 's', kind: 'shared', name: '팀', role: 'owner', personal: false }} revision={grants} />
    <SpaceScopes token="" onSaved={() => setGrants((value) => value + 1)} /></>;
}

it('keeps a page edit refused with 401 in this browser and offers it back after signing in again', async () => {
  setDraftUser('editor@x');
  let signedOut = true;
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return signedOut ? json({ error: 'Unauthorized' }, 401) : json({ ...docs[0], ...JSON.parse(String(init.body)) });
    return json(path === '/api/issues' ? [] : path.endsWith('/issue-links') ? [] : docs);
  });
  vi.stubGlobal('fetch', fetcher);
  const first = render(<DocumentsWorkspace token="" />);
  fireEvent.click(within(await screen.findByLabelText('페이지 트리')).getByText('받은 문서'));
  fireEvent.change(await screen.findByLabelText('제목'), { target: { value: '로그아웃 직전 입력' } });
  await waitFor(() => expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true), { timeout: 3000 });
  first.unmount(); // the session is gone: every view closes
  expect(draftFor('document:granted')?.changes).toEqual({ title: '로그아웃 직전 입력' });
  // Signed in again, the same page: offered, not applied.
  signedOut = false;
  render(<DocumentsWorkspace token="" />);
  fireEvent.click(within(await screen.findByLabelText('페이지 트리')).getByText('받은 문서'));
  await screen.findByText(/저장하지 못한 초안이 이 브라우저에 남아 있습니다/);
  expect((screen.getByLabelText('제목') as HTMLInputElement).value).toBe('받은 문서');
  fireEvent.click(screen.getByText('초안 복원'));
  expect((screen.getByLabelText('제목') as HTMLInputElement).value).toBe('로그아웃 직전 입력');
  await screen.findByText('저장됨', {}, { timeout: 3000 });
  expect(draftFor('document:granted')).toBeNull();
  expect(screen.queryByText('초안 복원')).toBeNull();
});

it('discards kept drafts when someone else signs in', () => {
  setDraftUser('a@x');
  keepDraft('document:granted', { title: 'A의 초안' });
  setDraftUser('b@x');
  expect(draftFor('document:granted')).toBeNull();
  setDraftUser('a@x');
  expect(draftFor('document:granted')).toBeNull();
});

it('keeps a todo dialog\'s typing when the session closes it, and offers it back', async () => {
  setDraftUser('editor@x');
  setRole('editor');
  const first = render(<TodoDetail issue={todo()} area="게임" headers={{}} onClose={() => {}} onSaved={() => {}} />);
  fireEvent.change(screen.getByLabelText('제목'), { target: { value: '닫히기 전 입력' } });
  first.unmount();
  render(<TodoDetail issue={todo()} area="게임" headers={{}} onClose={() => {}} onSaved={() => {}} />);
  expect((screen.getByLabelText('제목') as HTMLInputElement).value).not.toBe('닫히기 전 입력');
  fireEvent.click(await screen.findByText('변경 복원'));
  expect((screen.getByLabelText('제목') as HTMLInputElement).value).toBe('닫히기 전 입력');
});

it('a late save from one tab clears only what it sent: another tab\'s newer kept edit stays', async () => {
  setDraftUser('editor@x');
  let answer: (response: Response) => void = () => {};
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return new Promise<Response>((resolve) => { answer = resolve; });
    return json(path === '/api/issues' ? [] : path.endsWith('/issue-links') ? [] : docs);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<DocumentsWorkspace token="" />);
  fireEvent.click(within(await screen.findByLabelText('페이지 트리')).getByText('받은 문서'));
  fireEvent.change(await screen.findByLabelText('제목'), { target: { value: '첫 탭 제목' } });
  await waitFor(() => expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true), { timeout: 3000 });
  keepDraft('document:granted', { title: '둘째 탭 제목' }); // the other tab, typing after this save left
  answer(json({ ...docs[0], title: '첫 탭 제목' }));
  await screen.findByText('저장됨');
  expect(draftFor('document:granted')?.changes).toEqual({ title: '둘째 탭 제목' });
  dropDraft('document:granted', { title: '둘째 탭 제목' }); // that tab's own save, later: now it goes
  expect(draftFor('document:granted')).toBeNull();
});
