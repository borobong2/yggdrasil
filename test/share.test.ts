import { describe, expect, it } from 'vitest';
import pg from 'pg';
import { app } from '../src/server/app.js';
import { findSharedDocument } from '../src/server/share.js';

const headers = { authorization: 'Bearer test-owner-token', 'content-type': 'application/json' };
const other = { authorization: 'Bearer test-owner-two-token', 'content-type': 'application/json' };

const post = (path: string, body: object = {}, requestHeaders = headers) => app.request(path, { method: 'POST', headers: requestHeaders, body: JSON.stringify(body) });
const create = async (body: object, requestHeaders = headers) => (await post('/api/documents', body, requestHeaders)).json();
const share = async (id: string) => ((await (await post(`/api/documents/${id}/share`)).json()) as { shareToken: string }).shareToken;
const unshare = (id: string, requestHeaders = headers) => app.request(`/api/documents/${id}/share`, { method: 'DELETE', headers: requestHeaders });
/** Both the page and its data, with no credentials at all. */
const status = async (token: string, docId?: string) => {
  const path = `${token}${docId ? `/${docId}` : ''}`;
  const [page, data] = await Promise.all([app.request(`/s/${path}`), app.request(`/api/share/${path}`)]);
  expect(page.status).toBe(data.status);
  for (const response of [page, data]) expect(response.headers.get('x-robots-tag')).toBe('noindex');
  return data.status;
};

describe('public share links', () => {
  it('creates an unguessable token once and only for the owner', async () => {
    const doc = await create({ title: 'Share me' });
    expect(doc.shareToken).toBeNull();
    expect((await app.request(`/api/documents/${doc.id}/share`, { method: 'POST' })).status).toBe(401);
    expect((await post(`/api/documents/${doc.id}/share`, {}, other)).status).toBe(404);
    const token = await share(doc.id);
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/); // 24 random bytes = 192 bit
    expect(await share(doc.id)).toBe(token); // turning it on twice keeps the published link
    expect((await unshare(doc.id, other)).status).toBe(404);
    expect(await status(token)).toBe(200);
  });

  it('serves the page shell with noindex and no-store, without authentication', async () => {
    const token = await share((await create({ title: 'Shell' })).id);
    const page = await app.request(`/s/${token}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await page.text()).toContain('<meta name="robots" content="noindex">');
  });

  it('returns 404 for unknown, malformed and revoked tokens', async () => {
    const doc = await create({ title: 'Revoke' });
    const token = await share(doc.id);
    expect(await status('A'.repeat(32))).toBe(404);
    expect(await status('%00')).toBe(404);
    expect(await status(token, 'not-a-uuid')).toBe(404);
    expect((await unshare(doc.id)).status).toBe(200);
    expect(await status(token)).toBe(404);
    expect(await share(doc.id)).not.toBe(token); // a re-shared page gets a new link; the old one stays dead
    expect(await status(token)).toBe(404);
  });

  it('exposes the shared page and its live descendants only', async () => {
    const parent = await create({ title: 'Above' });
    const root = await create({ title: 'Root', parentId: parent.id });
    const sibling = await create({ title: 'Sibling', parentId: parent.id });
    const child = await create({ title: 'Child', parentId: root.id });
    const grandchild = await create({ title: 'Grandchild', parentId: child.id, body: 'deep' });
    const foreign = await create({ title: 'Foreign' }, other);
    const token = await share(root.id);
    await share(child.id); // a nested link of its own must not cut the outer scope short

    expect(await status(token)).toBe(200);
    expect(await status(token, root.id)).toBe(200);
    expect(await status(token, grandchild.id)).toBe(200);
    for (const id of [parent.id, sibling.id, foreign.id, crypto.randomUUID()]) expect(await status(token, id)).toBe(404);

    const view = await (await app.request(`/api/share/${token}/${grandchild.id}`)).json();
    expect(view).toEqual({ id: grandchild.id, rootId: root.id, title: 'Grandchild', icon: null, format: 'markdown', body: 'deep',
      path: [{ id: root.id, title: 'Root', icon: null }, { id: child.id, title: 'Child', icon: null }], children: [] });
    expect((await (await app.request(`/api/share/${token}`)).json())).toMatchObject({ id: root.id, path: [], children: [{ id: child.id, title: 'Child', icon: null }] });

    await post(`/api/documents/${child.id}/archive`);
    expect(await status(token, child.id)).toBe(404);
    expect(await status(token, grandchild.id)).toBe(404);
    expect((await (await app.request(`/api/share/${token}`)).json()).children).toEqual([]);
    await post(`/api/documents/${root.id}/archive`);
    expect(await status(token)).toBe(404);
  });

  it('never follows a parent link into another owner’s page', async () => {
    const root = await create({ title: 'Mine' });
    const foreign = await create({ title: 'Theirs' }, other);
    const token = await share(root.id);
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    await client.query('UPDATE documents SET parent_id = $1 WHERE id = $2', [root.id, foreign.id]); // the API forbids this
    await client.end();
    expect(await status(token, foreign.id)).toBe(404);
    expect((await (await app.request(`/api/share/${token}`)).json()).children).toEqual([]);
  });

  it('turns todo mentions and todo links into plain text', async () => {
    const issueId = crypto.randomUUID();
    const markdown = await create({ title: 'Mentions', body: `Do [@Ship it](#issue-${issueId}) and [this](#issue-${issueId}), see [site](https://example.com) <#issue-${issueId}>` });
    const html = await create({ title: 'HTML', format: 'html', body: `<a href="#issue-${issueId}">todo</a><a href="#part">part</a>` });
    const body = async (id: string) => (await (await app.request(`/api/share/${await share(id)}`)).json()).body as string;
    expect(await body(markdown.id)).toBe('Do @Ship it and this, see [site](https://example.com) <#>');
    expect(await body(html.id)).toBe('<a href="#">todo</a><a href="#part">part</a>');
  });

  it('exports one scope check for other public resources', async () => {
    const root = await create({ title: 'Scope' });
    const outside = await create({ title: 'Outside' });
    const token = await share(root.id);
    expect((await findSharedDocument(token, root.id))?.id).toBe(root.id);
    expect((await findSharedDocument(token))?.id).toBe(root.id);
    expect(await findSharedDocument(token, outside.id)).toBeNull();
  });
});
