import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { ArrowUpDown, ArrowUpRight, Calendar, CheckSquare, CircleDot, EyeOff, Hash, List, ListFilter, Plus, RotateCcw, Rows3, Table2, Trash2, Type, X } from 'lucide-react';
import { applyView, cleanView, type DatabaseView, emptyView, type FilterOperator, groupable, isEmptyView, matchesFilter, maxFilters, maxSorts, needsValue, operatorsFor, type ViewFilter } from '../contracts/database-view.js';
import { type Database, type DatabaseProperty, type DatabaseRow, optionColors, type PropertyOption, type PropertyType, propertyTypes, type PropertyValue } from '../contracts/databases.js';
import { type Auth, loadDatabase, localView, notifyDatabaseChanged, onCellStatus, onDatabaseChanged, retryUnsaved, saveView, send, unsavedCells, updateRowValue, viewLoaded, viewMark, withUnsaved } from './database-api.js';
import { isViewer } from './space.js';

// A real database table, unlike the GFM `table` block: each row is a document (title = that document's title),
// cells are typed. Clicking or Enter on a cell edits it; opening the row is the separate 열기 button or Ctrl/Cmd+Enter.
export type DatabaseTableProps = {
  databaseId: string;
  /** Owner credentials: editing is on only with these. */
  headers?: HeadersInit;
  /** Read-only public view through a share link. */
  shareToken?: string;
  onOpenRow?: (rowId: string, trigger: HTMLElement) => void;
  openRowId?: string | null;
  /** When set, title edits go here (the page's save queue) instead of a direct document PATCH. */
  onEditTitle?: (rowId: string, title: string) => void;
  /** Titles from the page's documents state win over the table's copy. */
  titles?: Record<string, string>;
};

export const typeLabels: Record<PropertyType, string> = { text: '텍스트', date: '날짜', number: '숫자', status: '상태', select: '선택', checkbox: '체크박스' };
const typeIcons: Record<PropertyType, ReactNode> = { text: <Type />, date: <Calendar />, number: <Hash />, status: <CircleDot />, select: <List />, checkbox: <CheckSquare /> };
const groupLabels = { todo: '할 일', doing: '진행 중', done: '완료' } as const;

export function DatabaseTable({ databaseId, headers, shareToken, onOpenRow, openRowId, onEditTitle, titles }: DatabaseTableProps) {
  const auth: Auth = shareToken ? { shareToken } : { headers: headers ?? {} };
  const owner = !shareToken && headers && !isViewer() ? { headers } : null; // a viewer member reads like the public link
  const [db, setDb] = useState<Database | null | undefined>(undefined);
  const [trash, setTrash] = useState<DatabaseRow[] | null>(null);
  const [editing, setEditing] = useState<{ row: string; col: string } | null>(null);
  const [menu, setMenuState] = useState<{ id: string; left: number; top: number } | null>(null);
  const [error, setError] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const loads = useRef(0);
  const showTrash = useRef(false);
  // Unsaved cell edits live in database-api (they outlive this component); redraw when their status changes.
  const [, setCellTick] = useState(0);
  // Rows edited or added here stay visible while the view stays as it is, even once a filter no longer holds for them.
  const touched = useRef(new Set<string>());
  const shownView = useRef<string | null>(null);
  useEffect(() => onCellStatus(databaseId, () => setCellTick((n) => n + 1)), [databaseId]);

  async function reload() {
    const seq = ++loads.current;
    const mark = viewMark(databaseId);
    const [live, deleted] = await Promise.all([loadDatabase(databaseId, auth), showTrash.current ? loadDatabase(databaseId, auth, true) : null]);
    if (seq !== loads.current) return; // an older answer must not overwrite a newer one
    setDb(live);
    viewLoaded(databaseId, mark);
    if (showTrash.current) setTrash(deleted?.rows ?? []);
  }
  useEffect(() => { void reload(); return onDatabaseChanged(databaseId, () => void reload()); }, [databaseId, shareToken]);

  if (db === undefined) return <p role="status" className="py-2 text-sm text-faint">데이터베이스 불러오는 중…</p>;
  if (db === null) return <p className="alert my-2">데이터베이스를 불러오지 못했습니다.</p>;

  const title = (row: DatabaseRow) => titles?.[row.id] ?? row.title;
  const failed = (message: string) => { setError(message); void reload(); };
  const done = (ok: unknown, message: string) => { if (ok === null) failed(message); else { setError(''); notifyDatabaseChanged(databaseId); } };
  const patchRow = (id: string, change: (row: DatabaseRow) => DatabaseRow) => setDb((current) => current && { ...current, rows: current.rows.map((row) => row.id === id ? change(row) : row) });
  const focusCell = (row: string, col: string) => requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-cell="${row}:${col}"]`)?.focus());
  const stopEditing = (row: string, col: string) => { setEditing(null); focusCell(row, col); };
  // Menus render outside the scrolling table (it would clip them), placed under their header button.
  const toggleMenu = (id: string, anchor: HTMLElement, width = 280) => {
    if (menu?.id === id) return setMenuState(null);
    const box = root.current!.getBoundingClientRect(), at = anchor.getBoundingClientRect();
    setMenuState({ id, left: Math.max(0, Math.min(at.left - box.left, box.width - width)), top: at.bottom - box.top + 4 });
  };
  const closeMenu = () => setMenuState(null);
  const menuProperty = menu && db.properties.find((p) => p.id === menu.id);

  const save = (rowId: string, col: string, value: PropertyValue | null) => { if (owner) { touched.current.add(rowId); void updateRowValue(databaseId, rowId, col, value, owner); } };
  const retry = () => retryUnsaved(databaseId, db.rows.map((row) => row.id));
  const unsaved = unsavedCells(databaseId).filter((cell) => cell.status === 'error');
  const isUnsaved = (rowId: string, col: string) => unsaved.some((cell) => cell.rowId === rowId && cell.propertyId === col);
  const shown = withUnsaved(db); // what the user last typed, saved or not
  // The saved view (or the one being saved) only decides what shows: rows, values and documents never change for it.
  const view = cleanView(localView(databaseId) ?? db.view, db.properties);
  // A view change, from this table or any other showing the database, applies the view to every row again.
  const viewKey = JSON.stringify(view);
  if (shownView.current !== viewKey) { if (shownView.current !== null) touched.current.clear(); shownView.current = viewKey; }
  function setView(next: DatabaseView) {
    if (!owner) return;
    void saveView(databaseId, cleanView(next, db!.properties), owner).then((saved) => { if (!saved) setError('보기 설정을 저장하지 못했습니다.'); });
  }
  const keep = new Set([...touched.current, ...unsavedCells(databaseId).map((cell) => cell.rowId), ...(openRowId ? [openRowId] : []), ...(editing ? [editing.row] : [])]);
  // Filter and sort on the title the user sees: the page's documents state (drawer edits) wins over the table's copy.
  const groups = applyView(shown.rows.map((row) => titles?.[row.id] === undefined ? row : { ...row, title: titles[row.id]! }), db.properties, view, keep);
  const outside = (row: DatabaseRow) => !view.filters.every((filter) => matchesFilter(row, filter));
  const columns = db.properties.filter((p) => !view.hidden.includes(p.id));
  const span = columns.length + (owner ? 3 : 1);
  const setValue = (row: DatabaseRow, property: DatabaseProperty, value: PropertyValue | null) => save(row.id, property.id, value);
  function setTitle(row: DatabaseRow, next: string) {
    const value = next.trim();
    if (!owner || !value || value === title(row)) return;
    if (!onEditTitle) return save(row.id, 'title', value);
    touched.current.add(row.id);
    patchRow(row.id, (current) => ({ ...current, title: value }));
    onEditTitle(row.id, value); // the page's save queue owns retries
  }
  async function addRow() {
    if (!owner) return;
    const row = await send<DatabaseRow>('POST', `/api/databases/${databaseId}/rows`, owner, {});
    if (!row) return failed('행을 추가하지 못했습니다.');
    touched.current.add(row.id);
    setDb((current) => current && { ...current, rows: [...current.rows, row] });
    setEditing({ row: row.id, col: 'title' });
    done(row, '');
  }
  async function removeRow(row: DatabaseRow) {
    if (!owner) return;
    setDb((current) => current && { ...current, rows: current.rows.filter((r) => r.id !== row.id) });
    done(await send('POST', `/api/documents/${row.id}/archive`, owner), '행을 삭제하지 못했습니다.');
  }
  async function restoreRow(row: DatabaseRow) {
    if (!owner) return;
    setTrash((current) => current && current.filter((r) => r.id !== row.id));
    done(await send('POST', `/api/documents/${row.id}/restore`, owner), '행을 복구하지 못했습니다.');
  }
  async function toggleTrash() {
    showTrash.current = !showTrash.current;
    if (!showTrash.current) return setTrash(null);
    setTrash([]);
    void reload();
  }
  const property = (method: string, path: string, body?: unknown, message = '속성을 저장하지 못했습니다.') =>
    owner && send(method, `/api/databases/${databaseId}/properties${path}`, owner, body).then((saved) => done(saved, message));

  function cellKeys(event: KeyboardEvent<HTMLElement>, row: DatabaseRow) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && onOpenRow) {
      event.preventDefault();
      const trigger = root.current?.querySelector<HTMLElement>(`[data-open-row="${row.id}"]`) ?? event.currentTarget;
      onOpenRow(row.id, trigger);
    }
  }

  const rowView = (row: DatabaseRow) => <tr key={row.id} data-row-id={row.id} data-outside-view={outside(row) || undefined} title={outside(row) ? '보기 조건에 맞지 않지만 방금 다룬 행이라 표시 중입니다' : undefined} aria-current={openRowId === row.id ? 'true' : undefined} onKeyDown={(event) => cellKeys(event, row)}>
            <th scope="row" className="db-sticky db-cell text-left font-medium" data-unsaved={isUnsaved(row.id, 'title') || undefined}>
              {editing?.row === row.id && editing.col === 'title' && owner
                ? <TextInput label="제목" initial={title(row)} selectAll onCommit={(value) => setTitle(row, value)} onDone={() => stopEditing(row.id, 'title')} />
                : <div className="flex items-center gap-1">
                  <button type="button" data-cell={`${row.id}:title`} className="db-cell-button min-w-0 flex-1 truncate" disabled={!owner && !onOpenRow}
                    onClick={() => owner ? setEditing({ row: row.id, col: 'title' }) : undefined}>
                    {row.icon && <span aria-hidden className="mr-1">{row.icon}</span>}{title(row)}</button>
                  {onOpenRow && <button type="button" data-open-row={row.id} aria-label={`${title(row)} 열기`} className="db-open" onClick={(event) => onOpenRow(row.id, event.currentTarget)}><ArrowUpRight />열기</button>}
                </div>}
            </th>
            {columns.map((p) => <td key={p.id} className="db-cell" data-unsaved={isUnsaved(row.id, p.id) || undefined}>
              {p.type === 'checkbox'
                ? <PropertyValueEditor property={p} value={row.values[p.id]} readOnly={!owner} onChange={(value) => setValue(row, p, value)} />
                : editing?.row === row.id && editing.col === p.id && owner
                  ? <PropertyValueEditor property={p} value={row.values[p.id]} autoFocus onChange={(value) => setValue(row, p, value)} onDone={() => stopEditing(row.id, p.id)} />
                  : <button type="button" data-cell={`${row.id}:${p.id}`} aria-label={`${title(row)} · ${p.name}`} className="db-cell-button w-full" disabled={!owner}
                    onClick={() => setEditing({ row: row.id, col: p.id })}><PropertyValueView property={p} value={row.values[p.id]} /></button>}
            </td>)}
            {owner && <td className="db-cell" />}
            {owner && <td className="db-cell text-center"><button type="button" aria-label={`${title(row)} 행 삭제`} className="db-row-delete" onClick={() => void removeRow(row)}><Trash2 /></button></td>}
          </tr>;

  return <div ref={root} data-database className="relative w-full min-w-0 py-1" onKeyDown={(event) => { if (event.key === 'Escape' && menu) { event.preventDefault(); closeMenu(); } }}>
    <div className="mb-1 flex items-center gap-2">
      <Table2 aria-hidden className="size-4 shrink-0 text-faint" />
      {owner
        ? <input aria-label="데이터베이스 이름" defaultValue={db.title} placeholder="제목 없는 데이터베이스" className="min-w-0 flex-1 bg-transparent text-[15px] font-semibold outline-none placeholder:text-faint"
          onBlur={(event) => { if (event.target.value.trim() !== db.title) void send('PATCH', `/api/databases/${databaseId}`, owner, { title: event.target.value }).then((saved) => done(saved, '이름을 저장하지 못했습니다.')); }}
          onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
        : <span className="min-w-0 flex-1 text-[15px] font-semibold">{db.title || '데이터베이스'}</span>}
      {owner && <button type="button" className="btn btn-ghost h-7 px-2 text-xs" aria-pressed={trash !== null} onClick={() => void toggleTrash()}><Trash2 />삭제된 행</button>}
    </div>
    {error && <p role="alert" className="alert mb-2">{error}</p>}
    {unsaved.length > 0 && <div role="alert" className="alert mb-2 flex items-center gap-2">
      <span className="flex-1">저장하지 못한 값 {unsaved.length}개 · 입력한 내용은 그대로 남아 있습니다.</span>
      <button type="button" className="btn h-7 px-2 text-xs" onClick={retry}><RotateCcw />다시 시도</button>
    </div>}
    {owner ? <div role="toolbar" aria-label="보기 설정" className="mb-1 flex flex-wrap items-center gap-1">
      {([['view:sort', '정렬', <ArrowUpDown />, view.sorts.length, 280], ['view:filter', '필터', <ListFilter />, view.filters.length, 340], ['view:group', '그룹', <Rows3 />, view.groupBy ? 1 : 0, 280], ['view:hidden', '속성', <EyeOff />, view.hidden.length, 280]] as const)
        .map(([id, label, icon, count, width]) => <button key={id} type="button" aria-haspopup="dialog" aria-expanded={menu?.id === id} data-active={count > 0 || undefined}
          className="btn btn-ghost db-view-button h-7 px-2 text-xs" onClick={(event) => toggleMenu(id, event.currentTarget, width)}>
          {icon}{label}{count > 0 && <span className="db-count">{count}</span>}</button>)}
      {!isEmptyView(view) && <button type="button" className="btn btn-ghost h-7 px-2 text-xs" onClick={() => setView(emptyView())}><RotateCcw />보기 초기화</button>}
    </div>
      : !isEmptyView(view) && <p className="mb-1 text-xs text-faint">보기: {viewSummary(view, db.properties)}</p>}
    {menu && owner && <div className="absolute z-40" style={{ left: menu.left, top: menu.top }}>
      {menu.id === 'view:sort' && <SortMenu view={view} properties={db.properties} onChange={setView} onClose={closeMenu} />}
      {menu.id === 'view:filter' && <FilterMenu view={view} properties={db.properties} onChange={setView} onClose={closeMenu} />}
      {menu.id === 'view:group' && <GroupMenu view={view} properties={db.properties} onChange={setView} onClose={closeMenu} />}
      {menu.id === 'view:hidden' && <HiddenMenu view={view} properties={db.properties} onChange={setView} onClose={closeMenu} />}
      {menu.id === 'new' && <NewProperty onClose={() => closeMenu()} create={(body) => { closeMenu(); void property('POST', '', body); }} />}
      {menuProperty && <PropertyMenu key={menuProperty.id} property={menuProperty} onClose={() => closeMenu()} save={(body) => void property('PATCH', `/${menuProperty.id}`, body)}
        remove={() => { closeMenu(); void property('DELETE', `/${menuProperty.id}`, undefined, '속성을 삭제하지 못했습니다.'); }} />}
    </div>}
    <div className="db-scroll relative overflow-x-auto rounded-md border border-line bg-surface">
      <table data-database={databaseId} className="db-table w-full border-collapse text-[14px] leading-6" aria-label={db.title || '데이터베이스'}>
        <thead>
          <tr>
            <th scope="col" className="db-sticky db-head min-w-44"><span className="db-head-button">제목</span></th>
            {columns.map((p) => <th key={p.id} scope="col" className="db-head min-w-36">
              {owner
                ? <button type="button" aria-haspopup="dialog" aria-expanded={menu?.id === p.id} className="db-head-button" onClick={(event) => toggleMenu(p.id, event.currentTarget)}>{typeIcons[p.type]}<span className="truncate">{p.name}</span></button>
                : <span className="db-head-button">{typeIcons[p.type]}<span className="truncate">{p.name}</span></span>}
            </th>)}
            {owner && <th scope="col" className="db-head w-10">
              <button type="button" aria-label="속성 추가" aria-haspopup="dialog" aria-expanded={menu?.id === 'new'} className="db-head-button" onClick={(event) => toggleMenu('new', event.currentTarget)}><Plus /></button>
            </th>}
            {owner && <th scope="col" className="db-head w-10"><span className="sr-only">행 작업</span></th>}
          </tr>
        </thead>
        <tbody>
          {groups.flatMap((group) => [
            ...(view.groupBy ? [<tr key={`group:${group.key}`} data-group={group.key} className="db-group"><th colSpan={span} scope="rowgroup" className="db-cell text-left">
              {group.color ? <span className="db-chip" data-color={group.color}>{group.label}</span> : <span className="text-sm font-medium">{group.label}</span>}
              <span className="ml-2 text-xs text-faint">{group.rows.length}</span></th></tr>] : []),
            ...group.rows.map(rowView)])}
          {!groups.some((group) => group.rows.length) && <tr><td colSpan={span} className="db-cell text-center text-sm text-faint">{db.rows.length ? '보기 조건에 맞는 행이 없습니다' : '행이 없습니다'}</td></tr>}
        </tbody>
      </table>
    </div>
    {owner && <button type="button" className="btn btn-ghost mt-1 h-7 px-2 text-sm" onClick={() => void addRow()}><Plus />새 행</button>}
    {trash && <section aria-label="삭제된 행" className="mt-2 rounded-md border border-dashed border-line p-2">
      <h4 className="mb-1 text-xs font-medium text-muted">삭제된 행</h4>
      {trash.length ? <ul className="space-y-1">{trash.map((row) => <li key={row.id} className="flex items-center gap-2 text-sm">
        <span className="min-w-0 flex-1 truncate">{row.title}</span>
        <button type="button" className="btn h-7 px-2 text-xs" aria-label={`${row.title} 복구`} onClick={() => void restoreRow(row)}><RotateCcw />복구</button>
      </li>)}</ul> : <p className="text-sm text-faint">삭제된 행이 없습니다</p>}
    </section>}
  </div>;
}

/** Display of one value; empty renders nothing. */
export function PropertyValueView({ property, value }: { property: DatabaseProperty; value: PropertyValue | undefined }) {
  if (value === undefined || value === '') return <span className="text-faint" aria-label="비어 있음" />;
  switch (property.type) {
    case 'status': case 'select': {
      const option = property.options.find((o) => o.id === value);
      return option ? <Chip option={option} /> : null;
    }
    case 'date': { const date = value as { start: string; end: string | null }; return <span className="whitespace-nowrap tabular-nums">{date.start}{date.end ? ` → ${date.end}` : ''}</span>; }
    case 'number': return <span className="tabular-nums">{(value as number).toLocaleString('ko-KR')}</span>;
    case 'checkbox': return <span>{value ? '✓' : ''}</span>;
    default: return <span className="whitespace-pre-wrap break-words">{String(value)}</span>;
  }
}

const Chip = ({ option }: { option: PropertyOption }) => <span className="db-chip" data-color={option.color}>{option.name}</span>;

type EditorProps = { property: DatabaseProperty; value: PropertyValue | undefined; onChange: (value: PropertyValue | null) => void; readOnly?: boolean;
  /** Table cells: focus on mount and report when editing ends (Enter, Escape, leaving). */
  autoFocus?: boolean; onDone?: () => void };

/** The typed input for one property value; shared by table cells and the row panel. `null` empties the value. */
export function PropertyValueEditor({ property, value, onChange, readOnly, autoFocus, onDone }: EditorProps) {
  if (property.type === 'checkbox') return <input type="checkbox" aria-label={property.name} checked={value === true} disabled={readOnly} className="size-4 accent-[var(--color-accent)]"
    onChange={(event) => onChange(event.target.checked)} />;
  if (readOnly) return <PropertyValueView property={property} value={value} />;
  const escape = (event: KeyboardEvent<HTMLElement>) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onDone?.(); } };
  switch (property.type) {
    case 'status': case 'select':
      return <select aria-label={property.name} autoFocus={autoFocus} value={typeof value === 'string' ? value : ''} className="field h-8 w-full"
        onChange={(event) => { onChange(event.target.value || null); onDone?.(); }} onBlur={onDone} onKeyDown={escape}>
        <option value="">비어 있음</option>
        {property.options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </select>;
    case 'date': return <DateInput property={property} value={value as { start: string; end: string | null } | undefined} onChange={onChange} autoFocus={autoFocus} onDone={onDone} escape={escape} />;
    case 'number': return <TextInput label={property.name} type="number" initial={typeof value === 'number' ? String(value) : ''} autoFocus={autoFocus} onDone={onDone}
      onCommit={(draft) => { if (!draft.trim()) { if (value !== undefined) onChange(null); return; } const number = Number(draft); if (Number.isFinite(number) && number !== value) onChange(number); }} />;
    default: return <TextInput label={property.name} initial={typeof value === 'string' ? value : ''} autoFocus={autoFocus} onDone={onDone}
      onCommit={(draft) => { if (draft !== (value ?? '')) onChange(draft ? draft : null); }} />;
  }
}

/** Commits on Enter or leaving; Escape drops the draft. */
function TextInput({ label, initial, type = 'text', autoFocus = true, selectAll, onCommit, onDone }: { label: string; initial: string; type?: string; autoFocus?: boolean; selectAll?: boolean; onCommit: (value: string) => void; onDone?: () => void }) {
  const [draft, setDraft] = useState(initial);
  const cancelled = useRef(false);
  useEffect(() => setDraft(initial), [initial]);
  return <input aria-label={label} type={type} value={draft} autoFocus={autoFocus} className="field h-8 w-full" step={type === 'number' ? 'any' : undefined}
    onChange={(event) => setDraft(event.target.value)} onFocus={(event) => { if (selectAll) event.currentTarget.select(); }}
    onBlur={() => { if (!cancelled.current) onCommit(draft); cancelled.current = false; onDone?.(); }}
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelled.current = true; setDraft(initial); event.currentTarget.blur(); }
    }} />;
}

function DateInput({ property, value, onChange, autoFocus, onDone, escape }: { property: DatabaseProperty; value: { start: string; end: string | null } | undefined; onChange: (value: PropertyValue | null) => void; autoFocus?: boolean; onDone?: () => void; escape: (event: KeyboardEvent<HTMLElement>) => void }) {
  const save = (start: string, end: string | null) => onChange(start ? { start, end: end && end >= start ? end : null } : null);
  return <div className="flex flex-wrap items-center gap-1" onKeyDown={escape}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onDone?.(); }}>
    <input type="date" aria-label={`${property.name} 시작`} autoFocus={autoFocus} value={value?.start ?? ''} className="field h-8 w-36" onChange={(event) => save(event.target.value, value?.end ?? null)} />
    <span aria-hidden className="text-faint">→</span>
    <input type="date" aria-label={`${property.name} 종료 (기간)`} value={value?.end ?? ''} min={value?.start} disabled={!value?.start} className="field h-8 w-36" onChange={(event) => save(value?.start ?? '', event.target.value || null)} />
  </div>;
}

function Popover({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (box.current && !box.current.contains(event.target as Node) && !(event.target as HTMLElement).closest?.('[aria-haspopup="dialog"]')) onClose(); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [onClose]);
  return <div ref={box} role="dialog" aria-label={label} className="db-popover" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
    {children}
  </div>;
}

function NewProperty({ create, onClose }: { create: (body: { name: string; type: PropertyType }) => void; onClose: () => void }) {
  const [name, setName] = useState('');
  const [type, setType] = useState<PropertyType>('text');
  return <Popover label="속성 추가" onClose={onClose}>
    <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); if (name.trim()) create({ name: name.trim(), type }); }}>
      <label className="block"><span className="label">이름</span><input autoFocus value={name} onChange={(event) => setName(event.target.value)} maxLength={100} className="field h-8 w-full" /></label>
      <label className="block"><span className="label">종류</span><TypeSelect value={type} onChange={setType} /></label>
      <button type="submit" className="btn btn-primary h-8 w-full" disabled={!name.trim()}>추가</button>
    </form>
  </Popover>;
}

function TypeSelect({ value, onChange }: { value: PropertyType; onChange: (type: PropertyType) => void }) {
  return <select value={value} onChange={(event) => onChange(event.target.value as PropertyType)} className="field h-8 w-full" aria-label="속성 종류">
    {propertyTypes.map((type) => <option key={type} value={type}>{typeLabels[type]}</option>)}
  </select>;
}

function PropertyMenu({ property, save, remove, onClose }: { property: DatabaseProperty; save: (body: Record<string, unknown>) => void; remove: () => void; onClose: () => void }) {
  const choice = property.type === 'status' || property.type === 'select';
  const setOptions = (options: PropertyOption[]) => save({ options });
  const edit = (id: string, change: Partial<PropertyOption>) => setOptions(property.options.map((o) => o.id === id ? { ...o, ...change } : o));
  return <Popover label={`${property.name} 속성`} onClose={onClose}>
    <div className="space-y-2">
      <label className="block"><span className="label">이름</span>
        <input autoFocus defaultValue={property.name} maxLength={100} className="field h-8 w-full"
          onBlur={(event) => { const name = event.target.value.trim(); if (name && name !== property.name) save({ name }); }} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} /></label>
      <label className="block"><span className="label">종류</span><TypeSelect value={property.type} onChange={(type) => save({ type })} /></label>
      <p className="text-2xs text-faint">종류를 바꾸면 이 열의 값은 비워집니다.</p>
      {choice && <fieldset className="space-y-1">
        <legend className="label">선택지</legend>
        {property.options.map((o) => <div key={o.id} className="flex items-center gap-1">
          <input aria-label="선택지 이름" defaultValue={o.name} maxLength={100} className="field h-7 min-w-0 flex-1 text-sm"
            onBlur={(event) => { const name = event.target.value.trim(); if (name && name !== o.name) edit(o.id, { name }); }} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
          <select aria-label="색" value={o.color} className="field h-7 w-20 text-xs" onChange={(event) => edit(o.id, { color: event.target.value })}>
            {optionColors.map((color) => <option key={color} value={color}>{color}</option>)}
          </select>
          {property.type === 'status' && <select aria-label="그룹" value={o.group} className="field h-7 w-20 text-xs" onChange={(event) => edit(o.id, { group: event.target.value as PropertyOption['group'] })}>
            {Object.entries(groupLabels).map(([group, label]) => <option key={group} value={group}>{label}</option>)}
          </select>}
          <button type="button" aria-label={`${o.name} 선택지 삭제`} className="btn btn-ghost h-7 px-1" disabled={property.type === 'status' && property.options.length === 1}
            onClick={() => setOptions(property.options.filter((x) => x.id !== o.id))}><X /></button>
        </div>)}
        <button type="button" className="btn btn-ghost h-7 px-2 text-xs" onClick={() => setOptions([...property.options, { id: crypto.randomUUID(), name: `선택지 ${property.options.length + 1}`, color: 'gray', ...(property.type === 'status' ? { group: 'todo' as const } : {}) }])}><Plus />선택지</button>
      </fieldset>}
      <button type="button" className="btn btn-danger h-8 w-full" onClick={remove}><Trash2 />속성 삭제</button>
    </div>
  </Popover>;
}

// View menus. Each change saves the whole view at once (database-api saveView); keys are property ids or 'title'.
type ViewMenuProps = { view: DatabaseView; properties: DatabaseProperty[]; onChange: (view: DatabaseView) => void; onClose: () => void };
const operatorLabels: Record<FilterOperator, string> = { contains: '포함', not_contains: '포함하지 않음', is: '일치', is_not: '일치하지 않음', eq: '=', neq: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤',
  before: '이전', after: '이후', on: '해당 날짜', checked: '체크됨', unchecked: '체크 안 됨', is_empty: '비어 있음', is_not_empty: '비어 있지 않음' };
const keyName = (key: string, properties: DatabaseProperty[]) => key === 'title' ? '제목' : properties.find((p) => p.id === key)?.name ?? '';
const keyType = (key: string, properties: DatabaseProperty[]) => key === 'title' ? 'title' : properties.find((p) => p.id === key)!.type;
const KeySelect = ({ label, value, properties, onChange }: { label: string; value: string; properties: DatabaseProperty[]; onChange: (key: string) => void }) =>
  <select aria-label={label} value={value} className="field h-8 min-w-0 w-full" onChange={(event) => onChange(event.target.value)}>
    <option value="title">제목</option>
    {properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
  </select>;

function viewSummary(view: DatabaseView, properties: DatabaseProperty[]): string {
  return [
    view.sorts.length && `정렬 ${view.sorts.map((sort) => `${keyName(sort.property, properties)} ${sort.direction === 'asc' ? '↑' : '↓'}`).join(', ')}`,
    view.filters.length && `필터 ${view.filters.length}개`,
    view.groupBy && `그룹 ${keyName(view.groupBy, properties)}`,
    view.hidden.length && `숨긴 속성 ${view.hidden.length}개`
  ].filter(Boolean).join(' · ');
}

function SortMenu({ view, properties, onChange, onClose }: ViewMenuProps) {
  const set = (sorts: DatabaseView['sorts']) => onChange({ ...view, sorts });
  const free = ['title', ...properties.map((p) => p.id)].find((key) => !view.sorts.some((sort) => sort.property === key));
  return <Popover label="정렬" onClose={onClose}>
    <div className="space-y-2">
      {!view.sorts.length && <p className="text-sm text-faint">정렬 없음 · 행 순서대로 표시합니다.</p>}
      {view.sorts.map((sort, index) => <div key={sort.property} className="grid grid-cols-[1fr_6rem_auto] items-center gap-1">
        <KeySelect label={`정렬 ${index + 1} 속성`} value={sort.property} properties={properties} onChange={(property) => set(view.sorts.map((s, i) => i === index ? { ...s, property } : s))} />
        <select aria-label={`정렬 ${index + 1} 방향`} value={sort.direction} className="field h-8 w-full" onChange={(event) => set(view.sorts.map((s, i) => i === index ? { ...s, direction: event.target.value as 'asc' | 'desc' } : s))}>
          <option value="asc">오름차순</option><option value="desc">내림차순</option>
        </select>
        <button type="button" aria-label={`정렬 ${index + 1} 삭제`} className="btn btn-ghost h-8 px-1" onClick={() => set(view.sorts.filter((_, i) => i !== index))}><X /></button>
      </div>)}
      <button type="button" className="btn btn-ghost h-7 px-2 text-xs" disabled={!free || view.sorts.length >= maxSorts} onClick={() => free && set([...view.sorts, { property: free, direction: 'asc' }])}><Plus />정렬 추가</button>
    </div>
  </Popover>;
}

function FilterMenu({ view, properties, onChange, onClose }: ViewMenuProps) {
  const set = (filters: ViewFilter[]) => onChange({ ...view, filters });
  const edit = (index: number, change: Partial<ViewFilter>) => set(view.filters.map((f, i) => i === index ? { ...f, ...change } : f));
  return <Popover label="필터" onClose={onClose}>
    <div className="space-y-2">
      {!view.filters.length && <p className="text-sm text-faint">필터 없음 · 모든 행을 표시합니다.</p>}
      {view.filters.length > 1 && <p className="text-2xs text-faint">모든 조건을 만족하는 행만 표시합니다.</p>}
      {view.filters.map((filter, index) => {
        const type = keyType(filter.property, properties);
        const property = properties.find((p) => p.id === filter.property);
        const label = `필터 ${index + 1}`;
        return <div key={index} className="grid grid-cols-[1fr_1fr_auto] items-center gap-1">
          <KeySelect label={`${label} 속성`} value={filter.property} properties={properties} onChange={(key) => edit(index, { property: key, operator: operatorsFor[keyType(key, properties)][0]!, value: undefined })} />
          <select aria-label={`${label} 조건`} value={filter.operator} className="field h-8 min-w-0 w-full" onChange={(event) => edit(index, { operator: event.target.value as FilterOperator, ...(needsValue(event.target.value as FilterOperator) ? {} : { value: undefined }) })}>
            {operatorsFor[type].map((operator) => <option key={operator} value={operator}>{operatorLabels[operator]}</option>)}
          </select>
          <button type="button" aria-label={`${label} 삭제`} className="btn btn-ghost h-8 px-1" onClick={() => set(view.filters.filter((_, i) => i !== index))}><X /></button>
          {needsValue(filter.operator) && <div className="col-span-3">
            {type === 'status' || type === 'select'
              ? <select aria-label={`${label} 값`} value={typeof filter.value === 'string' ? filter.value : ''} className="field h-8 w-full" onChange={(event) => edit(index, { value: event.target.value || undefined })}>
                <option value="">선택…</option>
                {property!.options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
              : type === 'date'
                ? <input type="date" aria-label={`${label} 값`} value={typeof filter.value === 'string' ? filter.value : ''} className="field h-8 w-full" onChange={(event) => edit(index, { value: event.target.value || undefined })} />
                : <TextInput key={`${filter.property}:${filter.operator}`} label={`${label} 값`} type={type === 'number' ? 'number' : 'text'} autoFocus={false} initial={filter.value === undefined ? '' : String(filter.value)}
                  onCommit={(draft) => { const value = type === 'number' ? (draft.trim() && Number.isFinite(Number(draft)) ? Number(draft) : undefined) : draft || undefined; if (value !== filter.value) edit(index, { value }); }} />}
          </div>}
        </div>;
      })}
      <button type="button" className="btn btn-ghost h-7 px-2 text-xs" disabled={view.filters.length >= maxFilters} onClick={() => set([...view.filters, { property: 'title', operator: 'contains' }])}><Plus />필터 추가</button>
    </div>
  </Popover>;
}

function GroupMenu({ view, properties, onChange, onClose }: ViewMenuProps) {
  const choices = properties.filter(groupable);
  return <Popover label="그룹" onClose={onClose}>
    <label className="block"><span className="label">그룹 기준</span>
      <select aria-label="그룹 기준" value={view.groupBy ?? ''} className="field h-8 w-full" onChange={(event) => onChange({ ...view, groupBy: event.target.value || null })}>
        <option value="">없음</option>
        {choices.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select></label>
    {!choices.length && <p className="mt-2 text-2xs text-faint">상태·선택·체크박스 속성이 있어야 그룹으로 묶을 수 있습니다.</p>}
  </Popover>;
}

function HiddenMenu({ view, properties, onChange, onClose }: ViewMenuProps) {
  return <Popover label="표시할 속성" onClose={onClose}>
    <ul className="space-y-1">
      <li><label className="flex items-center gap-2 text-sm"><input type="checkbox" checked disabled className="size-4" />제목</label></li>
      {properties.map((p) => <li key={p.id}><label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={!view.hidden.includes(p.id)} className="size-4 accent-[var(--color-accent)]"
          onChange={(event) => onChange({ ...view, hidden: event.target.checked ? view.hidden.filter((id) => id !== p.id) : [...view.hidden, p.id] })} />
        {typeIcons[p.type]}<span className="truncate">{p.name}</span></label></li>)}
    </ul>
    <p className="mt-2 text-2xs text-faint">숨긴 속성도 행을 열면 모두 보입니다.</p>
  </Popover>;
}
