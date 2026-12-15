// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SpaceMembers } from '../src/client/SpaceMembers';
import { SpaceScopes } from '../src/client/SpaceScopes';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const G = '10000000-0000-4000-8000-000000000001', P1 = '10000000-0000-4000-8000-000000000002', P2 = '10000000-0000-4000-8000-000000000003';
const E = '10000000-0000-4000-8000-000000000004', D1 = '10000000-0000-4000-8000-000000000005', D2 = '10000000-0000-4000-8000-000000000006';
const empty = { count: 0, items: [] };
const preview = (over: Record<string, unknown> = {}) => ({ subjects: [], included: { goals: empty, projects: empty, milestones: empty, epics: empty, issues: empty, documents: empty, rows: 0, databases: 0, files: 0 }, publicLinks: [], excludedLinks: empty, ...over });
const tree = [{ id: G, title: '게임', projects: [
  { id: P1, title: '같은 이름', milestones: [], epics: [{ id: E, title: '에픽', issues: [] }] }, { id: P2, title: '같은 이름', milestones: [], epics: [] }], epics: [] }];
const docs = [{ id: D1, title: '문서', parentId: null, position: 0, databaseId: null, archivedAt: null }, { id: D2, title: '하위', parentId: D1, position: 0, databaseId: null, archivedAt: null },
  { id: 'row', title: '행', parentId: D1, position: 1, databaseId: 'db', archivedAt: null }];
const members = [{ userId: 'o', email: 'owner@x', role: 'owner', scope: 'all' }, { userId: 'b', email: 'b@x', role: 'viewer', scope: 'selected' }, { userId: 'c', email: 'c@x', role: 'editor', scope: 'all' }];

function server(saved: { type: string; id: string }[] = []) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/spaces/current/members') return json(members);
    if (url === '/api/planning/tree') return json(tree);
    if (url === '/api/documents') return json(docs);
    if (url === '/api/space-grants/b' && init?.method === 'PUT') { saved = JSON.parse(String(init.body)).grants; return json({ grants: saved, preview: preview() }); }
    if (url === '/api/space-grants/b') return json({ grants: saved, preview: preview() });
    if (url.startsWith('/api/space-grants/preview')) return json(preview({
      subjects: [{ type: 'project', id: P1, title: '같은 이름', path: ['게임'] }],
      included: { ...preview().included, projects: { count: 1, items: [{ id: P1, title: '같은 이름' }] }, epics: { count: 1, items: [{ id: E, title: '에픽' }] } },
      publicLinks: [{ id: D2, title: '하위' }], excludedLinks: { count: 1, items: [{ id: 'x', title: '연결 문서' }] } }));
    return json({ error: 'unexpected' }, 500);
  });
}

it('lists members, edits only selected ones, and saves the chosen stable ids with a preview of what opens', async () => {
  const fetcher = server();
  vi.stubGlobal('fetch', fetcher);
  render(<SpaceScopes token="owner" />);
  await screen.findByText('b@x');
  expect(screen.queryByText('owner@x')).toBeNull();
  expect(screen.getByText('공간 전체')).toBeTruthy(); // c (scope all) has no picker
  fireEvent.click(screen.getByRole('button', { name: '범위 편집' }));
  await screen.findByText('선택한 항목이 없어 아무것도 보이지 않습니다.');
  // Two projects share a name: each is its own row; the database row page is not a candidate.
  expect(screen.getAllByText('같은 이름')).toHaveLength(2);
  expect(screen.queryByText('행')).toBeNull();
  const boxes = screen.getAllByRole('checkbox');
  fireEvent.click(boxes[1]!); // first 같은 이름 (P1)
  await screen.findByText(/이후 새로 생기는 하위 항목도 자동으로 포함/);
  // Its epic is covered by the project and cannot be picked on its own.
  await waitFor(() => expect(screen.getAllByRole('checkbox')[2]!.hasAttribute('disabled')).toBe(true));
  expect(screen.getByText('상위 선택에 포함')).toBeTruthy();
  expect(screen.getByText('프로젝트 · 게임 › 같은 이름')).toBeTruthy(); // the picked one, with its path
  expect(screen.getByText(/범위와 별개로 공개 링크로 노출 중/)).toBeTruthy();
  expect(screen.getByText(/연결만 된 자료는 따라가지 않음/)).toBeTruthy();
  expect(fetcher.mock.calls.some(([url]) => url === `/api/space-grants/preview?subjects=${encodeURIComponent(`project:${P1}`)}`)).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '범위 저장' }));
  await screen.findByText('저장했습니다.');
  const put = fetcher.mock.calls.find(([, init]) => init?.method === 'PUT')!;
  expect(JSON.parse(String(put[1]!.body))).toEqual({ grants: [{ type: 'project', id: P1 }] });
  expect((put[1]!.headers as Record<string, string>).authorization).toBe('Bearer owner');
});

it('selecting a group drops the rows it covers, and 되돌리기 restores the saved selection', async () => {
  vi.stubGlobal('fetch', server([{ type: 'document', id: D2 }]));
  render(<SpaceScopes token="" />);
  fireEvent.click(await screen.findByRole('button', { name: '범위 편집' }));
  const docList = (await screen.findByText('문서', { selector: 'legend' })).parentElement!;
  const [parent, child] = within(docList).getAllByRole('checkbox');
  expect(child!.getAttribute('data-state')).toBe('checked');
  fireEvent.click(parent!);
  await waitFor(() => expect(child!.hasAttribute('disabled')).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: '되돌리기' }));
  await waitFor(() => expect(child!.hasAttribute('disabled')).toBe(false));
  expect(screen.getByRole('button', { name: '범위 저장' }).hasAttribute('disabled')).toBe(true);
});

it('reports a member list it cannot load', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'Not found' }, 404)));
  render(<SpaceScopes token="" />);
  expect((await screen.findByRole('alert')).textContent).toBe('멤버 목록을 불러오지 못했습니다.');
});

it('follows member changes made in SpaceMembers: scope all closes the editor, selected opens it again, revocation removes the row', async () => {
  // The settings tab wiring (main.tsx): SpaceMembers' onChange bumps SpaceScopes' revision.
  const people = [{ userId: 'o', email: 'owner@x', role: 'owner', scope: 'all', grantCount: 0 }, { userId: 'b', email: 'b@x', role: 'editor', scope: 'selected', grantCount: 0 }];
  const base = server();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/spaces/current/members') return json(people);
    if (url === '/api/spaces/current/invites' || url === '/api/spaces/current/audit') return json([]);
    if (url === '/api/spaces/current/members/b' && init?.method === 'PATCH') { Object.assign(people[1]!, JSON.parse(String(init.body))); return json(people[1]); }
    if (url === '/api/spaces/current/members/b' && init?.method === 'DELETE') { people.pop(); return new Response(null, { status: 204 }); }
    return base(url, init);
  }));
  function Settings() {
    const [revision, setRevision] = useState(0);
    return <><SpaceMembers token="" space={{ id: 's', kind: 'shared', name: 'S', role: 'owner', personal: false }} onChange={() => setRevision((value) => value + 1)} /><SpaceScopes token="" revision={revision} /></>;
  }
  render(<Settings />);
  fireEvent.click(await screen.findByRole('button', { name: '범위 편집' }));
  await screen.findByText('선택한 항목이 없어 아무것도 보이지 않습니다.');
  fireEvent.change(screen.getByLabelText('b@x 범위'), { target: { value: 'all' } });
  fireEvent.click(await screen.findByRole('button', { name: '전체 공개' }));
  // The editor and its "nothing visible" preview go away at once; the row says 공간 전체.
  await waitFor(() => expect(screen.queryByText('선택한 항목이 없어 아무것도 보이지 않습니다.')).toBeNull());
  expect(screen.queryByRole('button', { name: '범위 편집' })).toBeNull();
  expect(screen.getByRole('region', { name: '멤버별 공개 범위' }).textContent).toContain('공간 전체');
  fireEvent.change(screen.getByLabelText('b@x 범위'), { target: { value: 'selected' } });
  fireEvent.click(await screen.findByRole('button', { name: '범위 편집' })); // no reload needed
  await screen.findByText('선택한 항목이 없어 아무것도 보이지 않습니다.');
  fireEvent.click(screen.getAllByRole('button', { name: '회수' })[0]!);
  fireEvent.click(await screen.findByRole('button', { name: '회수' }));
  await waitFor(() => expect(screen.queryByText('b@x')).toBeNull());
  expect(screen.queryByText('선택한 항목이 없어 아무것도 보이지 않습니다.')).toBeNull();
});
