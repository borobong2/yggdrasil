// Pairs the rows of a Notion database CSV with the row pages of its export, failing closed.
//
// A row's identity is its title plus every property value. A Notion id in a cell is never used: the CSV does not
// hold a row's own id, so any id there is a relation to some other page. A row is tied to a page only when the page's
// title (file name or heading) matches and its property block equals the row's cells, column by column, and no
// other row ties to the same page. Everything else is ambiguous, and the caller writes nothing of it.
// Kept for the database migration; scripts/import-notion.ts skips databases and does not call it.

export type RowPage = {
  /** Title from the file name, without the Notion id. */
  fileTitle: string;
  /** The page's markdown, or undefined when it is not read (excluded pages, so a folder and a zip agree). */
  text?: string;
  excluded: boolean;
};

export type RowMatch = {
  /** Index into pages of the one page this row is surely tied to. */
  page?: number;
  /** Pages the row's title points at, whether or not one was confirmed. */
  candidates: number[];
  /** True: neither tied to a page nor surely a CSV-only row. Nothing of it may be written. */
  ambiguous: boolean;
};

const norm = (value: string) => value.normalize('NFC').replace(/\s+/g, ' ').trim();
// Notion drops these characters from file names, so a title from a file name still matches its CSV cell.
export const rowKey = (title: string) => norm(title).replace(/[/\\:*?"<>|]/g, '').replace(/\s+/g, ' ').trim();

/** The heading and the "Column: value" lines under it, for the CSV's own columns only. */
export function readRowPage(text: string, columns: string[]): { heading?: string; props: Map<string, string> } {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const heading = lines[0]?.match(/^# (.*)/)?.[1];
  const names = new Set(columns.map(norm));
  const props = new Map<string, string>();
  let i = heading === undefined ? 0 : 1;
  while (i < lines.length && !lines[i]!.trim()) i++;
  for (; i < lines.length; i++) {
    const m = lines[i]!.match(/^([^:]+):\s?(.*)$/);
    if (!m || !names.has(norm(m[1]!)) || props.has(norm(m[1]!))) break;
    props.set(norm(m[1]!), norm(m[2]!));
  }
  return { heading, props };
}

export function matchRows(header: string[], rows: string[][], pages: RowPage[]): RowMatch[] {
  const columns = header.slice(1);
  const read = pages.map((p) => (p.text === undefined ? undefined : readRowPage(p.text, columns)));
  // An unread page is known by its file name only.
  const keys = pages.map((p, i) => new Set([rowKey(p.fileTitle), ...(read[i]?.heading !== undefined ? [rowKey(read[i]!.heading!)] : [])]));
  const same = (cells: string[], i: number) => {
    const props = read[i]?.props;
    return !!props && columns.every((c, j) => (props.get(norm(c)) ?? '') === norm(cells[j + 1] ?? ''));
  };
  const found = rows.map((cells) => {
    const key = rowKey(cells[0] ?? '');
    const candidates = pages.flatMap((_, i) => (keys[i]!.has(key) ? [i] : []));
    // An excluded candidate is unread, so it cannot be told apart from the others: the row is not trusted.
    const full = candidates.some((i) => pages[i]!.excluded) ? [] : candidates.filter((i) => same(cells, i));
    return { candidates, full };
  });
  const claims = new Map<number, number>();
  for (const { full } of found) for (const i of full) claims.set(i, (claims.get(i) ?? 0) + 1);
  // An excluded page is unread, and its file name may name a different row than its own: it could be any row
  // without a confirmed page, so while one is there no such row is trusted.
  const loose = pages.some((p) => p.excluded);
  return found.map(({ candidates, full }) => {
    if (full.length === 1 && claims.get(full[0]!) === 1) return { page: full[0], candidates, ambiguous: false };
    return { candidates, ambiguous: candidates.length > 0 || loose };
  });
}
