import type { DatabaseView } from './database-view.js';

// Databases inside a document. A row is a document: `DatabaseRow.id` is that document's id and its title is the
// document's title (one source). Property values are keyed by property id; a missing key means "empty".
export type PropertyType = 'text' | 'date' | 'number' | 'status' | 'select' | 'checkbox';
export type StatusGroup = 'todo' | 'doing' | 'done';
export type PropertyOption = { id: string; name: string; color: string; group?: StatusGroup };
export type DatabaseProperty = { id: string; name: string; type: PropertyType; options: PropertyOption[]; position: number };
/** 'YYYY-MM-DD'; `end` set = a range (end >= start). */
export type DateValue = { start: string; end: string | null };
/** text: string, number: number, date: DateValue, status/select: option id, checkbox: boolean. */
export type PropertyValue = string | number | boolean | DateValue;
export type DatabaseRow = { id: string; title: string; icon: string | null; position: number; values: Record<string, PropertyValue>; archivedAt: string | null; updatedAt: string };
/** `view`: the saved view, already cleaned against `properties` (see database-view.ts). */
export type Database = { id: string; documentId: string; title: string; properties: DatabaseProperty[]; rows: DatabaseRow[]; view: DatabaseView };

export const propertyTypes: PropertyType[] = ['text', 'date', 'number', 'status', 'select', 'checkbox'];
export const optionColors = ['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'] as const;
export const defaultStatusOptions = (): PropertyOption[] => [
  { id: crypto.randomUUID(), name: '시작 전', color: 'gray', group: 'todo' },
  { id: crypto.randomUUID(), name: '진행 중', color: 'blue', group: 'doing' },
  { id: crypto.randomUUID(), name: '완료', color: 'green', group: 'done' }
];
