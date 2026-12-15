// The tab's current space. A personal space has no hash prefix (old links keep working); any other space is
// `#s/<spaceId>/<app hash>` and is remembered per tab in sessionStorage, so two tabs can work in different spaces.
// The space is fixed for the page's life: switching reloads, which resets every view, cache, selection and drawer,
// and lets requests and pending saves already started finish in the space they were made in.

export type Role = 'owner' | 'editor' | 'viewer';
export type SpaceSummary = { id: string; kind: 'personal' | 'shared'; name: string; role: Role; personal: boolean };

export const SPACE_HEADER = 'X-Yggdrasil-Space';
const KEY = 'yggdrasil.space';
const PREFIX = /^#s\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/(.*))?$/i;

function stored(): string | null { try { return sessionStorage.getItem(KEY); } catch { return null; } }
function remember(id: string | null) { try { if (id) sessionStorage.setItem(KEY, id); else sessionStorage.removeItem(KEY); } catch { /* the hash still carries it */ } }

/** null = the signed-in user's personal space (no header: the server resolves it). */
function initialSpace(): string | null {
  const prefixed = location.hash.match(PREFIX)?.[1]?.toLowerCase();
  if (prefixed) return prefixed;
  // An unprefixed link is a personal-space link; a bare URL (e.g. after sign-in) keeps the tab's space.
  return location.hash.length > 1 ? null : stored();
}

export let spaceId: string | null = null;
/** The personal space's id, learned from the server's answer to /api/spaces/current in a personal tab. */
let personalId: string | null = null;

/** location.hash without the space prefix: what views route on. */
export function appHash(): string {
  const match = location.hash.match(PREFIX);
  return match ? match[2] ? `#${match[2]}` : '' : location.hash;
}

/** The URL hash for an app hash in this tab's space. Every in-app navigation goes through it. */
export function spaceHash(hash: string): string {
  return spaceId ? `#s/${spaceId}/${hash.replace(/^#/, '')}` : hash;
}

/** Replace the current history entry's hash, keeping the space prefix. */
export function replaceHash(hash: string) { history.replaceState(null, '', spaceHash(hash)); }

/** Open another space (null = personal) at its start page: a new history entry, then a reload. */
export function switchSpace(id: string | null) {
  remember(id);
  history.pushState(null, '', `${location.pathname}${location.search}${id ? `#s/${id}/` : ''}`);
  location.reload();
}

// Public, not per user or space: no header sent or checked (like the public share links).
const PUBLIC = /^\/api\/(share\/|config$|health$)/;
// User-level: answered without a space (the list and creation of the user's spaces, accepting an invite).
const SPACELESS = /^\/api\/spaces(\/invites\/accept)?$/;

// An invite link is `#invite/<token>`. The token moves to sessionStorage at once (out of the URL and history), so it
// survives the sign-in redirect in this tab, and is offered for acceptance once signed in.
const INVITE_KEY = 'yggdrasil.invite';
const INVITE = /^#invite\/([A-Za-z0-9_-]{20,200})$/;

/** Call once on load, before installSpace. */
export function takeInvite() {
  const token = location.hash.match(INVITE)?.[1];
  if (!token) return;
  try { sessionStorage.setItem(INVITE_KEY, token); } catch { /* without storage the link cannot outlive sign-in */ }
  history.replaceState(null, '', `${location.pathname}${location.search}`);
}
export function pendingInvite(): string | null { try { return sessionStorage.getItem(INVITE_KEY); } catch { return null; } }
export function clearInvite() { try { sessionStorage.removeItem(INVITE_KEY); } catch { /* nothing kept */ } }

/** Fired on any 401 from the app's API: the sign-in is gone (expired, or no longer allowed). useAuth signs out. */
export const UNAUTHORIZED = 'yggdrasil:unauthorized';

// YG-139. The user's role in this tab's space, fixed for the page (switching reloads). A viewer's views offer no
// editing (the server refuses it anyway, 403). A member's write answered 403/404 means the access is gone (revoked, or
// the item left their scope): ACCESS_LOST tells the app to say so; each editor keeps what was typed on screen.
let role: Role = 'owner';
export function setRole(value: Role) { role = value; }
export const isViewer = () => role === 'viewer';
export const isSpaceOwner = () => role === 'owner';
export const ACCESS_LOST = 'yggdrasil:access-lost';
export const ACCESS_LOST_TEXT = '접근 권한이 없어졌습니다';
/** A refused write as a member: the status says access, not a failure to retry. */
export const accessLost = (status: number | undefined) => role !== 'owner' && (status === 403 || status === 404);

/** Call once before rendering the signed-in app. */
export function installSpace() {
  spaceId = initialSpace();
  remember(spaceId);
  if (spaceId && !PREFIX.test(location.hash)) replaceHash(location.hash);
  // In-app links are written without the prefix (href="#/today"): give them this tab's prefix before they are followed,
  // copied or opened in a new tab. So an unprefixed hash arriving later is a personal-space link (or Back to one).
  const prefixLink = (event: Event) => {
    const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
    const href = link?.getAttribute('href');
    if (link && href && spaceId && !PREFIX.test(href)) link.setAttribute('href', spaceHash(href));
  };
  document.addEventListener('pointerdown', prefixLink, true);
  document.addEventListener('focusin', prefixLink, true);
  document.addEventListener('click', prefixLink, true);
  // Registered before any view's listener. A hash in another space (a link, a bookmark, Back/Forward) reloads the tab
  // into that space at that URL; views never see it.
  window.addEventListener('hashchange', (event) => {
    if (INVITE.test(location.hash)) { // an invite link opened in this tab: reload, and takeInvite offers it
      event.stopImmediatePropagation();
      return location.reload();
    }
    const target = location.hash.match(PREFIX)?.[1]?.toLowerCase() ?? null;
    if (target === spaceId) return;
    event.stopImmediatePropagation();
    remember(target);
    location.reload();
  });

  const original = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin !== location.origin || !/^\/(api|files)\//.test(url.pathname) || PUBLIC.test(url.pathname)) return original(input, init);
    const space = spaceId;
    let response: Response;
    if (space) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set(SPACE_HEADER, space);
      response = await original(input, { ...init, headers });
    } else response = await original(input, init);
    if (response.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED));
    if ((init?.method ?? 'GET') !== 'GET' && accessLost(response.status)) window.dispatchEvent(new Event(ACCESS_LOST));
    const answered = response.headers.get(SPACE_HEADER)?.toLowerCase() ?? null;
    if (!space && !personalId && url.pathname === '/api/spaces/current' && response.ok) personalId = answered;
    const expected = space ?? personalId;
    // Data is shown only when the server says it is this tab's space: a success without the header is dropped too.
    // An error (404 for a space the user cannot open, 401 …) carries no data and passes through.
    if (response.ok && !SPACELESS.test(url.pathname) ? !answered || answered !== expected : answered && expected && answered !== expected) {
      throw new TypeError('Response from another space');
    }
    return response;
  };
}
