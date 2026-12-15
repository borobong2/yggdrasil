import type { Hono } from 'hono';
import { type AppEnv, ownerAuth } from '../auth.js';
import { createSpace, listSpaces, summary } from '../spaces.js';

// Sessions only (no PAT): a PAT works in its owner's personal space and never lists or creates spaces.
export function registerSpaceRoutes(app: Hono<AppEnv>): void {
  app.use('/api/spaces', ownerAuth);
  app.use('/api/spaces/*', ownerAuth);
  app.get('/api/spaces', async (c) => c.json(await listSpaces(c.get('user'))));
  app.post('/api/spaces', async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    return !name || name.length > 100 ? c.json({ error: 'Invalid space name' }, 400) : c.json(await createSpace(c.get('user'), name), 201);
  });
  app.get('/api/spaces/current', (c) => c.json(summary(c.get('space'))));
}
