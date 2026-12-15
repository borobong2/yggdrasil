import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { app } from '../src/server/app.js';
import { installTestOwner } from '../src/server/auth.js';
import { SPACE_AWARE } from '../src/server/spaces.js';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const json = { 'content-type': 'application/json' };
const run = crypto.randomUUID().slice(0, 8);
const allowed = `owner-${run}@example.test`;
let previous: string | undefined;
beforeAll(() => { previous = process.env.YGGDRASIL_ALLOWED_EMAILS; process.env.YGGDRASIL_ALLOWED_EMAILS = `${allowed},other-owner-${run}@example.test,listed-${run}@example.test`; });
afterAll(async () => {
  if (previous === undefined) delete process.env.YGGDRASIL_ALLOWED_EMAILS; else process.env.YGGDRASIL_ALLOWED_EMAILS = previous;
  await pool.end();
});

type Who = { id: string; email: string; token: string };
/** A signed-in test user (admitted like a Supabase user: allowlist, then verified invite or membership). */
function user(name: string, { email = `${name}-${run}@example.test`, confirmed = true } = {}): Who {
  const who = { id: crypto.randomUUID(), email, token: `yg137-${name}-${run}` };
  installTestOwner(who.token, { id: who.id, email }, { confirmed });
  return who;
}
async function call(who: Who, path: string, { space, method = 'GET', body }: { space?: string; method?: string; body?: unknown } = {}): Promise<Response> {
  return app.request(path, { method, headers: { authorization: `Bearer ${who.token}`, ...json, ...(space ? { 'X-Yggdrasil-Space': space } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function invite(owner: Who, space: string, body: Record<string, unknown>) {
  const response = await call(owner, '/api/spaces/current/invites', { space, method: 'POST', body });
  expect(response.status).toBe(201);
  return await response.json() as { token: string; invite: { id: string; email: string; role: string; scope: string; grantCount: number; expiresAt: string; status: string } };
}
const accept = (who: Who, token: string) => call(who, '/api/spaces/invites/accept', { method: 'POST', body: { token } });
async function expectUnusable(response: Response) {
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: 'Invite not found' });
}
async function createSpace(owner: Who, name: string) {
  const response = await call(owner, '/api/spaces', { method: 'POST', body: { name } });
  expect(response.status).toBe(201);
  return (await response.json()).id as string;
}
async function createDocument(owner: Who, space: string | undefined, title: string) {
  const response = await call(owner, '/api/documents', { space, method: 'POST', body: { title } });
  expect(response.status).toBe(201);
  return (await response.json()).id as string;
}
const kinds = async (owner: Who, space: string) => (await (await call(owner, '/api/spaces/current/audit', { space })).json() as { kind: string }[]).map((row) => row.kind);

describe('space invites and members', () => {
  const owner = user('owner', { email: allowed });
  const guest = user('guest');
  const intruder = user('intruder');

  it('creates an email-bound invite with a one-time token stored only as its sha256, selected scope and 7 days by default', async () => {
    const before = Date.now();
    const { token, invite: created } = await invite(owner, owner.id, { email: `  ${guest.email.toUpperCase()} ` });
    expect(created).toMatchObject({ email: guest.email, role: 'viewer', scope: 'selected', grantCount: 0, status: 'pending' });
    const days = (Date.parse(created.expiresAt) - before) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThan(7.01);
    const { rows } = await pool.query('SELECT token_hash, grants FROM space_invites WHERE id = $1', [created.id]);
    expect(rows).toEqual([{ token_hash: createHash('sha256').update(token).digest('hex'), grants: [] }]);
    const listed = await (await call(owner, '/api/spaces/current/invites', { space: owner.id })).json();
    expect(JSON.stringify(listed)).not.toContain(token);
    expect(JSON.stringify(listed)).not.toContain(rows[0].token_hash);

    for (const bad of [{ email: 'nope' }, { email: guest.email, role: 'owner' }, { email: guest.email, scope: 'some' }, { email: guest.email, expiresInDays: 31 },
      { email: guest.email, expiresInDays: 0 }, { email: guest.email, grants: [{ type: 'issue', id: crypto.randomUUID() }] },
      { email: guest.email, grants: [{ type: 'document', id: crypto.randomUUID() }] }]) {
      expect((await call(owner, '/api/spaces/current/invites', { space: owner.id, method: 'POST', body: bad })).status).toBe(400);
    }
    const longest = await invite(owner, owner.id, { email: guest.email, expiresInDays: 30, role: 'editor' });
    expect((Date.parse(longest.invite.expiresAt) - before) / 86_400_000).toBeGreaterThan(29.99);
    // One live invite per space and email: the earlier one is revoked and can no longer be used.
    const states = await (await call(owner, '/api/spaces/current/invites', { space: owner.id })).json() as { id: string; status: string }[];
    expect(states.find((row) => row.id === created.id)?.status).toBe('revoked');
    expect(states.find((row) => row.id === longest.invite.id)?.status).toBe('pending');
    expect(states.filter((row) => row.status === 'pending')).toHaveLength(1);
    await expectUnusable(await accept(guest, token));
    expect(await kinds(owner, owner.id)).toEqual(expect.arrayContaining(['invite.create', 'invite.revoke']));
    await call(owner, `/api/spaces/current/invites/${longest.invite.id}`, { space: owner.id, method: 'DELETE' });
  });

  it('admits outside the allowlist only a verified invitee or member, who gets no personal space, new spaces or PATs', async () => {
    const stranger = user('stranger');
    expect((await call(stranger, '/api/spaces')).status).toBe(401);
    const unverified = user('unverified', { confirmed: false });
    await invite(owner, owner.id, { email: unverified.email });
    expect((await call(unverified, '/api/spaces')).status).toBe(401);

    const { token } = await invite(owner, owner.id, { email: guest.email });
    // Invited, not yet a member: can sign in, list (no) spaces and accept; nothing else.
    expect(await (await call(guest, '/api/spaces')).json()).toEqual([]);
    expect((await call(guest, '/api/spaces/current')).status).toBe(404);
    expect((await call(guest, '/api/documents')).status).toBe(404);
    expect((await call(guest, '/api/pats')).status).toBe(404);
    expect((await call(guest, '/api/pats', { method: 'POST', body: { label: 'x' } })).status).toBe(404);
    expect((await call(guest, '/api/spaces', { method: 'POST', body: { name: 'mine' } })).status).toBe(403);
    expect((await pool.query('SELECT 1 FROM spaces WHERE id = $1', [guest.id])).rowCount).toBe(0);

    // Another account (allowlisted or invited elsewhere) cannot use it; the error says nothing more.
    expect((await accept(intruder, token)).status).toBe(401); // neither allowlisted nor invited: not signed in at all
    const otherOwner = user('other', { email: `other-owner-${run}@example.test` });
    await expectUnusable(await accept(otherOwner, token));
    await expectUnusable(await accept(guest, 'made-up'));

    const accepted = await accept(guest, token);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ id: owner.id, kind: 'personal', name: '개인 공간', role: 'viewer', personal: false });
    // First entry as a member: the list has the space, its header resolves, the role is shown.
    expect(await (await call(guest, '/api/spaces')).json()).toEqual([{ id: owner.id, kind: 'personal', name: '개인 공간', role: 'viewer', personal: false }]);
    const current = await call(guest, '/api/spaces/current', { space: owner.id });
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({ id: owner.id, role: 'viewer', personal: false });
    // The invite's scope (selected, nothing granted) opens no data (YG-139); personal-only routes and member management stay closed.
    const documents = await call(guest, '/api/documents', { space: owner.id });
    expect([documents.status, await documents.json()]).toEqual([200, []]);
    for (const path of ['/api/captures', '/api/pats', '/api/spaces/current/members', '/api/spaces/current/invites', '/api/spaces/current/audit']) {
      expect((await call(guest, path, { space: owner.id })).status).toBe(404);
    }
    expect((await call(guest, `/api/spaces/current/members/${guest.id}`, { space: owner.id, method: 'PATCH', body: { role: 'editor' } })).status).toBe(404);
    // The handlers check ownership themselves: opening their routes to members in SPACE_AWARE still leaves them 404.
    const routes = [...SPACE_AWARE.keys()].filter((route) => route.includes('/api/spaces/current/'));
    expect(routes).toHaveLength(7);
    for (const route of routes) SPACE_AWARE.set(route, 'member');
    try {
      for (const path of ['/api/spaces/current/members', '/api/spaces/current/invites', '/api/spaces/current/audit']) expect((await call(guest, path, { space: owner.id })).status).toBe(404);
      expect((await call(guest, '/api/spaces/current/invites', { space: owner.id, method: 'POST', body: { email: 'x@example.test' } })).status).toBe(404);
      expect((await call(guest, `/api/spaces/current/members/${guest.id}`, { space: owner.id, method: 'PATCH', body: { role: 'editor' } })).status).toBe(404);
    } finally { for (const route of routes) SPACE_AWARE.set(route, 'owner'); }
    expect((await call(guest, `/api/documents/${crypto.randomUUID()}/share`, { space: owner.id, method: 'POST' })).status).toBe(404);
    // Used once: the same token, by anyone, is the same error.
    await expectUnusable(await accept(guest, token));
    expect((await pool.query('SELECT accepted_by FROM space_invites WHERE token_hash = $1', [createHash('sha256').update(token).digest('hex')])).rows).toEqual([{ accepted_by: guest.id }]);
    // Already a member: a new invite for that email is refused (change the role instead).
    expect((await call(owner, '/api/spaces/current/invites', { space: owner.id, method: 'POST', body: { email: guest.email } })).status).toBe(409);
    // The owner's own email is a member too.
    expect((await call(owner, '/api/spaces/current/invites', { space: owner.id, method: 'POST', body: { email: owner.email } })).status).toBe(409);
  });

  it('refuses expired and revoked invites with the same error', async () => {
    const late = user('late');
    const expired = await invite(owner, owner.id, { email: late.email });
    await pool.query("UPDATE space_invites SET expires_at = now() - interval '1 second' WHERE id = $1", [expired.invite.id]);
    expect((await call(late, '/api/spaces')).status).toBe(401); // nothing left to admit them
    const elsewhere = await invite(owner, await createSpace(owner, `elsewhere ${run}`), { email: late.email }); // signed in again by another invite
    await expectUnusable(await accept(late, expired.token)); // expired, not yet replaced
    await call(owner, `/api/spaces/current/invites/${elsewhere.invite.id}`, { space: (await pool.query('SELECT space_id FROM space_invites WHERE id = $1', [elsewhere.invite.id])).rows[0].space_id, method: 'DELETE' });
    const revoked = await invite(owner, owner.id, { email: late.email });
    expect((await call(owner, `/api/spaces/current/invites/${revoked.invite.id}`, { space: owner.id, method: 'DELETE' })).status).toBe(204);
    expect((await call(owner, `/api/spaces/current/invites/${revoked.invite.id}`, { space: owner.id, method: 'DELETE' })).status).toBe(404);
    const live = await invite(owner, owner.id, { email: late.email });
    await expectUnusable(await accept(late, expired.token));
    await expectUnusable(await accept(late, revoked.token));
    expect((await accept(late, live.token)).status).toBe(200);
  });

  it('accepts a token once even when two requests race', async () => {
    const racer = user('racer');
    const { token } = await invite(owner, owner.id, { email: racer.email });
    const statuses = (await Promise.all([accept(racer, token), accept(racer, token), accept(racer, token)])).map((response) => response.status).sort();
    expect(statuses).toEqual([200, 404, 404]);
    expect((await pool.query("SELECT 1 FROM space_audit WHERE space_id = $1 AND target_user_id = $2 AND kind = 'invite.accept'", [owner.id, racer.id])).rowCount).toBe(1);
  });

  it('changes roles and scope, never the owner, and revokes at once with grants removed; a new invite starts from its own grants', async () => {
    const space = await createSpace(owner, `team ${run}`);
    const docA = await createDocument(owner, space, 'granted A');
    const docB = await createDocument(owner, space, 'granted B');
    const elsewhere = await createDocument(owner, undefined, 'personal');
    expect((await call(owner, '/api/spaces/current/invites', { space, method: 'POST', body: { email: guest.email, grants: [{ type: 'document', id: elsewhere }] } })).status).toBe(400);
    const first = await invite(owner, space, { email: guest.email, role: 'editor', grants: [{ type: 'document', id: docA }, { type: 'document', id: docB }] });
    expect(first.invite.grantCount).toBe(2);
    // A granted document removed before acceptance is not copied.
    await pool.query('UPDATE documents SET archived_at = now() WHERE id = $1', [docB]);
    expect((await accept(guest, first.token)).status).toBe(200);
    const grants = async () => (await pool.query('SELECT subject_type, subject_id FROM space_grants WHERE space_id = $1 AND user_id = $2', [space, guest.id])).rows;
    expect(await grants()).toEqual([{ subject_type: 'document', subject_id: docA }]);

    const members = await (await call(owner, '/api/spaces/current/members', { space })).json() as { userId: string; email: string; role: string; scope: string; grantCount: number }[];
    expect(members.map(({ userId, email, role, scope, grantCount }) => ({ userId, email, role, scope, grantCount }))).toEqual([
      { userId: owner.id, email: owner.email, role: 'owner', scope: 'all', grantCount: 0 },
      { userId: guest.id, email: guest.email, role: 'editor', scope: 'selected', grantCount: 1 }]);

    const patch = (userId: string, body: unknown) => call(owner, `/api/spaces/current/members/${userId}`, { space, method: 'PATCH', body });
    expect((await patch(guest.id, { role: 'viewer', scope: 'all' })).status).toBe(200);
    expect((await call(guest, '/api/spaces/current', { space }).then((r) => r.json() as Promise<unknown>))).toMatchObject({ role: 'viewer' });
    expect((await patch(guest.id, { role: 'owner' })).status).toBe(400);
    expect((await patch(owner.id, { role: 'viewer' })).status).toBe(400);
    expect((await call(owner, `/api/spaces/current/members/${owner.id}`, { space, method: 'DELETE' })).status).toBe(400);
    expect((await patch(crypto.randomUUID(), { role: 'viewer' })).status).toBe(404);
    expect((await call(owner, '/api/spaces/current', { space }).then((r) => r.json() as Promise<unknown>))).toMatchObject({ role: 'owner' });

    expect((await call(owner, `/api/spaces/current/members/${guest.id}`, { space, method: 'DELETE' })).status).toBe(204);
    expect((await call(guest, '/api/spaces/current', { space })).status).toBe(404);
    expect(await grants()).toEqual([]);
    expect((await call(owner, `/api/spaces/current/members/${guest.id}`, { space, method: 'DELETE' })).status).toBe(404);
    // Revoked here, still a member of the owner's personal space: still signed in, but this space is gone.
    expect((await call(guest, '/api/spaces').then((r) => r.json() as Promise<unknown>) as { id: string }[]).map((row) => row.id)).toEqual([owner.id]);

    const second = await invite(owner, space, { email: guest.email });
    expect((await accept(guest, second.token)).status).toBe(200);
    expect(await grants()).toEqual([]);
    expect((await call(guest, '/api/spaces/current', { space }).then((r) => r.json() as Promise<unknown>))).toMatchObject({ role: 'viewer' });

    const audit = await (await call(owner, '/api/spaces/current/audit', { space })).json() as { kind: string; actorEmail: string | null; targetEmail: string | null; payload: Record<string, unknown> }[];
    expect(audit.map((row) => row.kind)).toEqual(['invite.accept', 'invite.create', 'member.revoke', 'member.scope', 'member.role', 'invite.accept', 'invite.create']);
    expect(audit.find((row) => row.kind === 'member.revoke')).toMatchObject({ actorEmail: owner.email, targetEmail: guest.email, payload: { grantsRemoved: 1 } });
    expect(audit.find((row) => row.kind === 'member.role')).toMatchObject({ payload: { from: 'editor', to: 'viewer' } });
  });

  // Contract v1.2: outside the allowlist, losing the last membership (and having no live invite) ends sign-in: every
  // request is 401, stricter than a 404 for one space. Whoever stays signed in gets 404 for the revoked space (below).
  it('ends sign-in (401) for a guest whose last membership is revoked', async () => {
    const leaver = user('leaver');
    const { token } = await invite(owner, owner.id, { email: leaver.email });
    expect((await accept(leaver, token)).status).toBe(200);
    expect((await call(leaver, '/api/spaces')).status).toBe(200);
    expect((await call(owner, `/api/spaces/current/members/${leaver.id}`, { space: owner.id, method: 'DELETE' })).status).toBe(204);
    expect((await call(leaver, '/api/spaces')).status).toBe(401);
    expect((await call(leaver, '/api/spaces/current', { space: owner.id })).status).toBe(401);
  });

  describe('through Supabase', () => {
    afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
    const supabase = (body: Record<string, unknown>) => {
      vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co');
      vi.stubEnv('SUPABASE_ANON_KEY', 'test-anon-key');
      vi.stubGlobal('fetch', vi.fn(async () => Response.json(body)));
      return app.request('/api/spaces', { headers: { authorization: 'Bearer supabase-access-token' } });
    };
    it('admits an invited email only once Supabase has verified it, and an allowlisted one as before', async () => {
      const email = `supa-${run}@example.test`;
      const id = crypto.randomUUID();
      expect((await supabase({ id, email, email_confirmed_at: '2026-12-01T00:00:00Z' })).status).toBe(401);
      await invite(owner, owner.id, { email });
      expect((await supabase({ id, email: email.toUpperCase() })).status).toBe(401);
      const admitted = await supabase({ id, email: email.toUpperCase(), email_confirmed_at: '2026-12-01T00:00:00Z' });
      expect(admitted.status).toBe(200);
      expect(fetch).toHaveBeenCalledTimes(1); // one sign-in check per request
      expect(await admitted.json()).toEqual([]);
      expect((await supabase({ id: crypto.randomUUID(), email: allowed })).status).toBe(200);
    });
  });

  it('answers 404 for the revoked space to whoever stays signed in (allowlisted, or with another membership)', async () => {
    const listed = user('listed', { email: `listed-${run}@example.test` });
    const space = await createSpace(owner, `revoked ${run}`);
    const { token } = await invite(owner, space, { email: listed.email, role: 'editor' });
    expect((await accept(listed, token)).status).toBe(200);
    expect((await call(listed, '/api/spaces/current', { space })).status).toBe(200);
    expect((await call(owner, `/api/spaces/current/members/${listed.id}`, { space, method: 'DELETE' })).status).toBe(204);
    for (const [method, path] of [['GET', '/api/spaces/current'], ['GET', '/api/documents'], ['POST', '/api/documents']]) {
      expect((await call(listed, path, { space, method, body: method === 'POST' ? { title: 'after revoke' } : undefined })).status).toBe(404);
    }
    const spaces = await (await call(listed, '/api/spaces')).json() as { id: string }[];
    expect(spaces.map((row) => row.id)).toEqual([listed.id]); // still signed in, own personal space only
    expect((await pool.query('SELECT 1 FROM documents WHERE owner_id = $1', [space])).rowCount).toBe(0);
  });

  it('requires a verified email to accept, allowlisted or not; the invite is untouched until then', async () => {
    const email = `listed-${run}@example.test`;
    const unverified = { id: crypto.randomUUID(), email, token: `yg137-unverified-listed-${run}` };
    installTestOwner(unverified.token, { id: unverified.id, email }, { confirmed: false });
    const space = await createSpace(owner, `verify ${run}`);
    const created = await invite(owner, space, { email });
    expect((await call(unverified, '/api/spaces')).status).toBe(200); // the allowlist still signs them in
    await expectUnusable(await accept(unverified, created.token));
    expect((await pool.query('SELECT accepted_at, accepted_by, revoked_at FROM space_invites WHERE id = $1', [created.invite.id])).rows)
      .toEqual([{ accepted_at: null, accepted_by: null, revoked_at: null }]);
    expect((await pool.query('SELECT 1 FROM space_members WHERE space_id = $1 AND user_id = $2', [space, unverified.id])).rowCount).toBe(0);
    expect(await kinds(owner, space)).toEqual(['invite.create']);
    const verified = { ...unverified, token: `yg137-verified-listed-${run}` };
    installTestOwner(verified.token, { id: verified.id, email });
    expect((await accept(verified, created.token)).status).toBe(200);
    expect(await kinds(owner, space)).toEqual(['invite.accept', 'invite.create']);
  });

  it('refuses invites to an archived space', async () => {
    const space = await createSpace(owner, `archived ${run}`);
    const late = user('archived');
    const { token } = await invite(owner, space, { email: late.email });
    await pool.query('UPDATE spaces SET archived_at = now() WHERE id = $1', [space]);
    expect((await call(late, '/api/spaces')).status).toBe(401);
    await expectUnusable(await accept(owner, token));
  });

  it('keeps a guest out of a personal space made while they were allowlisted', async () => {
    const former = user('former');
    // While allowlisted (as if YGGDRASIL_ALLOWED_EMAILS named them), their personal space was made.
    await pool.query("INSERT INTO spaces (id, kind, name, created_by) VALUES ($1, 'personal', '개인 공간', $1)", [former.id]);
    await pool.query("INSERT INTO space_members (space_id, user_id, email, role, scope) VALUES ($1, $1, $2, 'owner', 'all')", [former.id, former.email]);
    expect((await call(former, '/api/spaces')).status).toBe(401); // their own space does not admit them
    const { token } = await invite(owner, owner.id, { email: former.email });
    expect((await call(former, '/api/spaces')).status).toBe(200); // an invite does, as a guest …
    expect(await (await call(former, '/api/spaces')).json()).toEqual([]); // … to whom that space is not open
    expect((await call(former, '/api/spaces/current')).status).toBe(404);
    expect((await call(former, '/api/documents')).status).toBe(404);
    expect((await accept(former, token)).status).toBe(200);
  });
});
