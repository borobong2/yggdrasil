import { Fragment, useEffect, useReducer, useRef, useState } from 'react';
import type { Database, PropertyValue } from '../contracts/databases.js';
import { loadDatabase, onCellStatus, onDatabaseChanged, withUnsaved } from './database-api.js';
import { PropertyValueEditor } from './DatabaseTable.js';

type Props = {
  databaseId: string;
  rowId: string;
  auth: Parameters<typeof loadDatabase>[1];
  /** Without it the values are read only (public links). */
  onChange?: (propertyId: string, value: PropertyValue | null) => void;
  /** After every read: whether the row is still live in its table (false = deleted there, true again once restored). */
  onPresence?: (live: boolean) => void;
};

/** A row's properties, read from its database; unsaved edits (from here or its table) show on top, as in the table. */
export function RowProperties({ databaseId, rowId, auth, onChange, onPresence }: Props) {
  const [database, setDatabase] = useState<Database | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const latest = useRef({ auth, onPresence });
  latest.current = { auth, onPresence };

  useEffect(() => {
    let live = true;
    let seq = 0;
    const read = async () => {
      const mine = ++seq; // a read that started before a newer one must not land after it
      const next = await loadDatabase(databaseId, latest.current.auth).catch(() => null);
      if (!live || mine !== seq || !next) return;
      setDatabase(next);
      latest.current.onPresence?.(next.rows.some((row) => row.id === rowId));
    };
    void read();
    const stopData = onDatabaseChanged(databaseId, () => void read());
    const stopCells = onCellStatus(databaseId, redraw);
    return () => { live = false; stopData(); stopCells(); };
  }, [databaseId, rowId]);

  const row = database && (onChange ? withUnsaved(database) : database).rows.find((candidate) => candidate.id === rowId);
  if (!database || !row || !database.properties.length) return null;
  return <dl aria-label="속성" className="mt-4 grid grid-cols-[84px_minmax(0,1fr)] items-start gap-x-3 gap-y-1 border-b border-line pb-4 text-sm md:grid-cols-[minmax(96px,160px)_minmax(0,1fr)]">
    {database.properties.map((property) => <Fragment key={property.id}>
      <dt className="truncate py-1.5 text-muted">{property.name}</dt>
      <dd className="flex min-h-8 min-w-0 items-center">
        <PropertyValueEditor property={property} value={row.values[property.id]} readOnly={!onChange} autoFocus={false} onChange={(value) => onChange?.(property.id, value)} />
      </dd>
    </Fragment>)}
  </dl>;
}
