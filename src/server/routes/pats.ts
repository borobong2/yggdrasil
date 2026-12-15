import type { Context, Hono, MiddlewareHandler } from 'hono';
import { type AppEnv, ownerAuth } from '../auth.js';
import { authenticatePat, issuePat, listPats, revokePat } from '../pats.js';
import { spaceAuth } from '../spaces.js';
import { NotFoundError } from '../work.js';

type AppContext = Context<AppEnv>;

/** A session, or a PAT acting as its owner: for routes that scripts call (repo registration, document import). A PAT
 * works only in its owner's personal space. */
export const ownerOrPat: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = c.req.header('authorization')?.match(/^Bearer (ygpat_.+)$/)?.[1];
  if (!token) return ownerAuth(c, next);
  const owner = await authenticatePat(token);
  if (!owner) return c.json({ error: 'Unauthorized' }, 401);
  c.set('user', owner);
  return spaceAuth(c, next, true);
};

export function registerPatRoutes(app: Hono<AppEnv>): void {
  app.use('/api/pats/*', ownerAuth);
  app.get('/api/pats', async (c) => c.json(await listPats(c.get('user').id)));
  app.post('/api/pats', async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const label = typeof body.label === 'string' ? body.label.trim() : '';
    return !label || label.length > 100 ? c.json({ error: 'Invalid label' }, 400) : c.json(await issuePat(c.get('user').id, label), 201);
  });
  app.post('/api/pats/:id/revoke', async (c) => {
    const id = uuid(c.req.param('id'));
    if (!id) return c.json({ error: 'Invalid ID' }, 400);
    try { return c.json(await revokePat(c.get('user').id, id)); } catch (error) { return failure(c, error); }
  });
}

function failure(c: AppContext, error: unknown) { if (error instanceof NotFoundError) return c.json({ error: 'Not found' }, 404); throw error; }
function uuid(value: string): string | null { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value : null; }
