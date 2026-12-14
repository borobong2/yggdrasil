import { afterAll, expect, it } from 'vitest';
import { Pool } from 'pg';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { app, createApp } from '../src/server/app.js';
import { installTestOwner } from '../src/server/auth.js';
import { issuePat } from '../src/server/pats.js';
import { calendarView, createTodo, getTodo, listTodos, todayView, updateTodo } from '../src/server/todos.js';
import { createEpic, createGoal, createMilestone, createProject, updateEpic } from '../src/server/work.js';
import { planningTree } from '../src/server/planning.js';
import type { PlanningGoal } from '../src/contracts/items.js';

// YG-112 Goal → Project → Milestone → Epic → Issue.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());

function owner() {
  const id = crypto.randomUUID();
  const token = `yg112-${id}`;
  installTestOwner(token, { id });
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const request = async (path: string, method = 'GET', body?: object) => { const response = await app.request(path, { method, headers, body: body && JSON.stringify(body) }); return { status: response.status, body: response.status === 204 ? null : await response.json() }; };
  return { id, request };
}
const epicIds = (goal: PlanningGoal) => [...goal.epics, ...goal.projects.flatMap((project) => [...project.epics, ...project.milestones.flatMap((milestone) => milestone.epics)])].map((epic) => epic.id);

it('creates projects and milestones, places and moves epics, and rolls progress up without dropping or double-counting 미배정', async () => {
  const me = owner();
  const goal = (await me.request('/api/goals', 'POST', { title: '게임 개발' })).body;
  const project = await me.request('/api/projects', 'POST', { goalId: goal.id, title: 'MAYDAY' });
  expect(project).toMatchObject({ status: 201, body: { goalId: goal.id, title: 'MAYDAY' } });
  const milestone = await me.request('/api/milestones', 'POST', { projectId: project.body.id, title: 'Godot 프로토타입', targetDate: '2027-01-31' });
  expect(milestone).toMatchObject({ status: 201, body: { projectId: project.body.id, targetDate: '2027-01-31' } });
  expect((await me.request('/api/milestones', 'POST', { projectId: project.body.id, title: 'x', targetDate: '31/01/2027' })).status).toBe(400);

  // An epic straight into a milestone, one unassigned (legacy shape), one moved later.
  const rendering = (await me.request('/api/epics', 'POST', { milestoneId: milestone.body.id, title: '도시 렌더링' })).body;
  expect(rendering).toMatchObject({ goalId: goal.id, projectId: project.body.id, milestoneId: milestone.body.id });
  const loose = (await me.request('/api/epics', 'POST', { goalId: goal.id, title: '아이디어' })).body;
  expect(loose).toMatchObject({ projectId: null, milestoneId: null });
  const later = (await me.request('/api/epics', 'POST', { goalId: goal.id, title: '사운드' })).body;
  const terrain = (await me.request('/api/issues', 'POST', { epicId: rendering.id, title: '지형 표시' })).body;
  await me.request('/api/issues', 'POST', { epicId: rendering.id, title: '빌딩' });
  await me.request('/api/issues', 'POST', { epicId: loose.id, title: '메모' });
  const bgm = (await me.request('/api/issues', 'POST', { epicId: later.id, title: 'BGM' })).body;
  await me.request(`/api/issues/${terrain.id}`, 'PATCH', { status: 'done' });
  await me.request(`/api/issues/${bgm.id}`, 'PATCH', { status: 'done' });

  let [tree] = (await me.request('/api/planning/tree')).body as PlanningGoal[];
  expect(tree!.progress).toEqual({ done: 2, total: 4, ratio: 0.5 });
  expect(tree!.epics.map((epic) => epic.id).sort()).toEqual([loose.id, later.id].sort());
  expect(tree!.projects[0]).toMatchObject({ id: project.body.id, progress: { done: 1, total: 2 }, epics: [] });
  expect(tree!.projects[0]!.milestones[0]).toMatchObject({ id: milestone.body.id, targetDate: '2027-01-31', progress: { done: 1, total: 2, ratio: 0.5 }, epics: [{ id: rendering.id }] });
  expect(epicIds(tree!).sort()).toEqual([rendering.id, loose.id, later.id].sort());

  // Move: into the project (마일스톤 미배정), then into the milestone, recomputing progress; keys/ids of issues stay.
  expect(await me.request(`/api/epics/${later.id}`, 'PATCH', { projectId: project.body.id })).toMatchObject({ status: 200, body: { projectId: project.body.id, milestoneId: null } });
  [tree] = (await me.request('/api/planning/tree')).body;
  expect(tree!.projects[0]).toMatchObject({ progress: { done: 2, total: 3 }, epics: [{ id: later.id }] });
  expect(await me.request(`/api/epics/${later.id}`, 'PATCH', { milestoneId: milestone.body.id, title: '사운드 v2' })).toMatchObject({ status: 200, body: { title: '사운드 v2', milestoneId: milestone.body.id } });
  [tree] = (await me.request('/api/planning/tree')).body;
  expect(tree!.projects[0]!.milestones[0]!.progress).toEqual({ done: 2, total: 3, ratio: 2 / 3 });
  expect(tree!.projects[0]!.epics).toEqual([]);
  expect(tree!.progress).toEqual({ done: 2, total: 4, ratio: 0.5 });
  // milestoneId: null alone keeps the project; projectId: null makes it 미배정 again.
  expect((await me.request(`/api/epics/${later.id}`, 'PATCH', { milestoneId: null })).body).toMatchObject({ projectId: project.body.id, milestoneId: null });
  expect((await me.request(`/api/epics/${later.id}`, 'PATCH', { projectId: null })).body).toMatchObject({ projectId: null, milestoneId: null, goalId: goal.id });
  expect((await getTodo(me.id, bgm.id))).toMatchObject({ status: 'done', epicId: later.id, project: null, milestone: null });

  // Edits: rename project, move milestone date, clear it.
  expect((await me.request(`/api/projects/${project.body.id}`, 'PATCH', { title: 'MAYDAY 2' })).body).toMatchObject({ title: 'MAYDAY 2' });
  expect((await me.request(`/api/milestones/${milestone.body.id}`, 'PATCH', { targetDate: '2027-02-28' })).body).toMatchObject({ targetDate: '2027-02-28', title: 'Godot 프로토타입' });
  expect((await me.request(`/api/milestones/${milestone.body.id}`, 'PATCH', { targetDate: null })).body).toMatchObject({ targetDate: null });
  expect((await me.request(`/api/milestones/${milestone.body.id}`, 'PATCH', {})).status).toBe(400);
  expect((await me.request(`/api/epics/${later.id}`, 'PATCH', { projectId: 'nope' })).status).toBe(400);

  // A milestone that is not in the named project is refused.
  const other = (await me.request('/api/projects', 'POST', { goalId: goal.id, title: '다른 프로젝트' })).body;
  expect(await me.request(`/api/epics/${later.id}`, 'PATCH', { projectId: other.id, milestoneId: milestone.body.id })).toMatchObject({ status: 400 });

  // Moving into a project of another goal moves the epic (and its todos' area) there.
  const work = (await me.request('/api/goals', 'POST', { title: '회사' })).body;
  const away = (await me.request('/api/projects', 'POST', { goalId: work.id, title: '사내 툴' })).body;
  expect((await me.request(`/api/epics/${later.id}`, 'PATCH', { projectId: away.id })).body).toMatchObject({ goalId: work.id, projectId: away.id });
  expect(await getTodo(me.id, bgm.id)).toMatchObject({ area: '회사', project: '사내 툴', epic: '사운드 v2' });
});

it('keeps owners apart: foreign goals, projects and milestones are not found and never show up', async () => {
  const me = owner();
  const them = owner();
  const goal = (await me.request('/api/goals', 'POST', { title: 'mine' })).body;
  const project = (await me.request('/api/projects', 'POST', { goalId: goal.id, title: 'p' })).body;
  const milestone = (await me.request('/api/milestones', 'POST', { projectId: project.id, title: 'm' })).body;
  const theirGoal = (await them.request('/api/goals', 'POST', { title: 'theirs' })).body;
  const theirEpic = (await them.request('/api/epics', 'POST', { goalId: theirGoal.id, title: 'e' })).body;
  expect((await them.request('/api/projects', 'POST', { goalId: goal.id, title: 'x' })).status).toBe(404);
  expect((await them.request('/api/milestones', 'POST', { projectId: project.id, title: 'x' })).status).toBe(404);
  expect((await them.request('/api/epics', 'POST', { milestoneId: milestone.id, title: 'x' })).status).toBe(404);
  expect((await them.request(`/api/epics/${theirEpic.id}`, 'PATCH', { projectId: project.id })).status).toBe(404);
  expect((await them.request(`/api/projects/${project.id}`, 'PATCH', { title: 'x' })).status).toBe(404);
  expect((await them.request(`/api/milestones/${milestone.id}`, 'PATCH', { title: 'x' })).status).toBe(404);
  expect(JSON.stringify((await them.request('/api/planning/tree')).body)).not.toContain(project.id);
  expect((await them.request('/api/projects')).body).toEqual([]);
  expect((await them.request('/api/milestones')).body).toEqual([]);
  expect((await me.request('/api/milestones')).body).toMatchObject([{ id: milestone.id }]);
});

it('never links a todo to a same-name epic in another project: ambiguous names need project/milestone', async () => {
  const me = crypto.randomUUID();
  const goal = await createGoal(me, '게임 개발');
  const mayday = await createProject(me, goal.id, 'MAYDAY');
  const other = await createProject(me, goal.id, 'Other');
  const proto = await createMilestone(me, mayday.id, '프로토타입', '2027-01-31');
  const inMayday = await createEpic(me, null, '렌더링', { milestoneId: proto.id });
  const inOther = await createEpic(me, null, '렌더링', { projectId: other.id });

  // Without project the name is ambiguous: refused, nothing written.
  const before = (await pool.query('SELECT count(*)::int AS n FROM issues WHERE owner_id = $1', [me])).rows[0].n;
  await expect(createTodo(me, { area: '게임 개발', epic: '렌더링', title: 'x' })).rejects.toThrow(/matches 2 epics.*pass project to pick one/);
  expect((await pool.query('SELECT count(*)::int AS n FROM issues WHERE owner_id = $1', [me])).rows[0].n).toBe(before);

  const a = await createTodo(me, { area: '게임 개발', project: 'MAYDAY', epic: '렌더링', title: '지형 표시' });
  expect(a).toMatchObject({ epicId: inMayday.id, project: 'MAYDAY', milestone: '프로토타입' });
  const b = await createTodo(me, { area: '게임 개발', project: 'Other', epic: '렌더링', title: 'y' });
  expect(b).toMatchObject({ epicId: inOther.id, project: 'Other', milestone: null });
  expect(await createTodo(me, { area: '게임 개발', project: 'MAYDAY', milestone: '프로토타입', epic: '렌더링', title: 'z' })).toMatchObject({ epicId: inMayday.id });

  // A missing epic named with a project is created inside it; projects/milestones themselves are never created.
  const fresh = await createTodo(me, { area: '게임 개발', project: 'MAYDAY', milestone: '프로토타입', epic: 'UI', title: 'HUD' });
  expect(fresh).toMatchObject({ project: 'MAYDAY', milestone: '프로토타입', epic: 'UI' });
  expect((await pool.query('SELECT project_id, milestone_id FROM epics WHERE id = $1', [fresh.epicId])).rows[0]).toEqual({ project_id: mayday.id, milestone_id: proto.id });
  await expect(createTodo(me, { area: '게임 개발', project: '없음', epic: 'UI', title: 'x' })).rejects.toThrow(/No project '없음'/);
  await expect(createTodo(me, { area: '새 영역', project: 'MAYDAY', epic: 'UI', title: 'x' })).rejects.toThrow(/No project 'MAYDAY' in '새 영역'/);
  expect((await pool.query("SELECT count(*)::int AS n FROM goals WHERE owner_id = $1 AND title = '새 영역'", [me])).rows[0].n).toBe(0);
  await expect(createTodo(me, { area: '게임 개발', project: 'MAYDAY', milestone: '없음', epic: 'UI2', title: 'x' })).rejects.toThrow(/No milestone/);
  await expect(createTodo(me, { area: '게임 개발', milestone: '프로토타입', epic: 'UI', title: 'x' })).rejects.toThrow(/milestone needs project/);

  // Unique names keep working without project (old clients); a brand-new epic is 미배정.
  expect(await createTodo(me, { area: '게임 개발', epic: 'UI', title: 'unique' })).toMatchObject({ epicId: fresh.epicId, project: 'MAYDAY' });
  const loose = await createTodo(me, { area: '게임 개발', epic: '기타', title: 'loose' });
  expect(loose).toMatchObject({ project: null, milestone: null });

  // Updates: an ambiguous epic name fails, project picks it, project alone moves to the same-name epic there.
  await expect(updateTodo(me, loose.id, { epic: '렌더링' })).rejects.toThrow(/matches 2 epics/);
  expect(await updateTodo(me, loose.id, { epic: '렌더링', project: 'Other' })).toMatchObject({ epicId: inOther.id });
  // project alone never re-resolves to another epic: no-op when already there, else an error; with epic it moves.
  expect(await updateTodo(me, loose.id, { project: 'Other' })).toMatchObject({ epicId: inOther.id });
  await expect(updateTodo(me, loose.id, { project: 'MAYDAY' })).rejects.toThrow(/pass epic too/);
  expect(await updateTodo(me, loose.id, { project: 'MAYDAY', epic: '렌더링' })).toMatchObject({ epicId: inMayday.id, milestone: '프로토타입' });
  const history = (await pool.query("SELECT payload FROM activities WHERE subject_id = $1 AND kind = 'issue.updated' ORDER BY created_at DESC LIMIT 1", [loose.id])).rows[0].payload;
  expect(history.diff).toMatchObject({ project: ['Other', 'MAYDAY'], milestone: [null, '프로토타입'] });
  expect((await listTodos(me, { project: 'MAYDAY' })).todos.map((todo) => todo.id)).toContain(loose.id);

  // Same-name epics in one place are never picked arbitrarily either.
  await createEpic(me, goal.id, '중복');
  await createEpic(me, goal.id, '중복');
  await expect(createTodo(me, { area: '게임 개발', epic: '중복', title: 'x' })).rejects.toThrow(/matches 2 epics.*\(미배정, 미배정\): pass project/);
  // One unassigned and one in a project: ambiguous.
  await updateEpic(me, inOther.id, { projectId: null });
  await expect(createTodo(me, { area: '게임 개발', epic: '렌더링', title: 'x' })).rejects.toThrow(/\(Other, MAYDAY\/프로토타입, 미배정\)|미배정/);
});

it('MCP: create/update_todo take project and milestone, ambiguity is an error, read_planning_tree has all five levels', async () => {
  const me = crypto.randomUUID();
  const goal = await createGoal(me, '게임 개발');
  const a = await createProject(me, goal.id, 'A');
  const b = await createProject(me, goal.id, 'B');
  const m = await createMilestone(me, a.id, 'M1', '2027-03-01');
  await createEpic(me, null, '공통', { milestoneId: m.id });
  await createEpic(me, null, '공통', { projectId: b.id });
  const token = (await issuePat(me, 'yg112')).token;
  const server = serve({ fetch: createApp().fetch, port: 0, hostname: '127.0.0.1' });
  if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
  const client = new Client({ name: 'yg112-test', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const call = async (name: string, args: Record<string, unknown> = {}) => { const result = await client.callTool({ name, arguments: args }); const text = (result.content as { text: string }[])[0]!.text; return result.isError ? { error: text } : JSON.parse(text); };
    expect(await call('create_todo', { area: '게임 개발', epic: '공통', title: 'x' })).toEqual({ error: expect.stringMatching(/matches 2 epics in '게임 개발' \(A\/M1, B\): pass project/) });
    const todo = await call('create_todo', { area: '게임 개발', project: 'A', epic: '공통', title: 'via mcp', notes: 'n'.repeat(150), dueAt: '2027-02-01' });
    expect(todo).toMatchObject({ project: 'A', milestone: 'M1', epic: '공통' });
    expect(await call('update_todo', { id: todo.id, project: 'B' })).toEqual({ error: expect.stringMatching(/pass epic too/) });
    expect(await call('update_todo', { id: todo.id, project: 'B', epic: '공통' })).toMatchObject({ project: 'B', milestone: null });
    expect(await call('update_todo', { id: todo.id, project: 'A', milestone: 'M1', epic: '공통' })).toMatchObject({ project: 'A', milestone: 'M1' });
    expect((await call('list_todos', { project: 'A' })).todos).toMatchObject([{ id: todo.id, project: 'A', milestone: 'M1' }]);
    const [tree] = await call('read_planning_tree');
    expect(tree.projects.map((project: { title: string }) => project.title)).toEqual(['A', 'B']);
    expect(tree.projects[0].milestones[0]).toMatchObject({ title: 'M1', targetDate: '2027-03-01', progress: { total: 1 } });
    expect(tree.projects[0].milestones[0].epics[0].issues[0].notes).toHaveLength(121);
    const full = await call('read_planning_tree', { includeNotes: true });
    expect(full[0].projects[0].milestones[0].epics[0].issues[0].notes).toHaveLength(150);
    const resource = (await client.readResource({ uri: `todo://issue/${todo.id}` })).contents[0] as { text: string };
    expect(resource.text).toContain('게임 개발/A/M1/공통');
  } finally { await client.close(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});

it('board, today and calendar still see todos in projects and milestones', async () => {
  const me = crypto.randomUUID();
  const goal = await createGoal(me, '영역');
  const project = await createProject(me, goal.id, 'P');
  await createEpic(me, null, 'E', { projectId: project.id });
  const todo = await createTodo(me, { area: '영역', epic: 'E', title: 'today', priority: 'p1', scheduledAt: '2027-01-10' });
  expect(todo.project).toBe('P');
  const today = await todayView(me, new Date('2027-01-10T03:00:00Z'));
  expect(today.today.map((item) => item.id)).toContain(todo.id);
  const calendar = await calendarView(me, '2027-01-01', '2027-01-31');
  expect(calendar.todos).toMatchObject([{ id: todo.id, project: 'P' }]);
  expect(epicIds((await planningTree(me))[0]!)).toHaveLength(1);
});

it('review fixes: milestone-only update keeps the current project by id, same-title goals are searched together, impossible dates are 400', async () => {
  const me = owner();
  // (1) Two projects named A in one goal; only the second has milestone 출시.
  const goal = await createGoal(me.id, '게임');
  const a1 = await createProject(me.id, goal.id, 'A');
  const a2 = await createProject(me.id, goal.id, 'A');
  await createMilestone(me.id, a2.id, '출시');
  const e1 = await createEpic(me.id, null, '공통', { projectId: a1.id });
  await createEpic(me.id, null, '공통', { projectId: a2.id });
  const mine = await createTodo(me.id, { area: '게임', epic: '공통', project: 'A', title: 'x' }).catch((error: Error) => error);
  expect(String(mine)).toMatch(/matches 2 epics/);
  const issue = (await me.request('/api/issues', 'POST', { epicId: e1.id, title: 'in A1' })).body;
  await expect(updateTodo(me.id, issue.id, { milestone: '출시' })).rejects.toThrow(/pass epic too/);
  expect((await getTodo(me.id, issue.id)).epicId).toBe(e1.id);

  // (2) Two goals titled 게임2, each with its own project and a same-name epic.
  const g1 = await createGoal(me.id, '게임2');
  const g2 = await createGoal(me.id, '게임2');
  const first = await createProject(me.id, g1.id, '첫째');
  const third = await createProject(me.id, g2.id, '셋째');
  await createEpic(me.id, null, '경로', { projectId: first.id });
  const e3 = await createEpic(me.id, null, '경로', { projectId: third.id });
  await expect(createTodo(me.id, { area: '게임2', epic: '경로', title: 'x' })).rejects.toThrow(/matches 2 epics in '게임2' \(첫째, 셋째\)/);
  await expect(createTodo(me.id, { area: '게임2', epic: '없는 에픽', title: 'x' })).rejects.toThrow(/Area '게임2' matches 2 goals/);
  // An epic-only update stays in the todo's own goal (by id), so the same-title goal's same-name epic is no candidate.
  const firstEpic = (await pool.query("SELECT id FROM epics WHERE project_id = $1", [first.id])).rows[0].id;
  const inFirst = (await me.request('/api/issues', 'POST', { epicId: firstEpic, title: 'in 첫째' })).body;
  const elsewhere = await createEpic(me.id, g1.id, '다른 곳');
  expect(await updateTodo(me.id, inFirst.id, { epic: '다른 곳' })).toMatchObject({ epicId: elsewhere.id });
  expect(await updateTodo(me.id, inFirst.id, { epic: '경로' })).toMatchObject({ project: '첫째' });
  expect(await createTodo(me.id, { area: '게임2', project: '셋째', epic: '경로', title: 'y' })).toMatchObject({ epicId: e3.id, project: '셋째' });
  const created = await createTodo(me.id, { area: '게임2', project: '셋째', epic: '새 에픽', title: 'z' });
  expect((await pool.query('SELECT goal_id, project_id FROM epics WHERE id = $1', [created.epicId])).rows[0]).toEqual({ goal_id: g2.id, project_id: third.id });

  // (3)
  expect((await me.request('/api/milestones', 'POST', { projectId: first.id, title: 'm', targetDate: '2027-02-30' })).status).toBe(400);
  const m = (await me.request('/api/milestones', 'POST', { projectId: first.id, title: 'm', targetDate: '2028-02-29' })).body;
  expect((await me.request(`/api/milestones/${m.id}`, 'PATCH', { targetDate: '2027-13-01' })).status).toBe(400);
});
