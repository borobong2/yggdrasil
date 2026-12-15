import type { Context, Hono } from 'hono';
import { type AppEnv, ownerAuth } from '../auth.js';
import { GRANT_TYPES, type GrantTarget, validGrantTargets } from '../grant-targets.js';
import { grantMember, GrantValidationError, memberGrants, previewGrants, setMemberGrants } from '../space-grants.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_GRANTS = 200;

// The space owner sets which goals, projects, epics and page trees a scope-'selected' member sees (YG-138).
// Sessions only; owner only (SPACE_AWARE 'owner' and the check below). Another space's id or a name is a 400.
export function registerSpaceGrantRoutes(app: Hono<AppEnv>): void {
  app.use('/api/space-grants/*', ownerAuth);
  // Before :userId, so the static path is its own registered route. ?subjects=goal:<id>,document:<id>
  app.get('/api/space-grants/preview', async (c) => {
    if (!c.get('space').isOwner) return c.json({ error: 'Not found' }, 404);
    const raw = c.req.query('subjects') ?? '';
    const grants = parse(raw ? raw.split(',').map((item) => { const [type, id] = item.split(':'); return { type, id }; }) : []);
    if (!grants || (await validGrantTargets(c.get('space').id, grants)).length !== grants.length) return c.json({ error: 'Invalid grant target' }, 400);
    return c.json(await previewGrants(c.get('space').id, grants));
  });
  app.get('/api/space-grants/:userId', async (c) => {
    const member = await target(c);
    if (!member) return c.json({ error: 'Not found' }, 404);
    return read(c, member);
  });
  // Replaces the member's whole grant list. The member's scope (all | selected) is set on the member, not here.
  app.put('/api/space-grants/:userId', async (c) => {
    const member = await target(c);
    if (!member) return c.json({ error: 'Not found' }, 404);
    const body = await c.req.json<{ grants?: unknown }>().catch(() => ({} as { grants?: unknown }));
    const grants = Array.isArray(body.grants) ? parse(body.grants) : undefined;
    if (!grants) return c.json({ error: 'Invalid grants' }, 400);
    try {
      await setMemberGrants(member.spaceId, c.get('user').id, member.userId, grants);
      return read(c, member);
    } catch (error) {
      if (error instanceof GrantValidationError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

}

async function read(c: Context<AppEnv>, member: { spaceId: string; userId: string }) {
  const grants = await memberGrants(member.spaceId, member.userId);
  return c.json({ userId: member.userId, grants, preview: await previewGrants(member.spaceId, grants) });
}

/** The owner's request about an active non-owner member of the current space, or undefined (404). */
async function target(c: Context<AppEnv>) {
  const space = c.get('space');
  const userId = c.req.param('userId')?.toLowerCase() ?? '';
  if (!space.isOwner || !uuid.test(userId) || !await grantMember(space.id, userId)) return undefined;
  return { spaceId: space.id, userId };
}

/** Stable ids only: {type, id} with a known type and a uuid id, at most MAX_GRANTS; anything else is undefined. */
function parse(items: unknown[]): GrantTarget[] | undefined {
  if (items.length > MAX_GRANTS) return undefined;
  const grants: GrantTarget[] = [];
  for (const item of items) {
    const { type, id } = (item ?? {}) as Record<string, unknown>;
    if (typeof type !== 'string' || !(GRANT_TYPES as string[]).includes(type) || typeof id !== 'string' || !uuid.test(id)) return undefined;
    if (!grants.some((grant) => grant.type === type && grant.id === id.toLowerCase())) grants.push({ type: type as GrantTarget['type'], id: id.toLowerCase() });
  }
  return grants;
}
