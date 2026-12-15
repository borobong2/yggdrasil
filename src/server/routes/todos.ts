import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type AppEnv, ownerAuth } from '../auth.js';
import { calendarView, createTodo, DEFAULT_TODO_AREA, todoName, completeTodo, completedAtInput, keyPrefix, promoteTodo, setArchived, staleView, TodoValidationError, todayView, todoChanges, todoFields, updateTodo } from '../todos.js';
import { listEpicPrefixes, setEpicPrefix } from '../ticket-keys.js';
import { bulkInput, bulkUpdateTodos } from '../todo-bulk.js';
import { NotFoundError } from '../work.js';
import { writes } from './scope.js';

// UI todo writes: same validation as the MCP tools, logged with payload.via = 'ui'.
// YG-139: reads, bulk edits and name resolution keep to a member's scope inside todos.ts (todoRows, resolveEpics).
export function registerTodoRoutes(app: Hono<AppEnv>): void {
  app.use('/api/todos', ownerAuth);
  app.use('/api/todos/*', ownerAuth);
  app.post('/api/todos', async (c) => {
    const input = createBody.safeParse(await c.req.json().catch(() => undefined));
    return input.success ? run(c, () => createTodo(c.get('space').id, input.data, 'ui')) : c.json({ error: 'Invalid todo' }, 400);
  });
  app.use('/api/calendar', ownerAuth);
  app.use('/api/ticket-prefixes', ownerAuth);
  app.use('/api/ticket-prefixes/*', ownerAuth);
  // YG-30: ?from=YYYY-MM-DD&to=YYYY-MM-DD (Asia/Seoul, inclusive, ≤ 62 days) &done=1 to include completed todos.
  app.get('/api/calendar', (c) => {
    const query = calendarQuery.safeParse(c.req.query());
    return query.success ? run(c, () => calendarView(c.get('space').id, query.data.from, query.data.to, query.data.done === '1', undefined, query.data.basis)) : c.json({ error: 'Invalid range' }, 400);
  });
  app.get('/api/todos/today', (c) => run(c, () => todayView(c.get('space').id)));
  app.get('/api/todos/stale', (c) => run(c, () => staleView(c.get('space').id))); // YG-41
  // YG-36 「티켓으로 승격」: optional { prefix }; without it the epic's default is used (400 when the epic has none).
  app.post('/api/todos/:id/promote', writes('issue'), async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    const body = promoteBody.safeParse(await c.req.json().catch(() => ({})));
    return id.success && body.success ? run(c, () => promoteTodo(c.get('space').id, id.data, body.data.prefix, 'ui')) : c.json({ error: 'Invalid todo' }, 400);
  });
  // YG-36 settings: epic default prefixes. { prefix: null } clears the default; `start` only ever raises the counter.
  app.get('/api/ticket-prefixes', (c) => run(c, () => listEpicPrefixes(c.get('space').id)));
  app.put('/api/ticket-prefixes/:epicId', async (c) => {
    const id = z.uuid().safeParse(c.req.param('epicId'));
    const body = prefixBody.safeParse(await c.req.json().catch(() => undefined));
    return id.success && body.success ? run(c, () => setEpicPrefix(c.get('space').id, id.data, body.data.prefix, body.data.start)) : c.json({ error: 'Invalid prefix' }, 400);
  });
  app.post('/api/todos/bulk', async (c) => {
    const input = bulkInput.safeParse(await c.req.json().catch(() => undefined));
    return input.success ? run(c, () => bulkUpdateTodos(c.get('space').id, input.data, 'ui')) : c.json({ error: 'Invalid bulk action' }, 400);
  });
  app.patch('/api/todos/:id', writes('issue'), async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    const changes = todoChanges.safeParse(await c.req.json().catch(() => undefined));
    if (!id.success || !changes.success) return c.json({ error: 'Invalid todo', ...(!changes.success ? { issues: changes.error.issues.map(({ path, message }) => ({ path, message })) } : {}) }, 400);
    return run(c, () => updateTodo(c.get('space').id, id.data, changes.data, 'ui'));
  });
  // YG-39 보관 for the UI (YG-34 정리 모드): hides the todo; unarchive brings it back. Nothing is deleted.
  for (const [path, archived] of [['archive', true], ['unarchive', false]] as const) app.post(`/api/todos/:id/${path}`, writes('issue'), (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    return id.success ? run(c, () => setArchived(c.get('space').id, id.data, archived, 'ui')) : c.json({ error: 'Invalid todo' }, 400);
  });
  // Optional body { completedAt (YG-37), actualMinutes (YG-43) }; no body completes now.
  app.post('/api/todos/:id/complete', writes('issue'), async (c) => {
    const id = z.uuid().safeParse(c.req.param('id'));
    const body = completeBody.safeParse(await c.req.json().catch(() => ({})));
    return id.success && body.success ? run(c, () => completeTodo(c.get('space').id, id.data, 'ui', body.data.completedAt, body.data.actualMinutes)) : c.json({ error: 'Invalid todo' }, 400);
  });
}

const createBody = z.object({ ...todoFields, area: todoName, prefix: keyPrefix.nullable() }).partial().required({ title: true }).extend({ area: todoName.default(DEFAULT_TODO_AREA) }).strict();
const completeBody = z.object({ completedAt: completedAtInput.optional(), actualMinutes: todoFields.actualMinutes.optional() }).strict();
const promoteBody = z.object({ prefix: keyPrefix.optional() }).strict();
const prefixBody = z.object({ prefix: keyPrefix.nullable(), start: z.number().int().min(1).max(1_000_000).optional() }).strict();
const calendarQuery = z.object({ from: z.iso.date(), to: z.iso.date(), done: z.enum(['0', '1']).optional(), basis: z.enum(['effective', 'due', 'scheduled']).default('effective') })
  .refine((range) => { const days = (Date.parse(range.to) - Date.parse(range.from)) / 86_400_000; return days >= 0 && days <= 62; }, 'from ≤ to, at most 62 days');

async function run(c: Context<AppEnv>, operation: () => Promise<unknown>) {
  try { return c.json(await operation()); }
  catch (error) {
    if (error instanceof NotFoundError) return c.json({ error: 'Not found' }, 404);
    if (error instanceof TodoValidationError) return c.json({ error: error.message }, 400);
    throw error;
  }
}
