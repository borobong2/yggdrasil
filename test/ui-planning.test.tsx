// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PlanningView } from '../src/client/PlanningView';
import { PlanningTree } from '../src/client/PlanningTree';
import { todo } from './ui-fixtures';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const progress = { done: 0, total: 1, ratio: 0 };
const tree = [{ id: 'g', title: 'Goal', createdAt: '', updatedAt: '', progress, projects: [], epics: [{ id: 'e', title: 'Epic', goalId: 'g', projectId: null, milestoneId: null, createdAt: '', updatedAt: '', keyPrefix: 'YG', progress, issues: [todo({ key: 'YG-71', hold: 'scheduled', holdReason: 'After launch', scheduledAt: '2026-10-26Z', dueAt: '2026-10-27Z', estimateMinutes: 30, notes: 'Important note', github: { pr: { number: 1, url: 'https://example.test/pr/1', state: 'merged', ci: 'success' }, deploy: null } })] }] }];
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it('selects goal, epic and issue details and updates status', async () => {
  const fetcher = vi.fn(async (_path, init) => json(init?.method ? {} : tree)); vi.stubGlobal('fetch', fetcher);
  render(<PlanningView token="owner" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Goal' })); expect(within(screen.getByLabelText('선택 항목')).getByText('목표')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Epic' })); expect(within(screen.getByLabelText('선택 항목')).getByText('에픽')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Write tests' })); expect(screen.getByText('Important note')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Write tests status'), { target: { value: 'doing' } });
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ status: 'doing' });
});
it.each(['goal', 'epic', 'issue'])('creates planning %s with correct parent and ticket policy', async kind => {
  const fetcher = vi.fn(async (_path, init) => json(init?.method ? {} : tree)); vi.stubGlobal('fetch', fetcher);
  render(<PlanningView token="" />); await screen.findByRole('button', { name: 'Goal' });
  fireEvent.change(screen.getByLabelText('유형'), { target: { value: kind } });
  fireEvent.change(screen.getByLabelText('제목'), { target: { value: 'New item' } });
  if (kind !== 'goal') fireEvent.change(screen.getByLabelText('상위 항목'), { target: { value: kind === 'epic' ? 'goal:g' : 'e' } });
  if (kind === 'issue') { expect((screen.getByLabelText('키 접두어') as HTMLInputElement).value).toBe('YG'); fireEvent.click(screen.getByLabelText('티켓 키')); fireEvent.click(screen.getByLabelText('티켓 키')); fireEvent.change(screen.getByLabelText('키 접두어'), { target: { value: 'XX' } }); }
  fireEvent.click(screen.getByText('만들기'));
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  expect(fetcher.mock.calls[1][0]).toBe(`/api/${kind === 'goal' ? 'goals' : kind === 'epic' ? 'epics' : 'issues'}`);
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ title: 'New item', ...(kind === 'epic' ? { goalId: 'g' } : kind === 'issue' ? { epicId: 'e', prefix: 'XX' } : {}) });
});
it.each(['load', 'create', 'status'])('reports planning %s failure', async phase => {
  vi.stubGlobal('fetch', vi.fn(async (_path, init) => json(phase === 'load' || init?.method ? {} : tree, phase === 'load' || init?.method ? 500 : 200)));
  render(<PlanningView token="" />);
  if (phase !== 'load') { await screen.findByRole('button', { name: 'Goal' }); if (phase === 'create') { fireEvent.change(screen.getByLabelText('제목'), { target: { value: 'New' } }); fireEvent.click(screen.getByText('만들기')); } else fireEvent.change(screen.getByLabelText('Write tests status'), { target: { value: 'done' } }); }
  await screen.findByRole('alert');
});
it('shows an empty planning tree', async () => { vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json([]))); render(<PlanningView token="" />); await screen.findByText(/아직 기획 항목이 없습니다/); });
it('supports done issues, no epics and empty epic groups', () => {
  const select = vi.fn(), status = vi.fn();
  render(<PlanningTree goals={[{ ...tree[0], epics: [] }, { ...tree[0], id: 'g2', title: 'Second', epics: [{ ...tree[0].epics[0], issues: [todo({ status: 'done' })] }, { ...tree[0].epics[0], id: 'empty', title: 'Empty', issues: [] }] }]} selectedId="t" onSelect={select} onStatusChange={status} />);
  fireEvent.click(screen.getByRole('button', { name: 'Write tests' })); expect(select).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }));
});

// YG-112: five levels.
const issue = todo({ id: 'i', title: 'Terrain', epicId: 'e2' });
const epic = (id: string, title: string, projectId: string | null, milestoneId: string | null, issues = [] as ReturnType<typeof todo>[]) => ({ id, title, goalId: 'g', projectId, milestoneId, createdAt: '', updatedAt: '', keyPrefix: null, progress: { done: 0, total: issues.length, ratio: 0 }, issues });
const five = [{ id: 'g', title: '게임 개발', createdAt: '', updatedAt: '', progress: { done: 0, total: 1, ratio: 0 }, epics: [epic('e1', '아이디어', null, null)],
  projects: [{ id: 'p', title: 'MAYDAY', goalId: 'g', createdAt: '', updatedAt: '', progress: { done: 0, total: 1, ratio: 0 }, epics: [epic('e3', '렌더링', 'p', null)],
    milestones: [{ id: 'm', title: 'Godot 프로토타입', projectId: 'p', targetDate: '2027-01-31', createdAt: '', updatedAt: '', progress: { done: 0, total: 1, ratio: 0 }, epics: [epic('e2', '렌더링', 'p', 'm', [issue])] }] }] }];
it('shows goal → project → milestone → epic → issue with target day and 미배정 groups', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json(five)));
  render(<PlanningView token="" />);
  await screen.findByRole('button', { name: 'MAYDAY' });
  expect(screen.getByRole('button', { name: 'Godot 프로토타입' })).toBeTruthy();
  expect(screen.getByText('목표 1/31')).toBeTruthy();
  expect(screen.getByText('미배정')).toBeTruthy();
  expect(screen.getByText('마일스톤 미배정')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: '렌더링' })).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Terrain' }));
  expect(within(screen.getByLabelText('선택 항목')).getByText('게임 개발 › MAYDAY › Godot 프로토타입 › 렌더링')).toBeTruthy();
});
it.each([
  ['project', 'g', { goalId: 'g' }],
  ['milestone', 'p', { projectId: 'p', targetDate: '2027-02-01' }],
  ['epic', 'milestone:m', { milestoneId: 'm' }],
  ['epic', 'project:p', { projectId: 'p' }]
])('creates a %s under %s', async (kind, parent, expected) => {
  const fetcher = vi.fn(async (_path, init) => json(init?.method ? {} : five)); vi.stubGlobal('fetch', fetcher);
  render(<PlanningView token="" />); await screen.findByRole('button', { name: 'MAYDAY' });
  fireEvent.change(screen.getByLabelText('유형'), { target: { value: kind } });
  fireEvent.change(screen.getByLabelText('제목'), { target: { value: 'New' } });
  fireEvent.change(screen.getByLabelText('상위 항목'), { target: { value: parent } });
  if (kind === 'milestone') fireEvent.change(screen.getByLabelText('목표일'), { target: { value: '2027-02-01' } });
  fireEvent.click(screen.getByText('만들기'));
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  expect(fetcher.mock.calls[1][0]).toBe(`/api/${kind}s`);
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ title: 'New', ...expected });
  // Same-name epics are told apart by their path.
  if (kind === 'epic') expect(screen.getByRole('option', { name: '게임 개발 › MAYDAY › Godot 프로토타입' })).toBeTruthy();
});
it.each([
  ['Godot 프로토타입', '/api/milestones/m', (panel: HTMLElement) => { fireEvent.change(within(panel).getByLabelText('목표일'), { target: { value: '' } }); fireEvent.change(within(panel).getByLabelText('제목'), { target: { value: 'Alpha' } }); }, { title: 'Alpha', targetDate: null }],
  ['MAYDAY', '/api/projects/p', (panel: HTMLElement) => fireEvent.change(within(panel).getByLabelText('제목'), { target: { value: 'MAYDAY 2' } }), { title: 'MAYDAY 2' }],
  ['아이디어', '/api/epics/e1', (panel: HTMLElement) => fireEvent.change(within(panel).getByLabelText('배치'), { target: { value: 'milestone:m' } }), { milestoneId: 'm' }],
  ['Terrain', '/api/issues/i', (panel: HTMLElement) => fireEvent.change(within(panel).getByLabelText('제목'), { target: { value: 'Terrain 2' } }), { title: 'Terrain 2' }]
])('edits %s from the detail panel', async (name, path, edit, body) => {
  const fetcher = vi.fn(async (_path, init) => json(init?.method ? {} : five)); vi.stubGlobal('fetch', fetcher);
  render(<PlanningView token="" />);
  fireEvent.click(await screen.findByRole('button', { name }));
  const panel = screen.getByLabelText('선택 항목');
  edit(panel);
  fireEvent.click(within(panel).getByText('저장'));
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  expect(fetcher.mock.calls[1]).toEqual([path, expect.objectContaining({ method: 'PATCH' })]);
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual(body);
});
it('moves an epic back to 미배정 and reports a failed save; an unchanged form sends nothing', async () => {
  const fetcher = vi.fn(async (_path, init) => init?.method ? json({}, 400) : json(five)); vi.stubGlobal('fetch', fetcher);
  render(<PlanningView token="" />);
  fireEvent.click((await screen.findAllByRole('button', { name: '렌더링' }))[0]!);
  const panel = screen.getByLabelText('선택 항목');
  fireEvent.click(within(panel).getByText('저장'));
  expect(fetcher).toHaveBeenCalledTimes(1);
  fireEvent.change(within(panel).getByLabelText('배치'), { target: { value: '' } });
  fireEvent.click(within(panel).getByText('저장'));
  await screen.findByRole('alert');
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ projectId: null });
});
