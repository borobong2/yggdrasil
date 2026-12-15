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
/** The personal space's id once known: personal-space responses are checked against it. */
let personalId: string | null = null;
export function setPersonalId(id: string) { personalId = id; }

/** location.hash without the space prefix: what views route on. */
export function appHash(): string {
  const match = location.hash.match(PREFIX);
  return match ? match[2] ? `#${match[2]}` : '' : location.hash;
}

/** The URL hash for an app hash in this tab's space. */
export function spaceHash(hash: string): string {
  return spaceId ? `#s/${spaceId}/${hash.replace(/^#/, '')}` : hash;
}

/** Replace the current history entry's hash, keeping the space prefix. */
export function replaceHash(hash: string) { history.replaceState(null, '', spaceHash(hash)); }

export function switchSpace(id: string | null) {
  remember(id);
  history.pushState(null, '', `${location.pathname}${location.search}${id ? `#s/${id}/` : ''}`);
  location.reload();
}

/** Call once before rendering the signed-in app. */
export function installSpace() {
  spaceId = initialSpace();
  remember(spaceId);
  if (spaceId && !PREFIX.test(location.hash)) replaceHash(location.hash);
  // Registered before any view's listener, so views read an already normalized hash.
  window.addEventListener('hashchange', () => {
    const prefixed = location.hash.match(PREFIX)?.[1]?.toLowerCase() ?? null;
    if (prefixed && prefixed !== spaceId) return switchSpace(prefixed); // a link into another space
    if (!prefixed && spaceId) replaceHash(location.hash); // in-app navigation (href="#/today") stays in this space
  });

  const original = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin !== location.origin || !/^\/(api|files)\//.test(url.pathname) || url.pathname.startsWith('/api/share/')) return original(input, init);
    const space = spaceId;
    let response: Response;
    if (space) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set(SPACE_HEADER, space);
      response = await original(input, { ...init, headers });
    } else response = await original(input, init);
    // A response resolved in another space than this tab's is dropped, never shown.
    const answered = response.headers.get(SPACE_HEADER);
    const expected = space ?? personalId;
    if (answered && expected && answered !== expected) throw new TypeError('Response from another space');
    return response;
  };
}
