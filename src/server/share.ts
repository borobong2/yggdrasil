import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { SharedDocument } from '../contracts/items.js';
import { getDb } from './db.js';
import { documents } from './schema.js';

const db = getDb();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The one public-scope check (YG-113, reused by YG-114 for files): the page `documentId` (default: the shared page)
 * if it is the token's page or a live descendant of it, else null. Walks up through live pages of the same owner.
 */
export async function findSharedDocument(token: string, documentId?: string): Promise<(typeof documents.$inferSelect & { path: { id: string; title: string; icon: string | null }[] }) | null> {
  if (!/^[\w-]{32}$/.test(token) || documentId !== undefined && !uuid.test(documentId)) return null;
  const start = documentId === undefined ? sql`share_token = ${token}` : sql`id = ${documentId}`;
  // ponytail: depth cap ends a parent loop if one ever slipped in; pages nested deeper than 100 are not shared.
  const { rows } = await db.execute<{ id: string; title: string; icon: string | null; share_token: string | null; depth: number }>(sql`
    WITH RECURSIVE chain AS (
      SELECT id, parent_id, owner_id, title, icon, share_token, 0 AS depth FROM documents WHERE ${start} AND archived_at IS NULL
      UNION ALL SELECT p.id, p.parent_id, p.owner_id, p.title, p.icon, p.share_token, c.depth + 1 FROM documents p
        JOIN chain c ON p.id = c.parent_id AND p.owner_id = c.owner_id
        WHERE p.archived_at IS NULL AND c.share_token IS DISTINCT FROM ${token} AND c.depth < 100
    ) SELECT id, title, icon, share_token, depth FROM chain ORDER BY depth DESC`);
  if (rows[0]?.share_token !== token) return null;
  const row = (await db.select().from(documents).where(eq(documents.id, rows[rows.length - 1]!.id)))[0];
  return row ? { ...row, path: rows.slice(0, -1).map(({ id, title, icon }) => ({ id, title, icon })) } : null;
}

/** What an anonymous reader gets: no owner, todo ids, share token or anything above the shared page. */
export async function getSharedView(token: string, documentId?: string): Promise<SharedDocument | null> {
  const page = await findSharedDocument(token, documentId);
  if (!page) return null;
  const children = await db.select({ id: documents.id, title: documents.title, icon: documents.icon }).from(documents)
    .where(and(eq(documents.parentId, page.id), eq(documents.ownerId, page.ownerId), isNull(documents.archivedAt)))
    .orderBy(asc(documents.position), asc(documents.createdAt), asc(documents.id));
  return { id: page.id, rootId: page.path[0]?.id ?? page.id, title: page.title, icon: page.icon, format: page.format, body: withoutTodoLinks(page.body), path: page.path, children };
}

// Todo mentions/links become their label; any other `#issue-<id>` reference loses the id.
const withoutTodoLinks = (body: string) => body.replace(/\[([^\]]*)\]\(#issue-[0-9a-f-]{36}\)/gi, '$1').replace(/#issue-[0-9a-f-]{36}/gi, '#');
