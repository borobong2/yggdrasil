import { Fragment, useEffect, useRef, useState } from 'react';
import type { Database, PropertyValue } from '../contracts/databases.js';
import { loadDatabase, onDatabaseChanged } from './database-api.js';
import { PropertyValueEditor } from './DatabaseTable.js';

type Props = {
  databaseId: string;
  rowId: string;
  auth: Parameters<typeof loadDatabase>[1];
  /** Without it the values are read only (public links). */
  onChange?: (propertyId: string, value: PropertyValue | null) => void;
  /** True while an edit of that property is not yet confirmed by the server: the local value is shown meanwhile. */
  isPending?: (propertyId: string) => boolean;
  /** The row left the table (deleted there); the panel should close. */
  onGone?: () => void;
};

/** A row's properties, read from its database and saved through the caller (the workspace's one save queue). */
export function RowProperties({ databaseId, rowId, auth, onChange, isPending, onGone }: Props) {
  const [database, setDatabase] = useState<Database | null>(null);
  const [local, setLocal] = useState<Record<string, PropertyValue | null>>({});
  const latest = useRef({ auth, isPending, onGone });
  latest.current = { auth, isPending, onGone };

  useEffect(() => {
    let live = true;
    let seq = 0;
    const read = async () => {
      const mine = ++seq; // a read that started before a newer one must not land after it
      const next = await loadDatabase(databaseId, latest.current.auth).catch(() => null);
      if (!live || mine !== seq || !next) return;
      setDatabase(next);
      if (!next.rows.some((row) => row.id === rowId)) return latest.current.onGone?.();
      // Confirmed edits now come from the server (so a later change in the table shows); unconfirmed ones stay.
      setLocal((current) => Object.fromEntries(Object.entries(current).filter(([id]) => latest.current.isPending?.(id))));
    };
    void read();
    const stop = onDatabaseChanged(databaseId, () => void read());
    return () => { live = false; stop(); };
  }, [databaseId, rowId]);

  const row = database?.rows.find((candidate) => candidate.id === rowId);
  if (!database || !row || !database.properties.length) return null;
  return <dl aria-label="속성" className="mt-4 grid grid-cols-[84px_minmax(0,1fr)] md:grid-cols-[minmax(96px,160px)_minmax(0,1fr)] items-start gap-x-3 gap-y-1 border-b border-line pb-4 text-sm">
    {database.properties.map((property) => <Fragment key={property.id}>
      <dt className="truncate py-1.5 text-muted">{property.name}</dt>
      <dd className="flex min-h-8 min-w-0 items-center">
        <PropertyValueEditor property={property} value={property.id in local ? local[property.id] ?? undefined : row.values[property.id]} readOnly={!onChange} autoFocus={false}
          onChange={(value) => { setLocal((current) => ({ ...current, [property.id]: value })); onChange?.(property.id, value); }} />
      </dd>
    </Fragment>)}
  </dl>;
}
