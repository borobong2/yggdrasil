import type { DatabaseView } from '../contracts/database-view.js';
import type { Database, DatabaseRow, PropertyValue } from '../contracts/databases.js';

/** Owner requests send headers; a share token reads the public, read-only API. */
export type Auth = { headers: HeadersInit } | { shareToken: string };
const json = { 'content-type': 'application/json' };

export async function loadDatabase(id: string, auth: Auth, archived = false): Promise<Database | null> {
  const path = 'shareToken' in auth ? `/api/share/${auth.shareToken}/databases/${id}` : `/api/databases/${id}${archived ? '?archived=true' : ''}`;
  const response = await fetch(path, 'headers' in auth ? { headers: auth.headers } : {}).catch(() => null);
  return response?.ok ? response.json() : null;
}

const rowChains = new Map<string, Promise<unknown>>();
/**
 * Merge: only the keys sent change, `null` empties one. Notifies the tables showing this database.
 * Calls for one row go out one at a time, in call order, whoever makes them (table or row panel): a slow earlier
 * request can never land after a newer one.
 */
export function updateRowValues(dbId: string, rowId: string, values: Record<string, PropertyValue | null>, auth: { headers: HeadersInit }): Promise<DatabaseRow | null> {
  const key = `${dbId}:${rowId}`;
  const run = (rowChains.get(key) ?? Promise.resolve()).catch(() => {}).then(() => send<DatabaseRow>('PATCH', `/api/databases/${dbId}/rows/${rowId}`, auth, { values }));
  rowChains.set(key, run);
  return run.then((response) => {
    if (rowChains.get(key) === run) rowChains.delete(key);
    if (response) notifyDatabaseChanged(dbId);
    return response;
  }, () => { if (rowChains.get(key) === run) rowChains.delete(key); return null; });
}

/** Owner-only JSON request; null on any failure. */
export async function send<T = unknown>(method: string, path: string, auth: { headers: HeadersInit }, body?: unknown): Promise<T | null> {
  const response = await fetch(path, { method, headers: { ...auth.headers as Record<string, string>, ...json }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).catch(() => null);
  return response?.ok ? response.json() : null;
}

const listeners = new Map<string, Set<() => void>>();
export function notifyDatabaseChanged(dbId: string): void { for (const listener of listeners.get(dbId) ?? []) listener(); }
export function onDatabaseChanged(dbId: string, listener: () => void): () => void {
  const set = listeners.get(dbId) ?? new Set();
  listeners.set(dbId, set.add(listener));
  return () => { set.delete(listener); };
}

/**
 * One cell edit (`propertyId` = a property id, or 'title' for the row's document title) not yet confirmed.
 * `error` = the last attempt failed; the value stays until a retry or a newer edit of the cell saves.
 */
export type CellSave = { databaseId: string; rowId: string; propertyId: string; value: PropertyValue | null; status: 'pending' | 'error' };
// Module-level on purpose: edits outlive the table that made them (page switches, table and row panel both open).
const cells = new Map<string, CellSave>();
const cellChains = new Map<string, Promise<unknown>>();
const cellAuth = new Map<string, { headers: HeadersInit }>();
const cellListeners = new Map<string, Set<() => void>>();
const cellsChanged = (dbId: string) => { for (const listener of cellListeners.get(dbId) ?? []) listener(); };

/**
 * Save one cell. Per (row, property) one request at a time and only the latest value is sent, so the last edit
 * is what the server keeps whichever component made it. Resolves true when this value (or a newer one) saved.
 */
export function updateRowValue(dbId: string, rowId: string, propertyId: string, value: PropertyValue | null, auth: { headers: HeadersInit }): Promise<boolean> {
  const key = `${dbId}:${rowId}:${propertyId}`;
  const cell: CellSave = { databaseId: dbId, rowId, propertyId, value, status: 'pending' };
  cells.set(key, cell);
  cellAuth.set(dbId, auth);
  cellsChanged(dbId);
  const run = (cellChains.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    if (cells.get(key) !== cell) return true; // superseded before it went out: the newer value goes instead
    const saved = propertyId === 'title'
      ? await send('PATCH', `/api/documents/${rowId}`, auth, { title: value })
      : await updateRowValues(dbId, rowId, { [propertyId]: value }, auth);
    return saved !== null;
  }).catch(() => false);
  cellChains.set(key, run);
  return run.then((saved) => {
    if (cellChains.get(key) === run) cellChains.delete(key);
    if (cells.get(key) !== cell) return saved; // a newer edit of this cell decides
    if (saved) cells.delete(key); else cell.status = 'error';
    cellsChanged(dbId);
    if (saved && propertyId === 'title') notifyDatabaseChanged(dbId);
    return saved;
  });
}

/** Edits of this database not yet saved (pending and failed). */
export const unsavedCells = (dbId: string): CellSave[] => [...cells.values()].filter((cell) => cell.databaseId === dbId);

/** Sends every failed edit of this database again; `liveRowIds` drops edits of rows that are gone. */
export function retryUnsaved(dbId: string, liveRowIds?: string[]): void {
  const auth = cellAuth.get(dbId);
  for (const [key, cell] of cells) {
    if (cell.databaseId !== dbId || cell.status !== 'error') continue;
    if (!auth || liveRowIds && !liveRowIds.includes(cell.rowId)) { cells.delete(key); continue; }
    void updateRowValue(dbId, cell.rowId, cell.propertyId, cell.value, auth);
  }
  cellsChanged(dbId);
}

/** Pending/failed status changes of this database's cells. */
export function onCellStatus(dbId: string, listener: () => void): () => void {
  const set = cellListeners.get(dbId) ?? new Set();
  cellListeners.set(dbId, set.add(listener));
  return () => { set.delete(listener); };
}

/** The database as the user last typed it: unsaved edits on top of what the server returned. */
export function withUnsaved(db: Database): Database {
  const mine = unsavedCells(db.id);
  if (!mine.length) return db;
  return { ...db, rows: db.rows.map((row) => mine.filter((cell) => cell.rowId === row.id).reduce((next, cell) => {
    if (cell.propertyId === 'title') return { ...next, title: String(cell.value) };
    const values = { ...next.values };
    if (cell.value === null) delete values[cell.propertyId]; else values[cell.propertyId] = cell.value;
    return { ...next, values };
  }, row)) };
}

// The view being saved, per database: shown instead of the server's copy from the change until a load after it lands.
// One PATCH at a time and only the latest view goes out (last write wins); status listeners hear every change.
const views = new Map<string, { view: DatabaseView; done: boolean }>();
const viewChains = new Map<string, Promise<unknown>>();

/** Saves the whole view. Resolves false when it failed: the view then falls back to the server's. */
export function saveView(dbId: string, view: DatabaseView, auth: { headers: HeadersInit }): Promise<boolean> {
  const entry = { view, done: false };
  views.set(dbId, entry);
  cellsChanged(dbId);
  const run = (viewChains.get(dbId) ?? Promise.resolve()).catch(() => {}).then(async () => {
    if (views.get(dbId) !== entry) return true; // superseded before it went out
    return (await send('PATCH', `/api/databases/${dbId}`, auth, { view })) !== null;
  }).catch(() => false);
  viewChains.set(dbId, run);
  return run.then((saved) => {
    if (viewChains.get(dbId) === run) viewChains.delete(dbId);
    if (views.get(dbId) !== entry) return saved;
    if (saved) entry.done = true; else views.delete(dbId);
    cellsChanged(dbId);
    notifyDatabaseChanged(dbId);
    return saved;
  });
}

/** The view to show over the server's, while one is being saved or until a fresh load has it. */
export const localView = (dbId: string): DatabaseView | undefined => views.get(dbId)?.view;
/** Call before loading the database, and pass the result to viewLoaded once the load is in: a load that started
 *  after the save landed carries it (or a newer one), so the local copy goes; an earlier load keeps it. */
export const viewMark = (dbId: string): object | undefined => views.get(dbId)?.done ? views.get(dbId) : undefined;
export function viewLoaded(dbId: string, mark: object | undefined): void { if (mark && views.get(dbId) === mark) views.delete(dbId); }
