import { AsyncLocalStorage } from 'node:async_hooks';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { Context, Next } from 'hono';
import { matchedRoutes } from 'hono/route';
import { requestScope, type SpaceCtx } from './access.js';
import type { AppEnv, User } from './auth.js';
import { getDb } from './db.js';
import { appOwners, spaceMembers, spaces } from './schema.js';

export type Role = 'owner' | 'editor' | 'viewer';
/** The data namespace a request works in: its id is the owner_id every data table stores. */
export type Space = { id: string; kind: 'personal' | 'shared'; name: string; role: Role; scope: 'all' | 'selected'; isOwner: boolean;
  /** The actor's own personal space (id = actor id, actor is its active owner): the only space personal-only routes accept. */
  personal: boolean };
export type SpaceSummary = Pick<Space, 'id' | 'kind' | 'name' | 'role' | 'personal'>;

export const SPACE_HEADER = 'X-Yggdrasil-Space';
const PERSONAL_NAME = '개인 공간';

/** The authenticated actor of the current request; activity rows record it (owner_id records the space). */
export const requestActor = new AsyncLocalStorage<string>();

// Default deny. In the actor's own personal space every route works as before. In any other space (shared, or someone
// else's personal space) only these method + path routes answer; everything else is 404: inbox and AI planning, PATs,
// GitHub, briefing, review, and any route added later until it is listed here. `owner` routes are data routes moved to
// the space (their handlers pass space.id as ownerId) and serve the space's owner only; `member` routes check a
// member's role and scope themselves. /mcp is personal-only through personalSpace (it authenticates PATs itself).
// Keys are the registered route templates, exactly as the route files write them (param names included): the check
// uses the route that will handle the request, so a new static sibling of a listed `:id` route is not let through.
export const SPACE_AWARE = new Map<string, 'owner' | 'member'>([
  ['GET /api/spaces/current', 'member'],
  // Member management of the space: owner only (the handlers check isOwner again).
  ...([
    'GET /api/spaces/current/members', 'PATCH /api/spaces/current/members/:userId', 'DELETE /api/spaces/current/members/:userId',
    'GET /api/spaces/current/invites', 'POST /api/spaces/current/invites', 'DELETE /api/spaces/current/invites/:id', 'GET /api/spaces/current/audit'
  ] as const).map((route): [string, 'owner'] => [route, 'owner']),
  // Owner only: deleting a container, sharing publicly, ticket-key settings, and member scopes.
  ...([
    'DELETE /api/goals/:id', 'DELETE /api/epics/:id', 'DELETE /api/issues/:id',
    'GET /api/ticket-prefixes', 'PUT /api/ticket-prefixes/:epicId',
    'POST /api/documents/:id/share', 'DELETE /api/documents/:id/share',
    'GET /api/space-grants/preview', 'GET /api/space-grants/:userId', 'PUT /api/space-grants/:userId'
  ] as const).map((route): [string, 'owner'] => [route, 'owner']),
  // YG-139 data routes for members. A viewer's write is 403 here (spaceAuth); each handler or its route guard
  // (routes/scope.ts) checks the subject and every related id against access.ts, else 404.
  ...([
    'GET /api/activities',
    'GET /api/planning/tree', 'GET /api/search',
    'POST /api/goals', 'GET /api/goals', 'GET /api/goals/:id', 'PATCH /api/goals/:id',
    'POST /api/projects', 'GET /api/projects', 'PATCH /api/projects/:id',
    'POST /api/milestones', 'GET /api/milestones', 'PATCH /api/milestones/:id',
    'POST /api/epics', 'GET /api/epics', 'GET /api/epics/:id', 'PATCH /api/epics/:id',
    'POST /api/issues', 'GET /api/issues', 'GET /api/issues/:id', 'PATCH /api/issues/:id', 'PATCH /api/issues/:id/move',
    'POST /api/issues/:issueId/evidence', 'GET /api/issues/:issueId/evidence', 'DELETE /api/issues/:issueId/evidence/:id',
    'POST /api/todos', 'PATCH /api/todos/:id', 'POST /api/todos/bulk', 'GET /api/todos/today', 'GET /api/todos/stale',
    'POST /api/todos/:id/promote', 'POST /api/todos/:id/archive', 'POST /api/todos/:id/unarchive', 'POST /api/todos/:id/complete',
    'GET /api/calendar',
    'POST /api/documents', 'GET /api/documents', 'GET /api/documents/:id', 'PATCH /api/documents/:id', 'POST /api/documents/:id/move',
    'POST /api/documents/:id/archive', 'POST /api/documents/:id/restore',
    'GET /api/documents/:id/issue-links', 'POST /api/documents/:id/issue-links', 'POST /api/documents/:id/files', 'GET /files/:id',
    'POST /api/documents/:id/databases', 'GET /api/databases/:id', 'PATCH /api/databases/:id', 'POST /api/databases/:id/properties',
    'PATCH /api/databases/:id/properties/:propertyId', 'DELETE /api/databases/:id/properties/:propertyId',
    'POST /api/databases/:id/rows', 'PATCH /api/databases/:id/rows/:rowId'
  ] as const).map((route): [string, 'member'] => [route, 'member'])
]);
// User-level, not tied to the current space: they must work even when the header names a space the user cannot open
// (the client lists spaces on its "cannot open this space" screen) or when the user has no personal space.
// Accepting an invite is user-level too: the invite names its space, and the invitee is not a member yet.
const USER_LEVEL = new Set(['GET /api/spaces', 'POST /api/spaces', 'POST /api/spaces/invites/accept']);

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Response headers for anything resolved per space: never cached across users or spaces. */
export function privateHeaders(headers: { set(name: string, value: string): void } | ((name: string, value: string) => void), space?: string) {
  const set = typeof headers === 'function' ? headers : headers.set.bind(headers);
  set('Cache-Control', 'private, no-store');
  set('Vary', `Authorization, ${SPACE_HEADER}`);
  if (space) set(SPACE_HEADER, space);
}

/** The space a request's header names (absent = the personal space), if the user is an active member of it. */
async function headerSpace(user: User, header: string | undefined): Promise<Space | undefined> {
  if (header === undefined) return resolveSpace(user, user.id);
  return uuid.test(header) ? resolveSpace(user, header.toLowerCase()) : undefined;
}

/** For personal-only endpoints outside spaceAuth (/mcp): the actor's own personal space, or undefined (answer 404). */
export async function personalSpace(user: User, header: string | undefined): Promise<Space | undefined> {
  const space = await headerSpace(user, header);
  return space?.personal ? space : undefined;
}

/**
 * Runs after the user is authenticated (ownerAuth, ownerOrPat): resolves X-Yggdrasil-Space (absent = the personal
 * space) to an active membership, or answers 404 without saying whether the space exists.
 */
export async function spaceAuth(c: Context<AppEnv>, next: Next, viaPat = false) {
  if (c.get('space')) return next(); // both a path and a sub-path middleware matched
  privateHeaders((name, value) => c.header(name, value));
  const user = c.get('user');
  const route = `${c.req.method} ${c.req.path}`;
  if (USER_LEVEL.has(route) && !viaPat) return requestActor.run(user.id, next);
  const space = await headerSpace(user, c.req.header(SPACE_HEADER));
  // The route that handles this request: the first registered for this method (app.use middleware is 'ALL').
  const handler = matchedRoutes(c).find((matched) => matched.method === c.req.method)?.path;
  if (!space || !allows(`${c.req.method} ${handler}`, space, viaPat)) return c.json({ error: 'Not found' }, 404);
  c.set('space', space);
  c.header(SPACE_HEADER, space.id);
  // A viewer reads only: every data write answers 403, before anything about its subject is looked up. (Member
  // management under /api/spaces/ is the owner's and answers 404 from its own handlers.)
  if (space.role === 'viewer' && c.req.method !== 'GET' && !handler?.startsWith('/api/spaces/')) return c.json({ error: 'Forbidden' }, 403);
  const ctx: SpaceCtx = { spaceId: space.id, userId: user.id, role: space.role, scope: space.scope };
  return requestActor.run(user.id, () => requestScope.run(ctx, next));
}

function allows(route: string, space: Space, viaPat: boolean): boolean {
  if (viaPat) return space.personal; // a PAT works in its owner's personal space only
  if (space.personal) return true;
  const who = SPACE_AWARE.get(route);
  return who === 'member' || who === 'owner' && space.isOwner;
}

export async function resolveSpace(user: User, id: string): Promise<Space | undefined> {
  if (user.guest && id === user.id) return undefined; // a guest has no personal space, even one made while allowed
  const found = await membership(user.id, id);
  if (found || id !== user.id) return found;
  await ensurePersonalSpace(user);
  return membership(user.id, id);
}

/** Lazily creates the user's personal space (id = user id, over the data they already own) and its owner row. Not for guests. */
export async function ensurePersonalSpace(user: User): Promise<void> {
  if (user.guest) return;
  await getDb().transaction(async (tx) => {
    await tx.insert(spaces).values({ id: user.id, kind: 'personal', name: PERSONAL_NAME, createdBy: user.id }).onConflictDoNothing();
    await tx.insert(spaceMembers).values({ spaceId: user.id, userId: user.id, email: user.email ?? '', role: 'owner', scope: 'all' }).onConflictDoNothing();
  });
}

async function membership(userId: string, spaceId: string): Promise<Space | undefined> {
  const [row] = await getDb().select({ id: spaces.id, kind: spaces.kind, name: spaces.name, role: spaceMembers.role, scope: spaceMembers.scope })
    .from(spaceMembers).innerJoin(spaces, eq(spaces.id, spaceMembers.spaceId))
    .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, userId), isNull(spaceMembers.revokedAt), isNull(spaces.archivedAt)));
  return row && space(userId, row);
}

function space(userId: string, row: Omit<Space, 'isOwner' | 'personal'>): Space {
  const isOwner = row.role === 'owner';
  return { ...row, isOwner, personal: isOwner && row.id === userId };
}

export function summary({ id, kind, name, role, personal }: Space): SpaceSummary {
  return { id, kind, name, role, personal };
}

/** Every space the user is an active member of: their personal space first, then by creation. */
export async function listSpaces(user: User): Promise<SpaceSummary[]> {
  await ensurePersonalSpace(user);
  const rows = await getDb().select({ id: spaces.id, kind: spaces.kind, name: spaces.name, role: spaceMembers.role, scope: spaceMembers.scope })
    .from(spaceMembers).innerJoin(spaces, eq(spaces.id, spaceMembers.spaceId))
    .where(and(eq(spaceMembers.userId, user.id), isNull(spaceMembers.revokedAt), isNull(spaces.archivedAt)))
    .orderBy(sql`${spaces.id} = ${user.id} desc`, asc(spaces.createdAt), asc(spaces.id));
  return rows.filter((row) => !(user.guest && row.id === user.id)).map((row) => summary(space(user.id, row)));
}

/** A new shared space; its creator is the owner. app_owners gets the id too (documents and databases reference it). */
export async function createSpace(user: User, name: string): Promise<SpaceSummary> {
  const id = crypto.randomUUID();
  await getDb().transaction(async (tx) => {
    await tx.insert(spaces).values({ id, kind: 'shared', name, createdBy: user.id });
    await tx.insert(appOwners).values({ ownerId: id }).onConflictDoNothing();
    await tx.insert(spaceMembers).values({ spaceId: id, userId: user.id, email: user.email ?? '', role: 'owner', scope: 'all' });
  });
  return { id, kind: 'shared', name, role: 'owner', personal: false };
}
