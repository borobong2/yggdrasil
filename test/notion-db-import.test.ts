import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { apply, ioTrace, parseCsv, plan, type Plan } from '../scripts/import-notion.js';
import { applyDatabases, type DbPlan, inferColumn, parseDate, planDatabases, report } from '../scripts/notion-db-import.js';
import { createApp } from '../src/server/app.js';
import { issuePat } from '../src/server/pats.js';
import type { FileStorage } from '../src/server/storage.js';
import { zip } from './notion-zip.js';

// Synthetic only (no real export): test/fixtures/notion-db-44 has the pilot's anonymised shape. Workspace/작업 기록 <root>.md;
// beside it Workspace/작업 기록/작업 기록 <db>.csv + _all.csv (44 rows, other orders); Workspace/작업 기록/작업 기록/ holds 44
// row pages + 1 template; 41 titles (one title on 4 rows), 44 dates, 완료 43 + 시작 전 1. Two of the four same-title rows
// link 2 and 3 PNGs in id-less folders "<title> <9-char suffix>"; two other rows link one MP4 each.
const FIXTURE = 'test/fixtures/notion-db-44';
const ROOT = 'e1000000000000000000000000000001';
const DB = 'e2000000000000000000000000000002';
const DIR = 'Workspace/작업 기록/작업 기록';
const ALL_CSV = `Workspace/작업 기록/작업 기록 ${DB}_all.csv`;
const VIEW_CSV = `Workspace/작업 기록/작업 기록 ${DB}.csv`;
const SAME = '주간 점검';
const rowId = (n: number) => `c0de${String(n + 1).padStart(28, '0')}`;

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());
const objects = new Map<string, ArrayBuffer>();
const storage: FileStorage = { put: async (path, bytes) => { objects.set(path, bytes.slice().buffer); }, get: async (path) => objects.get(path) ?? null };
const app = createApp(undefined, undefined, storage);
const viaApp = ((url: string, init?: RequestInit) => app.request(url, init)) as typeof fetch;

let work: string; let input: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'notion-db-'));
  input = join(work, 'export');
  cpSync(FIXTURE, input, { recursive: true });
  const tmp = process.env.TMPDIR;
  process.env.TMPDIR = join(work, 'tmp'); mkdirSync(process.env.TMPDIR);
  return () => {
    if (tmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmp;
    rmSync(work, { recursive: true, force: true });
  };
});

async function owner() {
  const id = crypto.randomUUID();
  return { id, token: (await issuePat(id, 'notion db import test')).token };
}
const traced = <T>(fn: () => T) => {
  const seen: [string, string][] = []; ioTrace.log = (kind, rel) => seen.push([kind, rel]);
  try { return { result: fn(), seen }; } finally { ioTrace.log = null; }
};
/** What the CLI's --apply does: pages first, then the databases, into one mapping folder. */
async function importAll(p: Plan, d: DbPlan, token: string, stateDir = join(work, 'state'), send = viaApp) {
  if (p.docs.length) await apply(p, { baseUrl: 'http://localhost', token, stateDir, fetch: send });
  return applyDatabases(p, d, { baseUrl: 'http://localhost', token, stateDir, fetch: send });
}
/** Split the export into two parts, alternating files, as a split Notion export comes. */
function pack(from: string, to: string) {
  const names = readdirSync(from, { recursive: true, encoding: 'utf8' }).filter((n) => statSync(join(from, n)).isFile());
  mkdirSync(to);
  for (const part of [0, 1]) writeFileSync(join(to, `Export-x-Part-${part + 1}.zip`), zip(names.filter((_, i) => i % 2 === part).map((name) => ({ name, data: readFileSync(join(from, name)) }))));
}

type Db = { id: string; document_id: string; title: string };
/** Everything the import made for an owner, ids swapped for titles and file contents, so two imports compare. */
async function dbShape(ownerId: string) {
  const docs = (await pool.query('SELECT id, parent_id, title, body, share_token FROM documents WHERE owner_id = $1', [ownerId])).rows as { id: string; parent_id: string | null; title: string; body: string; share_token: string | null }[];
  const dbs = (await pool.query('SELECT id, document_id, title FROM databases WHERE owner_id = $1', [ownerId])).rows as Db[];
  const props = (await pool.query('SELECT p.id, p.name, p.type, p.options FROM database_properties p JOIN databases d ON d.id = p.database_id WHERE d.owner_id = $1 ORDER BY p.position', [ownerId])).rows as { id: string; name: string; type: string; options: { id: string; name: string }[] }[];
  const rows = (await pool.query('SELECT r.document_id, r.database_id, r.values FROM database_rows r JOIN databases d ON d.id = r.database_id WHERE d.owner_id = $1', [ownerId])).rows as { document_id: string; database_id: string; values: Record<string, unknown> }[];
  const files = (await pool.query('SELECT id, document_id, path FROM document_files WHERE owner_id = $1', [ownerId])).rows as { id: string; document_id: string; path: string }[];
  const content = (f: { path: string }) => Buffer.from(objects.get(f.path)!).toString('latin1').slice(8);
  const name = new Map([...docs.map((d) => [d.id, d.title] as const), ...files.map((f) => [f.id, content(f)] as const), ...dbs.map((d) => [d.id, `db:${d.title}`] as const)]);
  const swap = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => name.get(id) ?? 'UNKNOWN');
  const readable = (values: Record<string, unknown>) => Object.fromEntries(props.filter((p) => p.id in values).map((p) => [p.name, p.options.find((o) => o.id === values[p.id])?.name ?? values[p.id]]));
  const byId = new Map(docs.map((d) => [d.id, d]));
  return {
    docs, dbs, props, rows, files, byId, readable,
    text: [
      ...docs.filter((d) => !rows.some((r) => r.document_id === d.id)).map((d) => `doc ${byId.get(d.parent_id ?? '')?.title ?? 'top'} > ${d.title}\n${swap(d.body)}`),
      ...rows.map((r) => `row ${JSON.stringify(readable(r.values))} ${byId.get(r.document_id)!.title}\n${swap(byId.get(r.document_id)!.body)}\nfiles ${files.filter((f) => f.document_id === r.document_id).map(content).sort()}`)
    ].sort()
  };
}

/** The fixture's row n is dated 2025-01-06 plus 3n days, and its page's body says "행 n 본문입니다." */
const dayOf = (n: number) => new Date(Date.UTC(2025, 0, 6 + n * 3)).toISOString().slice(0, 10);
/** Per row document, the n of the page body it got ⇒ the start date its row carries (in the database, by SQL). */
const bodyDates = (s: Awaited<ReturnType<typeof dbShape>>) => Object.fromEntries(s.rows.map((r) => [
  Number(s.byId.get(r.document_id)!.body.match(/^행 (\d+) 본문입니다\.$/m)![1]), (s.readable(r.values)['날짜'] as { start: string }).start
]));

describe('YG-127 Notion DB import: plan', () => {
  it('reads the pilot-shaped export: 44 rows tied to their pages, a template that is no row, 5 PNG by link, MP4 reported', () => {
    for (const allowlist of [undefined, [ROOT]]) {
      const { result: [p, d], seen } = traced(() => { const p = plan(input, { allowlist }); return [p, planDatabases(p)] as const; });
      expect(p.undecidable).toBe(0);
      expect(d.dbs).toHaveLength(1);
      const db = d.dbs[0]!;
      expect(db.stats).toMatchObject({ csvRows: 44, hasAll: true, hasView: true, reordered: true, viaContent: 44, csvOnly: 0, notRows: 1, unreferenced: 0, unsupported: { '.mp4': 2 }, rejected: {} });
      expect(db.blocked).toEqual({});
      expect(db.rows).toHaveLength(44);
      expect(new Set(db.rows.map((r) => r.title)).size).toBe(41);
      expect(db.rows.filter((r) => r.title === SAME)).toHaveLength(4);
      // Every row is tied to its own page: the page's file id is the row's key.
      expect(new Set(db.rows.map((r) => r.page!.hash)).size).toBe(44);
      expect(db.columns.map((c) => `${c.name}:${c.type}`)).toEqual(['상태:status', '날짜:date', '담당:select', '점수:number', '검토:checkbox', '메모:text', '분류:select']);
      // The five PNGs, each with the one row that links it; the same-title rows each keep their own.
      expect([...db.uploads.keys()].map((k) => k.replace(/\n.*\//, ' ')).sort()).toEqual([
        `page:${rowId(40)} 기록-40-0.png`, `page:${rowId(40)} 기록-40-1.png`, `page:${rowId(43)} 기록-43-0.png`, `page:${rowId(43)} 기록-43-1.png`, `page:${rowId(43)} 기록-43-2.png`
      ]);
      // The four folders inside the database's folder (two suffixed, two named like a row) are never listed, with or
      // without an allowlist: only the linked PNGs are opened, alone; the MP4s are never touched at all.
      expect(d.units).toBe(4);
      expect(seen.filter(([, rel]) => rel.startsWith(`${DIR}/`) && rel.slice(DIR.length + 1).includes('/') && !/\.png$/.test(rel))).toEqual([]);
      expect(seen.filter(([, rel]) => rel.endsWith('.mp4'))).toEqual([]);
      const text = report(d);
      expect(text).toContain('행 페이지 연결 44 (제목+속성 전체 일치만');
      expect(text).toContain('행이 아닌 페이지(템플릿 등) 1');
      expect(text).toContain('미지원 형식 2 (.mp4 2');
      expect(text).toContain('차단 0');
      // Counts and reasons only: no row title, value or file name.
      expect(text).not.toMatch(/주간 점검|기획 초안|메모 \d|기록-|가람|c0de/);
      p.cleanup();
    }
  });

  it('infers property types and reads Notion dates', () => {
    expect(parseDate('2025년 3월 5일')).toEqual({ start: '2025-03-05', end: null });
    expect(parseDate('March 5, 2025 → March 7, 2025')).toEqual({ start: '2025-03-05', end: '2025-03-07' });
    expect(parseDate('2025년 2월 30일')).toBeUndefined();
    expect(parseDate('2025/03/07 → 2025/03/05')).toBeUndefined();
    expect(parseDate('March 5, 2025 10:00 AM')).toBeUndefined();
    expect(inferColumn('x', ['Yes', 'No', '']).type).toBe('checkbox');
    expect(inferColumn('x', ['1', '-2.5', '']).type).toBe('number');
    expect(inferColumn('x', ['완료', '시작 전', '완료']).options.map((o) => [o.name, o.group])).toEqual([['시작 전', 'todo'], ['완료', 'done']]);
    expect(inferColumn('x', ['a', 'b', 'a', 'b']).type).toBe('select');
    expect(inferColumn('x', ['a, b', 'a, b']).type).toBe('text');
    expect(inferColumn('x', ['a', 'b']).type).toBe('text');
  });

  it('never takes a row\'s page from a cell: a column of page URLs is a value, rows go by title and every property', async () => {
    const csvs = [ALL_CSV, VIEW_CSV].map((rel) => join(input, rel));
    const pageOf = new Map(readdirSync(join(input, DIR)).filter((n) => n.endsWith('.md')).map((n) => [readFileSync(join(input, DIR, n), 'utf8').match(/^날짜: (.*)$/m)?.[1], n.match(/([0-9a-f]{32})\.md$/)![1]!]));
    const same = [40, 41, 42, 43].map(rowId);
    // A relation column: each unique row points at its own page, the four same-title rows at one another in a ring.
    const relation = (date: string) => { const own = pageOf.get(date)!; const i = same.indexOf(own); return `https://www.notion.so/x-${i < 0 ? own : same[(i + 1) % 4]}`; };
    const withColumn = () => {
      for (const file of csvs) {
        const [header, ...rows] = parseCsv(readFileSync(file, 'utf8'));
        const date = header!.indexOf('날짜');
        writeFileSync(file, [[...header!, '관계'], ...rows.map((r) => [...r, relation(r[date]!)])].map((r) => r.map((c) => `"${c.replaceAll('"', '""')}"`).join(',')).join('\n'));
      }
      for (const name of readdirSync(join(input, DIR)).filter((n) => n.endsWith('.md'))) {
        const file = join(input, DIR, name); const text = readFileSync(file, 'utf8');
        const date = text.match(/^날짜: (.*)$/m)?.[1];
        if (date) writeFileSync(file, text.replace(/^분류: .*$/m, (line) => `${line}\n관계: ${relation(date)}`));
      }
    };
    // The four same-title pages write their date another way: their properties no longer match their rows.
    const respell = () => {
      for (const n of [40, 41, 42, 43]) {
        const file = join(input, DIR, readdirSync(join(input, DIR)).find((f) => f.endsWith(`${rowId(n)}.md`))!);
        writeFileSync(file, readFileSync(file, 'utf8').replace(/^날짜: (\d+)년 (\d+)월 (\d+)일/m, (_, y, m, d) => `날짜: ${y}년 ${m.padStart(2, '0')}월 ${d.padStart(2, '0')}일`));
      }
    };
    withColumn();
    let p = plan(input, { allowlist: [ROOT] }); let d = planDatabases(p);
    expect(d.dbs[0]!.stats).toMatchObject({ viaContent: 44, csvOnly: 0 });
    expect(d.blocked).toBe(0);
    const me = await owner();
    await importAll(p, d, me.token);
    // In the database: each of the four same-title rows has its own page's body, by its date; the ring stays a value.
    const s = await dbShape(me.id);
    expect(bodyDates(s)).toEqual(Object.fromEntries([...Array(44).keys()].map((n) => [n, dayOf(n)])));
    p.cleanup();
    // Their dates spelled otherwise: those four cannot be tied by content, and the ring does not tie them either.
    cpSync(FIXTURE, input, { recursive: true, force: true }); withColumn(); respell();
    p = plan(input, { allowlist: [ROOT] }); d = planDatabases(p);
    expect(d.dbs[0]!.blocked).toEqual({ '같은 제목 페이지 중 속성까지 같은 하나로 확정 못 함': 4 });
    const other = await owner();
    await expect(importAll(p, d, other.token, join(work, 'state-2'))).rejects.toThrow();
    expect((await dbShape(other.id)).dbs).toEqual([]);
    p.cleanup();
  });

  it('blocks --apply and says how many and why, never which: unsure rows, CSV mismatch, shared or out-of-scope attachments', async () => {
    const page = (n: number) => join(input, DIR, readdirSync(join(input, DIR)).find((f) => f.endsWith(`${rowId(n)}.md`))!);
    const edit = (n: number, fn: (text: string) => string) => writeFileSync(page(n), fn(readFileSync(page(n), 'utf8')));
    // A same-title row whose page no longer agrees with its CSV row: which of the four is it?
    edit(41, (t) => t.replace(/^날짜: .*$/m, '날짜: 2030년 1월 1일'));
    // Row 0 links one of row 40's PNGs too; row 1 a file outside the export; the view CSV loses a row.
    edit(0, (t) => `${t}\n![x](${encodeURIComponent(`${SAME} x7k2m9q4w`)}/%EA%B8%B0%EB%A1%9D-40-0.png)\n`);
    edit(1, (t) => `${t}\n![x](../../../../outside.png)\n`);
    const view = parseCsv(readFileSync(join(input, VIEW_CSV), 'utf8'));
    writeFileSync(join(input, VIEW_CSV), view.filter((_, i) => i !== 3).map((r) => r.map((c) => `"${c.replaceAll('"', '""')}"`).join(',')).join('\n'));
    const p = plan(input, { allowlist: [ROOT] }); const d = planDatabases(p);
    expect(d.dbs[0]!.blocked).toEqual({ '같은 제목 페이지 중 속성까지 같은 하나로 확정 못 함': 1, 'CSV 와 _all.csv 의 행이 다름': 1, '여러 행이 같은 첨부를 참조': 1, '첨부 링크: 입력 폴더 밖': 1 });
    const text = report(d);
    expect(text).toContain('(--apply 불가)');
    expect(text).not.toMatch(/주간 점검|기록-|outside|c0de/);
    const me = await owner();
    await expect(importAll(p, d, me.token)).rejects.toThrow('확정할 수 없는 DB 행 등 4건');
    expect((await pool.query('SELECT count(*)::int AS n FROM databases WHERE owner_id = $1', [me.id])).rows[0].n).toBe(0);
    p.cleanup();
  });
});

describe('YG-127 Notion DB import: apply', () => {
  it('makes one database with typed properties and 44 row documents, bodies and PNGs on the right rows, private; a rerun adds nothing', async () => {
    const { result: p } = traced(() => plan(input, { allowlist: [ROOT] }));
    const d = planDatabases(p); const me = await owner();
    const first = await importAll(p, d, me.token);
    expect(first).toMatchObject({ dbs: 1, properties: 7, created: 44, uploaded: 5, bodies: 44 });
    const s = await dbShape(me.id);

    // The database sits in its own page under the root page of the same title, by the database block only: never a
    // markdown table in the host page.
    expect(s.dbs).toHaveLength(1);
    const host = s.byId.get(s.dbs[0]!.document_id)!;
    expect(host.title).toBe('작업 기록');
    expect(host.body).toBe(`\`\`\`database\n${s.dbs[0]!.id}\n\`\`\``);
    expect(s.byId.get(host.parent_id!)!.title).toBe('작업 기록');
    expect(s.docs.every((doc) => doc.share_token === null)).toBe(true);
    expect(s.props.map((pr) => `${pr.name}:${pr.type}`)).toEqual(['상태:status', '날짜:date', '담당:select', '점수:number', '검토:checkbox', '메모:text', '분류:select']);

    // Each row's values are its CSV row's, keyed by its date (all 44 differ); line breaks inside a cell survive.
    expect(s.rows).toHaveLength(44);
    const [header, ...csv] = parseCsv(readFileSync(join(input, ALL_CSV), 'utf8'));
    const byDate = new Map(s.rows.map((r) => [s.readable(r.values)['날짜'] as { start: string }, r] as const).map(([date, r]) => [date.start, r]));
    for (const cells of csv) {
      const cell = (name: string) => cells[header!.indexOf(name)]!;
      const day = cell('날짜').split(' → ')[0]!.match(/(\d+)년 (\d+)월 (\d+)일/)!;
      const row = byDate.get(`${day[1]}-${day[2]!.padStart(2, '0')}-${day[3]!.padStart(2, '0')}`)!;
      const values = s.readable(row.values); const doc = s.byId.get(row.document_id)!;
      expect(doc.title).toBe(cell('이름'));
      expect(doc.parent_id).toBe(host.id);
      expect(values['상태']).toBe(cell('상태'));
      expect(values['담당']).toBe(cell('담당'));
      expect(values['분류']).toBe(cell('분류'));
      expect(values['점수']).toBe(Number(cell('점수')));
      expect(values['검토']).toBe(cell('검토') === 'Yes');
      expect(values['메모']).toBe(cell('메모') || undefined);
      expect((values['날짜'] as { end: string | null }).end === null).toBe(!cell('날짜').includes('→'));
      // The body: no heading or property block, the multi-line table as written.
      const n = Number(doc.body.match(/^행 (\d+) 본문입니다\.$/m)?.[1]);
      expect(doc.body).toMatch(new RegExp(`^행 ${n} 본문입니다\\.\\n\\n\\| 단계 \\| 내용 \\|\\n\\| --- \\| --- \\|\\n\\| 준비 \\| 자료 수집 ${n}<br>초안 작성 \\|`));
      expect(doc.body).not.toMatch(/^(상태|날짜|메모): /m);
    }
    // Each row document's body is its own page's (행 n), the page whose date the row carries.
    expect(bodyDates(s)).toEqual(Object.fromEntries([...Array(44).keys()].map((n) => [n, dayOf(n)])));
    expect([...new Set(s.rows.map((r) => s.readable(r.values)['메모']).filter((m) => typeof m === 'string' && m.includes('\n')))]).toHaveLength(8);
    expect(s.rows.map((r) => s.readable(r.values)['상태'])).toEqual(expect.arrayContaining(['시작 전']));
    expect(s.rows.filter((r) => s.readable(r.values)['상태'] === '완료')).toHaveLength(43);

    // PNGs: stored on the row that links them, never on another of the same title; MP4 links left as written.
    const filesOf = (n: number) => s.files.filter((f) => s.byId.get(f.document_id)!.body.includes(`행 ${n} 본문`)).map((f) => Buffer.from(objects.get(f.path)!).toString('latin1').slice(8)).sort();
    expect(s.files).toHaveLength(5);
    expect(filesOf(40)).toEqual(['synthetic png 40-0', 'synthetic png 40-1']);
    expect(filesOf(43)).toEqual(['synthetic png 43-0', 'synthetic png 43-1', 'synthetic png 43-2']);
    for (const f of s.files) expect(s.byId.get(f.document_id)!.body).toContain(`/files/${f.id})`);
    expect(s.docs.filter((doc) => /\[기록-\d+-0\.mp4\]\([^)]+\.mp4\)/.test(doc.body))).toHaveLength(2);
    // The template is no row and is not imported.
    expect(s.docs.some((doc) => doc.title.includes('템플릿') || doc.body.includes('템플릿'))).toBe(false);
    const mapping = JSON.parse(readFileSync(join(work, 'state', 'db-mapping.json'), 'utf8'));
    expect(Object.keys(mapping.dbs[DB].rows)).toHaveLength(44);
    expect(Object.values(mapping.dbs[DB].rows).every((r) => (r as { id?: string }).id)).toBe(true);

    const again = await importAll(p, d, me.token);
    expect(again).toMatchObject({ dbs: 0, properties: 0, created: 0, recovered: 0, reused: 44, uploaded: 0, bodies: 0, values: 0, unchanged: 44 });
    expect((await dbShape(me.id)).text).toEqual(s.text);
    p.cleanup();
  });

  it('gives the same result from a split zip export as from the folder', async () => {
    const zipped = join(work, 'zipped'); pack(input, zipped);
    const shapes = [];
    for (const source of [input, zipped]) {
      const { result: [p, d], seen } = traced(() => { const p = plan(source, { allowlist: [ROOT] }); return [p, planDatabases(p)] as const; });
      expect(p.undecidable, source).toBe(0);
      expect(report(d), source).toContain('올릴 첨부 5, 미지원 형식 2');
      const me = await owner();
      await importAll(p, d, me.token, join(work, `state-${shapes.length}`));
      // Inside the zip too, the suffix folders give up only their linked PNGs, one by one.
      expect(seen.filter(([kind, rel]) => kind === 'extract' && / [a-z0-9]{9}\//.test(rel)).map(([, rel]) => posix.basename(rel)).sort())
        .toEqual(source === zipped ? ['기록-40-0.png', '기록-40-1.png', '기록-43-0.png', '기록-43-1.png', '기록-43-2.png'] : []);
      shapes.push((await dbShape(me.id)).text);
      p.cleanup();
    }
    expect(shapes[1]).toEqual(shapes[0]);
  });

  it('ends with the same result after stopping at any request, whether the request was lost or its reply was', async () => {
    const p = plan(input, { allowlist: [ROOT] }); const d = planDatabases(p);
    const base = await owner(); let calls = 0;
    await importAll(p, d, base.token, join(work, 'clean'), ((url: string, init?: RequestInit) => { calls++; return viaApp(url, init); }) as typeof fetch);
    const expected = (await dbShape(base.id)).text;
    // Every early request, then a spread over the rest: creation of the host, database, properties, rows, files, bodies.
    const points = [...Array(calls).keys()].filter((k) => k < 20 || k % 9 === 0 || k > calls - 4);
    for (const k of points) for (const lost of ['request', 'reply']) {
      const me = await owner(); const state = join(work, `resume-${k}-${lost}`); let n = 0;
      const failing = (async (url: string, init?: RequestInit) => {
        if (n++ !== k) return viaApp(url, init);
        if (lost === 'reply') await viaApp(url, init);
        throw new Error('network down');
      }) as typeof fetch;
      await expect(importAll(p, d, me.token, state, failing)).rejects.toThrow('network down');
      await importAll(p, d, me.token, state);
      const s = await dbShape(me.id);
      expect(s.dbs, `${k} ${lost}`).toHaveLength(1);
      expect(s.text, `${k} ${lost}`).toEqual(expected);
    }
    p.cleanup();
  }, 120_000);

  it("keeps another owner out: their token cannot use this mapping, and this owner's database is a 404 to them", async () => {
    const p = plan(input, { allowlist: [ROOT] }); const d = planDatabases(p);
    const me = await owner(); const other = await owner();
    await importAll(p, d, me.token);
    const databaseId = (await dbShape(me.id)).dbs[0]!.id;
    const response = await app.request(`/api/databases/${databaseId}`, { headers: { authorization: `Bearer ${other.token}` } });
    expect(response.status).toBe(404);
    await expect(applyDatabases(p, d, { baseUrl: 'http://localhost', token: other.token, stateDir: join(work, 'state'), fetch: viaApp })).rejects.toThrow('다른 소유자');
    expect((await pool.query('SELECT count(*)::int AS n FROM databases WHERE owner_id = $1', [other.id])).rows[0].n).toBe(0);
    p.cleanup();
  });
});

describe('YG-127 Notion DB import: attachments by link (rule R)', () => {
  /** The pilot's other shape: every PNG of the same-title rows in one shared folder "<title>/". */
  const shareFolder = () => {
    const shared = join(input, DIR, SAME); mkdirSync(shared);
    for (const suffix of ['x7k2m9q4w', 'b3n8v1c6z']) {
      const from = join(input, DIR, `${SAME} ${suffix}`);
      for (const f of readdirSync(from)) cpSync(join(from, f), join(shared, f));
      rmSync(from, { recursive: true });
    }
    for (const name of readdirSync(join(input, DIR)).filter((n) => n.startsWith(SAME) && n.endsWith('.md'))) {
      const file = join(input, DIR, name);
      writeFileSync(file, readFileSync(file, 'utf8').replace(/\(%EC%A3%BC%EA%B0%84%20%EC%A0%90%EA%B2%80%20[a-z0-9]{9}\//g, `(${encodeURIComponent(SAME)}/`));
    }
  };

  it('opens a shared folder of the same-title rows by link only, each file on its own row', async () => {
    shareFolder();
    const { result: [p, d], seen } = traced(() => { const p = plan(input, { allowlist: [ROOT] }); return [p, planDatabases(p)] as const; });
    expect(p.undecidable).toBe(0); expect(d.units).toBe(3); expect(d.blocked).toBe(0);
    expect(seen.filter(([kind, rel]) => kind === 'list' && rel === `${DIR}/${SAME}`)).toEqual([]);
    const me = await owner();
    await importAll(p, d, me.token);
    const s = await dbShape(me.id);
    const owners = new Map(s.files.map((f) => [Buffer.from(objects.get(f.path)!).toString('latin1').slice(8), s.byId.get(f.document_id)!.body.match(/^행 (\d+) /)![1]]));
    expect(Object.fromEntries(owners)).toEqual({ 'synthetic png 40-0': '40', 'synthetic png 40-1': '40', 'synthetic png 43-0': '43', 'synthetic png 43-1': '43', 'synthetic png 43-2': '43' });
    p.cleanup();
  });

  it('never lists a folder named like a unique row, nor its unlinked files: only what the row links, folder or zip', () => {
    // "인증 흐름/" bears the name of one row page only; a name still decides nothing inside a database's folder.
    const folder = join(input, DIR, '인증 흐름');
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('synthetic png 5-1')]);
    writeFileSync(join(folder, '기록-5-1.png'), png); writeFileSync(join(folder, '형제.png'), png); writeFileSync(join(folder, '형제.md'), '# 형제\n');
    const page = join(input, DIR, `인증 흐름 ${rowId(5)}.md`);
    writeFileSync(page, `${readFileSync(page, 'utf8')}\n![b](${encodeURIComponent('인증 흐름')}/${encodeURIComponent('기록-5-1.png')})\n`);
    const zipped = join(work, 'zipped'); pack(input, zipped);
    for (const source of [input, zipped]) for (const allowlist of [[ROOT], undefined]) {
      const { result: [p, d], seen } = traced(() => { const p = plan(source, { allowlist }); return [p, planDatabases(p)] as const; });
      expect(p.undecidable, source).toBe(0); expect(d.blocked, source).toBe(0);
      const inFolder = seen.filter(([, rel]) => rel.startsWith(`${DIR}/인증 흐름/`) || rel === `${DIR}/인증 흐름`);
      expect(inFolder.filter(([kind, rel]) => kind === 'list' || !rel.endsWith('/기록-5-1.png')), `${source} ${allowlist}`).toEqual([]);
      expect(inFolder.length, source).toBeGreaterThan(0);
      expect([...d.dbs[0]!.uploads.keys()].filter((k) => k.includes('인증 흐름')), source).toEqual([`page:${rowId(5)}\n${DIR}/인증 흐름/기록-5-1.png`]);
      p.cleanup();
    }
  });

  it('blocks, and opens nothing, when one page of a shared folder is excluded', () => {
    shareFolder();
    // Row 0 (another title, so still tied to its page) links a file of the shared folder too.
    const zero = join(input, DIR, readdirSync(join(input, DIR)).find((f) => f.endsWith(`${rowId(0)}.md`))!);
    writeFileSync(zero, `${readFileSync(zero, 'utf8')}\n![x](${encodeURIComponent(SAME)}/%EA%B8%B0%EB%A1%9D-40-0.png)\n`);
    const { result: [p, d], seen } = traced(() => { const p = plan(input, { allowlist: [ROOT], exclude: [rowId(41)] }); return [p, planDatabases(p)] as const; });
    // The other three same-title rows cannot be told apart from the excluded one; row 0's link points into a folder
    // that an excluded page may own.
    expect(d.dbs[0]!.blocked).toEqual({ '같은 제목 페이지 중 속성까지 같은 하나로 확정 못 함': 4, '첨부 링크: 제외 규칙': 1 });
    expect(seen.filter(([, rel]) => rel.startsWith(`${DIR}/${SAME}/`) || rel.includes(rowId(41)))).toEqual([]);
    p.cleanup();
  });

  it('refuses a symlink in an undecidable folder before reading through it', () => {
    const outside = join(work, 'secret.png'); writeFileSync(outside, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]));
    const linked = join(input, DIR, `${SAME} x7k2m9q4w`, '기록-40-0.png'); unlinkSync(linked); symlinkSync(outside, linked);
    const { result: [p, d], seen } = traced(() => { const p = plan(input, { allowlist: [ROOT] }); return [p, planDatabases(p)] as const; });
    expect(d.dbs[0]!.blocked).toMatchObject({ '첨부 링크: symlink 거부': 1 });
    expect(seen.filter(([kind, rel]) => kind === 'read' && rel.endsWith('기록-40-0.png'))).toEqual([]);
    p.cleanup();
  });

  it('fuzz: opens only what rule R keeps or an allowed row links in an undecidable folder; blocks every unsafe link', () => {
    let seed = 0x127;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const pick = <T>(items: T[]) => items[Math.floor(rand() * items.length)]!;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const coverage = { unitReads: 0, blocked: 0, uploads: 0, zips: 0, shared: 0, excludedRows: 0, uniqueNamed: 0 };
    for (let round = 0; round < 50; round++) {
      let serial = 0; const hex = () => (++serial).toString(16).padStart(8, '0') + (round + 1).toString(16).padStart(24, 'a');
      const [rid, sid, did] = [hex(), hex(), hex()];
      const files = new Map<string, string | Buffer>();
      const R = 'W/R'; const D = `${R}/D`;
      files.set(`W/R ${rid}.md`, '# R\n'); files.set(`W/S ${sid}.md`, '# S\n'); files.set('W/S/secret.png', png);
      type Row = { id: string; title: string; date: string; folder: string; kind: string; own: string[]; links: string[] };
      const rows: Row[] = [];
      for (let i = 0, n = 2 + Math.floor(rand() * 5); i < n; i++) {
        const title = pick(['가', '나', '다']); const id = hex();
        const kind = pick(['titled', 'suffix', 'old']);
        const folder = kind === 'titled' ? title : kind === 'suffix' ? `${title} ${hex().slice(0, 9).replace(/\d/g, (c) => 'qrstuvwxyz'[+c]!)}` : `${title} ${id}`;
        const own = [...Array(Math.floor(rand() * 3)).keys()].map((j) => `${D}/${folder}/f${i}-${j}.png`);
        if (rand() < 0.3) own.push(`${D}/${folder}/v${i}.mp4`);
        rows.push({ id, title, date: `2025-01-${String(i + 1).padStart(2, '0')}`, folder, kind, own, links: [...own] });
      }
      for (const row of rows) for (const f of row.own) files.set(f, f.endsWith('.mp4') ? 'mp4' : png);
      // Extra links: another row's file (two rows on one file), a file elsewhere, out of the export, a missing file.
      for (const row of rows) {
        const others = rows.flatMap((r) => (r === row ? [] : r.own));
        if (others.length && rand() < 0.15) row.links.push(pick(others));
        if (rand() < 0.15) row.links.push('W/S/secret.png');
        if (rand() < 0.1) row.links.push('../outside.png');
        if (rand() < 0.1) row.links.push(`${D}/${row.folder}/missing.png`);
      }
      for (const row of rows) {
        const href = (to: string) => (to.startsWith('../') ? `../../../${to}` : posix.relative(D, to).split('/').map(encodeURIComponent).join('/'));
        files.set(`${D}/${row.title} ${row.id}.md`, `# ${row.title}\n\n날짜: ${row.date}\n\n본문\n\n${row.links.map((to) => `![a](${href(to)})`).join('\n')}\n`);
      }
      const csv = (order: Row[]) => `이름,날짜\n${order.map((r) => `${r.title},${r.date}`).join('\n')}\n`;
      files.set(`${R}/D ${did}.csv`, csv(rows)); files.set(`${R}/D ${did}_all.csv`, csv([...rows].reverse()));
      const withAllowlist = rand() < 0.7; const rootAllowed = !withAllowlist || rand() < 0.85;
      const excluded = rows.filter(() => rand() < 0.12).map((r) => r.id);
      const source = join(work, `fuzz-${round}`); mkdirSync(source);
      const zipped = rand() < 0.4;
      if (zipped) writeFileSync(join(source, 'Export-f-Part-1.zip'), zip([...files].map(([name, data]) => ({ name, data }))));
      else for (const [name, data] of files) { mkdirSync(join(source, posix.dirname(name)), { recursive: true }); writeFileSync(join(source, name), data); }

      // The model. A folder is excluded with any excluded page of its name; under an allowlist, a folder no single page
      // owns cannot be judged (a unit), and only rows not tied to an excluded page are imported (bound).
      const isExcludedRow = (r: Row) => excluded.includes(r.id);
      const mates = (r: Row) => rows.filter((o) => o.title === r.title);
      const candidates = (r: Row) => (r.kind === 'titled' ? mates(r) : r.kind === 'old' ? [r] : []);
      const folderOut = (r: Row) => candidates(r).some(isExcludedRow);
      // Every folder inside the database's folder is a unit, whatever its name and with or without an allowlist.
      const isUnit = (r: Row) => !folderOut(r);
      const bound = rows.filter((r) => !isExcludedRow(r) && !mates(r).some(isExcludedRow));
      const rowOfFolder = (dir: string) => rows.find((r) => `${D}/${r.folder}` === dir);
      const kept = (rel: string) => {
        if (!rootAllowed) return false;
        if (rel.startsWith('W/S')) return !withAllowlist;
        const row = rows.find((r) => rel === `${D}/${r.title} ${r.id}.md`);
        if (row) return !isExcludedRow(row);
        const owner = rowOfFolder(posix.dirname(rel)) ?? rowOfFolder(rel);
        return !owner || !folderOut(owner) && !isUnit(owner);
      };
      // A linked PNG in such a folder may be looked up even when it is missing; it is still only that one path.
      const linkedPng = new Set(bound.flatMap((r) => r.links).filter((to) => to.endsWith('.png')));
      const allowed = (kind: string, rel: string) => kept(rel) || kind !== 'list' && linkedPng.has(rel) && isUnit(rowOfFolder(posix.dirname(rel))!);

      const { result: p, seen } = traced(() => plan(source, { exclude: excluded, allowlist: withAllowlist ? [rootAllowed ? rid : 'f'.repeat(32)] : undefined }));
      const { result: d, seen: dbSeen } = traced(() => planDatabases(p));
      for (const [kind, rel] of [...seen, ...dbSeen]) {
        if (rel === 'Export-f-Part-1.zip' || rel === '' || rel === 'W' || rel === 'W/S' && !withAllowlist) continue;
        expect(allowed(kind, rel), `round ${round}: ${kind} ${rel}`).toBe(true);
        if (kind !== 'list' && rowOfFolder(posix.dirname(rel)) && isUnit(rowOfFolder(posix.dirname(rel))!)) coverage.unitReads++;
      }
      expect(p.undecidable, `round ${round}`).toBe(0);
      if (!rootAllowed) { expect(d.dbs, `round ${round}`).toEqual([]); p.cleanup(); continue; }
      // Unsafe: a bound row's link out of the export, to what rule R leaves out, or to a file another bound row links.
      const unsafe = bound.some((r) => r.links.some((to) => to.startsWith('../') || to.startsWith('W/S') && withAllowlist
        || rows.some((o) => o.own.includes(to) && folderOut(o)) || bound.some((o) => o !== r && o.links.includes(to) && files.has(to))));
      const blocked = d.dbs[0]!.blocked;
      if (excluded.length) { expect(d.blocked, `round ${round}`).toBeGreaterThan(0); coverage.excludedRows++; }
      else expect(Object.keys(blocked).length > 0, `round ${round}: ${JSON.stringify(blocked)}`).toBe(unsafe);
      if (!excluded.length && !unsafe) {
        const expected = bound.flatMap((r) => [...new Set(r.links)].filter((to) => to.endsWith('.png') && files.has(to)).map((to) => `page:${r.id}\n${to}`));
        expect([...d.dbs[0]!.uploads.keys()].sort(), `round ${round}`).toEqual(expected.sort());
        coverage.uploads += expected.length;
      }
      if (Object.keys(blocked).length) coverage.blocked++;
      if (zipped) coverage.zips++;
      if (rows.some((r) => r.kind === 'titled' && mates(r).length > 1)) coverage.shared++;
      if (rows.some((r) => r.kind !== 'suffix' && mates(r).length === 1 && r.own.some((f) => f.endsWith('.png')))) coverage.uniqueNamed++;
      p.cleanup();
    }
    for (const [what, n] of Object.entries(coverage)) expect(n, what).toBeGreaterThan(0);
  });
});

describe('YG-127 Notion DB import: CLI', () => {
  it('dry-runs without writing, masks ids, and refuses --apply without a token', () => {
    writeFileSync(join(work, 'allow.txt'), `${ROOT}\n`);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_') && k !== 'YGGDRASIL_PAT'));
    const dry = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/notion-db-import.ts', input, '--root-allowlist', join(work, 'allow.txt')], { encoding: 'utf8', env });
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('Notion DB 점검');
    expect(dry.stdout).toContain('판정 불가 폴더 0');
    expect(dry.stdout).not.toMatch(/[0-9a-f]{32}/);
    const wet = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/notion-db-import.ts', input, '--apply', '--url', 'http://localhost:1'], { encoding: 'utf8', env });
    expect(wet.status).toBe(1);
    expect(wet.stderr).toContain('YGGDRASIL_PAT');
  });
});
