import type { MiddlewareHandler } from 'hono';
import { isInvitedOrMember } from './members.js';
import { type Space, spaceAuth } from './spaces.js';

/**
 * The authenticated actor. `email` (lowercase) is known for Supabase sessions (and test users given one). `guest`: not
 * on YGGDRASIL_ALLOWED_EMAILS, signed in only as an invitee or member: no personal space, no new spaces, no PATs.
 * `emailVerified`: the provider confirmed the email (Supabase email_confirmed_at); accepting any invite requires it.
 */
export type User = { id: string; email?: string; emailVerified?: true; guest?: true };
export type AppEnv = { Variables: { user: User; space: Space } };

const testOwners = new Map<string, { user: User; confirmed: boolean }>();

/** A test-only bearer token. A user with an email is admitted like a Supabase user (`confirmed` = verified email). */
export function installTestOwner(token: string, user: User, { confirmed = true }: { confirmed?: boolean } = {}): void {
  if (process.env.NODE_ENV === 'test') testOwners.set(token, { user, confirmed });
}

export async function requireUser(request: Request): Promise<User> {
  const authorization = request.headers.get('authorization');
  const token = authorization?.match(/^Bearer (.+)$/)?.[1];
  if (!token) {
    const developmentOwner = process.env.YGGDRASIL_DEV_OWNER_ID;
    if (process.env.NODE_ENV !== 'production' && developmentOwner && isUuid(developmentOwner)) {
      return { id: developmentOwner };
    }
    throw new UnauthorizedError();
  }
  const test = testOwners.get(token);
  if (test) return test.user.email ? admit(test.user.id, test.user.email, test.confirmed) : test.user;
  const development = developmentUser(token);
  if (development) return admit(development.id, development.email, true);

  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY;
  if (!url || !key) throw new UnauthorizedError();

  const response = await fetch(`${url}/auth/v1/user`, {
    headers: { apikey: key, authorization }
  });
  if (!response.ok) throw new UnauthorizedError();

  const user = (await response.json()) as { id?: unknown; email?: unknown; email_confirmed_at?: unknown };
  if (typeof user.id !== 'string' || !user.id) throw new UnauthorizedError();
  if (typeof user.email !== 'string') {
    if (!isAllowedEmail(user.email)) throw new UnauthorizedError();
    return { id: user.id };
  }
  return admit(user.id, user.email.toLowerCase(), Boolean(user.email_confirmed_at));
}

// Allowed emails sign in as before. Anyone else needs a verified email that a live invite names, or an active
// membership; they sign in as a guest. Checked on every request (no session cache): a revoke or expiry applies at once.
// Losing the last invite or membership ends sign-in (401 on every request), stricter than a 404 for one space.
async function admit(id: string, email: string, confirmed: boolean): Promise<User> {
  const verified = confirmed ? { emailVerified: true as const } : {};
  if (isAllowedEmail(email)) return { id, email, ...verified };
  if (confirmed && await isInvitedOrMember(id, email)) return { id, email, ...verified, guest: true };
  throw new UnauthorizedError();
}

// Local multi-user demos only: YGGDRASIL_DEV_USERS="token:uuid:email,…" maps bearer tokens to synthetic users, who are
// admitted exactly like verified Supabase users (allowlist, invites, guests). Ignored entirely when NODE_ENV=production.
function developmentUser(token: string): { id: string; email: string } | undefined {
  if (process.env.NODE_ENV === 'production') return undefined;
  for (const entry of (process.env.YGGDRASIL_DEV_USERS ?? '').split(',')) {
    const [key, id, email, ...rest] = entry.trim().split(':');
    if (key && key === token && id && isUuid(id) && email?.includes('@') && rest.length === 0) return { id, email: email.toLowerCase() };
  }
  return undefined;
}

// YGGDRASIL_ALLOWED_EMAILS is comma-separated and case-insensitive. An empty list denies everyone in
// production and allows any verified Supabase user elsewhere (local development).
function isAllowedEmail(email: unknown): boolean {
  const allowed = (process.env.YGGDRASIL_ALLOWED_EMAILS ?? '').split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  if (allowed.length === 0) return process.env.NODE_ENV !== 'production';
  return typeof email === 'string' && allowed.includes(email.toLowerCase());
}

export const ownerAuth: MiddlewareHandler<AppEnv> = async (context, next) => {
  try {
    context.set('user', await requireUser(context.req.raw));
  } catch (error) {
    if (error instanceof UnauthorizedError) return context.json({ error: 'Unauthorized' }, 401);
    throw error;
  }
  return spaceAuth(context, next);
};

class UnauthorizedError extends Error {}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
