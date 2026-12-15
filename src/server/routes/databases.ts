import type { Context, Hono } from 'hono';
import type { AppEnv } from '../auth.js';
import { createDatabase, createProperty, createRow, deleteProperty, getDatabase, updateDatabase, updateProperty, updateRowValues } from '../databases.js';
import { DocumentValidationError } from '../documents.js';
import { NotFoundError } from '../work.js';
import { ownerOrPat } from './pats.js';
import { reads, writes } from './scope.js';

// Rows are documents: title/body/icon go through PATCH /api/documents/:rowId, delete/restore through its archive/restore.
export function registerDatabaseRoutes(app: Hono<AppEnv>): void {
  // PATs too: scripts/notion-db-import.ts writes databases over HTTP, as the Notion import writes documents.
  app.use('/api/databases/*', ownerOrPat);
  const owner = (c: Context<AppEnv>) => c.get('space').id;
  // YG-139: a database goes with its host page (access.ts): read to open it, write for its title, view, properties and rows.
  const db = writes('database');
  // Auth for this one (session or PAT) comes from the document routes' `/api/documents/*`. An `id` key given is checked
  // as one, null included: only a body without it gets a new id.
  app.post('/api/documents/:id/databases', writes('document'), async (c) => { const body = await bodyOf(c); return execute(c, () => createDatabase(owner(c), c.req.param('id'), typeof body.title === 'string' ? body.title.trim().slice(0, 200) : '', 'id' in body ? body.id : undefined), 201); });
  app.get('/api/databases/:id', reads('database'), (c) => execute(c, () => getDatabase(owner(c), c.req.param('id'), c.req.query('archived') === 'true')));
  app.patch('/api/databases/:id', db, async (c) => { const body = await bodyOf(c); return execute(c, () => updateDatabase(owner(c), c.req.param('id'), body)); });
  app.post('/api/databases/:id/properties', db, async (c) => { const body = await bodyOf(c); return execute(c, () => createProperty(owner(c), c.req.param('id'), body), 201); });
  app.patch('/api/databases/:id/properties/:propertyId', db, async (c) => { const body = await bodyOf(c); return execute(c, () => updateProperty(owner(c), c.req.param('id'), c.req.param('propertyId'), body)); });
  app.delete('/api/databases/:id/properties/:propertyId', db, (c) => execute(c, () => deleteProperty(owner(c), c.req.param('id'), c.req.param('propertyId'))));
  app.post('/api/databases/:id/rows', db, async (c) => { const body = await bodyOf(c); return execute(c, () => createRow(owner(c), c.req.param('id'), body), 201); });
  app.patch('/api/databases/:id/rows/:rowId', db, writes('document', 'rowId'), async (c) => { const body = await bodyOf(c); return execute(c, () => updateRowValues(owner(c), c.req.param('id'), c.req.param('rowId'), body.values)); });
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
