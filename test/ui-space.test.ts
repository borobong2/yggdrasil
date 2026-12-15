// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';

const S = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
let seen: Headers[] = [];
let answer: string | null = null;

beforeEach(() => {
  vi.resetModules();
  sessionStorage.clear();
  seen = []; answer = null;
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Headers(init?.headers));
    return new Response('[]', { headers: answer ? { 'X-Yggdrasil-Space': answer } : {} });
  }));
});
const load = async (url: string) => { history.replaceState(null, '', url); const space = await import('../src/client/space'); space.installSpace(); return space; };
const flush = () => new Promise((done) => setTimeout(done, 0));

it('reads the space from the hash prefix, sends it on API calls and drops responses from another space', async () => {
  const space = await load(`/#s/${S}/document-abc`);
  expect(space.spaceId).toBe(S);
  expect(space.appHash()).toBe('#document-abc');
  expect(sessionStorage.getItem('yggdrasil.space')).toBe(S);

  answer = S;
  await fetch('/api/documents', { headers: { authorization: 'Bearer t' } });
  expect(seen[0]!.get('x-yggdrasil-space')).toBe(S);
  expect(seen[0]!.get('authorization')).toBe('Bearer t');
  answer = OTHER;
  await expect(fetch('/api/documents')).rejects.toThrow('another space');
  answer = null;
  await fetch('https://elsewhere.example/api/x');
  await fetch('/api/share/token');
  expect(seen.slice(-2).map((headers) => headers.get('x-yggdrasil-space'))).toEqual([null, null]);
});

it('keeps in-app navigation in the space, and a reload of a bare URL stays in it', async () => {
  const space = await load(`/#s/${S}/`);
  location.hash = '#/today';
  await flush();
  expect(location.hash).toBe(`#s/${S}//today`);
  expect(space.appHash()).toBe('#/today');
  space.replaceHash('#/calendar/week/2026-12-14');
  expect(location.hash).toBe(`#s/${S}//calendar/week/2026-12-14`);
  expect(space.appHash()).toBe('#/calendar/week/2026-12-14');

  vi.resetModules();
  const reloaded = await load('/');
  expect(reloaded.spaceId).toBe(S);
  expect(location.hash).toBe(`#s/${S}/`);
});

it('treats an unprefixed link as the personal space: no header, and old links keep working', async () => {
  sessionStorage.setItem('yggdrasil.space', S);
  const space = await load('/#document-abc');
  expect(space.spaceId).toBeNull();
  expect(sessionStorage.getItem('yggdrasil.space')).toBeNull();
  expect(space.appHash()).toBe('#document-abc');
  await fetch('/api/documents');
  expect(seen[0]!.get('x-yggdrasil-space')).toBeNull();
  // Once the personal space id is known, a response resolved elsewhere is dropped too.
  space.setPersonalId(OTHER);
  answer = S;
  await expect(fetch('/api/documents')).rejects.toThrow('another space');
});
