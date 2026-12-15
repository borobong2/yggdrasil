import { and, eq, inArray, isNull } from 'drizzle-orm';
import { getDb } from './db.js';
import { documents, epics, goals, projects } from './schema.js';

export type GrantType = 'goal' | 'project' | 'epic' | 'document';
export type GrantTarget = { type: GrantType; id: string };
export const GRANT_TYPES: readonly GrantType[] = ['goal', 'project', 'epic', 'document'];

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const tables = { goal: goals, project: projects, epic: epics, document: documents } as const;

/**
 * The grant targets that exist in this space right now (a trashed document is dropped), deduplicated, in input order.
 * Anything else (another space's id, a deleted or unknown id, a bad type) is left out: callers that must reject
 * compare lengths. Used when an owner sets grants and when an accepted invite copies its grants.
 */
export async function validGrantTargets(spaceId: string, grants: GrantTarget[], db: Db | Tx = getDb()): Promise<GrantTarget[]> {
  const found = new Set<string>();
  for (const type of GRANT_TYPES) {
    const ids = [...new Set(grants.filter((grant) => grant.type === type && uuid.test(grant.id)).map((grant) => grant.id.toLowerCase()))];
    if (!ids.length) continue;
    const table = tables[type];
    const live = type === 'document' ? isNull(documents.archivedAt) : undefined;
    const rows = await db.select({ id: table.id }).from(table).where(and(eq(table.ownerId, spaceId), inArray(table.id, ids), live));
    for (const row of rows) found.add(`${type}:${row.id}`);
  }
  const seen = new Set<string>();
  return grants.flatMap((grant) => {
    const key = `${grant.type}:${typeof grant.id === 'string' ? grant.id.toLowerCase() : ''}`;
    if (!found.has(key) || seen.has(key)) return [];
    seen.add(key);
    return [{ type: grant.type, id: grant.id.toLowerCase() }];
  });
}
