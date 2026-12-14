import type { Context, Hono } from 'hono';
import type { AppEnv } from '../auth.js';
import { createDatabase, createProperty, createRow, deleteProperty, getDatabase, renameDatabase, updateProperty, updateRowValues } from '../databases.js';
import { DocumentValidationError } from '../documents.js';
import { NotFoundError } from '../work.js';
import { ownerOrPat } from './pats.js';

// Rows are documents: title/body/icon go through PATCH /api/documents/:rowId, delete/restore through its archive/restore.
export function registerDatabaseRoutes(app: Hono<AppEnv>): void {
  // PATs too: scripts/notion-db-import.ts writes databases over HTTP, as the Notion import writes documents.
  app.use('/api/databases/*', ownerOrPat);
  const owner = (c: Context<AppEnv>) => c.get('user').id;
  // Auth for this one (session or PAT) comes from the document routes' `/api/documents/*`. An `id` key given is checked
  // as one, null included: only a body without it gets a new id.
  app.post('/api/documents/:id/databases', async (c) => { const body = await bodyOf(c); return execute(c, () => createDatabase(owner(c), c.req.param('id'), typeof body.title === 'string' ? body.title.trim().slice(0, 200) : '', 'id' in body ? body.id : undefined), 201); });
  app.get('/api/databases/:id', (c) => execute(c, () => getDatabase(owner(c), c.req.param('id'), c.req.query('archived') === 'true')));
  app.patch('/api/databases/:id', async (c) => { const body = await bodyOf(c); return execute(c, () => renameDatabase(owner(c), c.req.param('id'), body.title)); });
  app.post('/api/databases/:id/properties', async (c) => { const body = await bodyOf(c); return execute(c, () => createProperty(owner(c), c.req.param('id'), body), 201); });
  app.patch('/api/databases/:id/properties/:propertyId', async (c) => { const body = await bodyOf(c); return execute(c, () => updateProperty(owner(c), c.req.param('id'), c.req.param('propertyId'), body)); });
  app.delete('/api/databases/:id/properties/:propertyId', (c) => execute(c, () => deleteProperty(owner(c), c.req.param('id'), c.req.param('propertyId'))));
  app.post('/api/databases/:id/rows', async (c) => { const body = await bodyOf(c); return execute(c, () => createRow(owner(c), c.req.param('id'), body), 201); });
  app.patch('/api/databases/:id/rows/:rowId', async (c) => { const body = await bodyOf(c); return execute(c, () => updateRowValues(owner(c), c.req.param('id'), c.req.param('rowId'), body.values)); });
}

async function bodyOf(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const body = await c.req.json<unknown>().catch(() => ({}));
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
}
async function execute(c: Context<AppEnv>, operation: () => Promise<unknown>, status: 200 | 201 = 200) {
  try { return c.json(await operation(), status); } catch (error) {
    if (error instanceof NotFoundError) return c.json({ error: 'Not found' }, 404);
    if (error instanceof DocumentValidationError) return c.json({ error: error.message }, 400);
    throw error;
  }
}
