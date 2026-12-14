import { readFile } from 'node:fs/promises';
import type { Context, Hono } from 'hono';
import type { AppEnv } from '../auth.js';
import { getSharedDatabase } from '../databases.js';
import { getSharedFile } from '../document-files.js';
import { findSharedDocument, getSharedView } from '../share.js';
import type { FileStorage } from '../storage.js';
import { sendFile } from './document-files.js';

// Anonymous on purpose (YG-113): the token in the URL is the only credential. Read-only.
export function registerShareRoutes(app: Hono<AppEnv>, storage?: FileStorage): void {
  // YG-114: only files that belong to a page inside this link's scope.
  app.get('/s/:token/files/:id', async (c) => {
    guard(c);
    if (!storage) return c.json({ error: 'File storage is not configured' }, 503);
    return sendFile(c, storage, await getSharedFile(c.req.param('token'), c.req.param('id')), 'no-store');
  });
  app.get('/api/share/:token/databases/:id', async (c) => {
    guard(c);
    const found = await getSharedDatabase(c.req.param('token'), c.req.param('id'));
    return found ? c.json(found) : c.json({ error: 'Not found' }, 404);
  });
  app.get('/api/share/:token/:docId?', async (c) => {
    guard(c);
    const view = await getSharedView(c.req.param('token'), c.req.param('docId'));
    return view ? c.json(view) : c.json({ error: 'Not found' }, 404);
  });
  // The page itself is the SPA shell (main.tsx renders the public view for /s/), with a real 404 status.
  app.get('/s/:token/:docId?', async (c) => {
    guard(c);
    const found = await findSharedDocument(c.req.param('token'), c.req.param('docId'));
    const shell = await readFile('dist/client/index.html', 'utf8').catch(() => readFile('index.html', 'utf8'));
    return c.html(shell.replace('<head>', '<head>\n    <meta name="robots" content="noindex">'), found ? 200 : 404);
  });
}

// no-store: turning sharing off must take effect on the next request.
function guard(c: Context<AppEnv>) {
  c.header('X-Robots-Tag', 'noindex');
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
}
