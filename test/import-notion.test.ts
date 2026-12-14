import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { apply, cleanTitle, parseCsv, plan, readList, report, ROOT_TITLE } from '../scripts/import-notion.js';
import { matchRows } from '../scripts/notion-rows.js';
import { createApp } from '../src/server/app.js';
import { issuePat } from '../src/server/pats.js';
import type { FileStorage } from '../src/server/storage.js';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
afterAll(() => pool.end());

const HOME = '1a2b3c4d5e6f40718293a4b5c6d7e8f1';
const OTHER = '7a2b3c4d5e6f40718293a4b5c6d7e8f7';
const P = 'Private & Shared';
const SUB_DIR = `${P}/가짜 홈 ${HOME}`;
const SUB = `하위 페이지 4a2b3c4d5e6f40718293a4b5c6d7e8f4.md`;
const objects = new Map<string, ArrayBuffer>();
const storage: FileStorage = { put: async (path, bytes) => { objects.set(path, bytes.slice().buffer); }, get: async (path) => objects.get(path) ?? null };
const app = createApp(undefined, undefined, storage);
const viaApp = ((url: string, init?: RequestInit) => app.request(url, init)) as typeof fetch;

let work: string; let input: string; let outside: string;
beforeEach(() => {
  // A throwaway copy with what git cannot carry portably: an NFD file name and symlinks in and out of the export.
  work = mkdtempSync(join(tmpdir(), 'notion-import-'));
  input = join(work, 'export');
  cpSync('test/fixtures/notion-export-sample', input, { recursive: true });
  renameSync(join(input, SUB_DIR, SUB), join(input, SUB_DIR, SUB.normalize('NFD')));
  outside = join(work, 'outside-marker.md');
  writeFileSync(outside, '# 바깥 표식\n');
  symlinkSync(outside, join(input, P, '바깥 링크 9a2b3c4d5e6f40718293a4b5c6d7e8f9.md'));
  symlinkSync(join(input, SUB_DIR, `하위 페이지 4a2b3c4d5e6f40718293a4b5c6d7e8f4`, '그림.png'), join(input, P, '안쪽 링크.png'));
  mkdirSync(join(input, '__MACOSX', P), { recursive: true });
  writeFileSync(join(input, '__MACOSX', P, '._가짜 홈 1a2b3c4d5e6f40718293a4b5c6d7e8f1.md'), '\x00\x05\x16\x07 AppleDouble');
  // Plans make their temp dirs in this test's own TMPDIR, inside work: removed with it even when a test fails before
  // cleanup() (workers do not run the exit hook), and never touching another run's temp dirs.
  const tmp = process.env.TMPDIR;
  process.env.TMPDIR = join(work, 'tmp'); mkdirSync(process.env.TMPDIR);
  return () => {
    if (tmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmp;
    rmSync(work, { recursive: true, force: true });
  };
});

async function owner() {
  const id = crypto.randomUUID();
  return { id, token: (await issuePat(id, 'notion import test')).token };
}
const run = (p: ReturnType<typeof plan>, token: string, stateDir = join(work, 'state'), send = viaApp) =>
  apply(p, { baseUrl: 'http://localhost', token, stateDir, fetch: send });

async function documentsOf(ownerId: string) {
  return (await pool.query('SELECT id, parent_id, title, body, share_token FROM documents WHERE owner_id = $1 ORDER BY created_at, id', [ownerId])).rows as { id: string; parent_id: string | null; title: string; body: string; share_token: string | null }[];
}
/** Ids swapped for titles, so two imports can be compared. */
async function shape(ownerId: string) {
  const docs = await documentsOf(ownerId);
  const files = (await pool.query('SELECT id, document_id FROM document_files WHERE owner_id = $1', [ownerId])).rows as { id: string; document_id: string }[];
  const name = new Map([...docs.map((d) => [d.id, `doc:${d.title}`] as const), ...files.map((f) => [f.id, `file@${docs.find((d) => d.id === f.document_id)?.title}`] as const)]);
  const swap = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => name.get(id) ?? 'UNKNOWN');
  return { docs: docs.map((d) => `${swap(d.parent_id ?? 'top')} > ${d.title}\n${swap(d.body)}`).sort(), files: files.map((f) => name.get(f.id)).sort() };
}

describe('YG-115 Notion import: dry-run', () => {
  it('counts pages, DBs, rows, files and problems without writing or calling anything', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const before = tree(work);
    const p = plan(input, { exclude: [OTHER] });
    const text = report(p);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(tree(work)).toEqual(before);
    fetchSpy.mockRestore();

    expect(p.docs.map((d) => d.kind).sort()).toEqual(['db', 'folder', 'page', 'page', 'page', 'page', 'page', 'row', 'row']);
    expect(text).toContain('만들 문서: 10 = 루트 "Notion 이관" 1 + 페이지 5 + DB 1 + CSV 전용 행 2 + 폴더 1');
    expect(text).toContain('DB 행(하위 페이지): 3');
    expect(p.fileRefs.size).toBe(3);
    expect([...p.rejectedFiles.values()].sort()).toEqual(['내용이 형식과 다름', '허용되지 않는 형식(.txt)']);
    expect(p.links.map((l) => l.reason).sort()).toEqual(['거부 파일: 내용이 형식과 다름', '거부 파일: 허용되지 않는 형식(.txt)', '대상 없음', '입력 폴더 밖 경로 거부', '입력 폴더 밖 경로 거부', '절대경로 거부']);
    expect(p.excludedLinks).toBe(2);
    expect(p.excluded).toEqual({ '제외 규칙': 1 });
    expect(text).not.toMatch(new RegExp(`남의|${OTHER}`));
    expect(text).not.toMatch(/[0-9a-f]{32}/);
    expect(text).toContain('가짜 홈 [1a2b…]');
    expect(p.titleIssues.map((t) => t.reason).sort()).toEqual(['200자로 자름', '빈 제목 → 제목 없음', '빈 제목 → 제목 없음']);
    // Symlinks: one leaving the export is refused and never read; one staying inside is followed like a file.
    expect(p.rejected).toEqual([expect.objectContaining({ where: `${P}/바깥 링크 9a2b3c4d5e6f40718293a4b5c6d7e8f9.md`, reason: '입력 폴더 밖' })]);
    expect(p.docs.some((d) => d.title === '바깥 표식')).toBe(false);
    expect(p.top.map((t) => t.id)).toEqual([HOME]);
    expect(text).not.toContain('바깥 표식');
  });

  it('keeps only allowlisted top-level pages, with or without dashes', () => {
    const allowFile = join(work, 'allow.txt');
    writeFileSync(allowFile, `# 내 페이지\n1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f1\ndeadbeefdeadbeefdeadbeefdeadbeef\n`);
    const p = plan(input, { allowlist: readList(allowFile, 'allowlist') });
    expect(p.excluded).toEqual({ 'allowlist 밖': 1 });
    expect(p.allowlist).toEqual({ matched: 1, unmatched: ['dead…'] });
    const text = report(p);
    expect(text).toContain('root allowlist: 일치 root 1, 미일치 id 1 (dead…)');
    expect(text).not.toMatch(new RegExp(`남의|${OTHER}|deadbeefdeadbeef`));
    expect(p.docs.every((d) => !d.key.includes(OTHER))).toBe(true);
    // Only the folder wrapper and the home tree remain; the attachment-only folder is not a page.
    expect(p.docs.filter((d) => d.parent?.kind === 'folder').map((d) => d.title)).toEqual(['가짜 홈']);
    writeFileSync(allowFile, 'not-an-id\n');
    expect(() => readList(allowFile, 'allowlist')).toThrow('1번째 항목');
  });

  it('treats an allowlist file with no ids as matching nothing', async () => {
    const allowFile = join(work, 'empty.txt');
    writeFileSync(allowFile, '# 아직 비어 있음\n\n');
    const p = plan(input, { allowlist: readList(allowFile, 'allowlist') });
    expect(p.allowlist).toEqual({ matched: 0, unmatched: [] });
    expect(p.docs).toEqual([]);
    expect(report(p)).toContain('일치 root 0');
    await expect(run(p, 'unused')).rejects.toThrow('일치하는 root 페이지가 없습니다');
  });

  it('refuses to apply when no allowlisted root matches or nothing is left to import, and names no excluded page', async () => {
    const none = plan(input, { allowlist: ['deadbeefdeadbeefdeadbeefdeadbeef'] });
    expect(none.allowlist).toEqual({ matched: 0, unmatched: ['dead…'] });
    expect(report(none)).toContain('경고: 일치하는 root가 없어 --apply 를 거부합니다');
    await expect(run(none, 'unused')).rejects.toThrow('일치하는 root 페이지가 없습니다');

    // With both top-level pages excluded, the wrapper folder holds nothing and is not created; neither is the root.
    const empty = plan(input, { exclude: [HOME, '남의 공유 페이지'] });
    expect(empty.docs).toEqual([]);
    expect(empty.excluded).toEqual({ '제외 규칙': 2, '빈 폴더': 1 });
    const text = report(empty);
    expect(text).toContain('만들 문서: 0 = 루트 "Notion 이관" 0');
    expect(text).toContain('제목 처리 0');
    expect(text).not.toMatch(/가짜 홈|남의|Long|긴제목|Private & Shared\//);
    await expect(run(empty, 'unused')).rejects.toThrow('가져올 페이지가 없습니다');
    expect(existsSync(join(work, 'state'))).toBe(false);
  });

  it('leaves an id-less top-level page out of an allowlisted import', () => {
    writeFileSync(join(input, P, '메모.md'), '# 메모\n\nNotion id가 없는 최상위 페이지\n');
    const p = plan(input, { allowlist: [HOME] });
    expect(p.excluded).toEqual({ 'allowlist 밖': 2 });
    expect(p.docs.some((d) => d.title === '메모')).toBe(false);
    expect(report(p)).not.toContain('메모');
    expect(plan(input).top.map((t) => t.id)).toEqual([HOME, OTHER, 'id 없음']);
  });

  it('never names an excluded page through a link to something missing under it', () => {
    appendFileSync(join(input, P, `가짜 홈 ${HOME}.md`), `\n[없는 첨부](남의%20공유%20페이지%20${OTHER}/missing.png) [폴더](남의%20공유%20페이지%20${OTHER})\n`);
    for (const p of [plan(input, { exclude: [OTHER] }), plan(input, { allowlist: [HOME] })]) {
      expect(p.excludedLinks).toBe(4);
      expect(report(p)).not.toMatch(new RegExp(`남의|${OTHER}`));
    }
  });

  it('cleans titles and parses quoted CSV cells', () => {
    expect(cleanTitle('  ')).toBe('제목 없음');
    expect(cleanTitle('Untitled')).toBe('제목 없음');
    expect(cleanTitle('가'.repeat(199) + '😀')).toBe('가'.repeat(199));
    expect(cleanTitle('a'.repeat(250))).toHaveLength(200);
    expect(cleanTitle('한글'.normalize('NFD'))).toBe('한글');
    expect(parseCsv('﻿a,b\r\n"x, ""y""\nz",\n')).toEqual([['a', 'b'], ['x, "y"\nz', '']]);
  });
});

describe('YG-115 Notion import: apply', () => {
  it('rebuilds the tree under one private root, swaps links and files, and a rerun changes nothing', async () => {
    const me = await owner();
    const p = plan(input, { exclude: ['남의 공유 페이지'] });
    const lines: string[] = [];
    const first = await apply(p, { baseUrl: 'http://localhost', token: me.token, stateDir: join(work, 'state'), fetch: viaApp, log: (line) => lines.push(line) });
    const logged = lines.join('\n') + readFileSync(join(work, 'state', 'import.log'), 'utf8');
    expect(logged).toContain('created');
    expect(logged).not.toMatch(new RegExp(`남의|${OTHER}|[0-9a-f]{32}|${me.token}`));
    expect(first).toMatchObject({ created: 10, uploaded: 3, recovered: 0 });

    const docs = await documentsOf(me.id);
    const byTitle = (title: string) => docs.find((d) => d.title === title)!;
    const root = byTitle(ROOT_TITLE);
    expect(docs).toHaveLength(10);
    expect(docs.every((d) => d.share_token === null)).toBe(true);
    expect(root.parent_id).toBeNull();
    expect(byTitle('Private & Shared').parent_id).toBe(root.id);
    const home = byTitle('가짜 홈'); const sub = byTitle('하위 페이지'); const db = byTitle('회의록 DB');
    expect([sub.parent_id, db.parent_id, docs.find((d) => d.title === '제목 없음' && d.parent_id === home.id)?.parent_id]).toEqual([home.id, home.id, home.id]);
    expect(byTitle('첫 회의').parent_id).toBe(db.id);
    expect(byTitle('둘째 회의')).toMatchObject({ parent_id: db.id, body: '- **이름**: 둘째 회의\n- **상태**: 진행\n- **메모**: \n' });
    expect(docs.find((d) => d.title.startsWith('긴제목'))!.title).toHaveLength(200);
    expect(docs.some((d) => d.title.includes('남의') || d.title.includes('바깥'))).toBe(false);

    // Internal links (URL-encoded, NFD on disk, notion.so) point at new ids; the rest stays as written.
    expect(home.body.match(/\[하위 페이지\]\(#document-([0-9a-f-]+)\)/g)).toEqual([`[하위 페이지](#document-${sub.id})`, `[하위 페이지](#document-${sub.id})`]);
    expect(home.body).toContain(`[하위 URL](#document-${sub.id})`);
    expect(home.body).toContain(`[회의록](#document-${db.id})`);
    expect(home.body).toContain('[예시](https://example.com/a_(b))');
    expect(home.body).toContain('[passwd](../../../etc/passwd) ![hosts](/etc/hosts)');
    expect(home.body).toContain(`[남의 페이지](남의%20공유%20페이지%20${OTHER}.md)`);
    expect(home.body).toContain('`[코드](');
    expect(home.body).toContain('<aside>');
    expect(home.body).not.toMatch(/^# /);
    expect(sub.body).toContain(`[홈으로](#document-${home.id})`);
    expect(sub.body).toMatch(/\[보고서 PDF\]\(\/files\/[0-9a-f-]{36}\)/);
    expect(sub.body).toContain('notes.txt)');
    expect(db.body).toContain(`| [첫 회의](#document-${byTitle('첫 회의').id}) | 완료 | 쉼표, 따옴표 "인용" \\| 파이프<br>개행 |`);
    expect(db.body).toContain(`| [둘째 회의](#document-${byTitle('둘째 회의').id}) | 진행 |  |`);
    const blankRow = docs.find((d) => d.title === '제목 없음' && d.parent_id === db.id)!;
    expect(db.body).toContain(`| [제목 없음](#document-${blankRow.id}) | 보류 |  |`);

    const files = (await pool.query('SELECT id, document_id, mime, size, path FROM document_files WHERE owner_id = $1', [me.id])).rows;
    expect(files.map((f) => f.mime).sort()).toEqual(['application/pdf', 'image/png', 'image/png']);
    for (const f of files) expect(docs.find((d) => d.id === f.document_id)!.body).toContain(`/files/${f.id}`);
    expect(files.every((f) => objects.has(f.path))).toBe(true);
    const served = await app.request(`/files/${files[0].id}`, { headers: { authorization: 'Bearer test-owner-token' } });
    expect(served.status).toBe(404);

    const mapping = readFileSync(join(work, 'state', 'mapping.json'), 'utf8') + readFileSync(join(work, 'state', 'import.log'), 'utf8');
    expect(mapping).not.toContain(me.token);
    expect(statSync(join(work, 'state', 'mapping.json')).mode & 0o077).toBe(0);

    const again = await run(plan(input, { exclude: ['남의 공유 페이지'] }), me.token);
    expect(again).toMatchObject({ created: 0, recovered: 0, uploaded: 0, bodies: 0, reused: 10 });
    expect(await documentsOf(me.id)).toEqual(docs);
  });

  it('finishes with the same result after stopping at any request, whether the request was lost or its reply was', async () => {
    const clean = await owner();
    await run(plan(input, { exclude: [OTHER] }), clean.token, join(work, 'clean'));
    const expected = await shape(clean.id);
    let calls = 0;
    await run(plan(input, { exclude: [OTHER] }), (await owner()).token, join(work, 'count'), (async (url: string, init?: RequestInit) => { calls++; return viaApp(url, init); }) as typeof fetch);
    expect(calls).toBe(24); // 1 root check, 10 creates, 1 root body, 3 uploads, 9 bodies

    for (const replyLost of [false, true]) {
      for (let stopAt = 1; stopAt <= calls; stopAt++) {
        const me = await owner(); const state = join(work, `stop-${replyLost}-${stopAt}`); let n = 0;
        const flaky = (async (url: string, init?: RequestInit) => {
          if (++n === stopAt) { if (replyLost) await viaApp(url, init); throw new Error('network down'); }
          return viaApp(url, init);
        }) as typeof fetch;
        await expect(run(plan(input, { exclude: [OTHER] }), me.token, state, flaky)).rejects.toThrow('network down');
        await run(plan(input, { exclude: [OTHER] }), me.token, state);
        expect(await shape(me.id), `stop at request ${stopAt}, reply lost ${replyLost}`).toEqual(expected);
      }
    }
  }, 120_000);

  it('never adopts an existing same-named root: stops unless --new-root, even after a failed first request', async () => {
    const me = await owner();
    const auth = { authorization: `Bearer ${me.token}`, 'content-type': 'application/json' };
    const old = await (await app.request('/api/documents', { method: 'POST', headers: auth, body: JSON.stringify({ title: ROOT_TITLE, body: '예전 루트' }) })).json();
    await app.request(`/api/documents/${old.id}/share`, { method: 'POST', headers: auth });
    const p = plan(input, { exclude: [OTHER] });
    await expect(run(p, me.token, join(work, 'fresh'))).rejects.toThrow('이미 1개 있습니다');
    expect(await documentsOf(me.id)).toHaveLength(1);

    // First POST never reaches the server, then a rerun: the old root must not be taken for the one that was asked for.
    let n = 0;
    const lost = (async (url: string, init?: RequestInit) => { if (init?.method === 'POST' && ++n === 1) throw new Error('network down'); return viaApp(url, init); }) as typeof fetch;
    await expect(apply(p, { baseUrl: 'http://localhost', token: me.token, stateDir: join(work, 'resume'), newRoot: true, fetch: lost })).rejects.toThrow('network down');
    await expect(run(p, me.token, join(work, 'resume'))).rejects.toThrow('이미 1개 있습니다');
    const result = await apply(p, { baseUrl: 'http://localhost', token: me.token, stateDir: join(work, 'resume'), newRoot: true, fetch: viaApp });
    expect(result.rootId).not.toBe(old.id);
    const docs = await documentsOf(me.id);
    expect(docs.find((d) => d.id === old.id)).toMatchObject({ body: '예전 루트', share_token: expect.any(String) });
    expect(docs.filter((d) => d.id !== old.id).every((d) => d.share_token === null)).toBe(true);
    expect(docs).toHaveLength(11);
  });

  it('refuses a mapping folder inside the export, also through a symlinked path', async () => {
    const me = await owner();
    const p = plan(input, { exclude: [OTHER] });
    symlinkSync(input, join(work, 'alias'));
    const before = tree(input);
    for (const stateDir of [join(input, 'state'), join(work, 'alias', 'new', 'state')]) {
      await expect(apply(p, { baseUrl: 'http://localhost', token: me.token, stateDir, fetch: viaApp })).rejects.toThrow('입력 폴더 밖');
    }
    expect(tree(input)).toEqual(before);
    expect(await documentsOf(me.id)).toEqual([]);
  });

  it('refuses a mapping made for another target and never echoes the token in errors', async () => {
    const me = await owner();
    const p = plan(input, { exclude: [OTHER] });
    await expect(run(p, 'ygpat_' + 'x'.repeat(43))).rejects.toThrow(/401 Unauthorized$/);
    await expect(run(p, 'ygpat_' + 'x'.repeat(43))).rejects.not.toThrow(/ygpat_/);
    await run(p, me.token);
    await expect(apply(p, { baseUrl: 'http://127.0.0.1', token: me.token, stateDir: join(work, 'state'), fetch: viaApp })).rejects.toThrow('다른 대상');
  });

  it('lets a PAT reach only its own documents', async () => {
    const me = await owner();
    const auth = { authorization: `Bearer ${me.token}`, 'content-type': 'application/json' };
    const made = await app.request('/api/documents', { method: 'POST', headers: auth, body: JSON.stringify({ title: 'PAT 문서' }) });
    expect(made.status).toBe(201);
    const { id } = await made.json();
    expect((await app.request(`/api/documents/${id}`, { headers: { authorization: 'Bearer test-owner-token' } })).status).toBe(404);
    expect((await app.request(`/api/documents/${id}`, { headers: { authorization: 'Bearer ygpat_' + 'y'.repeat(43) } })).status).toBe(401);
    await pool.query('UPDATE personal_access_tokens SET revoked_at = now() WHERE owner_id = $1', [me.id]);
    expect((await app.request(`/api/documents/${id}`, { headers: auth })).status).toBe(401);
  });
});

describe('YG-115 Notion import: nested zips', () => {
  const temps = () => new Set(readdirSync(tmpdir()).filter((name) => name.startsWith('notion-zip-')));
  const cli = (...args: string[]) => spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/import-notion.ts', input, ...args], { encoding: 'utf8' });

  it('reads nested zips from a temp dir outside the export, imports them, and removes the temp dir', async () => {
    // A multi-part export: the part's contents merge into the folder that held the zip.
    writeFileSync(join(input, 'Part-2.zip'), zip([
      { name: `${P}/새 페이지 8a2b3c4d5e6f40718293a4b5c6d7e8f8.md`, data: '# 새 페이지\n\n![사진](%EC%83%88%20%ED%8E%98%EC%9D%B4%EC%A7%80%208a2b3c4d5e6f40718293a4b5c6d7e8f8/photo.png)\n' },
      { name: `${P}/새 페이지 8a2b3c4d5e6f40718293a4b5c6d7e8f8/photo.png`, data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]) },
      { name: 'inner.zip', data: zip([{ name: `${P}/더 안쪽 8d2b3c4d5e6f40718293a4b5c6d7e8f8.md`, data: '# 더 안쪽\n' }]) }
    ]));
    const before = tree(input);
    const p = plan(input, { exclude: [OTHER] });
    expect(p.temp && existsSync(p.temp)).toBe(true);
    expect(p.zips).toEqual([]);
    expect(p.docs.filter((d) => d.parent?.title === 'Private & Shared').map((d) => d.title).sort()).toEqual(['가짜 홈', '더 안쪽', '새 페이지']);
    const me = await owner();
    await run(p, me.token);
    const docs = await documentsOf(me.id);
    expect(docs.find((d) => d.title === '새 페이지')!.body).toMatch(/!\[사진\]\(\/files\/[0-9a-f-]{36}\)/);
    p.cleanup();
    expect(existsSync(p.temp!)).toBe(false);
    expect(tree(input)).toEqual(before);
  });

  it('opens an inner zip larger than the attachment limit and keeps its pages and PDFs', () => {
    const pdf = (n: number) => Buffer.concat([Buffer.from(`%PDF-1.4 ${n}\n`), Buffer.alloc(11 * 1024 * 1024)]);
    const inner = zip([
      { name: `${P}/큰 첨부 cc2b3c4d5e6f40718293a4b5c6d7e8f8.md`, data: '# 큰 첨부\n\n[a](%ED%81%B0%20%EC%B2%A8%EB%B6%80%20cc2b3c4d5e6f40718293a4b5c6d7e8f8/a.pdf) [b](%ED%81%B0%20%EC%B2%A8%EB%B6%80%20cc2b3c4d5e6f40718293a4b5c6d7e8f8/b.pdf)\n' },
      { name: `${P}/큰 첨부 cc2b3c4d5e6f40718293a4b5c6d7e8f8/a.pdf`, data: pdf(1) },
      { name: `${P}/큰 첨부 cc2b3c4d5e6f40718293a4b5c6d7e8f8/b.pdf`, data: pdf(2) },
      { name: `${P}/작은 쪽 dd2b3c4d5e6f40718293a4b5c6d7e8f8.md`, data: '# 작은 쪽\n' }
    ]);
    expect(inner.length).toBeGreaterThan(20 * 1024 * 1024);
    writeFileSync(join(input, 'Part-5.zip'), zip([{ name: 'inner.zip', data: inner }]));
    const p = plan(input, { exclude: [OTHER] });
    expect(p.zips).toEqual([]);
    expect(p.docs.map((d) => d.title)).toEqual(expect.arrayContaining(['큰 첨부', '작은 쪽']));
    expect([...p.fileRefs.values()].filter((f) => f.rel.endsWith('.pdf') && f.size > 1024).map((f) => f.size)).toEqual([pdf(1).length, pdf(2).length]);
    expect(p.rejectedFiles.size).toBe(2); // the fixture's own .txt and fake .png only
    p.cleanup();
  });

  it.each([
    ['stored', { deflate: false, descriptor: false }, {}],
    ['deflate with data descriptors', { deflate: true, descriptor: true }, {}],
    ['zip64 deflate with data descriptors', { deflate: true, descriptor: true }, { zip64: true }]
  ])('reads large entries (%s) whole and checks each CRC', async (_, entryOptions, archiveOptions) => {
    const pdf = (n: number) => Buffer.concat([Buffer.from(`%PDF-1.4 ${n}\n`), Buffer.alloc(17 * 1024 * 1024, n)]);
    const dir = `${P}/대용량 1b2b3c4d5e6f40718293a4b5c6d7e8f8`;
    const entries = [
      { name: `${dir}.md`, data: `# 대용량\n\n[a](${encodeURI(posix.basename(dir))}/a.pdf) [b](${encodeURI(posix.basename(dir))}/b.pdf) ![c](${encodeURI(posix.basename(dir))}/c.png)\n`, ...entryOptions },
      { name: `${dir}/a.pdf`, data: pdf(1), ...entryOptions },
      { name: `${dir}/b.pdf`, data: pdf(2), ...entryOptions },
      { name: `${dir}/c.png`, data: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(21 * 1024 * 1024)]), ...entryOptions }
    ];
    writeFileSync(join(input, 'Part-6.zip'), zip(entries, archiveOptions));
    const p = plan(input, { exclude: [OTHER] });
    expect(p.zips).toEqual([]);
    const pdfs = [...p.fileRefs.values()].filter((f) => f.rel.startsWith(dir));
    expect(pdfs.map((f) => [posix.basename(f.rel), f.size])).toEqual([['a.pdf', pdf(1).length], ['b.pdf', pdf(2).length]]);
    for (const f of pdfs) expect(createHash('sha256').update(readFileSync(f.abs)).digest('hex')).toBe(createHash('sha256').update(pdf(f.rel.endsWith('a.pdf') ? 1 : 2)).digest('hex'));
    // The oversized PNG is refused from the zip index alone: reported, never extracted.
    expect(p.rejectedFiles.get(`${dir}/c.png`)).toBe('20MiB 초과');
    expect(readdirSync(p.temp!, { recursive: true }).some((name) => String(name).endsWith('c.png'))).toBe(false);
    p.cleanup();

    // One flipped byte in the second large entry: the whole zip is refused, nothing partial is kept.
    const bad = zip(entries, archiveOptions); bad[bad.indexOf(Buffer.from('b.pdf')) + 5 + (entryOptions.deflate ? 100 : 20)] ^= 0xff;
    writeFileSync(join(input, 'Part-6.zip'), bad);
    const broken = plan(input, { exclude: [OTHER] });
    expect(broken.zips).toEqual([expect.objectContaining({ where: 'Part-6.zip', reason: expect.stringMatching(/손상/) })]);
    expect(broken.docs.some((d) => d.title === '대용량')).toBe(false);
    expect(readdirSync(broken.temp!)).toEqual([]);
    await expect(run(broken, 'unused')).rejects.toThrow('안전하게 풀 수 없는 중첩 zip');
    broken.cleanup();
  });

  it('drops an excluded CSV row everywhere: table, row page and its files, for folder and part zip alike', async () => {
    const ROW = '3a2b3c4d5e6f40718293a4b5c6d7e8f3';
    const fixture = 'test/fixtures/notion-export-sample';
    const packed = join(work, 'packed'); mkdirSync(packed);
    const names = readdirSync(fixture, { recursive: true, encoding: 'utf8' }).filter((name) => statSync(join(fixture, name)).isFile());
    writeFileSync(join(packed, 'Part-1.zip'), zip(names.map((name) => ({ name, data: readFileSync(join(fixture, name)) })), {}));
    const results = [];
    for (const source of [fixture, packed]) {
      const p = plan(source, { exclude: [OTHER, ROW] });
      expect(p.excluded).toEqual({ '제외 규칙': 2 });
      // The excluded row page is unread, so 첫 회의 and both CSV-only rows could be it: all ambiguous.
      expect(p.ambiguousRows).toBe(3);
      expect(report(p)).not.toMatch(/첫 회의|diagram/);
      const me = await owner();
      await expect(run(p, me.token, join(work, `refused-${results.length}`))).rejects.toThrow('--drop-ambiguous-rows');
      await apply(p, { baseUrl: 'http://localhost', token: me.token, stateDir: join(work, `state-${results.length}`), fetch: viaApp, dropAmbiguousRows: true });
      p.cleanup();
      const docs = await documentsOf(me.id);
      const db = docs.find((d) => d.title === '회의록 DB')!;
      expect(docs.some((d) => d.title === '첫 회의')).toBe(false);
      expect(db.body).not.toMatch(/첫 회의|쉼표|완료/);
      expect(db.body.split('\n').filter((line) => line.startsWith('| [')).length).toBe(0);
      expect(docs.some((d) => d.title === '둘째 회의')).toBe(false);
      const files = (await pool.query('SELECT f.mime FROM document_files f WHERE f.owner_id = $1', [me.id])).rows;
      expect(files.map((f) => f.mime).sort()).toEqual(['application/pdf', 'image/png']); // the row's diagram.png is not uploaded
      results.push(await shape(me.id));
    }
    expect(results[1]).toEqual(results[0]);
  });

  it('ties CSV rows to pages by title and every property, never by ids in cells, from folders or a part zip alike', async () => {
    const id = (n: number) => n.toString(16).padStart(32, 'c');
    const url = (title: string, n: number) => `https://www.notion.so/${title}-${id(n)}`;
    const db = `${P}/행 DB ${id(999)}`;
    const files: { name: string; data: string }[] = [];
    const csv = ['이름,날짜,상태,Link'];
    const row = (title: string, file: string, n: number, date: string, state: string, link: string, body: string, page = true) => {
      csv.push([title, date, state, link].join(','));
      if (page) files.push({ name: `${db}/${file} ${id(n)}.md`, data: `# ${title}\n\n날짜: ${date}\n상태: ${state}\nLink: ${link}\n\n${body}\n` });
    };
    // Relation cells crossing an excluded and an allowed row: Alpha (excluded) points at Beta, Beta at Alpha.
    row('Alpha', 'Alpha', 1, '2026-01-01', 'EXCL-STATE', url('Beta', 2), 'ALPHA-BODY');
    row('Beta', 'Beta', 2, '2026-01-02', '진행', url('Alpha', 1), 'BETA-BODY');
    // 20 unique rows, each relating to both neighbours.
    for (let k = 0; k < 20; k++) row(`고유 ${k}`, `고유 ${k}`, 100 + k, `2026-02-${String(k + 1).padStart(2, '0')}`, '완료', `${url(`고유 ${(k + 19) % 20}`, 100 + (k + 19) % 20)} ${url(`고유 ${(k + 1) % 20}`, 100 + (k + 1) % 20)}`, `UNIQUE-BODY-${k}`);
    // Four rows with one title, told apart by date and state; their files sort in another order than the CSV.
    for (const [k, n] of [[0, 204], [1, 202], [2, 203], [3, 201]] as const) row('같은 이름', '같은 이름', n, `2026-03-0${k + 1}`, `S${k}`, '', `SAME-BODY-${k}`);
    // Two rows a page cannot tell apart: both are ambiguous.
    row('쌍둥이', '쌍둥이', 301, '2026-04-01', '같음', '', 'TWIN-BODY-1');
    row('쌍둥이', '쌍둥이', 302, '2026-04-01', '같음', '', 'TWIN-BODY-2');
    // A page whose properties differ from its row: ambiguous.
    row('어긋남', '어긋남', 401, '2026-05-01', '진행', '', 'DRIFT-BODY');
    files.at(-1)!.data = files.at(-1)!.data.replace('상태: 진행', '상태: 완료');
    row('CSV만 있는 행', '', 0, '2026-06-01', 'CSVONLY-STATE', '', '', false);
    files.unshift({ name: `${db}.csv`, data: csv.join('\n') + '\n' });
    const flat = join(work, 'rows-flat'); const packed = join(work, 'rows-packed');
    for (const f of files) { mkdirSync(join(flat, f.name, '..'), { recursive: true }); writeFileSync(join(flat, f.name), f.data); }
    mkdirSync(packed); writeFileSync(join(packed, 'Part-1.zip'), zip(files));
    const shapes = [];
    for (const source of [flat, packed]) {
      const p = plan(source, { exclude: [id(1)] });
      expect(p.ambiguousRows).toBe(5); // Alpha, both 쌍둥이, 어긋남, and the CSV-only row (it could be the unread Alpha)
      expect(report(p)).toContain('모호한 DB 행 5');
      expect(report(p)).not.toMatch(/Alpha|쌍둥이|어긋남|BODY|STATE/);
      const me = await owner();
      await expect(run(p, me.token, join(work, `rows-refused-${shapes.length}`))).rejects.toThrow('5개');
      expect(await documentsOf(me.id)).toEqual([]);
      await apply(p, { baseUrl: 'http://localhost', token: me.token, stateDir: join(work, `rows-${shapes.length}`), fetch: viaApp, dropAmbiguousRows: true });
      p.cleanup();
      const docs = await documentsOf(me.id);
      const text = docs.map((d) => `${d.title}\n${d.body}`).join('\n');
      expect(text).not.toMatch(/ALPHA-BODY|EXCL-STATE|TWIN|DRIFT|CSVONLY|2026-01-01|2026-04-01|2026-05-01|2026-06-01/);
      const table = docs.find((d) => d.title === '행 DB')!.body;
      const line = (title: string, rest: string) => table.split('\n').find((l) => l.startsWith(`| [${title}](#document-`) && l.endsWith(rest));
      expect(line('Beta', `| 2026-01-02 | 진행 | ${url('Alpha', 1)} |`)).toBeTruthy();
      for (let k = 0; k < 20; k++) expect(docs.find((d) => d.title === `고유 ${k}`)!.body).toContain(`UNIQUE-BODY-${k}`);
      // Each same-titled row links to the page holding its own date and state.
      for (let k = 0; k < 4; k++) {
        const target = line('같은 이름', `| 2026-03-0${k + 1} | S${k} |  |`)!.match(/#document-([^)]+)/)![1];
        expect(docs.find((d) => d.id === target)!.body).toContain(`SAME-BODY-${k}`);
      }
      expect(docs.filter((d) => d.title !== 'Notion 이관' && d.title !== P && d.title !== '행 DB').length).toBe(1 + 20 + 4);
      shapes.push(await shape(me.id));
    }
    expect(shapes[1]).toEqual(shapes[0]);
  });

  it('never opens a page or file its path excludes, in a folder', () => {
    const other = join(input, P, `남의 공유 페이지 ${OTHER}.md`);
    const secret = readdirSync(join(input, P), { recursive: true, encoding: 'utf8' }).find((f) => f.endsWith('secret.png'))!;
    // Unreadable: any read of the excluded page or its attachment throws.
    chmodSync(other, 0o000); chmodSync(join(input, P, secret), 0o000);
    try {
      for (const options of [{ exclude: [OTHER] }, { allowlist: [HOME] }]) {
        const p = plan(input, options);
        expect(report(p)).not.toMatch(/남의|secret\.png/);
        p.cleanup();
      }
    } finally { chmodSync(other, 0o644); chmodSync(join(input, P, secret), 0o644); }
  });

  it('matchRows: a page ties to a row only on its title and every property', () => {
    const header = ['이름', '상태'];
    const page = (fileTitle: string, text?: string, excluded = false) => ({ fileTitle, text, excluded });
    expect(matchRows(header, [['A', '1'], ['A', '2']], [page('A', '# A\n\n상태: 2\n'), page('A', '# A\n\n상태: 1\n')]).map((m) => m.page)).toEqual([1, 0]);
    // Notion drops "/" from file names; the heading keeps it.
    expect(matchRows(header, [['A/B', '1']], [page('AB', '# A/B\n\n상태: 1\n')])[0]!.page).toBe(0);
    // A missing property line equals an empty cell only.
    expect(matchRows(header, [['A', '']], [page('A', '# A\n\nbody: not a column\n')])[0]!.page).toBe(0);
    expect(matchRows(header, [['A', '1']], [page('A', '# A\n\nbody\n')])[0]!.ambiguous).toBe(true);
    // An excluded (unread) candidate makes the row ambiguous; one no row names holds back rows without a page.
    expect(matchRows(header, [['A', '1']], [page('A', undefined, true)])[0]).toMatchObject({ ambiguous: true, candidates: [0] });
    expect(matchRows(header, [['C', '1']], [page('Z', undefined, true)])[0]!.ambiguous).toBe(true);
    expect(matchRows(header, [['C', '1']], [page('Z', '# Z\n')])[0]).toEqual({ candidates: [], ambiguous: false });
    // An excluded page named "Row" by its file while its own row is "Row Alpha": the CSV-only "Row Alpha" is held back.
    const alias = matchRows(header, [['Row', '1'], ['Row Alpha', 'DENY'], ['Safe', '2']], [page('Row', undefined, true), page('Safe', '# Safe\n\n상태: 2\n')]);
    expect(alias.map((m) => [m.page, m.ambiguous])).toEqual([[undefined, true], [undefined, true], [1, false]]);
  });

  it('counts excluded roots the same whether they come as folders or inside a part zip', () => {
    // Same two roots, once on disk and once packed in one part zip: one allowed, one not.
    const pages = [
      { name: `${P}/허용 ee2b3c4d5e6f40718293a4b5c6d7e8f8.md`, data: '# 허용\n' },
      { name: `${P}/불허 ff2b3c4d5e6f40718293a4b5c6d7e8f8.md`, data: '# 불허\n' },
      { name: `${P}/불허 ff2b3c4d5e6f40718293a4b5c6d7e8f8/하위 0a2b3c4d5e6f40718293a4b5c6d7e8f8.md`, data: '# 하위\n' },
      { name: `${P}/아이디 없음.md`, data: '# 아이디 없음\n' },
      { name: `${P}/허용 ee2b3c4d5e6f40718293a4b5c6d7e8f8/불허 ff2b3c4d5e6f40718293a4b5c6d7e8f8.md`, data: '# 허용 안의 같은 id\n' }
    ];
    const flat = join(work, 'flat'); const packed = join(work, 'packed');
    for (const page of pages) { mkdirSync(join(flat, page.name, '..'), { recursive: true }); writeFileSync(join(flat, page.name), page.data); }
    mkdirSync(packed); writeFileSync(join(packed, 'Part-1.zip'), zip(pages));
    const allow = ['ee2b3c4d5e6f40718293a4b5c6d7e8f8'];
    const [a, b] = [plan(flat, { allowlist: allow }), plan(packed, { allowlist: allow })];
    expect(a.excluded).toEqual({ 'allowlist 밖': 2 });
    expect(b.excluded).toEqual(a.excluded);
    expect(b.docs.map((d) => d.title)).toEqual(a.docs.map((d) => d.title));
    const [c, d] = [plan(flat, { exclude: ['불허'] }), plan(packed, { exclude: ['불허'] })];
    expect(d.excluded).toEqual(c.excluded);
    expect(c.excluded).toEqual({ '제외 규칙': 2 });
    for (const p of [a, b, c, d]) p.cleanup();
  });

  it('never opens or names a zip under an excluded page', () => {
    writeFileSync(join(input, P, `남의 공유 페이지 ${OTHER}`, `첨부 ${OTHER}.zip`), zip([{ name: 'evil/../../x.md', data: '# 비밀\n' }]));
    for (const filters of [{ exclude: [OTHER] }, { allowlist: [HOME] }]) {
      const p = plan(input, filters);
      expect(p.temp).toBeUndefined();
      expect(p.zips).toEqual([]);
      expect(report(p)).not.toMatch(new RegExp(`남의|비밀|${OTHER}|[0-9a-f]{32}`));
    }
    // Not excluded: now it is opened, refused as unsafe, and named only with a masked id.
    const p = plan(input);
    expect(p.zips).toEqual([expect.objectContaining({ where: expect.stringMatching(/^Private & Shared\/남의 공유 페이지 7a2b…\/첨부 7a2b….zip$/), reason: '폴더 밖을 가리키는 항목이 있어 풀지 않음' })]);
    p.cleanup();
  });

  it('judges a split export by the final tree: an excluded page whose .md sits in a part zip keeps its folder zips shut', () => {
    // The excluded page's .md moves into a part zip; its attachment folder is already on disk with a zip inside.
    const md = join(input, P, `남의 공유 페이지 ${OTHER}.md`);
    const part = zip([{ name: `${P}/남의 공유 페이지 ${OTHER}.md`, data: readFileSync(md) }]);
    rmSync(md);
    writeFileSync(join(input, 'Part-1.zip'), part);
    writeFileSync(join(input, P, `남의 공유 페이지 ${OTHER}`, 'att.zip'), zip([{ name: '비밀.md', data: '# 비밀\n' }]));
    writeFileSync(join(input, P, `남의 공유 페이지 ${OTHER}`, 'broken.zip'), 'not a zip');
    for (const filters of [{ allowlist: [HOME] }, { exclude: [OTHER] }, { exclude: ['남의 공유 페이지'] }]) {
      const p = plan(input, filters);
      // Part-1 is opened, but the excluded page inside it is never written out; the folder's own zips stay shut.
      expect(readdirSync(p.temp!, { recursive: true })).toHaveLength(1);
      expect(p.zips).toEqual([]);
      expect(p.docs.some((d) => d.title === '남의 공유 페이지' || d.title === '비밀')).toBe(false);
      expect(report(p)).not.toMatch(new RegExp(`남의|비밀|att\\.zip|broken|${OTHER}|[0-9a-f]{32}`));
      p.cleanup();
    }
  });

  it.each([
    ['a path leaving the folder', [{ name: 'ok.md', data: 'x' }, { name: 'a/../../escape.md', data: 'x' }], '폴더 밖'],
    ['an absolute path', [{ name: '/tmp/escape.md', data: 'x' }], '폴더 밖'],
    ['a symlink', [{ name: 'link', symlink: '/etc' }, { name: 'link/hosts', data: 'x' }], 'symlink'],
    ['garbage bytes', Buffer.from('not a zip at all'), 'zip 형식이 아님'],
    ['a damaged entry', (() => { const bytes = zip([{ name: 'a.md', data: '# a\n' }]); bytes[30 + 4] ^= 0xff; return bytes; })(), 'CRC']
  ])('lists a zip with %s, blocks --apply, and writes nothing', async (_, entries, message) => {
    writeFileSync(join(input, 'Evil.zip'), Buffer.isBuffer(entries) ? entries : zip(entries));
    const before = tree(work);
    const p = plan(input, { exclude: [OTHER] });
    expect(p.zips).toEqual([expect.objectContaining({ where: 'Evil.zip', reason: expect.stringContaining(message) })]);
    expect(report(p)).toContain('풀지 못한 중첩 zip 1 (--apply 불가)');
    await expect(run(p, 'unused')).rejects.toThrow('안전하게 풀 수 없는 중첩 zip');
    p.cleanup();
    expect(tree(work)).toEqual(before);
    expect(existsSync(join(work, 'escape.md'))).toBe(false);
  });

  it('leaves the export and the temp area as they were in every CLI mode', () => {
    writeFileSync(join(input, 'Part-3.zip'), zip([{ name: `${P}/셋째 9b2b3c4d5e6f40718293a4b5c6d7e8f9.md`, data: '# 셋째\n' }]));
    const before = tree(input); const tempsBefore = temps();
    const dry = cli('--exclude', OTHER);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('만들 문서: 11');
    expect(dry.stdout).not.toMatch(/[0-9a-f]{32}/);
    expect(cli('--dry-run', '--exclude', OTHER).status).toBe(0);
    expect(cli('--apply', '--exclude', OTHER).status).toBe(1); // no URL/token: stops after planning
    expect(cli('--unzip-nested').status).toBe(1);
    expect(tree(input)).toEqual(before);
    expect(temps()).toEqual(tempsBefore);
  });
});

function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort().map((rel) => {
    const path = join(dir, rel);
    let hash = 'dir';
    try { if (statSync(path).isFile()) hash = createHash('sha256').update(readFileSync(path)).digest('hex'); } catch { hash = 'unreadable'; }
    return `${rel} ${hash}`;
  });
}

/** A zip built by hand, so tests can make hostile or unusual archives: stored or deflate entries, data descriptors
 *  (sizes after the data, as streaming writers do), and zip64 records. */
function zip(entries: { name: string; data?: string | Buffer; symlink?: string; deflate?: boolean; descriptor?: boolean }[], options: { zip64?: boolean } = {}): Buffer {
  const parts: Buffer[] = []; const centrals: Buffer[] = []; let offset = 0;
  const date = ((2024 - 1980) << 9) | (1 << 5) | 1;
  const u64 = (value: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };
  for (const entry of entries) {
    const name = Buffer.from(entry.name); const data = Buffer.from(entry.symlink ?? entry.data ?? ''); const crc = crc32(data);
    const packed = entry.deflate ? deflateRawSync(data) : data;
    const flags = 0x800 | (entry.descriptor ? 8 : 0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(entry.descriptor || options.zip64 ? 45 : 20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(entry.deflate ? 8 : 0, 8); local.writeUInt16LE(date, 12);
    if (!entry.descriptor) { local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); }
    local.writeUInt16LE(name.length, 26);
    const descriptor = Buffer.alloc(entry.descriptor ? 16 : 0);
    if (entry.descriptor) { descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(crc, 4); descriptor.writeUInt32LE(packed.length, 8); descriptor.writeUInt32LE(data.length, 12); }
    const extra = options.zip64 ? Buffer.concat([Buffer.from([1, 0, 24, 0]), u64(data.length), u64(packed.length), u64(offset)]) : Buffer.alloc(0);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE((3 << 8) | 45, 4); central.writeUInt16LE(45, 6); central.writeUInt16LE(flags, 8); central.writeUInt16LE(entry.deflate ? 8 : 0, 10); central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(options.zip64 ? 0xffffffff : packed.length, 20); central.writeUInt32LE(options.zip64 ? 0xffffffff : data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE(((entry.symlink ? 0o120777 : 0o100644) << 16) >>> 0, 38); central.writeUInt32LE(options.zip64 ? 0xffffffff : offset, 42);
    parts.push(local, name, packed, descriptor); centrals.push(central, name, extra);
    offset += 30 + name.length + packed.length + descriptor.length;
  }
  const directory = Buffer.concat(centrals); const tail: Buffer[] = [];
  if (options.zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0); record.writeBigUInt64LE(44n, 4); record.writeUInt16LE(45, 12); record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(BigInt(entries.length), 24); record.writeBigUInt64LE(BigInt(entries.length), 32); record.writeBigUInt64LE(BigInt(directory.length), 40); record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0); locator.writeBigUInt64LE(BigInt(offset + directory.length), 8); locator.writeUInt32LE(1, 16);
    tail.push(record, locator);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(options.zip64 ? 0xffff : entries.length, 8); end.writeUInt16LE(options.zip64 ? 0xffff : entries.length, 10);
  end.writeUInt32LE(options.zip64 ? 0xffffffff : directory.length, 12); end.writeUInt32LE(options.zip64 ? 0xffffffff : offset, 16);
  return Buffer.concat([...parts, directory, ...tail, end]);
}
