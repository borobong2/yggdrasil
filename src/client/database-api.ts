import type { Database, DatabaseRow, PropertyValue } from '../contracts/databases.js';

/** Owner requests send headers; a share token reads the public, read-only API. */
export type Auth = { headers: HeadersInit } | { shareToken: string };
const json = { 'content-type': 'application/json' };

export async function loadDatabase(id: string, auth: Auth, archived = false): Promise<Database | null> {
  const path = 'shareToken' in auth ? `/api/share/${auth.shareToken}/databases/${id}` : `/api/databases/${id}${archived ? '?archived=true' : ''}`;
  const response = await fetch(path, 'headers' in auth ? { headers: auth.headers } : {}).catch(() => null);
  return response?.ok ? response.json() : null;
}

/** Merge: only the keys sent change, `null` empties one. Notifies the tables showing this database. */
export async function updateRowValues(dbId: string, rowId: string, values: Record<string, PropertyValue | null>, auth: { headers: HeadersInit }): Promise<DatabaseRow | null> {
  const response = await send<DatabaseRow>('PATCH', `/api/databases/${dbId}/rows/${rowId}`, auth, { values });
  if (response) notifyDatabaseChanged(dbId);
  return response;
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
