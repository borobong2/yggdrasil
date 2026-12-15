import { and, asc, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Transaction } from './activity.js';
import { getDb } from './db.js';
import { spaceAudit, spaceGrants, spaceInvites, spaceMembers, spaces } from './schema.js';

/** A request the owner may not make (400), a member or invite that is not there (404), a conflict (409). */
export class SpaceRequestError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) { super(message); }
}

export type AuditKind = 'invite.create' | 'invite.revoke' | 'invite.accept' | 'member.role' | 'member.scope' | 'member.revoke';
export type Member = { userId: string; email: string; role: 'owner' | 'editor' | 'viewer'; scope: 'all' | 'selected'; createdAt: Date; grantCount: number };

export async function audit(tx: Transaction, spaceId: string, actorId: string, kind: AuditKind, targetUserId: string | null, payload: Record<string, unknown> = {}) {
  // clock_timestamp, not now(): several entries of one transaction keep their order.
  await tx.insert(spaceAudit).values({ id: crypto.randomUUID(), spaceId, actorId, kind, targetUserId, payload, createdAt: sql`clock_timestamp()` });
}

/**
 * Whether someone outside YGGDRASIL_ALLOWED_EMAILS may sign in: an active member of another user's live space, or the
 * email of an invite that can still be accepted (their own personal space, made while allowed, does not count). Checked on every request, so a revoke or an expiry shuts them out at once.
 */
export async function isInvitedOrMember(userId: string, email: string): Promise<boolean> {
  const db = getDb();
  const [member] = await db.select({ one: sql`1` }).from(spaceMembers).innerJoin(spaces, eq(spaces.id, spaceMembers.spaceId))
    .where(and(eq(spaceMembers.userId, userId), ne(spaceMembers.spaceId, userId), isNull(spaceMembers.revokedAt), isNull(spaces.archivedAt))).limit(1);
  if (member) return true;
  const [invite] = await db.select({ one: sql`1` }).from(spaceInvites).innerJoin(spaces, eq(spaces.id, spaceInvites.spaceId))
    .where(and(eq(spaceInvites.email, email), isNull(spaceInvites.acceptedAt), isNull(spaceInvites.revokedAt), gt(spaceInvites.expiresAt, sql`now()`), isNull(spaces.archivedAt))).limit(1);
  return Boolean(invite);
}

/** Active members, the owner first. */
export async function listMembers(spaceId: string): Promise<Member[]> {
  return getDb().select({
    userId: spaceMembers.userId, email: spaceMembers.email, role: spaceMembers.role, scope: spaceMembers.scope, createdAt: spaceMembers.createdAt,
    grantCount: sql<number>`(select count(*)::int from space_grants g where g.space_id = space_members.space_id and g.user_id = space_members.user_id)`
  }).from(spaceMembers).where(and(eq(spaceMembers.spaceId, spaceId), isNull(spaceMembers.revokedAt)))
    .orderBy(sql`${spaceMembers.role} = 'owner' desc`, asc(spaceMembers.createdAt), asc(spaceMembers.email));
}

/** The active, non-owner member row, locked for the change. The owner cannot be demoted or revoked (no ownership transfer). */
async function changeable(tx: Transaction, spaceId: string, userId: string) {
  const [row] = await tx.select().from(spaceMembers)
    .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, userId), isNull(spaceMembers.revokedAt))).for('update');
  if (!row) throw new SpaceRequestError('Member not found', 404);
  if (row.role === 'owner') throw new SpaceRequestError('The owner cannot be changed', 400);
  return row;
}

export async function updateMember(spaceId: string, actorId: string, userId: string, change: { role?: 'editor' | 'viewer'; scope?: 'all' | 'selected' }): Promise<void> {
  await getDb().transaction(async (tx) => {
    const row = await changeable(tx, spaceId, userId);
    const role = change.role ?? row.role;
    const scope = change.scope ?? row.scope;
    await tx.update(spaceMembers).set({ role, scope, updatedAt: new Date() }).where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, userId)));
    if (role !== row.role) await audit(tx, spaceId, actorId, 'member.role', userId, { from: row.role, to: role });
    if (scope !== row.scope) await audit(tx, spaceId, actorId, 'member.scope', userId, { from: row.scope, to: scope });
  });
}

/** Revokes a member: their next request to the space is 404. Their grants go too, so a later invite starts from nothing. */
export async function revokeMember(spaceId: string, actorId: string, userId: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    const row = await changeable(tx, spaceId, userId);
    await tx.update(spaceMembers).set({ revokedAt: new Date(), updatedAt: new Date() }).where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, userId)));
    const grants = await tx.delete(spaceGrants).where(and(eq(spaceGrants.spaceId, spaceId), eq(spaceGrants.userId, userId))).returning();
    await audit(tx, spaceId, actorId, 'member.revoke', userId, { email: row.email, role: row.role, grantsRemoved: grants.length });
  });
}

const actor = alias(spaceMembers, 'actor');
const target = alias(spaceMembers, 'target');

/** The space's change log, newest first, with the emails of the actor and the member it concerns (revoked rows keep theirs). */
export async function listAudit(spaceId: string, limit = 100) {
  return getDb().select({ id: spaceAudit.id, kind: spaceAudit.kind, actorId: spaceAudit.actorId, actorEmail: actor.email,
    targetUserId: spaceAudit.targetUserId, targetEmail: target.email, payload: spaceAudit.payload, createdAt: spaceAudit.createdAt })
    .from(spaceAudit)
    .leftJoin(actor, and(eq(actor.spaceId, spaceAudit.spaceId), eq(actor.userId, spaceAudit.actorId)))
    .leftJoin(target, and(eq(target.spaceId, spaceAudit.spaceId), eq(target.userId, spaceAudit.targetUserId)))
    .where(eq(spaceAudit.spaceId, spaceId)).orderBy(desc(spaceAudit.createdAt), desc(spaceAudit.id)).limit(limit);
}
