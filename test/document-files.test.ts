import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/server/app.js';
import { type FileStorage, MAX_FILE_BYTES, storageFromEnv, supabaseStorage } from '../src/server/storage.js';

const auth = { authorization: 'Bearer test-owner-token' };
const other = { authorization: 'Bearer test-owner-two-token' };
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function fakeStorage() {
  const objects = new Map<string, ArrayBuffer>();
  const storage: FileStorage = {
    put: async (path, bytes) => { objects.set(path, bytes.slice().buffer); },
    get: async (path) => objects.get(path) ?? null
  };
  return { objects, storage };
}

const { objects, storage } = fakeStorage();
const app = createApp(undefined, undefined, storage);

async function newDocument() {
  const response = await app.request('/api/documents', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'With files' }) });
  return (await response.json()) as { id: string };
}

function upload(documentId: string, bytes: Uint8Array<ArrayBuffer>, mime: string, headers: Record<string, string> = auth, target = app) {
  const form = new FormData();
  form.set('file', new File([bytes], 'name', { type: mime }));
  return target.request(`/api/documents/${documentId}/files`, { method: 'POST', headers, body: form });
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('YG-114 document files', () => {
  it('stores an upload and serves it back to its owner only', async () => {
    const doc = await newDocument();
    const response = await upload(doc.id, png, 'image/png');
    expect(response.status).toBe(201);
    const file = await response.json();
    expect(file).toEqual({ id: expect.any(String), url: `/files/${file.id}`, mime: 'image/png', size: png.length });
    expect([...objects.keys()]).toContain(`00000000-0000-4000-8000-000000000001/${doc.id}/${file.id}`);

    const served = await app.request(file.url, { headers: auth });
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/png');
    expect(served.headers.get('x-content-type-options')).toBe('nosniff');
    expect(served.headers.get('cache-control')).toBe('private, no-store');
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(png);

    expect((await app.request(file.url, { headers: other })).status).toBe(404);
    expect((await app.request(file.url)).status).toBe(401);
  });

  it('refuses uploads to documents that are missing, foreign or trashed', async () => {
    const doc = await newDocument();
    expect((await upload(doc.id, png, 'image/png', other)).status).toBe(404);
    expect((await upload(crypto.randomUUID(), png, 'image/png')).status).toBe(404);
    expect((await upload('nope', png, 'image/png')).status).toBe(400);
    await app.request(`/api/documents/${doc.id}/archive`, { method: 'POST', headers: auth });
    expect((await upload(doc.id, png, 'image/png')).status).toBe(400);
  });

  it('limits type and size, and checks the content matches the declared type', async () => {
    const doc = await newDocument();
    const before = objects.size;
    expect((await upload(doc.id, new TextEncoder().encode('<svg onload=alert(1)>'), 'image/svg+xml')).status).toBe(415);
    expect((await upload(doc.id, new TextEncoder().encode('<script></script>'), 'image/png')).status).toBe(415);
    expect((await upload(doc.id, new Uint8Array(), 'image/png')).status).toBe(415);
    const big = new Uint8Array(MAX_FILE_BYTES + 1); big.set(png);
    expect((await upload(doc.id, big, 'image/png')).status).toBe(413);
    const huge = new Uint8Array(MAX_FILE_BYTES + 200_000); huge.set(png);
    expect((await upload(doc.id, huge, 'image/png')).status).toBe(413);
    expect((await app.request(`/api/documents/${doc.id}/files`, { method: 'POST', headers: auth, body: new FormData() })).status).toBe(400);
    expect(objects.size).toBe(before);
    for (const [mime, head] of [['image/jpeg', '\xff\xd8\xff\xe0'], ['image/gif', 'GIF89a'], ['image/webp', 'RIFF\0\0\0\0WEBP'], ['application/pdf', '%PDF-1.7']] as const) {
      expect((await upload(doc.id, Uint8Array.from(head, (char) => char.charCodeAt(0)), mime)).status).toBe(201);
    }
  });

  it('returns 404 for unknown, malformed or lost objects', async () => {
    const file = await (await upload((await newDocument()).id, png, 'image/png')).json();
    expect((await app.request(`/files/${crypto.randomUUID()}`, { headers: auth })).status).toBe(404);
    expect((await app.request('/files/nope', { headers: auth })).status).toBe(404);
    objects.clear();
    expect((await app.request(file.url, { headers: auth })).status).toBe(404);
  });

  it('answers 503 while storage is not configured', async () => {
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
    expect(storageFromEnv()).toBeUndefined();
    const bare = createApp();
    const doc = await newDocument();
    expect((await upload(doc.id, png, 'image/png', auth, bare)).status).toBe(503);
    const file = await (await upload(doc.id, png, 'image/png')).json();
    expect((await bare.request(file.url, { headers: auth })).status).toBe(503);
  });
});

describe('supabase storage adapter (fetch mocked)', () => {
  it('writes and reads the private bucket with the service key', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response('{}'))
      .mockResolvedValueOnce(new Response(png))
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(new Response('{"statusCode":"404"}', { status: 400 }))
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockResolvedValueOnce(new Response('', { status: 403 }));
    vi.stubGlobal('fetch', fetcher);
    vi.stubEnv('SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
    const real = storageFromEnv()!;

    await real.put('a/b/c', png, 'image/png');
    expect(fetcher).toHaveBeenCalledWith('https://example.supabase.co/storage/v1/object/document-files/a/b/c', {
      method: 'POST', headers: { apikey: 'service-key', authorization: 'Bearer service-key', 'content-type': 'image/png' }, body: png
    });
    expect(new Uint8Array((await real.get('a/b/c'))!)).toEqual(png);
    expect(await real.get('a/b/c')).toBeNull();
    expect(await real.get('a/b/c')).toBeNull();
    await expect(real.get('a/b/c')).rejects.toThrow('Storage read failed: 500');
    await expect(supabaseStorage('https://example.supabase.co', 'service-key').put('a', png, 'image/png')).rejects.toThrow('Storage write failed: 403');
  });
});

// Drizzle applies a migration only when its `when` is newer than the last applied one, so an out-of-order
// journal (parallel branches) silently skips it.
it('keeps migration timestamps increasing with their numbers', () => {
  const { entries } = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8')) as { entries: { idx: number; when: number; tag: string }[] };
  const outOfOrder = entries.filter((entry, i) => i > 0 && (entry.idx <= entries[i - 1]!.idx || entry.when <= entries[i - 1]!.when));
  expect(outOfOrder.map((entry) => entry.tag)).toEqual([]);
});

it('accepts a client-chosen file id once', async () => {
  const doc = await newDocument();
  const fileId = crypto.randomUUID();
  const send = (value: string) => {
    const form = new FormData();
    form.set('file', new File([png], 'name', { type: 'image/png' }));
    form.set('id', value);
    return app.request(`/api/documents/${doc.id}/files`, { method: 'POST', headers: auth, body: form });
  };
  expect((await (await send(fileId)).json()).url).toBe(`/files/${fileId}`);
  expect((await send(fileId)).status).toBe(400);
  expect((await send('../x')).status).toBe(400);
});

describe('YG-114 files on public share links', () => {
  const post = (path: string, body: object = {}, headers = auth) => app.request(path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const page = async (body: object, headers = auth) => (await (await post('/api/documents', body, headers)).json()) as { id: string };
  const attach = async (documentId: string, headers = auth) => (await (await upload(documentId, png, 'image/png', headers)).json()) as { id: string };
  const share = async (id: string) => ((await (await post(`/api/documents/${id}/share`)).json()) as { shareToken: string }).shareToken;

  it('serves files of the shared page and its live descendants without sign-in', async () => {
    const root = await page({ title: 'Shared' });
    const child = await page({ title: 'Child', parentId: root.id });
    const token = await share(root.id);
    for (const file of [await attach(root.id), await attach(child.id)]) {
      const served = await app.request(`/s/${token}/files/${file.id}`);
      expect(served.status).toBe(200);
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(png);
      expect(served.headers.get('content-type')).toBe('image/png');
      expect(served.headers.get('x-content-type-options')).toBe('nosniff');
      expect(served.headers.get('x-robots-tag')).toBe('noindex');
      expect(served.headers.get('cache-control')).toBe('no-store');
      expect(served.headers.get('referrer-policy')).toBe('no-referrer');
    }
  });

  it('returns 404 outside the share scope, in the trash and after revoking', async () => {
    const parent = await page({ title: 'Above' });
    const root = await page({ title: 'Root', parentId: parent.id });
    const child = await page({ title: 'Trashed', parentId: root.id });
    const token = await share(root.id);
    const status = async (fileId: string, link = token) => (await app.request(`/s/${link}/files/${fileId}`)).status;
    const above = await attach(parent.id);
    const inside = await attach(root.id);
    const trashed = await attach(child.id);
    const foreign = await attach((await page({ title: 'Foreign' }, other)).id, other);
    await post(`/api/documents/${child.id}/archive`);

    for (const id of [above.id, trashed.id, foreign.id, crypto.randomUUID(), 'nope']) expect(await status(id)).toBe(404);
    expect(await status(inside.id, 'A'.repeat(32))).toBe(404);
    expect(await status(inside.id)).toBe(200);
    expect((await createApp().request(`/s/${token}/files/${inside.id}`)).status).toBe(503);
    await app.request(`/api/documents/${root.id}/share`, { method: 'DELETE', headers: auth });
    expect(await status(inside.id)).toBe(404);
  });
});
