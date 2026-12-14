import type { DatabaseProperty, DatabaseRow, DateValue, PropertyType, PropertyValue } from './databases.js';

// A database's saved view: how its table shows the rows. It never changes the data: clearing it shows every row
// again in position order. Property keys are property ids, or 'title' for the row document's title.
export type ViewSort = { property: string; direction: 'asc' | 'desc' };
export type FilterOperator = 'contains' | 'not_contains' | 'is' | 'is_not' | 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
  | 'before' | 'after' | 'on' | 'checked' | 'unchecked' | 'is_empty' | 'is_not_empty';
/** value: text for text/title, a number for number, 'YYYY-MM-DD' for date, an option id for status/select.
 *  A filter whose operator needs a value and has none (just added, or its option was removed) is inactive. */
export type ViewFilter = { property: string; operator: FilterOperator; value?: string | number };
export type DatabaseView = { sorts: ViewSort[]; filters: ViewFilter[]; groupBy: string | null; hidden: string[] };
export type ViewGroup = { key: string | null; label: string; color?: string; rows: DatabaseRow[] };

export const emptyView = (): DatabaseView => ({ sorts: [], filters: [], groupBy: null, hidden: [] });
export const maxSorts = 3;
export const maxFilters = 10;
const empties: FilterOperator[] = ['is_empty', 'is_not_empty'];
export const operatorsFor: Record<PropertyType | 'title', FilterOperator[]> = {
  title: ['contains', 'not_contains', 'is', 'is_not', ...empties],
  text: ['contains', 'not_contains', 'is', 'is_not', ...empties],
  number: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', ...empties],
  date: ['on', 'before', 'after', ...empties],
  status: ['is', 'is_not', ...empties],
  select: ['is', 'is_not', ...empties],
  checkbox: ['checked', 'unchecked']
};
export const groupable = (property: DatabaseProperty) => property.type === 'status' || property.type === 'select' || property.type === 'checkbox';
export const needsValue = (operator: FilterOperator) => !['is_empty', 'is_not_empty', 'checked', 'unchecked'].includes(operator);
export const isEmptyView = (view: DatabaseView) => !view.sorts.length && !view.filters.length && !view.groupBy && !view.hidden.length;

/** Drops whatever no longer fits the properties (deleted, retyped, a removed option, a bad value) instead of failing:
 *  the server runs it on every read and write, the client on what it shows. */
export function cleanView(raw: unknown, properties: DatabaseProperty[]): DatabaseView {
  const input = raw && typeof raw === 'object' ? raw as Partial<Record<keyof DatabaseView, unknown>> : {};
  const byId = new Map(properties.map((property) => [property.id, property]));
  const kind = (key: unknown) => key === 'title' ? 'title' : typeof key === 'string' ? byId.get(key)?.type : undefined;
  const list = (value: unknown) => Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') as Record<string, unknown>[] : [];
  const sorts: ViewSort[] = [];
  for (const sort of list(input.sorts)) {
    if (sorts.length < maxSorts && kind(sort.property) && (sort.direction === 'asc' || sort.direction === 'desc') && !sorts.some((s) => s.property === sort.property)) {
      sorts.push({ property: sort.property as string, direction: sort.direction });
    }
  }
  const filters: ViewFilter[] = [];
  for (const filter of list(input.filters)) {
    const type = kind(filter.property);
    const operator = filter.operator as FilterOperator;
    if (filters.length >= maxFilters || !type || !operatorsFor[type].includes(operator)) continue;
    if (!needsValue(operator)) { filters.push({ property: filter.property as string, operator }); continue; }
    const value = filter.value;
    const ok = value !== '' && value !== undefined && (type === 'number' ? typeof value === 'number' && Number.isFinite(value)
      : type === 'date' ? typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
      : type === 'status' || type === 'select' ? byId.get(filter.property as string)!.options.some((option) => option.id === value)
      : typeof value === 'string' && value.length <= 2000);
    filters.push(ok ? { property: filter.property as string, operator, value: value as string | number } : { property: filter.property as string, operator });
  }
  const group = typeof input.groupBy === 'string' ? byId.get(input.groupBy) : undefined;
  const hidden = [...new Set(Array.isArray(input.hidden) ? input.hidden.filter((id): id is string => typeof id === 'string' && byId.has(id)) : [])];
  return { sorts, filters, groupBy: group && groupable(group) ? group.id : null, hidden };
}

const valueOf = (row: DatabaseRow, key: string): PropertyValue | undefined => key === 'title' ? row.title : row.values[key];
const blank = (value: PropertyValue | undefined) => value === undefined || value === '' || value === false;

export function matchesFilter(row: DatabaseRow, filter: ViewFilter): boolean {
  const value = valueOf(row, filter.property);
  const target = filter.value;
  if (needsValue(filter.operator) && target === undefined) return true; // inactive until it has a value
  switch (filter.operator) {
    case 'is_empty': return blank(value);
    case 'is_not_empty': return !blank(value);
    case 'checked': return value === true;
    case 'unchecked': return value !== true;
    case 'contains': return typeof value === 'string' && value.toLowerCase().includes(String(target).toLowerCase());
    case 'not_contains': return !(typeof value === 'string' && value.toLowerCase().includes(String(target).toLowerCase()));
    case 'is': return value === target;
    case 'is_not': return value !== target;
    case 'eq': return value === target;
    case 'neq': return value !== target;
    case 'gt': return typeof value === 'number' && value > (target as number);
    case 'gte': return typeof value === 'number' && value >= (target as number);
    case 'lt': return typeof value === 'number' && value < (target as number);
    case 'lte': return typeof value === 'number' && value <= (target as number);
  }
  const date = value as DateValue | undefined;
  if (!date?.start) return false;
  const day = target as string;
  if (filter.operator === 'before') return date.start < day;
  if (filter.operator === 'after') return date.start > day;
  return date.start <= day && day <= (date.end ?? date.start); // 'on': the day falls in the date or range
}

/** Filtered (all filters must hold), sorted and grouped rows. `keep`: row ids shown even when a filter no longer holds
 *  (the open row, the one being edited, unsaved ones), so an edit never makes the row vanish under the user. */
export function applyView(rows: DatabaseRow[], properties: DatabaseProperty[], view: DatabaseView, keep: ReadonlySet<string> = new Set()): ViewGroup[] {
  const byId = new Map(properties.map((property) => [property.id, property]));
  const shown = rows.filter((row) => keep.has(row.id) || view.filters.every((filter) => matchesFilter(row, filter)));
  const rank = (row: DatabaseRow, key: string): string | number | undefined => {
    const value = valueOf(row, key);
    const property = byId.get(key);
    if (property?.type === 'checkbox') return value === true ? 1 : 0;
    if (blank(value)) return undefined;
    if (property?.type === 'status' || property?.type === 'select') {
      const index = property.options.findIndex((option) => option.id === value);
      return index < 0 ? undefined : index;
    }
    return property?.type === 'date' ? (value as DateValue).start : value as string | number;
  };
  // Array.prototype.sort is stable: ties keep position order. Empty values go last in either direction.
  const sorted = view.sorts.length ? [...shown].sort((a, b) => {
    for (const sort of view.sorts) {
      const x = rank(a, sort.property), y = rank(b, sort.property);
      if (x === y) continue;
      if (x === undefined) return 1;
      if (y === undefined) return -1;
      const order = typeof x === 'string' ? x.localeCompare(y as string, 'ko') : x - (y as number);
      if (order) return sort.direction === 'asc' ? order : -order;
    }
    return 0;
  }) : shown;
  const group = view.groupBy ? byId.get(view.groupBy) : undefined;
  if (!group) return [{ key: null, label: '', rows: sorted }];
  if (group.type === 'checkbox') {
    return [{ key: 'true', label: '체크됨', rows: sorted.filter((row) => row.values[group.id] === true) }, { key: 'false', label: '체크 안 됨', rows: sorted.filter((row) => row.values[group.id] !== true) }]
      .filter((g) => g.rows.length);
  }
  const groups: ViewGroup[] = group.options.map((option) => ({ key: option.id, label: option.name, color: option.color, rows: sorted.filter((row) => row.values[group.id] === option.id) }));
  groups.push({ key: '', label: '값 없음', rows: sorted.filter((row) => !group.options.some((option) => option.id === row.values[group.id])) });
  return groups.filter((g) => g.rows.length);
}
