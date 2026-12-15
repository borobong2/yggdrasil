import { sql } from 'drizzle-orm';
import type { SearchResult } from '../contracts/search.js';
import { readableWhere, type SpaceCtx } from './access.js';
import { getDb } from './db.js';

export class SearchValidationError extends Error {}

/** `ctx` (YG-139): a member finds only what they may read; inbox captures are the owner's alone. */
export async function searchWorkspace(ownerId: string, query: string, ctx?: SpaceCtx): Promise<SearchResult[]> {
  const q = query.trim();
  if (q.length > 200) throw new SearchValidationError('Search must be at most 200 characters');
  if (!q) return [];
  const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  const may = (type: 'document' | 'goal' | 'epic' | 'issue', table: string) => readableWhere(ctx, type, sql.raw(`${table}.id`)) ?? sql`true`;
  const captures = !ctx || ctx.role === 'owner';
  // ponytail: substring scans suit a personal workspace; add trigram indexes if measured latency grows.
  const result = await getDb().execute(sql`
    SELECT kind, id, left(title, 200) AS title, left(preview, 200) AS preview FROM (
      SELECT 'document' AS kind, id, title, body AS preview FROM documents
        WHERE owner_id = ${ownerId} AND archived_at IS NULL AND (title ILIKE ${pattern} OR body ILIKE ${pattern}) AND ${may('document', 'documents')}
      UNION ALL SELECT 'goal', id, title, title FROM goals WHERE owner_id = ${ownerId} AND title ILIKE ${pattern} AND ${may('goal', 'goals')}
      UNION ALL SELECT 'epic', id, title, title FROM epics WHERE owner_id = ${ownerId} AND title ILIKE ${pattern} AND ${may('epic', 'epics')}
      UNION ALL SELECT 'issue', id, concat_ws(': ', key, title), title FROM issues WHERE owner_id = ${ownerId} AND archived_at IS NULL AND (title ILIKE ${pattern} OR key ILIKE ${pattern}) AND ${may('issue', 'issues')}
      UNION ALL SELECT 'capture', id, text, text FROM captures WHERE owner_id = ${ownerId} AND text ILIKE ${pattern} AND ${captures ? sql`true` : sql`false`}
    ) matches
    -- Documents first, raw captures last: alphabetical kind order let 50 captures crowd out every document (YG-33).
    ORDER BY array_position(ARRAY['document', 'issue', 'epic', 'goal', 'capture'], kind), id LIMIT 50
  `);
  return result.rows as SearchResult[];
}
