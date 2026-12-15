import type { Context, Hono } from 'hono';
import { type AppEnv, ownerAuth } from '../auth.js';
import { acceptInvite, createInvite, listInvites, parseInvite, revokeInvite } from '../invites.js';
import { listAudit, listMembers, revokeMember, SpaceRequestError, updateMember } from '../members.js';
import { createSpace, listSpaces, summary } from '../spaces.js';

type Ctx = Context<AppEnv>;
const body = (c: Ctx) => c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Member management of the request's space (X-Yggdrasil-Space): owner only. spaceAuth already lets only the owner reach
 * these (SPACE_AWARE 'owner'); the handler checks again so widening that list for data routes never opens them.
 */
function ownerOnly(handler: (c: Ctx, spaceId: string, actorId: string) => Promise<Response>) {
  return async (c: Ctx) => {
    const space = c.get('space');
    if (!space?.isOwner) return c.json({ error: 'Not found' }, 404);
    try {
      return await handler(c, space.id, c.get('user').id);
    } catch (error) {
      if (error instanceof SpaceRequestError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  };
}

// Sessions only (no PAT): a PAT works in its owner's personal space and never lists or creates spaces.
export function registerSpaceRoutes(app: Hono<AppEnv>): void {
  app.use('/api/spaces/*', ownerAuth); // also matches /api/spaces itself: one sign-in check per request
  app.get('/api/spaces', async (c) => c.json(await listSpaces(c.get('user'))));
  app.post('/api/spaces', async (c) => {
    if (c.get('user').guest) return c.json({ error: 'Not allowed' }, 403);
    const input = await body(c);
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    return !name || name.length > 100 ? c.json({ error: 'Invalid space name' }, 400) : c.json(await createSpace(c.get('user'), name), 201);
  });
  app.get('/api/spaces/current', (c) => c.json(summary(c.get('space'))));

  // User-level: the invite names its space. Every failure is the same 404, whether the token is unknown, used, revoked,
  // expired or another account's.
  app.post('/api/spaces/invites/accept', async (c) => {
    const { token } = await body(c);
    try {
      return c.json(await acceptInvite(c.get('user'), typeof token === 'string' ? token : ''));
    } catch (error) {
      if (error instanceof SpaceRequestError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  app.get('/api/spaces/current/members', ownerOnly(async (c, spaceId) => c.json(await listMembers(spaceId))));
  app.patch('/api/spaces/current/members/:userId', ownerOnly(async (c, spaceId, actorId) => {
    const userId = c.req.param('userId') ?? '';
    if (!uuid.test(userId)) return c.json({ error: 'Member not found' }, 404);
    const { role, scope } = await body(c);
    if (role !== undefined && role !== 'editor' && role !== 'viewer') return c.json({ error: 'Invalid role' }, 400);
    if (scope !== undefined && scope !== 'all' && scope !== 'selected') return c.json({ error: 'Invalid scope' }, 400);
    await updateMember(spaceId, actorId, userId.toLowerCase(), { role, scope });
    return c.json(await listMembers(spaceId));
  }));
  app.delete('/api/spaces/current/members/:userId', ownerOnly(async (c, spaceId, actorId) => {
    const userId = c.req.param('userId') ?? '';
    if (!uuid.test(userId)) return c.json({ error: 'Member not found' }, 404);
    await revokeMember(spaceId, actorId, userId.toLowerCase());
    return c.body(null, 204);
  }));

  app.get('/api/spaces/current/invites', ownerOnly(async (c, spaceId) => c.json(await listInvites(spaceId))));
  app.post('/api/spaces/current/invites', ownerOnly(async (c, spaceId, actorId) => {
    const input = parseInvite(await body(c));
    return typeof input === 'string' ? c.json({ error: input }, 400) : c.json(await createInvite(spaceId, actorId, input), 201);
  }));
  app.delete('/api/spaces/current/invites/:id', ownerOnly(async (c, spaceId, actorId) => {
    await revokeInvite(spaceId, actorId, c.req.param('id') ?? '');
    return c.body(null, 204);
  }));

  app.get('/api/spaces/current/audit', ownerOnly(async (c, spaceId) => c.json(await listAudit(spaceId))));
}
