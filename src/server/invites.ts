import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, gt, isNull, isNotNull, sql } from 'drizzle-orm';
import type { User } from './auth.js';
import { getDb } from './db.js';
import { GRANT_TYPES, type GrantTarget, validGrantTargets } from './grant-targets.js';
import { audit, SpaceRequestError } from './members.js';
import { spaceGrants, spaceInvites, spaceMembers, spaces } from './schema.js';
import type { SpaceSummary } from './spaces.js';

const DAY = 24 * 60 * 60 * 1000;
const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export type InviteInput = { email: string; role: 'editor' | 'viewer'; scope: 'all' | 'selected'; grants: GrantTarget[]; expiresInDays: number };
export type InviteStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

/** The owner's request body, checked: scope defaults to `selected` with no grants, expiry to 7 days (at most 30). */
export function parseInvite(body: Record<string, unknown>): InviteInput | string {
  const address = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!email.test(address) || address.length > 254) return 'Invalid email';
  const role = body.role ?? 'viewer';
  if (role !== 'editor' && role !== 'viewer') return 'Invalid role';
  const scope = body.scope ?? 'selected';
  if (scope !== 'all' && scope !== 'selected') return 'Invalid scope';
  const grants = body.grants ?? [];
  if (!Array.isArray(grants) || grants.length > 200 || !grants.every((grant) => grant && GRANT_TYPES.includes(grant.type) && typeof grant.id === 'string' && uuid.test(grant.id))) return 'Invalid grants';
  const expiresInDays = body.expiresInDays ?? 7;
  if (!Number.isInteger(expiresInDays) || (expiresInDays as number) < 1 || (expiresInDays as number) > 30) return 'Invalid expiry';
  return { email: address, role, scope, grants: grants.map((grant: GrantTarget) => ({ type: grant.type, id: grant.id.toLowerCase() })), expiresInDays: expiresInDays as number };
}

/**
 * A new single-use invite bound to one email. The token is returned once and only its sha256 is stored; nothing is sent:
 * the owner passes the link on. One live invite per space and email (an older one is revoked), none for a member.
 */
export async function createInvite(spaceId: string, actorId: string, input: InviteInput): Promise<{ invite: Awaited<ReturnType<typeof listInvites>>[number]; token: string }> {
  const token = randomBytes(32).toString('base64url');
  const id = crypto.randomUUID();
  await getDb().transaction(async (tx) => {
    await tx.select({ id: spaces.id }).from(spaces).where(eq(spaces.id, spaceId)).for('update'); // one invite change per space at a time
    const grants = await validGrantTargets(spaceId, input.grants, tx);
    if (grants.length !== input.grants.length) throw new SpaceRequestError('Unknown grant target', 400);
    const [member] = await tx.select({ userId: spaceMembers.userId }).from(spaceMembers)
      .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.email, input.email), isNull(spaceMembers.revokedAt)));
    if (member) throw new SpaceRequestError('Already a member', 409);
    const replaced = await tx.update(spaceInvites).set({ revokedAt: new Date() })
      .where(and(eq(spaceInvites.spaceId, spaceId), eq(spaceInvites.email, input.email), isNull(spaceInvites.acceptedAt), isNull(spaceInvites.revokedAt)))
      .returning({ id: spaceInvites.id });
    for (const old of replaced) await audit(tx, spaceId, actorId, 'invite.revoke', null, { inviteId: old.id, email: input.email, reason: 'replaced' });
    const expiresAt = new Date(Date.now() + input.expiresInDays * DAY);
    await tx.insert(spaceInvites).values({ id, spaceId, email: input.email, role: input.role, scope: input.scope, grants, tokenHash: hash(token), expiresAt, createdBy: actorId });
    await audit(tx, spaceId, actorId, 'invite.create', null, { inviteId: id, email: input.email, role: input.role, scope: input.scope, grants: grants.length, expiresAt });
  });
  const invite = (await listInvites(spaceId)).find((item) => item.id === id)!;
  return { invite, token };
}

/** The space's invites, newest first (never the token or its hash). */
export async function listInvites(spaceId: string, limit = 50) {
  const rows = await getDb().select({ id: spaceInvites.id, email: spaceInvites.email, role: spaceInvites.role, scope: spaceInvites.scope, grants: spaceInvites.grants,
    expiresAt: spaceInvites.expiresAt, createdAt: spaceInvites.createdAt, acceptedAt: spaceInvites.acceptedAt, revokedAt: spaceInvites.revokedAt })
    .from(spaceInvites).where(eq(spaceInvites.spaceId, spaceId)).orderBy(desc(spaceInvites.createdAt), desc(spaceInvites.id)).limit(limit);
  const now = Date.now();
  return rows.map(({ grants, ...row }) => ({ ...row, grantCount: grants.length,
    status: (row.acceptedAt ? 'accepted' : row.revokedAt ? 'revoked' : row.expiresAt.getTime() <= now ? 'expired' : 'pending') as InviteStatus }));
}

export async function revokeInvite(spaceId: string, actorId: string, id: string): Promise<void> {
  if (!uuid.test(id)) throw new SpaceRequestError('Invite not found', 404);
  await getDb().transaction(async (tx) => {
    const [row] = await tx.update(spaceInvites).set({ revokedAt: new Date() })
      .where(and(eq(spaceInvites.id, id), eq(spaceInvites.spaceId, spaceId), isNull(spaceInvites.acceptedAt), isNull(spaceInvites.revokedAt)))
      .returning({ email: spaceInvites.email });
    if (!row) throw new SpaceRequestError('Invite not found', 404);
    await audit(tx, spaceId, actorId, 'invite.revoke', null, { inviteId: id, email: row.email });
  });
}

/** Every way an invite cannot be used (unknown, used, revoked, expired, another account's) gives the same answer. */
const unusable = () => new SpaceRequestError('Invite not found', 404);

/**
 * Accepts an invite for the signed-in user, atomically: only an unused, unrevoked, unexpired invite of a live space
 * whose email is the user's email, verified by the provider (allowlisted or not). The user becomes a member with the invite's role and scope, and gets the
 * invite's grants that still exist in the space. A revoked member comes back; an active member is left as is.
 */
export async function acceptInvite(user: User, token: string): Promise<SpaceSummary> {
  if (!user.email || !user.emailVerified || !token || token.length > 200) throw unusable();
  return getDb().transaction(async (tx) => {
    const [invite] = await tx.update(spaceInvites).set({ acceptedAt: new Date(), acceptedBy: user.id })
      .where(and(eq(spaceInvites.tokenHash, hash(token)), eq(spaceInvites.email, user.email!), isNull(spaceInvites.acceptedAt), isNull(spaceInvites.revokedAt),
        gt(spaceInvites.expiresAt, sql`now()`), sql`exists (select 1 from ${spaces} where ${spaces.id} = ${spaceInvites.spaceId} and ${spaces.archivedAt} is null)`))
      .returning();
    if (!invite) throw unusable();
    const now = new Date();
    const [member] = await tx.insert(spaceMembers).values({ spaceId: invite.spaceId, userId: user.id, email: user.email!, role: invite.role, scope: invite.scope })
      .onConflictDoUpdate({ target: [spaceMembers.spaceId, spaceMembers.userId], set: { email: user.email!, role: invite.role, scope: invite.scope, revokedAt: null, createdAt: now, updatedAt: now },
        setWhere: isNotNull(spaceMembers.revokedAt) })
      .returning();
    if (!member) throw unusable(); // already an active member: the transaction rolls back and the invite stays unused
    await tx.delete(spaceGrants).where(and(eq(spaceGrants.spaceId, invite.spaceId), eq(spaceGrants.userId, user.id)));
    const grants = await validGrantTargets(invite.spaceId, invite.grants, tx);
    if (grants.length) await tx.insert(spaceGrants).values(grants.map((grant) => ({ spaceId: invite.spaceId, userId: user.id, subjectType: grant.type, subjectId: grant.id })));
    await audit(tx, invite.spaceId, user.id, 'invite.accept', user.id, { inviteId: invite.id, email: user.email, role: invite.role, scope: invite.scope, grants: grants.length });
    const [space] = await tx.select({ id: spaces.id, kind: spaces.kind, name: spaces.name }).from(spaces).where(eq(spaces.id, invite.spaceId));
    return { ...space!, role: invite.role, personal: false };
  });
}
