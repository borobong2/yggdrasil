import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { type AppEnv, ownerAuth } from '../auth.js';
import { createDocumentFile, getDocumentFile } from '../document-files.js';
import { DocumentValidationError } from '../documents.js';
import { type FileStorage, isAllowedFile, MAX_FILE_BYTES } from '../storage.js';
import { NotFoundError } from '../work.js';
import { reads, writes } from './scope.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const unavailable = { error: 'File storage is not configured' };
const tooLarge = { error: 'File too large' };

export function registerDocumentFileRoutes(app: Hono<AppEnv>, storage?: FileStorage): void {
  app.use('/files/*', ownerAuth);

  // ownerAuth comes from the document routes' `/api/documents/*`. The extra 64 KB covers multipart framing.
  // YG-139: uploading is writing to the page; a member downloads only files of pages in scope.
  app.post('/api/documents/:id/files', writes('document'), bodyLimit({ maxSize: MAX_FILE_BYTES + 64 * 1024, onError: (c) => c.json(tooLarge, 413) }), async (c) => {
    if (!storage) return c.json(unavailable, 503);
    const id = c.req.param('id');
    const { file, id: fileId = crypto.randomUUID() } = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    if (!uuid.test(id) || typeof fileId !== 'string' || !uuid.test(fileId) || !(file instanceof File)) return c.json({ error: 'Invalid file upload' }, 400);
    if (file.size > MAX_FILE_BYTES) return c.json(tooLarge, 413);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!isAllowedFile(file.type, bytes)) return c.json({ error: 'Unsupported file type' }, 415);
    try {
      return c.json(await createDocumentFile(storage, c.get('space').id, id, fileId, file.type, bytes), 201);
    } catch (error) {
      if (error instanceof NotFoundError) return c.json({ error: 'Not found' }, 404);
      if (error instanceof DocumentValidationError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  app.get('/files/:id', reads('file'), async (c) => {
    if (!storage) return c.json(unavailable, 503);
    const id = c.req.param('id');
    const row = uuid.test(id) ? await getDocumentFile(c.get('space').id, id).catch((error) => { if (error instanceof NotFoundError) return null; throw error; }) : null;
    return sendFile(c, storage, row, 'private, no-store');
  });
}

export async function sendFile(c: Context<AppEnv>, storage: FileStorage, row: { path: string; mime: string } | null, cacheControl: string) {
  const bytes = row && await storage.get(row.path);
  if (!row || !bytes) return c.json({ error: 'Not found' }, 404);
  return c.body(bytes, 200, {
    'content-type': row.mime,
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cache-control': cacheControl
  });
}
