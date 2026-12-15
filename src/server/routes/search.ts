import type { Hono } from 'hono';
import { type AppEnv, ownerAuth } from '../auth.js';
import { SearchValidationError, searchWorkspace } from '../search.js';
import { ctxOf } from './scope.js';

export function registerSearchRoutes(app: Hono<AppEnv>): void {
  app.get('/api/search', ownerAuth, async (context) => {
    try {
      return context.json(await searchWorkspace(context.get('space').id, context.req.query('q') ?? '', ctxOf(context)));
    } catch (error) {
      if (error instanceof SearchValidationError) return context.json({ error: error.message }, 400);
      throw error;
    }
  });
}
