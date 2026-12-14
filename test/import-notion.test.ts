import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { apply, cleanTitle, ioTrace, parseCsv, plan, readList, report, ROOT_TITLE } from '../scripts/import-notion.js';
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
  symlinkSync(`가짜 홈 ${HOME}/하위 페이지 4a2b3c4d5e6f40718293a4b5c6d7e8f4/그림.png`, join(input, P, '안쪽 링크.png'));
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
  it('counts pages, files and problems, and leaves databases to the database migration, without writing or calling anything', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const before = tree(work);
    const p = plan(input, { exclude: [OTHER] });
    const text = report(p);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(tree(work)).toEqual(before);
    fetchSpy.mockRestore();

    expect(p.docs.map((d) => d.kind).sort()).toEqual(['folder', 'page', 'page', 'page', 'page']);
    expect(text).toContain('만들 문서: 6 = 루트 "Notion 이관" 1 + 페이지 4 + 폴더 1');
    // The database, its three rows, the row page and its attachment: counted only.
    expect(p.deferred).toEqual({ dbs: 1, rows: 3 });
    expect(text).toContain('DB 1개·행 3개: DB 이관 단계에서 처리');
    expect(p.docs.some((d) => /회의/.test(d.title))).toBe(false);
    expect(p.fileRefs.size).toBe(2);
    expect([...p.rejectedFiles.values()].sort()).toEqual(['내용이 형식과 다름', '허용되지 않는 형식(.txt)']);
    expect(p.links.map((l) => l.reason).sort()).toEqual(['거부 파일: 내용이 형식과 다름', '거부 파일: 허용되지 않는 형식(.txt)', '대상 없음', '입력 폴더 밖 경로 거부', '입력 폴더 밖 경로 거부', '절대경로 거부']);
    expect(p.excludedLinks).toBe(3); // two to the other owner's page, one to the database
    expect(p.excluded).toEqual({ '제외 규칙': 1 });
    expect(text).not.toMatch(new RegExp(`남의|${OTHER}`));
    expect(text).not.toMatch(/[0-9a-f]{32}/);
    expect(text).toContain('가짜 홈 [1a2b…]');
    expect(p.titleIssues.map((t) => t.reason).sort()).toEqual(['200자로 자름', '빈 제목 → 제목 없음']);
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
    // The other owner's page, and the symlink leaving the export: outside the allowlist, so not even resolved.
    expect(p.excluded).toEqual({ 'allowlist 밖': 2 });
    expect(p.rejected).toEqual([]);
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
    expect(p.excluded).toEqual({ 'allowlist 밖': 3 }); // the other owner's page, the outward symlink, 메모
    expect(p.docs.some((d) => d.title === '메모')).toBe(false);
    expect(report(p)).not.toContain('메모');
    expect(plan(input).top.map((t) => t.id)).toEqual([HOME, OTHER, 'id 없음']);
  });

  it('never names an excluded page through a link to something missing under it', () => {
    appendFileSync(join(input, P, `가짜 홈 ${HOME}.md`), `\n[없는 첨부](남의%20공유%20페이지%20${OTHER}/missing.png) [폴더](남의%20공유%20페이지%20${OTHER})\n`);
    for (const p of [plan(input, { exclude: [OTHER] }), plan(input, { allowlist: [HOME] })]) {
      expect(p.excludedLinks).toBe(5); // and one to the database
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
    expect(first).toMatchObject({ created: 6, uploaded: 2, recovered: 0 });

    const docs = await documentsOf(me.id);
    const byTitle = (title: string) => docs.find((d) => d.title === title)!;
    const root = byTitle(ROOT_TITLE);
    expect(docs).toHaveLength(6);
    expect(docs.every((d) => d.share_token === null)).toBe(true);
    expect(root.parent_id).toBeNull();
    expect(byTitle('Private & Shared').parent_id).toBe(root.id);
    const home = byTitle('가짜 홈'); const sub = byTitle('하위 페이지');
    expect([sub.parent_id, docs.find((d) => d.title === '제목 없음')?.parent_id]).toEqual([home.id, home.id]);
    // No database, row, table or row attachment: those wait for the database migration.
    expect(docs.some((d) => /회의/.test(d.title) || /\| ---|첫 회의|쉼표|diagram/.test(d.body))).toBe(false);
    expect(docs.find((d) => d.title.startsWith('긴제목'))!.title).toHaveLength(200);
    expect(docs.some((d) => d.title.includes('남의') || d.title.includes('바깥'))).toBe(false);

    // Internal links (URL-encoded, NFD on disk, notion.so) point at new ids; the rest stays as written.
    expect(home.body.match(/\[하위 페이지\]\(#document-([0-9a-f-]+)\)/g)).toEqual([`[하위 페이지](#document-${sub.id})`, `[하위 페이지](#document-${sub.id})`]);
    expect(home.body).toContain(`[하위 URL](#document-${sub.id})`);
    expect(home.body).toContain('[회의록](가짜%20홈%201a2b3c4d5e6f40718293a4b5c6d7e8f1/회의록%20DB%202a2b3c4d5e6f40718293a4b5c6d7e8f2.csv)');
    expect(home.body).toContain('[예시](https://example.com/a_(b))');
    expect(home.body).toContain('[passwd](../../../etc/passwd) ![hosts](/etc/hosts)');
    expect(home.body).toContain(`[남의 페이지](남의%20공유%20페이지%20${OTHER}.md)`);
    expect(home.body).toContain('`[코드](');
    expect(home.body).toContain('<aside>');
    expect(home.body).not.toMatch(/^# /);
    expect(sub.body).toContain(`[홈으로](#document-${home.id})`);
    expect(sub.body).toMatch(/\[보고서 PDF\]\(\/files\/[0-9a-f-]{36}\)/);
    expect(sub.body).toContain('notes.txt)');

    const files = (await pool.query('SELECT id, document_id, mime, size, path FROM document_files WHERE owner_id = $1', [me.id])).rows;
    expect(files.map((f) => f.mime).sort()).toEqual(['application/pdf', 'image/png']);
    for (const f of files) expect(docs.find((d) => d.id === f.document_id)!.body).toContain(`/files/${f.id}`);
    expect(files.every((f) => objects.has(f.path))).toBe(true);
    const served = await app.request(`/files/${files[0].id}`, { headers: { authorization: 'Bearer test-owner-token' } });
    expect(served.status).toBe(404);

    const mapping = readFileSync(join(work, 'state', 'mapping.json'), 'utf8') + readFileSync(join(work, 'state', 'import.log'), 'utf8');
    expect(mapping).not.toContain(me.token);
    expect(statSync(join(work, 'state', 'mapping.json')).mode & 0o077).toBe(0);

    const again = await run(plan(input, { exclude: ['남의 공유 페이지'] }), me.token);
    expect(again).toMatchObject({ created: 0, recovered: 0, uploaded: 0, bodies: 0, reused: 6 });
    expect(await documentsOf(me.id)).toEqual(docs);
  });

  it('finishes with the same result after stopping at any request, whether the request was lost or its reply was', async () => {
    const clean = await owner();
    await run(plan(input, { exclude: [OTHER] }), clean.token, join(work, 'clean'));
    const expected = await shape(clean.id);
    let calls = 0;
    await run(plan(input, { exclude: [OTHER] }), (await owner()).token, join(work, 'count'), (async (url: string, init?: RequestInit) => { calls++; return viaApp(url, init); }) as typeof fetch);
    expect(calls).toBe(15); // 1 root check, 6 creates, 1 root body, 2 uploads, 5 bodies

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
    expect(docs).toHaveLength(7);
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

  it('never opens a page or file its path excludes, in a folder', () => {
    const other = join(input, P, `남의 공유 페이지 ${OTHER}.md`);
    const secret = readdirSync(join(input, P), { recursive: true, encoding: 'utf8' }).find((f) => f.endsWith('secret.png'))!;
    // Unreadable: any read of the excluded page or its attachment throws.
    // An id-less top-level page under an allowlist, too.
    const unlisted = join(input, P, 'unlisted.md');
    chmodSync(other, 0o000); chmodSync(join(input, P, secret), 0o000);
    try {
      for (const options of [{ exclude: [OTHER] }, { allowlist: [HOME] }]) {
        if (options.allowlist) { writeFileSync(unlisted, '# UNLISTED\n'); chmodSync(unlisted, 0o000); }
        const p = plan(input, options);
        expect(report(p)).not.toMatch(/남의|secret\.png|unlisted|UNLISTED/);
        p.cleanup();
      }
      writeFileSync(join(work, 'allow.txt'), `${HOME}\n`);
      const out = cli('--root-allowlist', join(work, 'allow.txt'));
      expect(out.status).toBe(0);
      expect(out.stdout + out.stderr).not.toMatch(/남의|secret\.png|unlisted|UNLISTED|EACCES/);
    } finally { chmodSync(other, 0o644); chmodSync(join(input, P, secret), 0o644); if (existsSync(unlisted)) chmodSync(unlisted, 0o644); }
  });

  it('writes no database, row, table or row attachment, from folders or a part zip alike', async () => {
    const fixture = 'test/fixtures/notion-export-sample';
    const packed = join(work, 'packed'); mkdirSync(packed);
    const names = readdirSync(fixture, { recursive: true, encoding: 'utf8' }).filter((name) => statSync(join(fixture, name)).isFile());
    writeFileSync(join(packed, 'Part-1.zip'), zip(names.map((name) => ({ name, data: readFileSync(join(fixture, name)) })), {}));
    const shapes = [];
    for (const source of [fixture, packed]) {
      const p = plan(source, { exclude: [OTHER] });
      expect(p.deferred).toEqual({ dbs: 1, rows: 3 });
      const me = await owner();
      await run(p, me.token, join(work, `db-${shapes.length}`));
      p.cleanup();
      const docs = await documentsOf(me.id);
      expect(docs.map((d) => d.title).sort()).toEqual([ROOT_TITLE, P, '가짜 홈', '하위 페이지', '제목 없음', docs.find((d) => d.title.startsWith('긴제목'))!.title].sort());
      expect(docs.some((d) => /\| ---|쉼표|diagram/.test(d.body))).toBe(false);
      const files = (await pool.query('SELECT mime FROM document_files WHERE owner_id = $1', [me.id])).rows;
      expect(files.map((f) => f.mime).sort()).toEqual(['application/pdf', 'image/png']); // not the row's diagram.png
      shapes.push(await shape(me.id));
    }
    expect(shapes[1]).toEqual(shapes[0]);
  });

  it('never extracts an id-less top-level page, its files or its zips outside the allowlist, and masks paths in CLI errors', () => {
    const packed = join(work, 'packed'); mkdirSync(packed);
    writeFileSync(join(packed, 'Part-1.zip'), zip([
      { name: `${P}/가짜 홈 ${HOME}.md`, data: '# 가짜 홈\n' },
      { name: `${P}/unlisted.md`, data: '# UNLISTED-MARK\n' },
      { name: `${P}/unlisted/hidden.pdf`, data: '%PDF-1.4 HIDDEN-MARK' },
      { name: `${P}/unlisted/inner.zip`, data: zip([{ name: 'note.md', data: '# NOTE\n' }]) }
    ]));
    const p = plan(packed, { allowlist: [HOME] });
    // Not extracted: never written to the temp dir, so never read.
    expect(readdirSync(p.temp!, { recursive: true, encoding: 'utf8' }).filter((f) => /unlisted|hidden|inner|note/.test(f))).toEqual([]);
    expect(p.excluded).toEqual({ 'allowlist 밖': 1 });
    expect(report(p)).not.toMatch(/unlisted|UNLISTED/);
    p.cleanup();
    // An error that would carry the export's path shows it relative, ids masked.
    const bad = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/import-notion.ts', input, '--root-allowlist', join(input, P, `없는 목록 ${HOME}.txt`)], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('중단: ENOENT');
    expect(bad.stderr).toContain('<입력>/Private & Shared/없는 목록 1a2b…');
    expect(bad.stderr).not.toContain(input);
    expect(bad.stderr).not.toMatch(/[0-9a-f]{32}/);
  });

  it('opens only split-export parts at the top, and nothing under an id-less page, under an allowlist', () => {
    const CHILD = 'c4a2b3c4d5e6f40718293a4b5c6d7e8f';
    const packed = join(work, 'packed'); mkdirSync(packed);
    writeFileSync(join(packed, 'Part-1.zip'), zip([
      { name: `${P}/가짜 홈 ${HOME}.md`, data: '# 가짜 홈\n' },
      // An allowlisted id below an id-less page is still outside the allowlist.
      { name: `${P}/Unlisted.md`, data: '# Unlisted\n' },
      { name: `${P}/Unlisted/Child ${CHILD}.md`, data: '# CHILD-MARK\n' },
      { name: `${P}/Unlisted/Child ${CHILD}/doc.pdf`, data: '%PDF-1.4 CHILD-PDF' }
    ]));
    // Not a split-export part: neither a good zip nor a broken one is opened.
    writeFileSync(join(packed, 'Private notes.zip'), zip([{ name: `노트 ${CHILD}.md`, data: '# NOTES-MARK\n' }]));
    writeFileSync(join(packed, 'broken.zip'), 'not a zip');
    const p = plan(packed, { allowlist: [HOME, CHILD] });
    expect(readdirSync(p.temp!, { recursive: true, encoding: 'utf8' }).filter((f) => /Unlisted|Child|doc|노트/.test(f))).toEqual([]);
    expect(p.zips).toEqual([]);
    expect(p.docs.map((d) => d.title)).toEqual([P, '가짜 홈']);
    expect(report(p)).not.toMatch(/Unlisted|Child|CHILD|notes|broken|노트/);
    p.cleanup();
  });

  it('counts a database inside another database\'s row as one more database', () => {
    const row = join(input, SUB_DIR, `회의록 DB 2a2b3c4d5e6f40718293a4b5c6d7e8f2`, `첫 회의 3a2b3c4d5e6f40718293a4b5c6d7e8f3`);
    writeFileSync(join(row, `할 일 db2b3c4d5e6f40718293a4b5c6d7e8f9.csv`), '이름\n하나\n둘\n');
    const p = plan(input, { exclude: [OTHER] });
    expect(p.deferred).toEqual({ dbs: 2, rows: 5 });
    expect(report(p)).toContain('DB 2개·행 5개');
  });

  it('removes only its own temp dirs: two plans side by side keep each other\'s files', () => {
    const one = join(work, 'one'); const two = join(work, 'two');
    for (const dir of [one, two]) { mkdirSync(dir); writeFileSync(join(dir, 'Part-1.zip'), zip([{ name: `${P}/페이지 ${HOME}.md`, data: '# 페이지\n' }])); }
    const a = plan(one); const b = plan(two);
    const kept = readdirSync(b.temp!, { recursive: true, encoding: 'utf8' });
    a.cleanup();
    expect(existsSync(a.temp!)).toBe(false);
    expect(readdirSync(b.temp!, { recursive: true, encoding: 'utf8' })).toEqual(kept);
    expect(b.render(b.docs.find((d) => d.title === '페이지')!, { doc: () => 'x', file: () => 'x' })).toEqual(['']);
    b.cleanup();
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
    expect(dry.stdout).toContain('만들 문서: 7');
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
describe('YG-115 Notion import: rule R and the I/O gate', () => {
  const MODERN = 'test/fixtures/notion-export-modern';
  const id = (prefix: string, n: number) => `${prefix}${'0'.repeat(30 - String(n).length)}${n}`.padEnd(32, '0').slice(0, 32);
  const A = 'a1000000000000000000000000000001';
  const ALLOW = [A, 'a1000000000000000000000000000003', 'a1000000000000000000000000000004', 'd1000000000000000000000000000001'];
  const traced = <T>(fn: () => T) => {
    const seen: [string, string][] = []; ioTrace.log = (kind, rel) => seen.push([kind, rel]);
    try { return { result: fn(), seen }; } finally { ioTrace.log = null; }
  };
  const copyModern = (target: string, drop: string[] = []) => {
    cpSync(MODERN, target, { recursive: true });
    for (const d of drop) rmSync(join(target, 'Workspace', d), { recursive: true, force: true });
  };
  const packModern = (target: string, drop: string[] = []) => {
    const names = readdirSync(MODERN, { recursive: true, encoding: 'utf8' }).filter((n) => statSync(join(MODERN, n)).isFile() && !drop.some((d) => n.startsWith(`Workspace/${d}/`)));
    mkdirSync(target);
    // Alternate files between two parts: a page and its folder often land in different parts.
    for (const part of [0, 1]) writeFileSync(join(target, `Export-x-Part-${part + 1}.zip`), zip(names.filter((_, i) => i % 2 === part).map((name) => ({ name, data: readFileSync(join(MODERN, name)) }))));
  };

  it('judges by the top-level page only: an id-less folder takes the id of its one same-named page', () => {
    for (const make of [copyModern, packModern]) {
      const source = join(work, `modern-${make.name}`); make(source);
      const { result: p, seen } = traced(() => plan(source, { allowlist: ALLOW }));
      // 루트 A and its child are kept; the first 동명 page is kept by its own id; nothing deeper is promoted.
      expect(p.docs.map((d) => d.title).sort()).toEqual(['Workspace', '동명', '루트 A', '자식'].sort());
      // "동명/" has two pages of its name and "고아 폴더/" none: neither can be judged.
      expect(p.undecidable).toBe(2);
      expect(report(p)).toContain('판정 불가 폴더 2');
      const read = seen.filter(([kind]) => kind !== 'list').map(([, rel]) => rel);
      expect(read.filter((rel) => /루트 B|무ID|동명\/|고아|DEEP|secret|loose/.test(rel))).toEqual([]);
      expect(report(p)).not.toMatch(/루트 B|무ID|누구|안쪽|깊은|고아|secret|loose/);
      p.cleanup();
    }
  });

  it("takes a database's CSV and _all.csv for one page when they carry the same id, and only then", () => {
    const db = 'db000000000000000000000000000001'; const other = 'db000000000000000000000000000002';
    for (const [allId, undecidable] of [[db, 0], [other, 1]] as const) {
      const source = join(work, `pair-${undecidable}`); const ws = join(source, 'Workspace');
      mkdirSync(join(ws, '같은 제목', '같은 제목'), { recursive: true });
      writeFileSync(join(ws, `같은 제목 ${A}.md`), '# 같은 제목\n');
      writeFileSync(join(ws, '같은 제목', `같은 제목 ${db}.csv`), '이름\n행\n');
      writeFileSync(join(ws, '같은 제목', `같은 제목 ${allId}_all.csv`), '이름\n행\n');
      writeFileSync(join(ws, '같은 제목', '같은 제목', 'row 3a2b3c4d5e6f40718293a4b5c6d7e8f3.md'), '# 행\n');
      const { result: p, seen } = traced(() => plan(source, { allowlist: [A] }));
      expect(p.undecidable, allId).toBe(undecidable);
      // Two ids beside one folder: nothing in it is touched.
      if (undecidable) expect(seen.filter(([, rel]) => rel.startsWith('Workspace/같은 제목/같은 제목/'))).toEqual([]);
      p.cleanup();
    }
  });

  it('refuses --apply while a folder cannot be judged, and imports the modern layout once it can', async () => {
    const blocked = join(work, 'blocked'); copyModern(blocked);
    await expect(run(plan(blocked, { allowlist: ALLOW }), 'unused')).rejects.toThrow('판정할 수 없는 폴더가 2개');
    const shapes = [];
    for (const make of [copyModern, packModern]) {
      const source = join(work, `ok-${make.name}`); make(source, ['동명', '고아 폴더']);
      const p = plan(source, { allowlist: ALLOW });
      expect(p.undecidable).toBe(0);
      const me = await owner();
      await run(p, me.token, join(work, `state-${make.name}`)); p.cleanup();
      const docs = await documentsOf(me.id);
      const child = docs.find((d) => d.title === '자식')!; const root = docs.find((d) => d.title === '루트 A')!;
      expect(child.parent_id).toBe(root.id);
      expect(root.body).toContain(`[자식](#document-${child.id})`);
      expect(root.body).toMatch(/!\[그림\]\(\/files\/[0-9a-f-]{36}\)/);
      expect(child.body).toMatch(/\[보고서\]\(\/files\/[0-9a-f-]{36}\)/);
      expect(docs.map((d) => `${d.title}\n${d.body}`).join('\n')).not.toMatch(/DEEP|INSIDE|WHO|루트 B|무ID/);
      shapes.push(await shape(me.id));
    }
    expect(shapes[1]).toEqual(shapes[0]);
  });

  it('lets --exclude win over the allowlist also for an id a folder inherits from its page', () => {
    const source = join(work, 'both'); copyModern(source, ['동명', '고아 폴더']);
    const { result: p, seen } = traced(() => plan(source, { allowlist: [A], exclude: [A] }));
    expect(seen.filter(([, rel]) => rel.includes('루트 A'))).toEqual([]);
    expect(p.docs).toEqual([]);
    p.cleanup();
  });

  it('never lists a folder rule R leaves out: an unreadable one changes nothing, in a dry-run or the CLI', () => {
    const source = join(work, 'locked'); copyModern(source, ['동명', '고아 폴더']);
    const locked = [join(source, 'Workspace', '루트 B'), join(source, 'Workspace', '무ID')];
    for (const dir of locked) chmodSync(dir, 0o000);
    try {
      const { result: p, seen } = traced(() => plan(source, { allowlist: [A] }));
      expect(seen.filter(([, rel]) => /루트 B|무ID\//.test(rel))).toEqual([]);
      expect(p.docs.map((d) => d.title).sort()).toEqual(['Workspace', '루트 A', '자식'].sort());
      p.cleanup();
      writeFileSync(join(work, 'allow.txt'), `${A}\n`);
      const out = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/import-notion.ts', source, '--root-allowlist', join(work, 'allow.txt')], { encoding: 'utf8' });
      expect(out.status).toBe(0);
      expect(out.stdout + out.stderr).not.toMatch(/루트 B|무ID|EACCES|<입력>/);
    } finally { for (const dir of locked) chmodSync(dir, 0o755); }
  });

  it('follows a symlink only when its own path and every path it leads to are kept', () => {
    const source = join(work, 'links'); copyModern(source, ['동명', '고아 폴더']);
    const page = join(source, 'Workspace', '루트 A');
    // Into an excluded page, lexically and through a chain; a folder link; a link to a kept file still works.
    symlinkSync('../루트 B/secret.png', join(page, 'leak.png'));
    symlinkSync('hop.png', join(page, 'chain.png')); symlinkSync('../루트 B/secret.png', join(page, 'hop-target.png'));
    symlinkSync('hop-target.png', join(page, 'hop.png'));
    symlinkSync('../루트 B', join(page, 'folder-link'));
    symlinkSync('그림.png', join(page, 'alias.png'));
    appendFileSync(join(source, 'Workspace', `루트 A ${A}.md`), '![a](%EB%A3%A8%ED%8A%B8%20A/alias.png) ![l](%EB%A3%A8%ED%8A%B8%20A/leak.png)\n');
    chmodSync(join(source, 'Workspace', '루트 B'), 0o000);
    try {
      const { result: p, seen } = traced(() => plan(source, { allowlist: [A] }));
      expect(seen.filter(([, rel]) => /루트 B|secret/.test(rel))).toEqual([]);
      // leak, chain (through hop), hop-target, hop, folder-link: all refused before anything in 루트 B is touched.
      expect(p.rejected.map((r) => r.reason)).toEqual(Array(5).fill('제외된 경로를 가리킴'));
      expect([...p.fileRefs.values()].map((f) => f.rel).sort()).toEqual(['Workspace/루트 A/alias.png', 'Workspace/루트 A/그림.png', 'Workspace/루트 A/자식/report.pdf'].sort());
      expect(report(p)).not.toMatch(/루트 B|secret/);
      p.cleanup();
    } finally { chmodSync(join(source, 'Workspace', '루트 B'), 0o755); }
  });

  it('follows a link between two kept pages the same way whichever folder is walked first', () => {
    const [from, mid, child] = ['a1', 'b2', 'c3'].map((k) => k.repeat(16));
    for (const name of ['Alpha', 'Zulu']) {
      const source = join(work, `order-${name}`); const ws = join(source, 'Workspace');
      mkdirSync(join(ws, name), { recursive: true }); mkdirSync(join(ws, 'Middle', 'Child'), { recursive: true });
      writeFileSync(join(ws, `${name} ${from}.md`), `# ${name}\n\n[f](${name}/link.pdf)\n`);
      writeFileSync(join(ws, `Middle ${mid}.md`), '# Middle\n');
      writeFileSync(join(ws, 'Middle', `Child ${child}.md`), '# Child\n');
      writeFileSync(join(ws, 'Middle', 'Child', 'source.pdf'), '%PDF-1.4\n');
      symlinkSync('../Middle/Child/source.pdf', join(ws, name, 'link.pdf'));
      const p = plan(source, { allowlist: [from, mid] });
      expect(p.rejected, name).toEqual([]);
      const ref = [...p.fileRefs.values()].find((f) => f.rel === `Workspace/${name}/link.pdf`);
      expect(ref, name).toBeDefined();
      expect(p.bytes(ref!).equals(readFileSync(join(ws, 'Middle', 'Child', 'source.pdf'))), name).toBe(true);
      p.cleanup();
    }
  });

  it('keeps file system access in notion-io.ts, and every read of the export behind gate()', () => {
    const script = readFileSync('scripts/import-notion.ts', 'utf8');
    expect(script).not.toMatch(/from 'node:fs'|require\('node:fs'\)|from 'fs'/);
    expect(script).not.toMatch(/\b(readFileSync|readdirSync|openSync|statSync|lstatSync|realpathSync|opendirSync|existsSync|readSync)\(/);
    expect(readFileSync('scripts/notion-rows.ts', 'utf8')).not.toMatch(/node:fs/);
    const io = readFileSync('scripts/notion-io.ts', 'utf8');
    const door = io.slice(io.indexOf('export const input = {'), io.indexOf('\nfunction readZip'));
    const methods = door.split('\n').filter((line) => /^  \w+: \(/.test(line));
    expect(methods.length).toBe(8);
    for (const line of methods) expect(door.slice(door.indexOf(line)).split('\n').slice(0, 2).join('\n')).toMatch(/gate\('/);
  });

  it('fuzz: reads only what rule R keeps, across random folders, parts, inner zips, id-less and nested ids', () => {
    let seed = 0x5eed;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const pick = <T>(items: T[]) => items[Math.floor(rand() * items.length)]!;
    const png = readFileSync(join(MODERN, 'Workspace/루트 A/그림.png'));
    const coverage = { reads: 0, unsure: 0, brokenKept: 0, dropped: 0, linked: 0, linkRefused: 0, deepLinked: 0 };
    for (let round = 0; round < 60; round++) {
      let serial = 0; const hex = () => (++serial).toString(16).padStart(8, '0') + (round + 1).toString(16).padStart(24, 'f');
      // `keep`: kept under the allowlist; `owners`: the page ids the file belongs to, for --exclude.
      const files: { name: string; data: string | Buffer; keep: boolean; owners: string[] }[] = [];
      // Folders that cannot be judged, by the ids of the pages of their name (--exclude, which wins, may claim them).
      const allow = new Set<string>(); const unsureBy: string[][] = [];
      const add = (name: string, data: string | Buffer, keep: boolean, owners: string[]) => files.push({ name, data, keep, owners });
      // Entries inside generated zips, where they land when extracted: kept with their zip, unless their own id is excluded.
      const entries: { name: string; zip: string; owners: string[] }[] = [];
      const wrap = rand() < 0.6 ? 'W/' : '';
      const wrappers = new Set(wrap ? ['W'] : []);
      // A page's folder content: attachments, a child page, an inner zip, sometimes a broken zip.
      // `wrapper`: the folder is a wrapper right under the root, so its child page is itself a top-level page.
      const fill = (dir: string, keep: boolean, owners: string[], wrapper = false) => {
        const childId = hex(); if (rand() < 0.4) allow.add(childId); // a deep allowlisted id must not promote anything
        const childKeep = wrapper ? allow.has(childId) : keep; const childOwners = [...owners, childId];
        add(`${dir}/자식 ${childId}.md`, `# 자식\n`, childKeep, childOwners);
        add(`${dir}/${pick(['그림.png', '첨부.png'])}`, png, keep, owners);
        if (rand() < 0.5) add(`${dir}/자식/깊은.png`, png, childKeep, childOwners);
        if (rand() < 0.4) {
          const inner = `속 ${hex()}`;
          add(`${dir}/inner.zip`, zip([{ name: `${inner}.md`, data: '# 속\n' }, { name: 'img.png', data: png }]), keep, owners);
          entries.push({ name: `${dir}/${inner}.md`, zip: `${dir}/inner.zip`, owners: [] }, { name: `${dir}/img.png`, zip: `${dir}/inner.zip`, owners: [] });
        }
        if (rand() < 0.2) add(`${dir}/bad.zip`, 'not a zip', keep, owners);
        return childId;
      };
      for (let r = 0, n = 1 + Math.floor(rand() * 4); r < n; r++) {
        const title = `p${round}x${r}`; const rid = hex(); const allowed = rand() < 0.5; if (allowed) allow.add(rid);
        switch (pick(['new', 'old', 'idless', 'orphan', 'twins', 'loose', 'stray-zip'])) {
          case 'new': add(`${wrap}${title} ${rid}.md`, `# ${title}\n`, allowed, [rid]); fill(`${wrap}${title}`, allowed, [rid]); break;
          case 'old': add(`${wrap}${title} ${rid}.md`, `# ${title}\n`, allowed, [rid]); fill(`${wrap}${title} ${rid}`, allowed, [rid]); break;
          case 'idless': add(`${wrap}${title}.md`, `# ${title}\n`, false, []); fill(`${wrap}${title}`, false, []); break;
          // Under a wrapper it cannot be judged; right under the root it is a wrapper itself.
          case 'orphan': if (wrap) { unsureBy.push([]); fill(`${wrap}${title}`, false, []); } else { wrappers.add(title); fill(title, false, [], true); } break;
          case 'twins': {
            const other = hex(); if (rand() < 0.5) allow.add(other); unsureBy.push([rid, other]);
            add(`${wrap}${title} ${rid}.md`, `# ${title}\n`, allowed, [rid]);
            add(`${wrap}${title} ${other}.md`, `# ${title}\n`, allow.has(other), [other]);
            fill(`${wrap}${title}`, false, [rid, other]); break;
          }
          case 'loose': add(`${wrap}${title}.png`, png, false, []); break;
          // Its page carries its own id: --exclude reaches it inside the zip too.
          case 'stray-zip':
            add(`${wrap}${title}.zip`, zip([{ name: `${title} ${rid}.md`, data: '# 숨김\n' }]), false, []);
            entries.push({ name: `${wrap}${title} ${rid}.md`, zip: `${wrap}${title}.zip`, owners: [rid] }); break;
        }
      }
      // Each top-level file goes to disk or to one of two parts at random.
      const source = join(work, `fuzz-${round}`); mkdirSync(source);
      const parts: { name: string; data: string | Buffer }[][] = [[], []]; const onDisk: typeof files = [];
      const where = files.map(() => rand());
      // A deep attachment on disk takes its folder's page along: the folder's id is then known only once the walk
      // reaches it, which is what a link from an earlier folder must wait for.
      files.forEach((f, i) => {
        if (where[i]! >= 0.4 || !f.name.endsWith('/자식/깊은.png')) return;
        const page = files.findIndex((g) => g.name.startsWith(posix.dirname(posix.dirname(f.name)) + '/자식 ') && g.name.endsWith('.md'));
        if (page >= 0) where[page] = 0;
      });
      files.forEach((f, i) => {
        if (where[i]! < 0.4) { mkdirSync(join(source, posix.dirname(f.name)), { recursive: true }); writeFileSync(join(source, f.name), f.data); onDisk.push(f); }
        else parts[where[i]! < 0.7 ? 0 : 1]!.push(f);
      });
      // Links between attachments on disk, either way round: the target is often in a folder walked after the link.
      const pngs = onDisk.filter((f) => f.name.endsWith('.png') && f.name.includes('/'));
      const links: { name: string; from: (typeof files)[number]; to: (typeof files)[number] }[] = [];
      const deep = pngs.filter((f) => f.name.endsWith('/자식/깊은.png'));
      for (let k = 0; k < 3 && pngs.length > 1; k++) {
        // Mostly a deep target, linked from a folder the walk reaches first.
        const to = deep.length && rand() < 0.7 ? pick(deep) : pick(pngs);
        const earlier = pngs.filter((f) => f.name < to.name);
        const from = earlier.length && rand() < 0.7 ? pick(earlier) : pick(pngs); if (from === to) continue;
        const name = posix.join(posix.dirname(from.name), `링크${k}.png`);
        symlinkSync(posix.relative(posix.dirname(from.name), to.name), join(source, name)); links.push({ name, from, to });
      }
      parts.forEach((entries, i) => { if (entries.length) writeFileSync(join(source, `Export-${round}-Part-${i + 1}.zip`), zip(entries)); });
      // --exclude some page ids (top-level or child, inherited by id-less folders too); a third of the rounds have no
      // allowlist at all, where everything not excluded is kept and nothing is undecidable.
      const ids = [...new Set(files.flatMap((f) => f.owners))];
      const exclude = ids.filter(() => rand() < 0.25);
      const withAllowlist = rand() < 0.67;
      for (const f of files) f.keep = (withAllowlist ? f.keep : true) && !f.owners.some((o) => exclude.includes(o));
      const unsure = withAllowlist ? unsureBy.filter((by) => !by.some((o) => exclude.includes(o))).length : 0;
      const keep = new Set(files.filter((f) => f.keep).map((f) => f.name));
      for (const e of entries) if (keep.has(e.zip) && !e.owners.some((o) => exclude.includes(o))) keep.add(e.name);
      for (const link of links) if (link.from.keep) keep.add(link.name); // read as itself; its target is judged apart
      const kept = (rel: string) => keep.has(rel);
      const { result: p, seen } = traced(() => plan(source, { exclude, allowlist: withAllowlist ? [...allow] : undefined }));
      // A folder may be listed when it is the root, a wrapper, or holds something kept.
      const listable = (dir: string) => !dir || wrappers.has(dir) || [...keep].some((k) => k.startsWith(dir + '/'));
      for (const [kind, rel] of seen) {
        if (/^Export-\d+-Part-\d\.zip$/.test(rel)) continue; // a container
        if ((kind === 'list' || kind === 'stat') && !rel.endsWith('.zip') && !/\.\w+$/.test(rel)) {
          expect(listable(rel), `round ${round}: ${kind} ${rel}`).toBe(true); continue;
        }
        expect(kept(rel), `round ${round}: ${kind} ${rel}`).toBe(true);
      }
      expect(p.undecidable, `round ${round}`).toBe(unsure);
      // A kept link is followed exactly when its target is kept too, whichever folder the walk reached first. (A link
      // left in a folder pruned for holding no pages is not reported either way.)
      const refused = new Set(p.rejected.map((r) => r.where));
      for (const link of links.filter((l) => l.from.keep && !p.isExcluded(l.name))) {
        expect(refused.has(link.name), `round ${round}: ${link.name} -> ${link.to.name}`).toBe(!link.to.keep);
        if (link.to.keep) coverage.linked++; else coverage.linkRefused++;
        if (link.to.keep && link.to.name.endsWith('/자식/깊은.png') && link.from.name < link.to.name) coverage.deepLinked++;
      }
      coverage.reads += seen.filter(([kind]) => kind !== 'list').length; coverage.unsure += unsure;
      coverage.brokenKept += p.zips.length; coverage.dropped += files.filter((f) => !f.keep).length;
      // A broken zip is an error only where it is kept (and not under a folder pruned for holding no pages); elsewhere
      // it is never opened.
      expect(p.zips.every((z) => z.where.endsWith('bad.zip')), `round ${round}`).toBe(true);
      expect(p.zips.length, `round ${round}`).toBeLessThanOrEqual(files.filter((f) => f.keep && f.name.endsWith('bad.zip')).length);
      p.cleanup();
    }
    // The cases above were really exercised, not skipped.
    for (const [what, n] of Object.entries(coverage)) expect(n, what).toBeGreaterThan(0);
  });
});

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
