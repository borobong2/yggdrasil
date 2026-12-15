// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Root } from 'react-dom/client';

// YG-140: the whole app, signed in as an editor, when the server ends sign-in (the last membership was revoked): the
// save gets a real 401, the session ends, and the typed text stays in this browser for the same user's next sign-in.
// Only someone else signing in discards it. With Supabase configured (production) the login screen replaces the app.
let appRoot: Root | undefined;
vi.mock('react-dom/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom/client')>();
  return { ...actual, createRoot: (...args: Parameters<typeof actual.createRoot>) => (appRoot = actual.createRoot(...args)) };
});

const personal = { id: '00000000-0000-4000-8000-0000001400f1', kind: 'personal', name: '개인 공간', role: 'owner', personal: true };
const page = { id: 'page-1', title: '원래 제목', body: '본문', format: 'markdown', parentId: null, position: 0, archivedAt: null, icon: null, shareToken: null, databaseId: null, createdAt: '2026-12-01Z', updatedAt: '2026-12-01Z' };
const STORE = 'yggdrasil.drafts';

function mount(supabaseUrl: string) {
  const patches: number[] = [];
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'X-Yggdrasil-Space': personal.id } });
    if (path === '/api/config') return new Response(JSON.stringify({ supabaseUrl, supabaseAnonKey: supabaseUrl ? 'anon' : '' }));
    if (init?.method === 'PATCH') { patches.push(401); return reply({ error: 'Unauthorized' }, 401); } // revoked: sign-in has ended
    if (path === '/api/spaces/current') return reply(personal);
    if (path === '/api/spaces') return reply([personal]);
    if (path.startsWith('/api/documents') && !path.includes('issue-links')) return reply([page]);
    return reply([]);
  }));
  return patches;
}

beforeEach(() => {
  vi.resetModules();
  window.scrollTo = () => {};
  HTMLElement.prototype.hidePopover = () => {};
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  localStorage.clear(); sessionStorage.clear();
  localStorage.setItem('yggdrasil-auth', JSON.stringify({ access_token: 'editor-token', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { email: 'editor@x' } }));
  history.replaceState(null, '', '/#/documents');
  document.body.innerHTML = '<div id="root"></div>';
});
afterEach(() => { act(() => appRoot?.unmount()); vi.unstubAllGlobals(); });

async function typeThenLoseSignIn(supabaseUrl: string) {
  const patches = mount(supabaseUrl);
  await act(async () => { await import('../src/client/main'); });
  fireEvent.click(within(await screen.findByLabelText('페이지 트리')).getByText('원래 제목'));
  const title = await screen.findByLabelText('제목') as HTMLInputElement;
  await waitFor(() => expect(title.value).toBe('원래 제목'));
  fireEvent.change(title, { target: { value: '회수 직전 입력' } });
  await waitFor(() => expect(patches.length).toBeGreaterThan(0), { timeout: 4000 });
  await waitFor(() => expect(localStorage.getItem('yggdrasil-auth')).toBeNull());
  return patches;
}

it('production (Supabase configured): a 401 save ends the session, shows the login screen, keeps the draft', async () => {
  await typeThenLoseSignIn('https://supabase.invalid');
  await screen.findByText('로그인이 끝났거나 접근 권한이 없어졌습니다. 다시 로그인하세요.');
  expect(screen.getAllByRole('button', { name: /Google로 로그인/ }).length).toBeGreaterThan(0);
  expect(screen.queryByLabelText('제목')).toBeNull();
  expect(screen.queryByLabelText('주 메뉴')).toBeNull();
  expect(JSON.parse(localStorage.getItem(STORE)!)).toMatchObject([{ user: 'editor@x', key: 'document:page-1', changes: { title: '회수 직전 입력' } }]);
});

it('without Supabase (local): the signed-out app keeps the draft too; the same user gets it back, someone else drops it', async () => {
  await typeThenLoseSignIn('');
  // Still signed out, the app re-rendered with no user: that is nobody, not another user.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(JSON.parse(localStorage.getItem(STORE)!)).toMatchObject([{ user: 'editor@x', changes: { title: '회수 직전 입력' } }]);
  const drafts = await import('../src/client/drafts');
  drafts.setDraftUser('editor@x');
  expect(drafts.draftFor('document:page-1')?.changes).toEqual({ title: '회수 직전 입력' });
  drafts.setDraftUser('other@x');
  expect(localStorage.getItem(STORE)).toBeNull();
});
