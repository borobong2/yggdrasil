// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';

const S = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ME = '33333333-3333-4333-8333-333333333333';
let seen: { path: string; headers: Headers }[] = [];
let answer: string | null = null;

beforeEach(() => {
  vi.resetModules();
  sessionStorage.clear();
  seen = []; answer = null;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ path: String(input), headers: new Headers(init?.headers) });
    return new Response('[]', { headers: answer ? { 'X-Yggdrasil-Space': answer } : {} });
  }));
});
// installSpace's window listeners outlive a test, so the hashchange test runs first (jsdom does not reload).
const load = async (url: string) => { history.replaceState(null, '', url); const space = await import('../src/client/space'); space.installSpace(); return space; };
const hashchange = (hash: string) => { history.replaceState(null, '', hash); window.dispatchEvent(new HashChangeEvent('hashchange')); };

it('follows the URL: a hash of another space (or none = personal) reloads the tab into it, keeping the destination', async () => {
  const space = await load(`/#s/${S}/`);
  expect(space.spaceHash('#/today')).toBe(`#s/${S}//today`);
  space.replaceHash('#/calendar/week/2026-12-14');
  expect(space.appHash()).toBe('#/calendar/week/2026-12-14');
  let viewSaw = 0; // a view's listener, registered after installSpace
  window.addEventListener('hashchange', () => { viewSaw++; });
  hashchange(`#s/${S}/document-abc`); // same space: a normal in-app move
  expect(viewSaw).toBe(1);
  hashchange('#document-personal'); // Back to a personal entry, or a personal bookmark opened in this tab
  expect(viewSaw).toBe(1); // the tab reloads into the personal space; views never handle it
  expect(sessionStorage.getItem('yggdrasil.space')).toBeNull();
  expect(location.hash).toBe('#document-personal');
  hashchange(`#s/${OTHER}/document-x`);
  expect(viewSaw).toBe(1);
  expect(sessionStorage.getItem('yggdrasil.space')).toBe(OTHER);
  expect(location.hash).toBe(`#s/${OTHER}/document-x`);
});

it('reads the space from the hash prefix, sends it on API calls and drops responses it cannot match to the space', async () => {
  const space = await load(`/#s/${S}/document-abc`);
  expect(space.spaceId).toBe(S);
  expect(space.appHash()).toBe('#document-abc');
  expect(sessionStorage.getItem('yggdrasil.space')).toBe(S);

  answer = S;
  await fetch('/api/documents', { headers: { authorization: 'Bearer t' } });
  expect(seen[0]!.headers.get('x-yggdrasil-space')).toBe(S);
  expect(seen[0]!.headers.get('authorization')).toBe('Bearer t');
  answer = OTHER;
  await expect(fetch('/api/documents')).rejects.toThrow('another space');
  answer = null; // fail closed: a success without the header is not shown
  await expect(fetch('/api/documents')).rejects.toThrow('another space');
  await expect(fetch('/files/x')).rejects.toThrow('another space');
  await fetch('/api/spaces'); // user-level list
  await fetch('/api/config'); await fetch('/api/share/token'); await fetch('https://elsewhere.example/api/x');
  expect(seen.slice(-3).map((call) => call.headers.get('x-yggdrasil-space'))).toEqual([null, null, null]);
});

it('treats an unprefixed link as the personal space and checks its responses against the personal space id', async () => {
  sessionStorage.setItem('yggdrasil.space', S);
  const space = await load('/#document-abc');
  expect(space.spaceId).toBeNull();
  expect(sessionStorage.getItem('yggdrasil.space')).toBeNull();
  expect(space.appHash()).toBe('#document-abc');
  answer = ME;
  await fetch('/api/spaces/current');
  expect(seen[0]!.headers.get('x-yggdrasil-space')).toBeNull();
  await fetch('/api/documents');
  answer = S;
  await expect(fetch('/api/documents')).rejects.toThrow('another space');
  answer = null;
  await expect(fetch('/api/documents')).rejects.toThrow('another space');
});

it('gives in-app links this tab\'s prefix before they are followed, and a bare URL reload stays in the space', async () => {
  await load(`/#s/${S}/`);
  const link = document.createElement('a'); link.href = '#/board'; link.textContent = 'board';
  document.body.append(link);
  link.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  expect(link.getAttribute('href')).toBe(`#s/${S}//board`);
  link.remove();
  vi.resetModules();
  const reloaded = await load('/');
  expect(reloaded.spaceId).toBe(S);
  expect(location.hash).toBe(`#s/${S}/`);
});
