import type { Hono } from 'hono';
import { whole, type SpaceCtx } from '../access.js';
import { type AppEnv, ownerAuth } from '../auth.js';
import { listActivities } from '../activity.js';
import { visiblePlanning } from '../planning.js';
import type { Activity } from '../../contracts/items.js';
import { ctxOf } from './scope.js';

export function registerActivityRoutes(app: Hono<AppEnv>): void {
  app.get('/api/activities', ownerAuth, async (context) => {
    const ctx = ctxOf(context);
    return context.json(await masked(context.get('space').id, ctx, await listActivities(context.get('space').id, ctx)));
  });
}

const HIDDEN = '(접근 불가)';
const named = { area: 'goals', epic: 'epics', project: 'projects', milestone: 'milestones' } as const;
type Named = keyof typeof named;
const isNamed = (key: string): key is Named => key in named;

/**
 * YG-139: a payload keeps the names it was written with (e.g. the area a todo was moved out of). A member scoped to some
 * items sees only names they can see now, in the payload and in its diff pairs; any other name reads '(접근 불가)'.
 */
async function masked(ownerId: string, ctx: SpaceCtx, rows: Activity[]): Promise<Activity[]> {
  if (whole(ctx)) return rows;
  const plan = await visiblePlanning(ownerId, ctx);
  const seen = Object.fromEntries(Object.entries(named).map(([key, list]) => [key, new Set(plan[list].map((item) => item.title))])) as Record<Named, Set<string>>;
  const name = (key: Named, value: unknown) => typeof value !== 'string' || seen[key].has(value) ? value : HIDDEN;
  return rows.map((row) => {
    const payload: Record<string, unknown> = { ...row.payload };
    for (const key of Object.keys(payload)) if (isNamed(key)) payload[key] = name(key, payload[key]);
    if (payload.diff && typeof payload.diff === 'object') payload.diff = Object.fromEntries(Object.entries(payload.diff).map(([key, pair]) =>
      [key, isNamed(key) && Array.isArray(pair) ? pair.map((value) => name(key, value)) : pair]));
    return { ...row, payload };
  });
}
