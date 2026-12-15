import type { Context, MiddlewareHandler } from 'hono';
import { canCreateUnder, canRead, canWrite, type SpaceCtx, type Subject, type SubjectType } from '../access.js';
import type { AppEnv } from '../auth.js';

/**
 * YG-139 route guards. A member's request reaches the handler only when access.ts allows its subject and every id it
 * relates to (parentId, epicId, issueId, …); otherwise 404, saying nothing about whether the id exists. The space's
 * owner skips them (the handlers already keep to the space). A viewer's write never gets here: spaceAuth answers 403.
 */
export const ctxOf = (c: Context<AppEnv>): SpaceCtx => ({ spaceId: c.get('space').id, userId: c.get('user').id, role: c.get('space').role, scope: c.get('space').scope });
export const isMember = (c: Context<AppEnv>) => !c.get('space').isOwner;
/** A member with scope selected: lists must be narrowed. */
export const limited = (c: Context<AppEnv>) => isMember(c) && c.get('space').scope === 'selected';

export function allow(check: (c: Context<AppEnv>, ctx: SpaceCtx) => Promise<boolean> | boolean): MiddlewareHandler<AppEnv> {
  return async (c, next) => !isMember(c) || await check(c, ctxOf(c)) ? next() : c.json({ error: 'Not found' }, 404);
}

/** The subject named by a path parameter, or by a JSON body field written `body.<name>`. */
export const reads = (type: SubjectType, from = 'id') => allow(async (c, ctx) => canRead(ctx, subject(type, await field(c, from))));
export const writes = (type: SubjectType, from = 'id') => allow(async (c, ctx) => canWrite(ctx, subject(type, await field(c, from))));
/** A new child of the named parent; a field that is absent or null means the top level. */
export const createsUnder = (type: SubjectType, from: string) => allow(async (c, ctx) => {
  const id = await field(c, from);
  return canCreateUnder(ctx, id === undefined || id === null ? null : subject(type, id));
});

/** A path parameter, or a field of the JSON body (Hono parses and caches it once for the handler too). */
export async function field(c: Context<AppEnv>, from: string): Promise<unknown> {
  if (!from.startsWith('body.')) return c.req.param(from);
  return (await bodyOf(c))[from.slice(5)];
}
export async function bodyOf(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const body = await c.req.json<unknown>().catch(() => ({}));
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

/** Anything not a string id fails canRead (false), so a malformed id is a 404 for members. */
export const subject = (type: SubjectType, id: unknown): Subject => ({ type, id: typeof id === 'string' ? id : '' });
