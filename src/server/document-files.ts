import { and, eq } from 'drizzle-orm';
import { getDb } from './db.js';
import { DocumentValidationError, getDocument } from './documents.js';
import { documentFiles } from './schema.js';
import type { FileStorage } from './storage.js';
import { NotFoundError } from './work.js';

const db = getDb();

export async function createDocumentFile(storage: FileStorage, ownerId: string, documentId: string, id: string, mime: string, bytes: Uint8Array<ArrayBuffer>) {
  if ((await getDocument(ownerId, documentId)).archivedAt) throw new DocumentValidationError('Archived document');
  // The client picks the id; refuse a reused one before it can reach storage.
  if ((await db.select({ id: documentFiles.id }).from(documentFiles).where(eq(documentFiles.id, id)).limit(1))[0]) throw new DocumentValidationError('Duplicate file id');
  const path = `${ownerId}/${documentId}/${id}`;
  // Object first: a failed insert leaves an unreferenced object, never a row pointing at nothing.
  await storage.put(path, bytes, mime);
  await db.insert(documentFiles).values({ id, ownerId, documentId, path, mime, size: bytes.length });
  return { id, url: `/files/${id}`, mime, size: bytes.length };
}

export async function getDocumentFile(ownerId: string, id: string) {
  const row = (await db.select().from(documentFiles).where(and(eq(documentFiles.id, id), eq(documentFiles.ownerId, ownerId))).limit(1))[0];
  if (!row) throw new NotFoundError();
  return row;
}
