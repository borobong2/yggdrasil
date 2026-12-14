// Notion databases (CSV + row pages) → Yggdrasil databases: a database block in a host page, typed properties, and one
// row document per CSV row, written only through the app's database API with a personal access token.
//
// Usage (from products/yggdrasil), with the same filters as scripts/import-notion.ts:
//   tsx scripts/notion-db-import.ts <export-dir> [filters]            dry-run (default): no writes, no network
//   YGGDRASIL_URL=https://… YGGDRASIL_PAT=ygpat_… tsx scripts/notion-db-import.ts <export-dir> --apply [filters] [--state-dir <dir>]
// --apply first imports the pages (scripts/import-notion.ts, same mapping folder), then each database under the page
// that held it. A CSV row is tied to its row page by the page's Notion id when a column holds exactly those ids, else by
// title plus every property (scripts/notion-rows.ts, fail-closed). A row that cannot be tied for sure blocks --apply:
// the dry-run says how many and why, never which. Pages in a database folder that are no row (templates) are not
// imported. Re-running is safe: db-mapping.json in the mapping folder reuses what was made and resumes a stopped run.
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, posix, resolve as resolvePath, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { optionColors, type PropertyOption, type PropertyType, type PropertyValue, type StatusGroup } from '../src/contracts/databases.js';
import { apply as applyPages, cleanTitle, maskIds, notionId, parseCsv, plan, type Node, type Plan, readList, report as pageReport } from './import-notion.js';
import { own } from './notion-io.js';
import { matchRows, rowKey } from './notion-rows.js';

type Entry = NonNullable<ReturnType<Plan['databases']['file']>>;
type Column = { name: string; type: PropertyType; options: PropertyOption[] };
type Row = { key: string; title: string; cells: string[]; values: (PropertyValue | null)[]; page?: Node };
type Ids = { row(page: Node): string | undefined; file(row: Row, file: Entry): string };

const MAX_BODY = 100_000;
const MAX_TEXT = 2000;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const norm = (value: string) => value.normalize('NFC').replace(/\s+/g, ' ').trim();
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);
// Same as scripts/import-notion.ts: code spans and fenced blocks first (left alone), else a markdown link or image.
const LINK = /(`+)[\s\S]*?\1|(!?)\[((?:[^\]\\\n]|\\.)*)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(\s+"[^"\n]*")?\)/g;
const IDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}/gi;

// ---- property types: inferred from every value in the column -------------------------------------------------------
const STATUS: Record<string, StatusGroup> = { '시작 전': 'todo', 'Not started': 'todo', '진행 중': 'doing', 'In progress': 'doing', '완료': 'done', 'Done': 'done' };
const STATUS_COLOR: Record<StatusGroup, string> = { todo: 'gray', doing: 'blue', done: 'green' };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const pad = (n: string | number) => String(n).padStart(2, '0');

/** "2025년 3월 5일", "March 5, 2025", "2025-03-05" or "2025/03/05". A time of day is not a date here: the column stays text. */
function parseDay(text: string): string | undefined {
  const ko = text.match(/^(\d{4})년 (\d{1,2})월 (\d{1,2})일$/) ?? text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  const en = text.match(/^([A-Z][a-z]+) (\d{1,2}), (\d{4})$/);
  const [y, m, d] = ko ? [ko[1]!, ko[2]!, ko[3]!] : en && MONTHS.includes(en[1]!) ? [en[3]!, MONTHS.indexOf(en[1]!) + 1, en[2]!] : [];
  if (!y) return undefined;
  const iso = `${y}-${pad(m!)}-${pad(d!)}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(+date) && date.toISOString().slice(0, 10) === iso ? iso : undefined;
}
/** One day, or a range "start → end" as Notion writes it. */
export function parseDate(text: string): { start: string; end: string | null } | undefined {
  const parts = text.split(' → ');
  const start = parseDay(parts[0]!.trim()); if (!start || parts.length > 2) return undefined;
  if (parts.length === 1) return { start, end: null };
  const end = parseDay(parts[1]!.trim());
  return end && end >= start ? { start, end } : undefined;
}
const optionId = (name: string) => `o${sha(name).slice(0, 12)}`;

// ponytail: Notion's CSV cannot tell a select from a status or a multi-select; values that look like several picks
// ("a, b") stay text, and only Notion's default status names make a status.
export function inferColumn(name: string, cells: string[]): Column {
  const values = cells.map((c) => c.trim()).filter(Boolean);
  const distinct = [...new Set(values)];
  const column = (type: PropertyType, options: PropertyOption[] = []): Column => ({ name, type, options });
  if (!values.length) return column('text');
  if (values.every((v) => v in STATUS)) {
    const order: StatusGroup[] = ['todo', 'doing', 'done'];
    return column('status', distinct.sort((a, b) => order.indexOf(STATUS[a]!) - order.indexOf(STATUS[b]!)).map((v) => ({ id: optionId(v), name: v, color: STATUS_COLOR[STATUS[v]!], group: STATUS[v] })));
  }
  if (values.every((v) => v === 'Yes' || v === 'No')) return column('checkbox');
  if (values.every((v) => /^-?\d+(\.\d+)?$/.test(v))) return column('number');
  if (values.every((v) => parseDate(v))) return column('date');
  if (distinct.length <= 20 && distinct.length * 2 <= values.length && distinct.every((v) => v.length <= 100 && !/[\n,]/.test(v))) {
    return column('select', distinct.map((v, i) => ({ id: optionId(v), name: v, color: optionColors[(i + 1) % optionColors.length]! })));
  }
  return column('text');
}
/** A cell as the API takes it; null = empty. Text keeps its line breaks. */
function valueOf(column: Column, cell: string): PropertyValue | null {
  const v = cell.trim();
  if (!v) return null;
  switch (column.type) {
    case 'number': return Number(v);
    case 'checkbox': return v === 'Yes';
    case 'date': return parseDate(v)!;
    case 'status': case 'select': return column.options.find((o) => o.name === v)!.id;
    default: return cell.replace(/\r\n?/g, '\n').trim();
  }
}

// ---- plan: everything --apply would do, read only through the export's gate ----------------------------------------
export function planDatabases(p: Plan) {
  const { nodes, file, read, fileVerdict, linked, linkable, filesUnder } = p.databases;
  const dbs: ReturnType<typeof planOne>[] = []; let nested = 0;
  for (const node of nodes) {
    // A database inside another database's row would need a row as its host: counted, left for later.
    let up = node.parent; while (up && up.kind !== 'db') up = up.parent;
    if (up) nested++; else dbs.push(planOne(node));
  }
  return { dbs, nested, units: p.dbUnits, blocked: dbs.reduce((n, db) => n + Object.values(db.blocked).reduce((a, b) => a + b, 0), 0) };

  function planOne(node: Node) {
    const blocked: Record<string, number> = {};
    const block = (why: string, n = 1) => { blocked[why] = (blocked[why] ?? 0) + n; };
    const csv = (rel: string) => { const f = file(rel); return f?.abs ? parseCsv(read(f)).filter((r) => r.some(Boolean)) : undefined; };
    const view = csv(`${node.key}.csv`); const all = csv(`${node.key}_all.csv`);
    const table = all ?? view ?? [];
    const header = table[0] ?? []; const data = table.slice(1);
    if (new Set(header.map(norm)).size !== header.length) block('같은 이름의 열');
    // The plain CSV holds the view's columns, _all.csv every column: the same rows, in their own orders. Rows are made
    // in the view's order; a row of one without its twin in the other blocks the database.
    let order = data.map((_, i) => i); let reordered = false;
    if (all && view) {
      const at = view[0]!.map((h) => all[0]!.indexOf(h));
      if (at.some((i) => i < 0)) block('CSV 열이 _all.csv 에 없음');
      else {
        const queue = new Map<string, number[]>();
        data.forEach((r, i) => { const k = JSON.stringify(at.map((j) => r[j] ?? '')); queue.set(k, [...queue.get(k) ?? [], i]); });
        const picked = view.slice(1).map((r) => queue.get(JSON.stringify(view[0]!.map((_, j) => r[j] ?? '')))?.shift());
        const missing = picked.filter((i) => i === undefined).length + [...queue.values()].reduce((n, q) => n + q.length, 0);
        if (missing) block('CSV 와 _all.csv 의 행이 다름', missing);
        else { order = picked as number[]; reordered = order.some((i, k) => i !== k); }
      }
    }
    const columns = header.slice(1).map((name, j) => inferColumn(name.trim().slice(0, 100) || `속성 ${j + 1}`, data.map((r) => r[j + 1] ?? '')));

    // Row pages: the pages in the database's folder. Anything else under it (sub-pages of rows, folders) is counted.
    const pages = node.children.filter((c) => c.kind === 'page' && c.md);
    const others = node.children.length - pages.length + pages.reduce((n, pg) => n + pg.children.length, 0);
    const unread = (pg: Node) => !pg.md!.abs || !!p.nameRule(pg.md!.rel);
    const fileTitle = (pg: Node) => posix.basename(pg.key).replace(/\s+[0-9a-f]{32}$/i, '');
    const texts = pages.map((pg) => (unread(pg) ? undefined : read(pg.md!)));
    const matches = matchRows(header, data, pages.map((pg, i) => ({ fileTitle: fileTitle(pg), text: texts[i], excluded: unread(pg) })));

    // The original identifier first: a column whose every cell holds exactly one id, each a different row page's own id
    // whose file title is the row's title. Any row the content match ties elsewhere voids the column (it is then a
    // relation, not the row's own id).
    const pageById = new Map(pages.flatMap((pg, i) => (pg.hash ? [[pg.hash, i] as const] : [])));
    const idColumns = header.slice(1).map((_, j) => {
      const found = data.map((r) => { const ids = [...new Set((r[j + 1] ?? '').match(IDS)?.map((v) => notionId(v)!) ?? [])]; return ids.length === 1 ? pageById.get(ids[0]!) : undefined; });
      const ok = found.every((i, k) => i !== undefined && !unread(pages[i]!) && rowKey(fileTitle(pages[i]!)) === rowKey(data[k]![0] ?? '') && (matches[k]!.page === undefined || matches[k]!.page === i))
        && new Set(found).size === found.length;
      return ok ? found as number[] : undefined;
    }).filter(Boolean);
    const byId = idColumns.length === 1 ? idColumns[0] : undefined;

    const rows: Row[] = []; const bound = new Set<number>(); const seen = new Map<string, number>();
    let viaId = 0; let viaContent = 0; let csvOnly = 0;
    for (const i of order) {
      const cells = data[i]!; const m = matches[i]!;
      let page = byId?.[i];
      if (page !== undefined) viaId++;
      else if (m.page !== undefined) { page = m.page; viaContent++; }
      else if (m.ambiguous) { block(m.candidates.length ? '같은 제목 페이지 중 속성까지 같은 하나로 확정 못 함' : '읽지 않은(제외된) 행 페이지가 있어 확정 못 함'); continue; }
      else csvOnly++;
      if (page !== undefined && bound.has(page)) { block('한 페이지에 두 행이 연결됨'); continue; }
      if (page !== undefined) bound.add(page);
      const values = columns.map((c, j) => valueOf(c, cells[j + 1] ?? ''));
      if (values.some((v, j) => columns[j]!.type === 'text' && typeof v === 'string' && v.length > MAX_TEXT)) block(`텍스트 값 ${MAX_TEXT}자 초과`);
      const plain = `csv:${sha(JSON.stringify(cells))}`; seen.set(plain, (seen.get(plain) ?? 0) + 1);
      const pg = page === undefined ? undefined : pages[page];
      rows.push({ key: pg ? `page:${pg.hash ?? pg.key}` : `${plain}#${seen.get(plain)}`, title: cleanTitle(cells[0] ?? ''), cells, values, page: pg });
    }
    const notRows = pages.filter((pg, i) => !bound.has(i) && !unread(pg)).length;
    const titleCut = rows.filter((r) => r.title !== norm(r.cells[0] ?? '') && norm(r.cells[0] ?? '')).length;
    const excludedPages = pages.filter(unread).length;

    // Bodies: the row page without its heading and property block, links to the database's own files and rows swapped
    // for the new ids. Sized and checked now with placeholder ids, so --apply knows every upload up front.
    const columnNames = new Set(header.slice(1).map(norm));
    // The folder its row pages sit in: "Title <id>/" in older exports, "Title/" in newer ones.
    const folders = new Set(pages.map((pg) => pg.dir));
    const rowByRel = new Map(rows.flatMap((r) => (r.page ? [[r.page.md!.rel, r] as const] : [])));
    const rowByHash = new Map(rows.flatMap((r) => (r.page?.hash ? [[r.page.hash, r] as const] : [])));
    const uploads = new Map<string, Entry>(); const unsupported = new Map<string, number>(); const rejected = new Map<string, string>(); let broken = 0;
    const refs = new Map<string, Set<string>>();
    const render = (row: Row, ids: Ids, count = false) => {
      if (!row.page) return '';
      const lines = texts[pages.indexOf(row.page)]!.replace(/^﻿/, '').split(/\r?\n/);
      let i = lines[0]?.startsWith('# ') ? 1 : 0;
      while (i < lines.length && !lines[i]!.trim()) i++;
      for (; i < lines.length; i++) { const m = lines[i]!.match(/^([^:]+):\s?(.*)$/); if (!m || !columnNames.has(norm(m[1]!))) break; }
      while (i < lines.length && !lines[i]!.trim()) i++;
      return lines.slice(i).join('\n').replace(LINK, (whole, tick, bang, label, href, title = '') => {
        if (tick || !href || href.startsWith('#')) return whole;
        const target = (to: Row | undefined) => { const id = to?.page && ids.row(to.page); return id ? `${bang}[${label}](#document-${id}${title})` : whole; };
        if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
          const id = href.match(/^https?:\/\/(?:www\.)?notion\.so\/[^?#]*?([0-9a-f]{32})(?:[?#]|$)/i)?.[1]?.toLowerCase();
          return id ? target(rowByHash.get(id)) : whole;
        }
        // Nothing is lost quietly: a link that leaves the export, or points at what rule R leaves out, blocks --apply.
        const stop = (why: string) => { if (count) block(`첨부 링크: ${why}`); return whole; };
        let path = href.replace(/[?#].*$/, '');
        try { path = decodeURIComponent(path).normalize('NFC'); } catch { return stop('잘못된 URL 인코딩'); }
        if (path.startsWith('/') || path.includes('\\') || /^[a-z]:/i.test(path)) return stop('절대경로');
        const rel = posix.normalize(posix.join(row.page!.dir, path));
        if (rel === '..' || rel.startsWith('../')) return stop('입력 폴더 밖');
        if (rowByRel.has(rel)) return target(rowByRel.get(rel));
        if (/\.(md|csv)$/i.test(rel)) return whole; // a page, not a row: left as written, never opened
        // By path first, before anything is touched: left out, or opened alone through this link (see linked()).
        const verdict = p.nameRule(rel);
        if (verdict && !linkable(rel)) return stop(verdict.why);
        if (count) refs.set(rel, new Set([...refs.get(rel) ?? [], row.key]));
        if (!mimeOf(rel)) { if (count) unsupported.set(`${row.key}\n${rel}`, 1); return whole; } // never opened
        const f = verdict ? linked(rel) : file(rel) ?? '대상 없음';
        if (f === '대상 없음') { if (count) broken++; return whole; }
        if (typeof f === 'string') return stop(f);
        const reason = fileVerdict(f);
        if (reason) {
          if (count && reason.startsWith('허용되지 않는 형식')) unsupported.set(`${row.key}\n${rel}`, 1);
          else if (count) rejected.set(`${row.key}\n${rel}`, reason);
          return whole;
        }
        if (count) uploads.set(`${row.key}\n${rel}`, f);
        return `${bang}[${label}](/files/${ids.file(row, f)}${title})`;
      });
    };
    const placeholder: Ids = { row: () => '00000000-0000-4000-8000-000000000000', file: () => '00000000-0000-4000-8000-000000000000' };
    for (const row of rows) if (render(row, placeholder, true).length > MAX_BODY) block(`행 본문 ${MAX_BODY.toLocaleString('en')}자 초과`);
    // ponytail: one file linked from two rows blocks; an option to copy it to each can come when a real export needs it.
    const shared = [...refs.values()].filter((by) => by.size > 1).length;
    if (shared) block('여러 행이 같은 첨부를 참조', shared);
    const unreferenced = [...folders].flatMap((dir) => filesUnder(dir)).filter((f) => !/\.(md|csv)$/i.test(f.rel) && !refs.has(f.rel)).length;
    const byExt = (keys: Iterable<string>) => [...keys].reduce<Record<string, number>>((n, k) => { const e = posix.extname(k).toLowerCase() || '확장자 없음'; return { ...n, [e]: (n[e] ?? 0) + 1 }; }, {});
    return {
      node, title: cleanTitle(node.title), columns, rows, blocked, render, uploads,
      stats: { csvRows: data.length, hasAll: !!all, hasView: !!view, reordered, viaId, viaContent, csvOnly, notRows, excludedPages, others, broken, unreferenced, titleCut,
        unsupported: byExt([...unsupported.keys()]), rejected: [...rejected.values()].reduce<Record<string, number>>((n, why) => ({ ...n, [why]: (n[why] ?? 0) + 1 }), {}) }
    };
  }
}
export type DbPlan = ReturnType<typeof planDatabases>;

const counts = (record: Record<string, number>) => Object.entries(record).map(([k, n]) => `${k} ${n}`).join(', ');
/** Counts and reasons only: no row titles, values or page names. */
export function report(d: DbPlan): string {
  const lines = [`Notion DB 점검 (dry-run: 쓰기·네트워크 없음)`, `- DB ${d.dbs.length}개${d.nested ? `, 다른 DB 행 안의 DB ${d.nested}개 (이번에 만들지 않음)` : ''}`,
    `- DB 첨부 폴더(규칙 R 판정 불가, 목록화 안 함) ${d.units}: 행 링크가 가리키는 파일만 하나씩 열고, 그 밖의 파일은 읽지 않음(몇 개인지 알 수 없음)`];
  for (const db of d.dbs) {
    const s = db.stats;
    lines.push(
      `- DB "${db.title}" [${db.node.hash ?? 'id 없음'}]: 행 ${s.csvRows} (${s.hasAll && s.hasView ? `CSV·_all.csv 같은 행${s.reordered ? ', 순서만 다름' : ''}` : s.hasAll ? '_all.csv 만' : 'CSV 만'})`,
      `  - 행 페이지 연결 ${s.viaId + s.viaContent} (원본 id ${s.viaId}, 제목+속성 ${s.viaContent}), 페이지 없는 행 ${s.csvOnly}`,
      `  - 속성 ${db.columns.length}: ${db.columns.map((c) => `${c.name} ${c.type}${c.options.length ? `(${c.options.length})` : ''}`).join(', ') || '없음'}`,
      `  - 행이 아닌 페이지(템플릿 등) ${s.notRows}: 행으로 만들지 않음. 제외된 행 페이지 ${s.excludedPages}, 행 아래 하위 페이지·폴더 ${s.others}: 가져오지 않음`,
      `  - 올릴 첨부 ${db.uploads.size}, 미지원 형식 ${Object.values(s.unsupported).reduce((a, b) => a + b, 0)}${Object.keys(s.unsupported).length ? ` (${counts(s.unsupported)}: 만들지 않고 링크 원문 유지, 실패 아님)` : ''}, 거부 첨부 ${Object.values(s.rejected).reduce((a, b) => a + b, 0)}${Object.keys(s.rejected).length ? ` (${counts(s.rejected)})` : ''}, 깨진·밖 링크 ${s.broken} (원문 유지)`,
      `  - 목록화한 폴더 안의 미참조 첨부 ${s.unreferenced} (올리지 않음), 200자로 자른 행 제목 ${s.titleCut}`,
      `  - 차단 ${Object.values(db.blocked).reduce((a, b) => a + b, 0)}${Object.keys(db.blocked).length ? ` (--apply 불가): ${counts(db.blocked)}` : ''}`
    );
  }
  return lines.map(maskIds).join('\n');
}

// ---- apply ---------------------------------------------------------------------------------------------------------
type DbState = { version: 1; target: string; dbs: Record<string, { hostId?: string; hostNonce?: string; databaseId?: string; made?: boolean; hostBody?: boolean;
  rows: Record<string, { id?: string; nonce?: string; values?: string; doc?: string }>; files: Record<string, { id: string; done?: boolean }> }> };
type Live = { id: string; documentId: string; properties: { id: string; name: string; type: PropertyType }[]; rows: { id: string; title: string }[] };

export async function applyDatabases(p: Plan, d: DbPlan, options: { baseUrl: string; token: string; stateDir: string; fetch?: typeof fetch; log?: (line: string) => void }) {
  // The page import's own refusals hold here too, also when the export has databases only.
  if (p.zips.length) throw new Error('안전하게 풀 수 없는 중첩 zip이 있습니다. dry-run 보고를 확인하세요.');
  if (inside(p.root, own.realPathOf(options.stateDir))) throw new Error('매핑 폴더(--state-dir)는 입력 폴더 밖이어야 합니다.');
  if (p.allowlist?.matched === 0) throw new Error('--root-allowlist 와 일치하는 root 페이지가 없습니다. 목록을 확인하세요.');
  if (p.undecidable) throw new Error(`어느 페이지에 속하는지 판정할 수 없는 폴더가 ${p.undecidable}개 있습니다. dry-run 보고를 확인하세요.`);
  if (d.blocked) throw new Error(`확정할 수 없는 DB 행 등 ${d.blocked}건이 있어 DB를 만들지 않습니다. dry-run 보고를 확인하세요.`);
  const base = new URL(options.baseUrl); const send = options.fetch ?? fetch;
  own.makeDir(options.stateDir, 0o700);
  const stateFile = join(options.stateDir, 'db-mapping.json'); const pagesFile = join(options.stateDir, 'mapping.json');
  const log = (raw: string) => { const line = maskIds(raw); own.append(join(options.stateDir, 'import.log'), `${new Date().toISOString()} ${line}\n`); options.log?.(line); };
  const state: DbState = own.exists(stateFile) ? JSON.parse(own.readText(stateFile)) : { version: 1, target: base.origin, dbs: {} };
  if (state.target !== base.origin) throw new Error(`이 매핑은 다른 대상(${state.target})용입니다. --state-dir 를 따로 주세요.`);
  const save = () => own.writeAtomic(stateFile, JSON.stringify(state, null, 1));
  const pages = own.exists(pagesFile) ? JSON.parse(own.readText(pagesFile)) as { target: string; docs: Record<string, { id?: string }> } : undefined;
  if (pages && pages.target !== base.origin) throw new Error('페이지 매핑이 다른 대상용입니다. --state-dir 를 따로 주세요.');

  const call = async (method: string, path: string, body?: unknown) => {
    const form = body instanceof FormData;
    const response = await send(new URL(path, base).toString(), { method, headers: { authorization: `Bearer ${options.token}`, ...(body && !form ? { 'content-type': 'application/json' } : {}) }, body: form ? body : body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) throw Object.assign(new Error(`${method} ${new URL(path, base).pathname} → ${response.status} ${typeof data.error === 'string' ? data.error : ''}`.trim()), { status: response.status, detail: data.error });
    return data;
  };
  const marker = (nonce: string) => `notion-import ${nonce}`;
  const stats = { dbs: 0, properties: 0, created: 0, recovered: 0, reused: 0, uploaded: 0, bodies: 0, values: 0, unchanged: 0 };

  for (const db of d.dbs) {
    const st = state.dbs[db.node.hash ?? db.node.key] ??= { rows: {}, files: {} };
    // Under the nearest page the page import made; with none, under its root; else at the top.
    let up = db.node.parent; while (up && !pages?.docs[up.key]?.id) up = up.parent;
    const parentId = (up ? pages!.docs[up.key]!.id : pages?.docs['']?.id) ?? null;
    if (!st.hostId) {
      // Found again by its one-off marker, never by title, when the reply to its creation was lost.
      const lost = st.hostNonce && (await call('GET', '/api/documents') as unknown as { id: string; body: string }[]).find((doc) => doc.body.includes(marker(st.hostNonce!)));
      if (lost) { st.hostId = lost.id; log(`recovered host ${db.node.key}`); }
      else {
        st.hostNonce = randomUUID(); save();
        st.hostId = (await call('POST', '/api/documents', { title: db.title, parentId, body: `<!-- ${marker(st.hostNonce)} -->` }) as { id: string }).id;
      }
      save();
    }
    // The database's id is ours and recorded first: a create whose reply was lost is sent again with it, and the
    // server returns the one it made instead of a second.
    if (!st.made) {
      st.databaseId ??= randomUUID(); save();
      await call('POST', `/api/documents/${st.hostId}/databases`, { id: st.databaseId, title: db.title });
      st.made = true; save(); stats.dbs++; log(`created database ${db.node.key}`);
    }
    // Every rerun proves the mapping is this token's owner's: another owner's database is a 404.
    const live = await call('GET', `/api/databases/${st.databaseId}`).catch((error: { status?: number }) => {
      throw error.status === 404 ? new Error('매핑된 DB를 이 토큰으로 볼 수 없습니다(다른 소유자의 토큰이거나 삭제됨). --state-dir 를 확인하세요.') : error;
    }) as unknown as Live;
    if (live.documentId !== st.hostId) throw new Error('매핑된 DB가 다른 문서에 있습니다. --state-dir 를 확인하세요.');
    if (!st.hostBody) { await call('PATCH', `/api/documents/${st.hostId}`, { body: `\`\`\`database\n${st.databaseId}\n\`\`\`` }); st.hostBody = true; save(); }

    // Properties are found again by name: only this import writes to a database it just made.
    const propertyIds: string[] = [];
    for (const column of db.columns) {
      const found = live.properties.find((pr) => pr.name === column.name);
      if (found && found.type !== column.type) throw new Error(`DB 속성 형식이 매핑과 다릅니다: ${column.name}`);
      propertyIds.push(found?.id ?? (await call('POST', `/api/databases/${st.databaseId}/properties`, { name: column.name, type: column.type, ...(column.options.length ? { options: column.options } : {}) }) as { id: string }).id);
      if (!found) stats.properties++;
    }
    const valuesOf = (row: Row) => Object.fromEntries(row.values.flatMap((v, j) => (v === null ? [] : [[propertyIds[j]!, v]])));

    // Rows first, all of them, so a row's body can link to any other row.
    const liveIds = new Set(live.rows.map((r) => r.id));
    for (const row of db.rows) {
      const rs = st.rows[row.key] ??= {};
      if (rs.id) {
        if (!liveIds.has(rs.id)) throw new Error('매핑된 행 문서가 DB에 없습니다(삭제·휴지통?). --state-dir 를 확인하세요.');
        stats.reused++; continue;
      }
      // Made under a one-off marker title (the body pass sets the real one), so a lost reply is found by it.
      const lost = rs.nonce && live.rows.find((r) => r.title === marker(rs.nonce!));
      if (lost) { rs.id = lost.id; stats.recovered++; log(`recovered row ${row.key}`); }
      else {
        rs.nonce = randomUUID(); save();
        const values = valuesOf(row);
        rs.id = (await call('POST', `/api/databases/${st.databaseId}/rows`, { title: marker(rs.nonce), values }) as { id: string }).id;
        rs.values = sha(JSON.stringify(values)); stats.created++;
      }
      save();
    }
    const rowIdOf = new Map(db.rows.flatMap((r) => (r.page ? [[r.page, st.rows[r.key]!.id!] as const] : [])));
    for (const row of db.rows) {
      const rs = st.rows[row.key]!; const pending: [string, Entry][] = [];
      const body = db.render(row, {
        row: (page) => rowIdOf.get(page),
        file: (r, f) => { const key = `${r.key}\n${f.rel}`; const entry = st.files[key] ??= { id: randomUUID() }; if (!entry.done) pending.push([key, f]); return entry.id; }
      });
      save();
      for (const [key, f] of pending) {
        const entry = st.files[key]!; const form = new FormData();
        form.set('id', entry.id);
        form.set('file', new File([p.bytes(f)], posix.basename(f.rel), { type: mimeOf(f.rel)! }));
        try { await call('POST', `/api/documents/${rs.id}/files`, form); stats.uploaded++; log(`uploaded ${f.rel}`); }
        catch (error) { if ((error as { detail?: unknown }).detail !== 'Duplicate file id') throw error; log(`already uploaded ${f.rel}`); }
        entry.done = true; save();
      }
      const doc = sha(`${row.title}\n${body}`);
      if (rs.doc !== doc) { await call('PATCH', `/api/documents/${rs.id}`, { title: row.title, body }); rs.doc = doc; save(); stats.bodies++; } else stats.unchanged++;
      const values = valuesOf(row); const hash = sha(JSON.stringify(values));
      if (rs.values !== hash && propertyIds.length) {
        await call('PATCH', `/api/databases/${st.databaseId}/rows/${rs.id}`, { values: Object.fromEntries(propertyIds.map((id) => [id, values[id] ?? null])) });
        rs.values = hash; save(); stats.values++;
      }
    }
  }
  log(`db done: databases ${stats.dbs}, properties ${stats.properties}, rows created ${stats.created}, recovered ${stats.recovered}, reused ${stats.reused}, uploaded ${stats.uploaded}, bodies ${stats.bodies}, values ${stats.values}, unchanged ${stats.unchanged}`);
  return stats;
}
// The types the app stores (src/server/storage.ts); anything else is reported as unsupported and never opened.
const mimeOf = (rel: string): string | undefined => ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf' } as Record<string, string>)[posix.extname(rel).toLowerCase()];

// ---- CLI -----------------------------------------------------------------------------------------------------------
async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    apply: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false },
    exclude: { type: 'string', multiple: true, default: [] }, 'exclude-file': { type: 'string' }, 'root-allowlist': { type: 'string' },
    'state-dir': { type: 'string' }, url: { type: 'string' }, 'new-root': { type: 'boolean', default: false }
  } });
  const input = positionals[0];
  if (!input || positionals.length > 1 || values.apply && values['dry-run']) throw new Error('사용법: tsx scripts/notion-db-import.ts <export 폴더> [--dry-run | --apply] [--exclude <제목|id>] [--exclude-file f] [--root-allowlist f] [--state-dir d] [--new-root]');
  roots.push(...new Set([own.realPathOf(input), resolvePath(input)]));
  process.once('SIGINT', () => process.exit(130));
  const p = plan(input, {
    exclude: [...values.exclude!, ...(values['exclude-file'] ? readList(values['exclude-file'], 'exclude') : [])],
    allowlist: values['root-allowlist'] ? readList(values['root-allowlist'], 'allowlist') : undefined
  });
  try {
    const d = planDatabases(p);
    console.log(`${pageReport(p)}\n\n${report(d)}`);
    if (!values.apply) { console.log('\n쓰기 없이 끝났습니다. 실제로 가져오려면 YGGDRASIL_URL, YGGDRASIL_PAT 를 두고 --apply 를 붙이세요.'); return; }
    const baseUrl = values.url ?? process.env.YGGDRASIL_URL; const token = process.env.YGGDRASIL_PAT;
    if (!baseUrl || !URL.canParse(baseUrl) || !token) throw new Error('--apply 에는 YGGDRASIL_URL(또는 --url)과 YGGDRASIL_PAT 환경 변수가 필요합니다. 토큰은 인자로 받지 않습니다.');
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('토큰 보호를 위해 localhost 밖은 https 만 허용합니다.');
    if (d.blocked) throw new Error(`확정할 수 없는 DB 행 등 ${d.blocked}건이 있어 아무것도 쓰지 않습니다. 위 보고를 확인하세요.`);
    // The page import's mapping folder: pages and databases share it, so either script can run first.
    const stateDir = values['state-dir'] ?? join(homedir(), '.yggdrasil', 'notion-import', sha(`${p.root}\n${url.origin}`).slice(0, 12));
    console.log(`\n매핑·로그: ${stateDir}`);
    const options = { baseUrl, token, stateDir, log: (line: string) => console.log(line) };
    try {
      if (p.docs.length) await applyPages(p, { ...options, newRoot: values['new-root'] });
      await applyDatabases(p, d, options);
    } catch (error) { throw new Error(`${(error as Error).message}\n같은 명령을 다시 실행하면 이어서 진행합니다.`); }
    console.log('DB 이관 끝 (공유 꺼짐)');
  } finally { p.cleanup(); }
}
const roots: string[] = [];
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error: Error) => { console.error(`중단: ${maskIds(roots.reduce((m, root) => m.split(root).join('<입력>'), error.message))}`); process.exit(1); });
}
