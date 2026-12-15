import type { Context, Hono } from 'hono';
import type { AppEnv } from '../auth.js';
import { archiveDocument, createDocument, DocumentValidationError, getDocument, linkIssue, listDocuments, listIssueDocuments, listIssueLinks, moveDocument, restoreDocument, shareDocument, updateDocument } from '../documents.js';
import { canCreateUnder, canRead, readableDocumentIds } from '../access.js';
import { NotFoundError } from '../work.js';
import { ownerOrPat } from './pats.js';
import { allow, bodyOf as cachedBody, createsUnder, ctxOf, isMember, limited, reads, subject, writes } from './scope.js';
import type { Document } from '../../contracts/items.js';

type AppContext = Context<AppEnv>;

export function registerDocumentRoutes(app: Hono<AppEnv>): void {
  // PATs too: scripts/import-notion.ts writes pages and files over HTTP (MCP's document tools already accept a PAT).
  app.use('/api/documents/*', ownerOrPat);
  // YG-139: a member reads and writes pages in scope only; a new page, a move or a restore must land inside it too.
  app.post('/api/documents', createsUnder('document', 'body.parentId'), async (c) => { const body = await bodyOf(c); const title = text(body.title); const content = body.body === undefined ? '' : bodyText(body.body); const parentId = body.parentId === undefined ? null : optionalUuid(body.parentId); const iconValue = body.icon === undefined ? null : icon(body.icon); const format = body.format === undefined ? 'markdown' : documentFormat(body.format); return !title || content === null || parentId === undefined || iconValue === undefined || format === undefined ? c.json({ error: 'Invalid document' }, 400) : execute(c, () => createDocument(c.get('space').id, title, content, parentId, iconValue, format), 201); });
  // ?issueId=<uuid> lists the live documents linked to that todo (YG-33 TodoDetail chips).
  // A link is not followed: the pages linked to a readable issue are listed only if they are readable themselves.
  app.get('/api/documents', allow((c, ctx) => c.req.query('issueId') === undefined || canRead(ctx, subject('issue', c.req.query('issueId')))), (c) => {
    const issueId = c.req.query('issueId');
    if (issueId === undefined) return execute(c, async () => readable(c, await listDocuments(c.get('space').id, c.req.query('archived') === 'true')), 200);
    const id = uuid(issueId);
    return id ? execute(c, async () => readable(c, await listIssueDocuments(c.get('space').id, id)), 200) : c.json({ error: 'Invalid ID' }, 400);
  });
  app.get('/api/documents/:id', reads('document'), (c) => byId(c, (id) => getDocument(c.get('space').id, id)));
  app.patch('/api/documents/:id', writes('document'), allow(async (c, ctx) => {
    const { parentId } = await cachedBody(c);
    if (parentId === undefined || parentId === (await getDocument(c.get('space').id, c.req.param('id')!)).parentId) return true;
    return canCreateUnder(ctx, parentId === null ? null : subject('document', parentId));
  }), async (c) => {
    const body = await bodyOf(c); const id = uuid(c.req.param('id')); const title = body.title === undefined ? undefined : text(body.title); const bodyValue = body.body === undefined ? undefined : bodyText(body.body); const parentId = body.parentId === undefined ? undefined : optionalUuid(body.parentId); const iconValue = body.icon === undefined ? undefined : icon(body.icon); const format = body.format === undefined ? undefined : documentFormat(body.format);
    if (!id || body.title !== undefined && !title || body.body !== undefined && bodyValue === null || body.parentId !== undefined && parentId === undefined || body.icon !== undefined && iconValue === undefined || body.format !== undefined && format === undefined || body.title === undefined && body.body === undefined && body.parentId === undefined && body.icon === undefined && body.format === undefined) return c.json({ error: 'Invalid document' }, 400);
    return execute(c, () => updateDocument(c.get('space').id, id, { ...(title ? { title } : {}), ...(bodyValue !== undefined ? { body: bodyValue! } : {}), ...(parentId !== undefined ? { parentId } : {}), ...(iconValue !== undefined ? { icon: iconValue } : {}), ...(format !== undefined ? { format } : {}) }), 200);
  });
  app.post('/api/documents/:id/move', writes('document'), createsUnder('document', 'body.parentId'), async (c) => {
    const id = uuid(c.req.param('id')); const body = await bodyOf(c); const parentId = optionalUuid(body.parentId); const index = body.index;
    return !id || parentId === undefined || !Number.isInteger(index) || (index as number) < 0 ? c.json({ error: 'Invalid move' }, 400) : execute(c, () => moveDocument(c.get('space').id, id, parentId, index as number), 200);
  });
  app.post('/api/documents/:id/archive', writes('document'), (c) => byId(c, (id) => archiveDocument(c.get('space').id, id)));
  // A page whose parent is still in the trash comes back at the top level: only where the member may create one.
  app.post('/api/documents/:id/restore', writes('document'), allow(async (c, ctx) => {
    const { parentId } = await getDocument(c.get('space').id, c.req.param('id')!);
    const parent = parentId ? await getDocument(c.get('space').id, parentId) : null;
    return !parent?.archivedAt || canCreateUnder(ctx, null);
  }), (c) => byId(c, (id) => restoreDocument(c.get('space').id, id)));
  app.post('/api/documents/:id/share', (c) => byId(c, (id) => shareDocument(c.get('space').id, id, true)));
  app.delete('/api/documents/:id/share', (c) => byId(c, (id) => shareDocument(c.get('space').id, id, false)));
  app.get('/api/documents/:id/issue-links', reads('document'), (c) => byId(c, async (id) => {
    const links = await listIssueLinks(c.get('space').id, id);
    if (!limited(c)) return links;
    const shown = await Promise.all(links.map((link) => canRead(ctxOf(c), subject('issue', link.issueId))));
    return links.filter((_, i) => shown[i]);
  }));
  app.post('/api/documents/:id/issue-links', writes('document'), reads('issue', 'body.issueId'), async (c) => { const id = uuid(c.req.param('id')); const issueId = uuid((await bodyOf(c)).issueId); return !id || !issueId ? c.json({ error: 'Invalid issue link' }, 400) : execute(c, () => linkIssue(c.get('space').id, id, issueId), 201); });
}

/** The pages of a list a member may read (scope selected); everyone else gets the list as is. */
async function readable<T extends { id: string }>(c: AppContext, docs: T[]): Promise<T[]> {
  if (!limited(c)) return docs;
  const ids = await readableDocumentIds(ctxOf(c));
  return ids === 'all' ? docs : docs.filter((doc) => ids.has(doc.id));
}
async function bodyOf(c: AppContext): Promise<Record<string, unknown>> { return c.req.json<Record<string, unknown>>().catch(() => ({})); }
async function byId(c: AppContext, operation: (id: string) => Promise<unknown>) { const id = uuid(c.req.param('id')); return !id ? c.json({ error: 'Invalid ID' }, 400) : execute(c, () => operation(id), 200); }
/**
 * What a member gets of the pages in a response (YG-139): never a public link's token (sharing is the owner's; a token
 * would let a member re-share past their scope), and no parent they cannot read: that page is a root for them.
 */
async function shown(c: AppContext, value: unknown): Promise<unknown> {
  if (!isMember(c)) return value;
  const pages = (Array.isArray(value) ? value : [value]).filter((item): item is Document => !!item && typeof item === 'object' && 'shareToken' in item);
  if (!pages.length) return value;
  const ids = limited(c) ? await readableDocumentIds(ctxOf(c)) : 'all';
  for (const page of pages) {
    page.shareToken = null;
    if (ids !== 'all' && page.parentId && !ids.has(page.parentId)) page.parentId = null;
  }
  return value;
}
async function execute(c: AppContext, operation: () => Promise<unknown>, status: 200 | 201) { try { return c.json(await shown(c, await operation()), status); } catch (error) { if (error instanceof NotFoundError) return c.json({ error: 'Not found' }, 404); if (error instanceof DocumentValidationError) return c.json({ error: error.message }, 400); throw error; } }
function text(value: unknown): string | null { return typeof value === 'string' && value.trim() && value.trim().length <= 200 ? value.trim() : null; }
function bodyText(value: unknown): string | null { return typeof value === 'string' && value.length <= 100_000 ? value : null; }
function uuid(value: unknown): string | null { return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value : null; }
// Emoji icon: short, no whitespace or markup; `null` clears it.
function icon(value: unknown): string | null | undefined { return value === null ? null : typeof value === 'string' && /^[^\s<>]{1,16}$/u.test(value) ? value : undefined; }
function optionalUuid(value: unknown): string | null | undefined { return value === null ? null : uuid(value); }

function documentFormat(value: unknown): 'markdown' | 'html' | undefined { return value === 'markdown' || value === 'html' ? value : undefined; }
