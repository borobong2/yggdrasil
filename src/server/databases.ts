import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { cleanView, maxFilters, maxSorts } from '../contracts/database-view.js';
import { type Database, type DatabaseProperty, type DatabaseRow, defaultStatusOptions, optionColors, type PropertyOption, type PropertyType, propertyTypes, type PropertyValue } from '../contracts/databases.js';
import { getDb } from './db.js';
import { createDocument, DocumentValidationError, getDocument } from './documents.js';
import { databaseProperties, databaseRows, databases, documents } from './schema.js';
import { findSharedDocument } from './share.js';
import { NotFoundError } from './work.js';

const db = getDb();

const name = z.string().trim().min(1).max(100);
const option = z.object({ id: z.string().min(1).max(64), name, color: z.enum(optionColors), group: z.enum(['todo', 'doing', 'done']).optional() }).strict();
const options = z.array(option).max(100).refine((list) => new Set(list.map((item) => item.id)).size === list.length, 'Duplicate option id');
const day = z.iso.date();
const valueSchemas: Record<PropertyType, (property: DatabaseProperty) => z.ZodType<PropertyValue>> = {
  text: () => z.string().max(2000),
  number: () => z.number().finite(),
  checkbox: () => z.boolean(),
  date: () => z.object({ start: day, end: day.nullable() }).strict().refine((value) => !value.end || value.end >= value.start, 'End before start'),
  select: (property) => z.string().refine((id) => property.options.some((item) => item.id === id), 'Unknown option'),
  status: (property) => z.string().refine((id) => property.options.some((item) => item.id === id), 'Unknown option')
};

/** `id`, optional, is the caller's: sending the same one again for the same page returns that database instead of
 *  making a second (a script whose reply was lost retries safely). Taken by anything else, it is refused. */
export async function createDatabase(ownerId: string, documentId: string, title = '', id: unknown = crypto.randomUUID()): Promise<Database> {
  if (!z.uuid().safeParse(documentId).success || !z.uuid().safeParse(id).success) throw new DocumentValidationError('Invalid ID');
  if ((await getDocument(ownerId, documentId)).archivedAt) throw new DocumentValidationError('Archived document');
  await db.insert(databases).values({ id: id as string, ownerId, documentId, title }).onConflictDoNothing();
  const row = (await db.select().from(databases).where(eq(databases.id, id as string)).limit(1))[0]!;
  if (row.ownerId !== ownerId || row.documentId !== documentId) throw new DocumentValidationError('Duplicate database id');
  return getDatabase(ownerId, row.id);
}

/** Live rows in order; `archived` lists the deleted rows instead (restore them through the document). */
export async function getDatabase(ownerId: string, id: string, archived = false): Promise<Database> {
  const base = await databaseRow(ownerId, id);
  const properties = (await db.select().from(databaseProperties).where(eq(databaseProperties.databaseId, id)).orderBy(asc(databaseProperties.position), asc(databaseProperties.id))).map(property);
  const rows = await db.select({ row: databaseRows, doc: documents }).from(databaseRows).innerJoin(documents, eq(databaseRows.documentId, documents.id))
    .where(and(eq(databaseRows.databaseId, id), eq(documents.ownerId, ownerId), archived ? isNotNull(documents.archivedAt) : isNull(documents.archivedAt)))
    .orderBy(asc(databaseRows.position), asc(documents.createdAt), asc(documents.id));
  return { id, documentId: base.documentId, title: base.title, properties, rows: rows.map(({ row, doc }) => rowOf(row, doc)), view: cleanView(base.view, properties) };
}

const key = z.string().min(1).max(64);
const viewShape = z.object({
  sorts: z.array(z.object({ property: key, direction: z.enum(['asc', 'desc']) }).strict()).max(maxSorts),
  filters: z.array(z.object({ property: key, operator: z.string().max(32), value: z.union([z.string().max(2000), z.number().finite()]).optional() }).strict()).max(maxFilters),
  groupBy: key.nullable(),
  hidden: z.array(key).max(200)
}).strict();

/** `title` and/or `view`. A whole view replaces the saved one (last write wins); references that do not fit the
 *  properties are dropped, a malformed view is refused. */
export async function updateDatabase(ownerId: string, id: string, input: Record<string, unknown>): Promise<Database> {
  const parsed = z.object({ title: z.string().trim().max(200).optional(), view: viewShape.optional() }).safeParse(input);
  if (!parsed.success || (parsed.data.title === undefined && !parsed.data.view)) throw new DocumentValidationError(parsed.success || parsed.error.issues[0]?.path[0] !== 'view' ? 'Invalid database' : 'Invalid view');
  await databaseRow(ownerId, id);
  const { title, view } = parsed.data;
  const properties = view ? (await db.select().from(databaseProperties).where(eq(databaseProperties.databaseId, id))).map(property) : [];
  await db.update(databases).set({ ...(title !== undefined && { title }), ...(view && { view: cleanView(view, properties) }) })
    .where(and(eq(databases.id, id), eq(databases.ownerId, ownerId)));
  return getDatabase(ownerId, id);
}

export async function createProperty(ownerId: string, databaseId: string, input: Record<string, unknown>): Promise<DatabaseProperty> {
  await databaseRow(ownerId, databaseId);
  const parsed = z.object({ name, type: z.enum(propertyTypes), options: options.optional() }).strict().safeParse(input);
  if (!parsed.success) throw new DocumentValidationError('Invalid property');
  const { type } = parsed.data;
  const list = type === 'status' ? checkStatus(parsed.data.options ?? defaultStatusOptions()) : type === 'select' ? parsed.data.options ?? [] : [];
  const [{ next }] = await db.select({ next: sql<number>`coalesce(max(${databaseProperties.position}), -1)::int + 1` }).from(databaseProperties).where(eq(databaseProperties.databaseId, databaseId));
  return property((await db.insert(databaseProperties).values({ id: crypto.randomUUID(), databaseId, name: parsed.data.name, type, options: list, position: next }).returning())[0]!);
}

/** A type change empties that property in every row; dropping an option empties the rows that used it. */
export async function updateProperty(ownerId: string, databaseId: string, id: string, input: Record<string, unknown>): Promise<DatabaseProperty> {
  await databaseRow(ownerId, databaseId);
  const current = await propertyRow(databaseId, id);
  const parsed = z.object({ name: name.optional(), type: z.enum(propertyTypes).optional(), options: options.optional(), position: z.number().int().min(0).optional() }).strict()
    .refine((value) => Object.keys(value).length > 0).safeParse(input);
  if (!parsed.success) throw new DocumentValidationError('Invalid property');
  const type = parsed.data.type ?? current.type;
  const typeChanged = type !== current.type;
  let list = parsed.data.options ?? (typeChanged ? (type === 'status' ? defaultStatusOptions() : []) : current.options);
  if (type === 'status') list = checkStatus(list);
  if (type !== 'status' && type !== 'select') list = [];
  return db.transaction(async (tx) => {
    const updated = (await tx.update(databaseProperties).set({ ...(parsed.data.name ? { name: parsed.data.name } : {}), type, options: list, ...(parsed.data.position !== undefined ? { position: parsed.data.position } : {}) })
      .where(eq(databaseProperties.id, id)).returning())[0]!;
    if (typeChanged) await tx.execute(sql`UPDATE database_rows SET "values" = "values" - ${id}::text WHERE database_id = ${databaseId}`);
    else if (type === 'status' || type === 'select') {
      await tx.execute(sql`UPDATE database_rows SET "values" = "values" - ${id}::text WHERE database_id = ${databaseId} AND "values" ? ${id}::text
        AND NOT ("values" ->> ${id}::text = ANY(${textArray(list.map((item) => item.id))}))`);
    }
    return property(updated);
  });
}

export async function deleteProperty(ownerId: string, databaseId: string, id: string): Promise<{ ok: true }> {
  await databaseRow(ownerId, databaseId);
  await propertyRow(databaseId, id);
  await db.transaction(async (tx) => {
    await tx.delete(databaseProperties).where(eq(databaseProperties.id, id));
    await tx.execute(sql`UPDATE database_rows SET "values" = "values" - ${id}::text WHERE database_id = ${databaseId}`);
  });
  return { ok: true };
}

/** The row's page is a child of the host page, so sharing, trash and attachments follow the host. */
export async function createRow(ownerId: string, databaseId: string, input: Record<string, unknown>): Promise<DatabaseRow> {
  const base = await databaseRow(ownerId, databaseId);
  const title = input.title === undefined ? '제목 없음' : z.string().trim().min(1).max(200).safeParse(input.title).data;
  if (!title) throw new DocumentValidationError('Invalid row');
  const { set } = await checkValues(databaseId, input.values ?? {});
  // One transaction: a failed row insert must not leave a stray child page.
  const id = await db.transaction(async (tx) => {
    const doc = await createDocument(ownerId, title, '', base.documentId, null, 'markdown', tx);
    const [{ next }] = await tx.select({ next: sql<number>`coalesce(max(${databaseRows.position}), -1)::int + 1` }).from(databaseRows).where(eq(databaseRows.databaseId, databaseId));
    await tx.insert(databaseRows).values({ documentId: doc.id, databaseId, position: next, values: set });
    return doc.id;
  });
  return getRow(ownerId, databaseId, id);
}

/** Merge: only the keys sent change; `null` empties one. Title and body go through the document itself. */
export async function updateRowValues(ownerId: string, databaseId: string, rowId: string, values: unknown): Promise<DatabaseRow> {
  await databaseRow(ownerId, databaseId);
  const current = await getRow(ownerId, databaseId, rowId);
  if (current.archivedAt) throw new DocumentValidationError('Archived row');
  const { set, unset } = await checkValues(databaseId, values);
  if (!Object.keys(set).length && !unset.length) throw new DocumentValidationError('Invalid values');
  await db.execute(sql`UPDATE database_rows SET "values" = ("values" || ${JSON.stringify(set)}::jsonb) - ${textArray(unset)} WHERE document_id = ${rowId} AND database_id = ${databaseId}`);
  await db.update(documents).set({ updatedAt: new Date() }).where(and(eq(documents.id, rowId), eq(documents.ownerId, ownerId)));
  return getRow(ownerId, databaseId, rowId);
}

/** Anonymous read: only when the database's host page is inside the link's scope. Live rows only. */
export async function getSharedDatabase(token: string, id: string): Promise<Database | null> {
  if (!z.uuid().safeParse(id).success) return null;
  const base = (await db.select().from(databases).where(eq(databases.id, id)).limit(1))[0];
  if (!base) return null;
  const page = await findSharedDocument(token, base.documentId);
  return page?.ownerId === base.ownerId ? getDatabase(base.ownerId, id) : null;
}

async function getRow(ownerId: string, databaseId: string, rowId: string): Promise<DatabaseRow> {
  const found = (await db.select({ row: databaseRows, doc: documents }).from(databaseRows).innerJoin(documents, eq(databaseRows.documentId, documents.id))
    .where(and(eq(databaseRows.documentId, rowId), eq(databaseRows.databaseId, databaseId), eq(documents.ownerId, ownerId))).limit(1))[0];
  if (!found) throw new NotFoundError();
  return rowOf(found.row, found.doc);
}

async function checkValues(databaseId: string, input: unknown): Promise<{ set: Record<string, PropertyValue>; unset: string[] }> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new DocumentValidationError('Invalid values');
  const properties = new Map((await db.select().from(databaseProperties).where(eq(databaseProperties.databaseId, databaseId))).map((row) => [row.id, property(row)]));
  const set: Record<string, PropertyValue> = {};
  const unset: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    const target = properties.get(key);
    if (!target) throw new DocumentValidationError('Unknown property');
    if (value === null) { unset.push(key); continue; }
    const parsed = valueSchemas[target.type](target).safeParse(value);
    if (!parsed.success) throw new DocumentValidationError(`Invalid ${target.type} value`);
    set[key] = parsed.data;
  }
  return { set, unset };
}

// drizzle's sql`` spreads a JS array into a value list, so arrays travel as one JSON parameter.
const textArray = (items: string[]) => sql`ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(items)}::jsonb))`;

function checkStatus(list: PropertyOption[]): PropertyOption[] {
  if (!list.length || list.some((item) => !item.group)) throw new DocumentValidationError('Status options need a group');
  return list;
}

async function databaseRow(ownerId: string, id: string) {
  const row = z.uuid().safeParse(id).success ? (await db.select().from(databases).where(and(eq(databases.id, id), eq(databases.ownerId, ownerId))).limit(1))[0] : undefined;
  if (!row) throw new NotFoundError();
  return row;
}

async function propertyRow(databaseId: string, id: string) {
  const row = z.uuid().safeParse(id).success ? (await db.select().from(databaseProperties).where(and(eq(databaseProperties.id, id), eq(databaseProperties.databaseId, databaseId))).limit(1))[0] : undefined;
  if (!row) throw new NotFoundError();
  return property(row);
}

function property(row: typeof databaseProperties.$inferSelect): DatabaseProperty {
  return { id: row.id, name: row.name, type: row.type, options: row.options, position: row.position };
}

function rowOf(row: typeof databaseRows.$inferSelect, doc: typeof documents.$inferSelect): DatabaseRow {
  return { id: doc.id, title: doc.title, icon: doc.icon, position: row.position, values: row.values as Record<string, PropertyValue>, archivedAt: doc.archivedAt?.toISOString() ?? null, updatedAt: doc.updatedAt.toISOString() };
}
