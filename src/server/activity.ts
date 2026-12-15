import { and, desc, eq, or } from 'drizzle-orm';
import { readableWhere, type SpaceCtx } from './access.js';
import type { Activity } from '../contracts/items.js';
import { getDb } from './db.js';
import { activities } from './schema.js';
import { requestActor } from './spaces.js';

export type Transaction = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];

type ActivityEvent = Pick<Activity, 'kind' | 'subjectType' | 'subjectId' | 'payload'>;
export async function appendActivity(tx: Transaction, ownerId: string, ...events: ActivityEvent[]): Promise<void> {
  if (events.length) await tx.insert(activities).values(events.map((event) => ({ ...event, id: crypto.randomUUID(), ownerId, actorId: requestActor.getStore() ?? ownerId })));
}

/**
 * `ctx` (YG-139): a member sees activity only on issues and pages they may read (scope all: all of them), never the
 * owner's inbox planning. Filtered before the limit, so out-of-scope events neither show nor push others out.
 */
export async function listActivities(ownerId: string, ctx?: SpaceCtx): Promise<Activity[]> {
  const member = ctx && ctx.role !== 'owner' ? or(and(eq(activities.subjectType, 'issue'), readableWhere(ctx, 'issue', activities.subjectId)),
    and(eq(activities.subjectType, 'document'), readableWhere(ctx, 'document', activities.subjectId))) : undefined;
  const rows = await getDb().select().from(activities).where(and(eq(activities.ownerId, ownerId), member)).orderBy(desc(activities.createdAt), desc(activities.id)).limit(100);
  return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
}
