import { describe, expect, it } from 'vitest';
import { applyView, cleanView, emptyView, matchesFilter } from '../src/contracts/database-view.js';
import type { DatabaseProperty, DatabaseRow, PropertyValue } from '../src/contracts/databases.js';

const props: DatabaseProperty[] = [
  { id: 's', name: '상태', type: 'status', position: 0, options: [{ id: 'todo', name: '시작 전', color: 'gray', group: 'todo' }, { id: 'doing', name: '진행 중', color: 'blue', group: 'doing' }, { id: 'done', name: '완료', color: 'green', group: 'done' }] },
  { id: 'd', name: '기간', type: 'date', position: 1, options: [] },
  { id: 'n', name: '점수', type: 'number', position: 2, options: [] },
  { id: 'c', name: '확인', type: 'checkbox', position: 3, options: [] },
  { id: 't', name: '메모', type: 'text', position: 4, options: [] }
];
const row = (id: string, title: string, position: number, values: Record<string, PropertyValue> = {}): DatabaseRow => ({ id, title, icon: null, position, values, archivedAt: null, updatedAt: '' });
const rows = [
  row('r1', '배포', 0, { s: 'done', d: { start: '2026-12-10', end: '2026-12-12' }, n: 3, c: true, t: 'Alpha' }),
  row('r2', '기획', 1, { s: 'todo', d: { start: '2026-12-01', end: null }, n: 10 }),
  row('r3', '같은 제목', 2, { s: 'doing', n: 3, t: 'beta' }),
  row('r4', '같은 제목', 3, {})
];
const ids = (view = emptyView(), keep?: Set<string>) => applyView(rows, props, cleanView(view, props), keep).map((g) => [g.label, g.rows.map((r) => r.id)]);
const only = (filter: object) => ids({ ...emptyView(), filters: [filter as never] })[0]![1];

describe('database view', () => {
  it('shows every row in position order without a view', () => {
    expect(ids()).toEqual([['', ['r1', 'r2', 'r3', 'r4']]]);
  });

  it('filters by type, all filters together', () => {
    expect(only({ property: 'title', operator: 'contains', value: '제목' })).toEqual(['r3', 'r4']);
    expect(only({ property: 't', operator: 'contains', value: 'ALP' })).toEqual(['r1']);
    expect(only({ property: 't', operator: 'not_contains', value: 'alp' })).toEqual(['r2', 'r3', 'r4']);
    expect(only({ property: 't', operator: 'is_empty' })).toEqual(['r2', 'r4']);
    expect(only({ property: 'n', operator: 'gte', value: 3 })).toEqual(['r1', 'r2', 'r3']);
    expect(only({ property: 'n', operator: 'neq', value: 3 })).toEqual(['r2', 'r4']);
    expect(only({ property: 'd', operator: 'on', value: '2026-12-11' })).toEqual(['r1']); // inside the range
    expect(only({ property: 'd', operator: 'before', value: '2026-12-05' })).toEqual(['r2']);
    expect(only({ property: 's', operator: 'is_not', value: 'done' })).toEqual(['r2', 'r3', 'r4']);
    expect(only({ property: 'c', operator: 'unchecked' })).toEqual(['r2', 'r3', 'r4']);
    expect(ids({ ...emptyView(), filters: [{ property: 'n', operator: 'eq', value: 3 }, { property: 't', operator: 'is', value: 'beta' }] })[0]![1]).toEqual(['r3']);
    // A filter still waiting for its value hides nothing.
    expect(only({ property: 'title', operator: 'contains' })).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(matchesFilter(rows[3]!, { property: 'd', operator: 'after', value: '2000-01-01' })).toBe(false);
  });

  it('sorts by title, date, status order and several keys; empty values last either way, ties stay in position order', () => {
    const sort = (...sorts: [string, 'asc' | 'desc'][]) => ids({ ...emptyView(), sorts: sorts.map(([property, direction]) => ({ property, direction })) })[0]![1];
    expect(sort(['title', 'asc'])).toEqual(['r3', 'r4', 'r2', 'r1']); // 같은 제목 < 기획 < 배포 (ko collation), duplicates in position order
    expect(sort(['d', 'asc'])).toEqual(['r2', 'r1', 'r3', 'r4']);
    expect(sort(['d', 'desc'])).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(sort(['s', 'asc'])).toEqual(['r2', 'r3', 'r1', 'r4']);
    expect(sort(['s', 'desc'])).toEqual(['r1', 'r3', 'r2', 'r4']);
    expect(sort(['n', 'asc'], ['title', 'desc'])).toEqual(['r1', 'r3', 'r2', 'r4']);
  });

  it('groups by status in option order (empty last) and by checkbox; leaves out empty groups', () => {
    expect(ids({ ...emptyView(), groupBy: 's' })).toEqual([['시작 전', ['r2']], ['진행 중', ['r3']], ['완료', ['r1']], ['값 없음', ['r4']]]);
    expect(ids({ ...emptyView(), groupBy: 'c' })).toEqual([['체크됨', ['r1']], ['체크 안 됨', ['r2', 'r3', 'r4']]]);
    expect(ids({ ...emptyView(), groupBy: 's', filters: [{ property: 'n', operator: 'eq', value: 3 }] })).toEqual([['진행 중', ['r3']], ['완료', ['r1']]]);
  });

  it('keeps the rows it is told to keep even when a filter no longer holds', () => {
    const view = { ...emptyView(), filters: [{ property: 's', operator: 'is', value: 'todo' }] };
    expect(ids(view as never)[0]![1]).toEqual(['r2']);
    expect(ids(view as never, new Set(['r3']))[0]![1]).toEqual(['r2', 'r3']);
  });

  it('cleans what does not fit the properties instead of failing', () => {
    expect(cleanView(undefined, props)).toEqual(emptyView());
    expect(cleanView({ sorts: 'x', filters: [null, 1], groupBy: 5, hidden: {} }, props)).toEqual(emptyView());
    expect(cleanView({
      sorts: [{ property: 'gone', direction: 'asc' }, { property: 'n', direction: 'up' }, { property: 'n', direction: 'desc' }, { property: 'n', direction: 'asc' }],
      filters: [{ property: 't', operator: 'gt', value: 1 }, { property: 'n', operator: 'gt', value: '1' }, { property: 's', operator: 'is', value: 'nope' }, { property: 'c', operator: 'checked', value: 'x' }],
      groupBy: 't', hidden: ['n', 'n', 'gone', 'title']
    }, props)).toEqual({
      sorts: [{ property: 'n', direction: 'desc' }],
      filters: [{ property: 'n', operator: 'gt' }, { property: 's', operator: 'is' }, { property: 'c', operator: 'checked' }],
      groupBy: null, hidden: ['n']
    });
  });
});
