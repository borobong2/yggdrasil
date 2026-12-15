import type { Context, Hono } from 'hono';
import type { IssueStatus, Priority } from '../../contracts/items.js';
import { canCreateUnder } from '../access.js';
import { type AppEnv, ownerAuth } from '../auth.js';
import { visiblePlanning } from '../planning.js';
import { allow, bodyOf as cachedBody, createsUnder, ctxOf, limited, reads, subject, writes } from './scope.js';
import { createEpic, createGoal, createIssue, createMilestone, createProject, deleteEpic, deleteGoal, deleteIssue, getEpic, getGoal, getIssue, listEpics, listGoals, listIssues, listMilestones, listProjects, NotFoundError, updateEpic, updateGoal, updateIssue, updateMilestone, updateProject, WorkValidationError } from '../work.js';

const statuses: IssueStatus[] = ['backlog', 'todo', 'doing', 'done'];
const priorities: Priority[] = ['p1', 'p2', 'p3', 'p4'];
type AppContext = Context<AppEnv>;

export function registerWorkRoutes(app: Hono<AppEnv>): void {
  app.use('/api/goals/*', ownerAuth); app.use('/api/epics/*', ownerAuth); app.use('/api/issues/*', ownerAuth); app.use('/api/projects/*', ownerAuth); app.use('/api/milestones/*', ownerAuth);
  // YG-139: lists keep to what the member sees; every id a write names is checked by the guard before the handler.
  type Visible = Awaited<ReturnType<typeof visiblePlanning>>;
  const listed = async <K extends keyof Visible>(c: AppContext, key: K, all: (ownerId: string) => Promise<Visible[K]>) =>
    c.json(limited(c) ? (await visiblePlanning(c.get('space').id, ctxOf(c)))[key] : await all(c.get('space').id));
  app.post('/api/goals', allow((_, ctx) => canCreateUnder(ctx, null)), async (c) => { const body = await bodyOf(c); const title = text(body.title); return !title ? c.json({ error: 'Invalid work item' }, 400) : execute(c, () => createGoal(c.get('space').id, title), 201); });
  app.get('/api/goals', (c) => listed(c, 'goals', listGoals));
  app.get('/api/goals/:id', reads('goal'), (c) => byId(c, (id) => getGoal(c.get('space').id, id)));
  app.patch('/api/goals/:id', writes('goal'), async (c) => titleUpdate(c, (id, title) => updateGoal(c.get('space').id, id, title)));
  app.delete('/api/goals/:id', (c) => destroy(c, (id) => deleteGoal(c.get('space').id, id)));

  // YG-112: projects in a goal, milestones (optional targetDate 'YYYY-MM-DD') in a project.
  app.post('/api/projects', createsUnder('goal', 'body.goalId'), async (c) => { const body = await bodyOf(c); const title = text(body.title); const goalId = uuid(body.goalId); return !title || !goalId ? c.json({ error: 'Invalid work item' }, 400) : execute(c, () => createProject(c.get('space').id, goalId, title), 201); });
  app.get('/api/projects', (c) => listed(c, 'projects', listProjects));
  app.patch('/api/projects/:id', writes('project'), async (c) => titleUpdate(c, (id, title) => updateProject(c.get('space').id, id, title)));
  app.post('/api/milestones', createsUnder('project', 'body.projectId'), async (c) => {
    const body = await bodyOf(c); const title = text(body.title); const projectId = uuid(body.projectId); const targetDate = body.targetDate === undefined ? null : day(body.targetDate);
    return !title || !projectId || targetDate === undefined ? c.json({ error: 'Invalid work item' }, 400) : execute(c, () => createMilestone(c.get('space').id, projectId, title, targetDate), 201);
  });
  app.get('/api/milestones', (c) => listed(c, 'milestones', listMilestones));
  app.patch('/api/milestones/:id', writes('milestone'), async (c) => {
    const body = await bodyOf(c); const id = uuid(c.req.param('id')); const title = body.title === undefined ? undefined : text(body.title); const targetDate = body.targetDate === undefined ? undefined : day(body.targetDate);
    if (!id || title === null || body.targetDate !== undefined && targetDate === undefined || title === undefined && targetDate === undefined) return c.json({ error: 'Invalid work item' }, 400);
    return execute(c, () => updateMilestone(c.get('space').id, id, { ...(title ? { title } : {}), ...(targetDate !== undefined ? { targetDate } : {}) }), 200);
  });

  // An epic is created in a goal (미배정) or straight into a project/milestone; PATCH renames and/or moves it (null = 미배정).
  // The epic's parent is the most specific place named; the handler checks the rest belongs with it.
  app.post('/api/epics', allow(async (c, ctx) => { const body = await cachedBody(c);
    return canCreateUnder(ctx, body.milestoneId ? subject('milestone', body.milestoneId) : body.projectId ? subject('project', body.projectId) : subject('goal', body.goalId)); }), async (c) => {
    const body = await bodyOf(c); const title = text(body.title); const goalId = optionalId(body.goalId); const projectId = optionalId(body.projectId); const milestoneId = optionalId(body.milestoneId);
    return !title || goalId === false || projectId === false || milestoneId === false || !goalId && !projectId && !milestoneId ? c.json({ error: 'Invalid work item' }, 400)
      : execute(c, () => createEpic(c.get('space').id, goalId ?? null, title, { ...(projectId ? { projectId } : {}), ...(milestoneId ? { milestoneId } : {}) }), 201);
  });
  app.get('/api/epics', (c) => listed(c, 'epics', listEpics));
  app.get('/api/epics/:id', reads('epic'), (c) => byId(c, (id) => getEpic(c.get('space').id, id)));
  app.patch('/api/epics/:id', writes('epic'), allow(async (c, ctx) => {
    // A move must land inside the scope: a milestone or project named, else (null) the epic's current project or goal.
    const body = await cachedBody(c);
    if (body.projectId === undefined && body.milestoneId === undefined) return true;
    if (body.milestoneId || body.projectId) return canCreateUnder(ctx, body.milestoneId ? subject('milestone', body.milestoneId) : subject('project', body.projectId));
    const epic = await getEpic(c.get('space').id, c.req.param('id')!);
    return canCreateUnder(ctx, body.projectId === null || !epic.projectId ? subject('goal', epic.goalId) : subject('project', epic.projectId));
  }), async (c) => {
    const body = await bodyOf(c); const id = uuid(c.req.param('id')); const title = body.title === undefined ? undefined : text(body.title);
    const projectId = body.projectId === null ? null : optionalId(body.projectId); const milestoneId = body.milestoneId === null ? null : optionalId(body.milestoneId);
    if (!id || title === null || projectId === false || milestoneId === false || title === undefined && projectId === undefined && milestoneId === undefined) return c.json({ error: 'Invalid work item' }, 400);
    return execute(c, () => updateEpic(c.get('space').id, id, { ...(title ? { title } : {}), ...(projectId !== undefined ? { projectId } : {}), ...(milestoneId !== undefined ? { milestoneId } : {}) }), 200);
  });
  app.delete('/api/epics/:id', (c) => destroy(c, (id) => deleteEpic(c.get('space').id, id)));

  app.post('/api/issues', createsUnder('epic', 'body.epicId'), async (c) => {
    const body = await bodyOf(c); const title = text(body.title); const epicId = uuid(body.epicId); const priority = body.priority === undefined ? 'p3' : choice(body.priority, priorities); const dueAt = body.dueAt === undefined ? null : date(body.dueAt);
    // YG-36: omitted/'' = the epic's default prefix, null = no key.
    const prefix = body.prefix === undefined || body.prefix === '' ? undefined : body.prefix === null ? null : typeof body.prefix === 'string' && /^[A-Za-z][A-Za-z0-9]{0,9}$/.test(body.prefix.trim()) ? body.prefix.trim() : false;
    return !title || !epicId || !priority || dueAt === undefined || prefix === false ? c.json({ error: 'Invalid issue' }, 400) : execute(c, () => createIssue(c.get('space').id, epicId, title, priority, dueAt, prefix), 201);
  });
  app.get('/api/issues', (c) => listed(c, 'issues', listIssues));
  app.get('/api/issues/:id', reads('issue'), (c) => byId(c, (id) => getIssue(c.get('space').id, id)));
  app.patch('/api/issues/:id', writes('issue'), async (c) => {
    const body = await bodyOf(c); const id = uuid(c.req.param('id')); const title = body.title === undefined ? undefined : text(body.title); const status = body.status === undefined ? undefined : choice(body.status, statuses); const priority = body.priority === undefined ? undefined : choice(body.priority, priorities); const dueAt = body.dueAt === undefined ? undefined : date(body.dueAt);
    if (!id || body.title !== undefined && !title || body.status !== undefined && !status || body.priority !== undefined && !priority || body.dueAt !== undefined && dueAt === undefined || body.title === undefined && body.status === undefined && body.priority === undefined && body.dueAt === undefined) return c.json({ error: 'Invalid issue' }, 400);
    return execute(c, () => updateIssue(c.get('space').id, id, { ...(title ? { title } : {}), ...(status ? { status } : {}), ...(priority ? { priority } : {}), ...(dueAt !== undefined ? { dueAt } : {}) }), 200);
  });
  app.delete('/api/issues/:id', (c) => destroy(c, (id) => deleteIssue(c.get('space').id, id)));
}

async function bodyOf(c: AppContext): Promise<Record<string, unknown>> { return c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>)); }
async function titleUpdate(c: AppContext, operation: (id: string, title: string) => Promise<unknown>) { const id = uuid(c.req.param('id')); const title = text((await bodyOf(c)).title); return !id || !title ? c.json({ error: 'Invalid work item' }, 400) : execute(c, () => operation(id, title), 200); }
async function byId(c: AppContext, operation: (id: string) => Promise<unknown>) { const id = uuid(c.req.param('id')); return !id ? c.json({ error: 'Invalid ID' }, 400) : execute(c, () => operation(id), 200); }
async function destroy(c: AppContext, operation: (id: string) => Promise<void>) { const id = uuid(c.req.param('id')); if (!id) return c.json({ error: 'Invalid ID' }, 400); try { await operation(id); return c.body(null, 204); } catch (error) { return failure(c, error); } }
async function execute(c: AppContext, operation: () => Promise<unknown>, status: 200 | 201) { try { return c.json(await operation(), status); } catch (error) { return failure(c, error); } }
function failure(c: AppContext, error: unknown) { if (error instanceof NotFoundError) return c.json({ error: 'Not found' }, 404); if (error instanceof WorkValidationError) return c.json({ error: error.message }, 400); throw error; }
function text(value: unknown): string | null { return typeof value === 'string' && value.trim() && value.trim().length <= 200 ? value.trim() : null; }
function uuid(value: unknown): string | null { return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value : null; }
/** undefined when absent, false when present but not a uuid. */
function optionalId(value: unknown): string | undefined | false { return value === undefined ? undefined : uuid(value) ?? false; }
/** 'YYYY-MM-DD' or null; undefined when invalid. */
function day(value: unknown): string | null | undefined { return value === null ? null : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value) ? value : undefined; }
function choice<T extends string>(input: unknown, allowed: T[]): T | null { return typeof input === 'string' && allowed.includes(input as T) ? input as T : null; }
function date(value: unknown): Date | null | undefined { if (value === undefined || value === null) return value; return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value) : undefined; }
