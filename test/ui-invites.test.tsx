// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const S = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'a'.repeat(43);
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

beforeEach(() => { vi.resetModules(); sessionStorage.clear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('moves an invite link out of the URL into the tab, so it survives sign-in, and lets the accept answer through without a space', async () => {
  history.replaceState(null, '', `/#invite/${TOKEN}`);
  const space = await import('../src/client/space');
  space.takeInvite();
  expect(location.hash).toBe('');
  expect(space.pendingInvite()).toBe(TOKEN);
  sessionStorage.setItem('yggdrasil.space', S); // a tab that was in a shared space
  vi.stubGlobal('fetch', vi.fn(async () => json({ id: S })));
  space.installSpace();
  expect(space.spaceId).toBe(S);
  await expect(fetch('/api/spaces/invites/accept', { method: 'POST' })).resolves.toBeInstanceOf(Response); // user-level: no space header back
  await expect(fetch('/api/documents')).rejects.toThrow('another space');
  space.clearInvite();
  expect(space.pendingInvite()).toBeNull();
});

it('accepts an invite and opens its space; any failure reads the same', async () => {
  sessionStorage.setItem('yggdrasil.invite', TOKEN);
  const fetcher = vi.fn().mockResolvedValueOnce(json({ error: 'Invite not found' }, 404)).mockResolvedValueOnce(json({ id: S, kind: 'shared', name: '팀', role: 'viewer', personal: false }));
  vi.stubGlobal('fetch', fetcher);
  const { InviteAccept } = await import('../src/client/SpaceMembers');
  const view = render(<InviteAccept token="t" invite={TOKEN} email="b@example.com" />);
  screen.getByText('b@example.com');
  fireEvent.click(screen.getByText('초대 수락'));
  expect((await screen.findByRole('alert')).textContent).toContain('이 초대를 사용할 수 없습니다');
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ token: TOKEN });
  view.unmount();
  render(<InviteAccept token="t" invite={TOKEN} />);
  fireEvent.click(screen.getByText('초대 수락'));
  await waitFor(() => expect(sessionStorage.getItem('yggdrasil.space')).toBe(S));
  expect(sessionStorage.getItem('yggdrasil.invite')).toBeNull();
  expect(location.hash).toBe(`#s/${S}/`);
});

it('manages members: invite link once, opening everything only after confirming, roles, inline revoke and the change log', async () => {
  const members = [{ userId: 'o', email: 'owner@example.com', role: 'owner', scope: 'all', createdAt: '2026-12-01Z', grantCount: 0 },
    { userId: 'm', email: 'member@example.com', role: 'viewer', scope: 'selected', createdAt: '2026-12-02Z', grantCount: 2 }];
  const invites = [{ id: 'i', email: 'wait@example.com', role: 'editor', scope: 'selected', grantCount: 0, expiresAt: '2026-12-20Z', createdAt: '2026-12-13Z', status: 'pending' },
    { id: 'j', email: 'old@example.com', role: 'viewer', scope: 'selected', grantCount: 0, expiresAt: '2026-12-10Z', createdAt: '2026-12-01Z', status: 'expired' }];
  const audit = [{ id: 'a', kind: 'member.role', actorEmail: 'owner@example.com', targetEmail: 'member@example.com', payload: { from: 'editor', to: 'viewer' }, createdAt: '2026-12-14Z' }];
  const calls: { path: string; method: string; body?: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    calls.push({ path, method: init?.method ?? 'GET', ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (init?.method === 'POST') return json({ token: TOKEN, invite: invites[0] }, 201);
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    return json(path.endsWith('/members') ? members : path.endsWith('/invites') ? invites : audit);
  }));
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });
  const { SpaceMembers } = await import('../src/client/SpaceMembers');
  render(<SpaceMembers token="t" space={{ id: 'o', kind: 'personal', name: '개인 공간', role: 'owner', personal: true }} />);
  await screen.findByText('member@example.com');
  screen.getByText('소유자 · 공간 전체');
  screen.getByText('wait@example.com');
  screen.getByText('역할 변경 · member@example.com (편집자 → 열람자)');

  fireEvent.change(screen.getByLabelText('초대할 이메일'), { target: { value: 'new@example.com' } });
  fireEvent.click(screen.getByLabelText('공간 전체'));
  const submit = screen.getByRole('button', { name: '초대 링크 만들기' }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  fireEvent.click(screen.getByLabelText(/개인 공간의 모든 자료/));
  expect(submit.disabled).toBe(false);
  fireEvent.click(submit);
  const link = await screen.findByLabelText('초대 링크') as HTMLInputElement;
  expect(link.value).toBe(`${location.origin}/#invite/${TOKEN}`);
  expect(calls.find((call) => call.method === 'POST')?.body).toEqual({ email: 'new@example.com', role: 'viewer', scope: 'all', expiresInDays: 7 });
  fireEvent.click(screen.getByText('링크 복사'));
  await screen.findByText('복사됨');
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith(link.value);

  // Default scope is selected (no grants).
  fireEvent.change(screen.getByLabelText('초대할 이메일'), { target: { value: 'x@example.com' } });
  fireEvent.click(screen.getByRole('button', { name: '초대 링크 만들기' }));
  await waitFor(() => expect(calls.filter((call) => call.method === 'POST').at(-1)?.body).toMatchObject({ email: 'x@example.com', scope: 'selected' }));

  fireEvent.change(screen.getByLabelText('member@example.com 역할'), { target: { value: 'editor' } });
  await waitFor(() => expect(calls.some((call) => call.method === 'PATCH' && call.path.endsWith('/members/m'))).toBe(true));
  expect(calls.find((call) => call.method === 'PATCH')?.body).toEqual({ role: 'editor' });
  fireEvent.change(screen.getByLabelText('member@example.com 범위'), { target: { value: 'all' } });
  screen.getByText(/개인 공간의 모든 자료\(문서·할 일·기획\)를 공개할까요/);
  fireEvent.click(screen.getByText('취소'));
  expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);

  const row = screen.getByText('member@example.com').closest('li')!;
  fireEvent.click(within(row).getByText('회수'));
  screen.getByText('즉시 접근이 끊깁니다. 회수할까요?');
  fireEvent.click(within(row).getByRole('button', { name: '회수' }));
  await waitFor(() => expect(calls.some((call) => call.method === 'DELETE' && call.path.endsWith('/members/m'))).toBe(true));
  fireEvent.click(within(screen.getByText('wait@example.com').closest('li')!).getByText('폐기'));
  await waitFor(() => expect(calls.some((call) => call.method === 'DELETE' && call.path.endsWith('/invites/i'))).toBe(true));
});

it('signs out on any 401 from the API, once, so the login screen replaces every view', async () => {
  const { renderHook } = await import('@testing-library/react');
  const session = { access_token: 'gone', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { email: 'b@example.com' } };
  localStorage.setItem('yggdrasil-auth', JSON.stringify(session));
  const fetcher = vi.fn(async (input: RequestInfo | URL) => String(input) === '/api/config'
    ? json({ supabaseUrl: 'https://example.supabase.co', supabaseAnonKey: 'anon' }) : json({ error: 'Unauthorized' }, 401));
  vi.stubGlobal('fetch', fetcher);
  history.replaceState(null, '', '/');
  const space = await import('../src/client/space');
  space.installSpace();
  const { useAuth } = await import('../src/client/LoginView');
  const { result } = renderHook(() => useAuth());
  await waitFor(() => expect(result.current.config).not.toBeNull());
  expect(result.current.session).not.toBeNull();
  await Promise.all([fetch('/api/spaces/current'), fetch('/api/documents')]);
  await waitFor(() => expect(result.current.session).toBeNull());
  expect(localStorage.getItem('yggdrasil-auth')).toBeNull();
  expect(result.current.error).toContain('다시 로그인하세요');
  expect(fetcher.mock.calls.map(([input]) => String(input)).filter((path) => path.startsWith('/api/spaces') || path === '/api/documents')).toHaveLength(2); // nothing retried
});

it('signs this tab out on a 401 even when another tab already cleared the shared storage', async () => {
  const { renderHook } = await import('@testing-library/react');
  localStorage.setItem('yggdrasil-auth', JSON.stringify({ access_token: 'gone', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { email: 'b@example.com' } }));
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input) === '/api/config'
    ? json({ supabaseUrl: 'https://example.supabase.co', supabaseAnonKey: 'anon' }) : json({ error: 'Unauthorized' }, 401)));
  history.replaceState(null, '', '/');
  (await import('../src/client/space')).installSpace();
  const { useAuth } = await import('../src/client/LoginView');
  const { result } = renderHook(() => useAuth());
  await waitFor(() => expect(result.current.config).not.toBeNull());
  localStorage.removeItem('yggdrasil-auth'); // the other tab got its 401 first
  await fetch('/api/spaces/current');
  await waitFor(() => expect(result.current.session).toBeNull());
  expect(result.current.error).toContain('다시 로그인하세요');
});

it('follows another tab signing out through the storage event', async () => {
  const { renderHook, act } = await import('@testing-library/react');
  localStorage.setItem('yggdrasil-auth', JSON.stringify({ access_token: 'ok', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { email: 'b@example.com' } }));
  vi.stubGlobal('fetch', vi.fn(async () => json({ supabaseUrl: 'https://example.supabase.co', supabaseAnonKey: 'anon' })));
  const { useAuth } = await import('../src/client/LoginView');
  const { result } = renderHook(() => useAuth());
  await waitFor(() => expect(result.current.config).not.toBeNull());
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'yggdrasil-auth', newValue: JSON.stringify({ access_token: 'refreshed' }) })); });
  expect(result.current.session).not.toBeNull(); // another tab's refresh is not a sign-out
  localStorage.removeItem('yggdrasil-auth');
  act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'yggdrasil-auth', newValue: null })); });
  expect(result.current.session).toBeNull();
});
