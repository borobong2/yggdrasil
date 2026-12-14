// Notion workspace export (Markdown & CSV, unzipped folder) → Yggdrasil documents, written only through the app's
// HTTP API with a personal access token, so owner checks, validation and file storage stay the server's.
//
// Usage (from products/yggdrasil):
//   tsx scripts/import-notion.ts <export-dir> [filters]                 dry-run (default): no writes to the folder, the app or the network
//   YGGDRASIL_URL=https://… YGGDRASIL_PAT=ygpat_… tsx scripts/import-notion.ts <export-dir> --apply [filters] [--state-dir <dir>]
// Filters: --exclude <title|notion-id> (repeatable), --exclude-file <file> (one per line), --root-allowlist <file> (top-level
// Notion page ids to keep). Pages shared with you by other owners are left out with these; keep those lists outside the repo.
// Re-running --apply is safe: the mapping in the state dir (default ~/.yggdrasil/notion-import/<hash>/) reuses created pages
// and files, and resumes a run that stopped halfway. Nothing is shared publicly. Zips inside the export are extracted
// into a temp dir outside it (never under an excluded page), and removed when the run ends.
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, posix, resolve as resolvePath, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { crc32, inflateRawSync } from 'node:zlib';
import { isAllowedFile, MAX_FILE_BYTES } from '../src/server/storage.js';

export const ROOT_TITLE = 'Notion 이관';
const UNTITLED = '제목 없음';
const MAX_TITLE = 200;
const MAX_BODY = 100_000;
const PLACEHOLDER = '00000000-0000-4000-8000-000000000000';
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf' };
// Notion appends " <32 hex>" to every page's file and folder name.
const HASH = /\s+([0-9a-f]{32})$/i;
// Code spans and fenced blocks are matched first and left alone; otherwise a markdown link or image.
const LINK = /(`+)[\s\S]*?\1|(!?)\[((?:[^\]\\\n]|\\.)*)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(\s+"[^"\n]*")?\)/g;

type Entry = { rel: string; abs: string; size: number };
export type Node = {
  key: string; kind: 'page' | 'db' | 'folder' | 'row' | 'more'; title: string; rawTitle: string; hash?: string;
  md?: Entry; csv?: Entry; dir: string; children: Node[]; parent?: Node; row?: [string, string][]; of?: Node; part?: number;
  rows?: [string[], Node][]; fileTitle?: string;
};
type Issue = { where: string; what: string; reason: string; node?: Node };

const ext = (name: string) => name.match(/\.[^./]+$/)?.[0].toLowerCase() ?? '';
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

export function cleanTitle(raw: string): string {
  const title = raw.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!title || title === 'Untitled') return UNTITLED;
  if (title.length <= MAX_TITLE) return title;
  let cut = '';
  // Cut by code point so an emoji at the boundary is dropped whole, then keep the API's 200 UTF-16 unit limit.
  for (const char of title) { if (cut.length + char.length > MAX_TITLE) break; cut += char; }
  return cut.trimEnd();
}

/** Notion ids may come with or without dashes. */
export function notionId(value: string): string | undefined {
  const id = value.replace(/-/g, '').trim().toLowerCase();
  return /^[0-9a-f]{32}$/.test(id) ? id : undefined;
}

/** The real path even before the folder exists: resolve symlinks in the part that does exist. */
function realPathOf(path: string): string {
  let at = resolvePath(path); const rest: string[] = [];
  while (!existsSync(at)) { rest.unshift(posix.basename(at)); at = resolvePath(at, '..'); }
  return join(realpathSync(at), ...rest);
}

/** Walks the export without leaving it: a symlink is followed only when its real path stays inside the input folder.
 *  Extracted nested zips (`overlays`, in a temp dir) are merged in at the folder that held the zip; on a clash the
 *  export's own file wins. */
function walk(input: string, overlays: { abs: string; rel: string }[] = []) {
  const root = realpathSync(input);
  if (!statSync(root).isDirectory()) throw new Error('입력은 Notion export zip을 푼 폴더여야 합니다. zip 파일이면 먼저 압축을 푸세요.');
  const files = new Map<string, Entry>(); const dirs = new Map<string, string[]>([['', []]]);
  const zips: Entry[] = []; const rejected: Issue[] = []; const seen = new Set([root]); let clashes = 0;
  const visit = (absDir: string, relDir: string, base: string) => {
    for (const name of readdirSync(absDir).sort()) {
      // macOS unzip leftovers: AppleDouble `._x.md` files would otherwise turn into garbage pages.
      if (name === '__MACOSX' || name === '.DS_Store' || name.startsWith('._')) continue;
      const rel = posix.join(relDir, name.normalize('NFC'));
      let abs = join(absDir, name);
      if (lstatSync(abs).isSymbolicLink()) {
        let real: string;
        try { real = realpathSync(abs); } catch { rejected.push({ where: rel, what: 'symlink', reason: '대상 없음' }); continue; }
        if (!inside(base, real)) { rejected.push({ where: rel, what: 'symlink', reason: '입력 폴더 밖' }); continue; }
        abs = real;
      }
      const stat = statSync(abs);
      if (stat.isDirectory()) {
        if (seen.has(abs)) { rejected.push({ where: rel, what: 'symlink', reason: '순환 또는 중복 폴더' }); continue; }
        seen.add(abs);
        if (!dirs.has(rel)) { dirs.get(relDir)!.push(rel); dirs.set(rel, []); }
        visit(abs, rel, base);
      } else if (stat.isFile()) {
        if (ext(name) === '.zip') zips.push({ rel, abs, size: stat.size });
        else if (files.has(rel)) clashes++;
        else files.set(rel, { rel, abs, size: stat.size });
      }
    }
  };
  visit(root, '', root);
  for (const overlay of overlays) visit(overlay.abs, overlay.rel, overlay.abs);
  return { root, files, dirs, zips, rejected, clashes };
}

type Filters = { exclude?: string[]; allowlist?: string[] };
const temps = new Set<string>();
process.once('exit', () => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

/** Reads the export into a page tree and works out everything --apply would do. Writes nothing to the input folder:
 *  nested zips that are not under an excluded page are extracted into a temp dir outside it, removed by cleanup()
 *  or at exit. A zip that cannot be extracted safely is listed and blocks --apply. */
export function plan(input: string, options: Filters = {}) {
  let temp: string | undefined;
  const cleanup = () => { if (temp) { rmSync(temp, { recursive: true, force: true }); temps.delete(temp); } };
  const overlays: { abs: string; rel: string }[] = []; const tried = new Set<string>(); const failed: Issue[] = []; const skipped = new Set<string>();
  const oversized = new Map<string, number>();
  try {
    for (let round = 0; ; round++) {
      const p = planOnce(input, options, overlays, oversized, skipped);
      let todo = p.zips.filter((z) => !tried.has(z.abs));
      if (!todo.length || round === 10) {
        for (const z of todo) failed.push({ where: z.rel, what: 'zip', reason: 'zip 중첩이 너무 깊음' });
        // A page left unread inside a zip must have stayed excluded; importing it would mean an empty page.
        if (p.docs.some((d) => d.md?.abs === '' || d.csv?.abs === '')) throw new Error('zip 안에서 건너뛴 페이지가 가져올 대상에 남았습니다. 제외 규칙을 확인하세요.');
        // Judged against the final tree: a page found in a later zip may have excluded an earlier one.
        return { ...p, zips: failed.filter((f) => !p.isExcluded(f.where)).map((f) => ({ ...f, where: maskIds(f.where) })), temp, cleanup };
      }
      // Shallowest first: multi-part zips at the top may hold the pages that decide whether a deeper zip is excluded.
      const depth = (rel: string) => rel.split('/').length;
      const shallowest = Math.min(...todo.map((z) => depth(z.rel)));
      todo = todo.filter((z) => depth(z.rel) === shallowest);
      if (!temp) {
        temp = mkdtempSync(join(tmpdir(), 'notion-zip-')); temps.add(temp);
        if (inside(p.root, realpathSync(temp))) throw new Error('임시 폴더가 입력 폴더 안에 생깁니다. TMPDIR 을 입력 밖으로 두세요.');
      }
      for (const z of todo) {
        tried.add(z.abs);
        const at = posix.dirname(z.rel) === '.' ? '' : posix.dirname(z.rel);
        // Only entries outside excluded pages are written; the rest are read from the zip's index and skipped.
        const keep = (name: string) => {
          const rel = posix.join(at, name);
          if (!p.isRuledOut(rel)) return true;
          if (/\.(md|csv)$/i.test(name)) skipped.add(rel);
          return false;
        };
        try { overlays.push({ abs: extractZip(z.abs, temp, keep, (name, size) => oversized.set(posix.join(at, name), size)), rel: at }); }
        catch (error) { failed.push({ where: z.rel, what: 'zip', reason: (error as Error).message }); }
      }
    }
  } catch (error) { cleanup(); throw error; }
}

function planOnce(input: string, options: Filters, overlays: { abs: string; rel: string }[], oversized = new Map<string, number>(), skipped = new Set<string>()) {
  const { root, files, dirs, zips, rejected, clashes } = walk(input, overlays);
  // Pages left inside a zip because they are excluded still take their place in the tree, unread, so a folder and a
  // part zip give the same tree: the same exclusions, counts, and CSV row matches.
  const addDir = (rel: string) => {
    if (dirs.has(rel)) return;
    const parent = posix.dirname(rel) === '.' ? '' : posix.dirname(rel);
    addDir(parent); dirs.get(parent)!.push(rel); dirs.set(rel, []);
  };
  for (const rel of skipped) if (!files.has(rel)) { addDir(posix.dirname(rel) === '.' ? '' : posix.dirname(rel)); files.set(rel, { rel, abs: '', size: 0 }); }
  // Oversized zip entries were never extracted: they exist for the report only. fileVerdict refuses them on size alone
  // (or on type) before anything is read, so their empty `abs` is never opened.
  for (const [rel, size] of oversized) if (!files.has(rel)) files.set(rel, { rel, abs: '', size });
  const titleIssues: Issue[] = [];
  const checkTitle = (node: Node) => {
    const raw = node.rawTitle.normalize('NFC').replace(/\s+/g, ' ').trim();
    if (node.title === UNTITLED && raw !== UNTITLED) titleIssues.push({ where: node.key, what: raw, reason: `빈 제목 → ${UNTITLED}`, node });
    else if (node.title !== raw) titleIssues.push({ where: node.key, what: raw.slice(0, 60), reason: `${MAX_TITLE}자로 자름`, node });
  };
  const build = (dir: string, parent?: Node): Node[] => {
    const nodes = new Map<string, Node>();
    for (const file of [...files.values()].filter((f) => posix.dirname(f.rel) === (dir || '.'))) {
      const type = ext(file.rel); if (type !== '.md' && type !== '.csv') continue;
      let key = file.rel.slice(0, -type.length); const all = type === '.csv' && key.endsWith('_all');
      if (all) key = key.slice(0, -4);
      const name = posix.basename(key);
      const node = nodes.get(key) ?? { key, kind: 'page', title: '', rawTitle: name.replace(HASH, ''), fileTitle: name.replace(HASH, ''), hash: name.match(HASH)?.[1]?.toLowerCase(), dir: posix.dirname(file.rel), children: [], parent };
      nodes.set(key, node);
      if (type === '.md') node.md = file; else { node.kind = 'db'; if (all || !node.csv) node.csv = file; }
    }
    for (const sub of dirs.get(dir) ?? []) {
      const node = nodes.get(sub);
      if (node) { node.children = build(sub, node); continue; }
      const folder: Node = { key: sub, kind: 'folder', title: '', rawTitle: posix.basename(sub).replace(HASH, ''), hash: posix.basename(sub).match(HASH)?.[1]?.toLowerCase(), dir: sub, children: [], parent };
      folder.children = build(sub, folder);
      // A folder of attachments only is not a page; its files are reached through the links that point at them.
      if (folder.children.length) nodes.set(sub, folder);
    }
    for (const node of nodes.values()) {
      if (node.md?.abs) node.rawTitle = readFileSync(node.md.abs, 'utf8').replace(/^﻿/, '').match(/^# (.*)/)?.[1] ?? node.rawTitle;
      node.title = cleanTitle(node.rawTitle);
      checkTitle(node);
    }
    return [...nodes.values()].sort((a, b) => a.title.localeCompare(b.title, 'ko') || a.key.localeCompare(b.key));
  };

  const tree = build('');
  const all: Node[] = []; const each = (nodes: Node[]) => { for (const n of nodes) { all.push(n); each(n.children); } }; each(tree);

  // Exclusion: by rule (title or id), or everything outside the allowlisted top-level pages.
  const excluded = new Map<Node, string>();
  const rules = new Set((options.exclude ?? []).map((v) => notionId(v) ?? v.normalize('NFC').trim()).filter(Boolean));
  const exclude = (node: Node, why: string) => { if (!excluded.has(node)) excluded.set(node, why); node.children.forEach((child) => exclude(child, why)); };
  // Folders are also judged by name alone, for a page whose .md is not (yet) visible, e.g. still inside another
  // part zip: a folder whose id or title is excluded, or, with an allowlist, whose first id is not allowlisted.
  const allowed = options.allowlist && new Set(options.allowlist);
  // Returns the excluded page's own path (its key) and why, for a path inside it.
  const nameRule = (rel: string): { why: string; unit: string } | null => {
    const parts = rel.split('/'); const leaf = parts.pop()!;
    if (/\.(md|csv)$/i.test(leaf)) parts.push(leaf.replace(/(_all)?\.(md|csv)$/i, ''));
    const folders = parts.map((name) => ({ id: name.match(HASH)?.[1]?.toLowerCase(), title: name.replace(HASH, '').normalize('NFC').trim() }));
    const ruled = folders.findIndex((f) => f.id && rules.has(f.id) || rules.has(f.title));
    if (ruled >= 0) return { why: '제외 규칙', unit: parts.slice(0, ruled + 1).join('/') };
    const top = folders.findIndex((f) => f.id);
    return allowed && top >= 0 && !allowed.has(folders[top]!.id!) ? { why: 'allowlist 밖', unit: parts.slice(0, top + 1).join('/') } : null;
  };
  for (const node of all) if (!excluded.has(node) && (node.hash && rules.has(node.hash) || rules.has(node.rawTitle.normalize('NFC').trim()) || rules.has(node.title))) exclude(node, '제외 규칙');
  // The same name rule that decides which zip entries are extracted, so a folder and a part zip give the same result.
  for (const node of all) {
    const rule = excluded.has(node) ? null : nameRule(node.md?.rel ?? node.csv?.rel ?? `${node.key}/`);
    if (rule) exclude(node, rule.why);
  }
  // Top-level pages: the shallowest pages, looking through id-less wrapper folders. An id-less page is a top-level page
  // too, so an allowlist (which can only name ids) leaves it out.
  const tops: Node[] = []; const findTops = (nodes: Node[]) => { for (const n of nodes) if (n.hash || n.kind !== 'folder') tops.push(n); else findTops(n.children); }; findTops(tree);
  let allowlist: { matched: number; unmatched: string[] } | undefined;
  if (options.allowlist) {
    const allowed = new Set(options.allowlist);
    for (const n of tops) if (!(n.hash && allowed.has(n.hash)) && !excluded.has(n)) exclude(n, 'allowlist 밖');
    const found = new Set(tops.map((n) => n.hash));
    // Ids are shown masked: the list is the user's own and may be pasted into chats or tickets.
    allowlist = { matched: [...allowed].filter((id) => found.has(id)).length, unmatched: [...allowed].filter((id) => !found.has(id)).map((id) => `${id.slice(0, 4)}…`) };
  }
  // CSV rows to row pages, once exclusion is known, failing closed. A row is paired by a Notion id in its cells, or by
  // title only when exactly one page fits, its file name and heading agree, no other row shares the title, and the page
  // is not excluded. Anything less certain makes the row ambiguous: it is written nowhere (no table line, no page, no
  // files), only counted, and --apply needs --drop-ambiguous-rows to go on without it.
  let ambiguousRows = 0;
  for (const db of all.filter((n) => n.csv?.abs && !excluded.has(n))) {
    const [header = [], ...rows] = parseCsv(readFileSync(db.csv!.abs, 'utf8'));
    const live = rows.filter((r) => r.some(Boolean));
    const pages = db.children.filter((c) => c.kind === 'page');
    const keysOf = (c: Node) => new Set([rowKey(c.fileTitle ?? c.rawTitle), ...c.md?.abs ? [rowKey(c.rawTitle)] : []]);
    const csvCount = new Map<string, number>();
    for (const cells of live) csvCount.set(rowKey(cells[0] ?? ''), (csvCount.get(rowKey(cells[0] ?? '')) ?? 0) + 1);
    const resolved = live.map((cells) => {
      const ids = new Set((cells.join(' ').match(/[0-9a-f]{32}/gi) ?? []).map((id) => id.toLowerCase()));
      const byId = pages.filter((c) => c.hash && ids.has(c.hash));
      if (byId.length) return { cells, page: byId.length === 1 ? byId[0] : undefined, candidates: byId, sure: byId.length === 1 };
      const key = rowKey(cells[0] ?? '');
      const candidates = pages.filter((c) => keysOf(c).has(key));
      const page = candidates[0];
      return { cells, page, candidates, sure: !page || candidates.length === 1 && csvCount.get(key) === 1 && keysOf(page).size === 1 && !excluded.has(page) };
    });
    // An excluded row page that no row even names as a candidate could be any CSV-only row.
    const paired = new Set(resolved.flatMap((r) => r.candidates));
    const loose = pages.some((c) => excluded.has(c) && !paired.has(c));
    db.rows = [];
    resolved.forEach(({ cells, page, candidates, sure }, i) => {
      if (sure && page) { db.rows!.push([cells, page]); return; }
      if (sure && !loose) {
        const title = cleanTitle(cells[0] ?? '');
        const row: Node = { key: `${db.key}#row-${i + 1}`, kind: 'row', title, rawTitle: cells[0] ?? '', dir: db.dir, children: [], parent: db, row: header.map((h, j) => [h, cells[j] ?? '']) };
        checkTitle(row); db.children.push(row); all.push(row); db.rows!.push([cells, row]);
        if (rules.has(title)) exclude(row, '제외 규칙');
        return;
      }
      ambiguousRows++;
      for (const c of candidates) if (!excluded.has(c)) exclude(c, '모호한 DB 행');
    });
  }
  // A folder left with nothing to import is not created either.
  const prune = (n: Node): boolean => {
    if (excluded.has(n)) return false;
    const kept = n.children.map(prune).some(Boolean); // map, not some: every child gets pruned
    if (n.kind === 'folder' && !kept) { exclude(n, '빈 폴더'); return false; }
    return true;
  };
  tree.forEach(prune);
  // Excluded pages stay out of every part of the report too: counted, never named.
  const excludedDirs = [...excluded.keys()].map((n) => n.key + '/');
  const excludedEntries = new Set([...excluded.keys()].flatMap((n) => [n.key, n.md?.rel, n.csv?.rel, n.key + '.csv']));
  const isExcluded = (rel: string) => excludedEntries.has(rel) || excludedDirs.some((dir) => rel.startsWith(dir)) || !!nameRule(rel);
  // Excluded by a rule, not merely an empty folder (which a later zip may fill): decides what stays inside a zip.
  const ruledOut = [...excluded].filter(([, why]) => why !== '빈 폴더').map(([n]) => n.key);
  const isRuledOut = (rel: string) => !!nameRule(rel) || ruledOut.some((key) => rel === key || rel.startsWith(key + '/') || rel === `${key}.md` || rel === `${key}.csv` || rel === `${key}_all.csv`);

  const nodeByRel = new Map<string, Node>(); const byHash = new Map<string, Node | null>();
  for (const n of all) {
    for (const entry of [n.md, n.csv]) if (entry) nodeByRel.set(entry.rel, n);
    if (n.csv) nodeByRel.set(n.key + '.csv', n);
    if (n.hash) byHash.set(n.hash, byHash.has(n.hash) ? null : n);
  }

  const verdicts = new Map<string, string | null>();
  const fileVerdict = (file: Entry) => {
    if (!verdicts.has(file.rel)) {
      const mime = MIME[ext(file.rel)];
      let reason: string | null = null;
      if (!mime) reason = `허용되지 않는 형식(${ext(file.rel) || '확장자 없음'})`;
      else if (file.size > MAX_FILE_BYTES) reason = '20MiB 초과';
      else {
        const head = new Uint8Array(12); const fd = openSync(file.abs, 'r');
        try { readSync(fd, head, 0, 12, 0); } finally { closeSync(fd); }
        if (!isAllowedFile(mime, head)) reason = '내용이 형식과 다름';
      }
      verdicts.set(file.rel, reason);
    }
    return verdicts.get(file.rel)!;
  };

  const included = all.filter((n) => !excluded.has(n));
  const links: Issue[] = []; const fileRefs = new Map<string, Entry>(); const rejectedFiles = new Map<string, string>(); let excludedLinks = 0;

  /** The page's markdown with links to pages and files swapped for the new ids, split into ≤100,000-char parts. */
  const render = (node: Node, ids: { doc(n: Node): string; file(page: Node, file: Entry): string }, issues = false): string[] => {
    let text = node.md ? readFileSync(node.md.abs, 'utf8').replace(/^﻿/, '').replace(/^# [^\n]*\n?/, '').replace(/^\s*\n/, '') : '';
    if (node.csv) text = (text.trimEnd() ? text.trimEnd() + '\n\n' : '') + table(node, (n) => excluded.has(n) ? null : ids.doc(n));
    if (node.row) text = node.row.map(([key, value]) => `- **${key}**: ${value.replace(/\n/g, ' ')}`).join('\n') + '\n';
    text = text.replace(LINK, (whole, tick, bang, label, href, title = '') => {
      if (tick) return whole;
      const target = resolve(href, node.dir);
      if (!target) return whole;
      const issue = (reason: string) => { if (issues) links.push({ where: node.key, what: href, reason }); return whole; };
      if ('reason' in target) return issue(target.reason);
      if ('excluded' in target) { if (issues) excludedLinks++; return whole; }
      if ('node' in target) {
        if (excluded.has(target.node)) { if (issues) excludedLinks++; return whole; }
        return `${bang}[${label}](#document-${ids.doc(target.node)}${title})`;
      }
      const reason = fileVerdict(target.file);
      if (reason) { if (issues) rejectedFiles.set(target.file.rel, reason); return issue(`거부 파일: ${reason}`); }
      if (issues) fileRefs.set(`${node.key}\n${target.file.rel}`, target.file);
      return `${bang}[${label}](/files/${ids.file(node, target.file)}${title})`;
    });
    return split(text);
  };
  const resolve = (href: string, dir: string): { node: Node } | { file: Entry } | { reason: string } | { excluded: true } | null => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      const id = href.match(/^https?:\/\/(?:www\.)?notion\.so\/[^?#]*?([0-9a-f]{32})(?:[?#]|$)/i)?.[1]?.toLowerCase();
      const node = id ? byHash.get(id) : undefined;
      return node ? { node } : null;
    }
    if (!href || href.startsWith('#')) return null;
    let path = href.replace(/[?#].*$/, '');
    try { path = decodeURIComponent(path).normalize('NFC'); } catch { return { reason: '잘못된 URL 인코딩' }; }
    if (path.startsWith('/') || path.includes('\\') || /^[a-z]:/i.test(path)) return { reason: '절대경로 거부' };
    const rel = posix.normalize(posix.join(dir, path));
    if (rel === '..' || rel.startsWith('../')) return { reason: '입력 폴더 밖 경로 거부' };
    // Anything under an excluded page, present or not, is only counted: its path would name the page.
    if (isExcluded(rel)) return { excluded: true };
    const node = nodeByRel.get(rel); if (node) return { node };
    const file = files.get(rel); if (file) return { file };
    return { reason: '대상 없음' };
  };

  // A dry render with fixed-length placeholder ids sizes every body exactly, so continuation pages are known up front.
  const placeholder = { doc: () => PLACEHOLDER, file: () => PLACEHOLDER };
  const docs: Node[] = [];
  for (const node of included) {
    docs.push(node);
    render(node, placeholder, true).slice(1).forEach((_, i) => docs.push({ key: `${node.key}#part-${i + 2}`, kind: 'more', title: cleanTitle(`${node.title.slice(0, MAX_TITLE - 12)} (이어서 ${i + 2})`), rawTitle: '', dir: node.dir, children: [], parent: node, of: node, part: i + 2 }));
  }
  const referenced = new Set([...fileRefs.values()].map((f) => f.rel));
  return {
    root, docs, render, fileRefs, links, excludedLinks, ambiguousRows, rejectedFiles, allowlist, clashes, isExcluded, isRuledOut,
    rejected: rejected.filter((r) => !isExcluded(r.where)),
    titleIssues: titleIssues.filter((t) => !excluded.has(t.node!)),
    zips: zips.filter((z) => !isExcluded(z.rel)),
    excluded: [...excluded].filter(([n, why]) => !n.parent || excluded.get(n.parent) !== why).reduce<Record<string, number>>((counts, [, why]) => ({ ...counts, [why]: (counts[why] ?? 0) + 1 }), {}),
    top: tops.filter((n) => !excluded.has(n)).map((n) => ({ title: n.title, id: n.hash ?? 'id 없음', size: count(n) })),
    unreferenced: [...files.values()].filter((f) => !['.md', '.csv'].includes(ext(f.rel)) && !referenced.has(f.rel) && !rejectedFiles.has(f.rel) && !isExcluded(f.rel)).length,
    totalFiles: [...files.values()].filter((f) => !['.md', '.csv'].includes(ext(f.rel))).length
  };
}
export type Plan = ReturnType<typeof plan>;

const count = (n: Node): number => 1 + n.children.reduce((sum, c) => sum + count(c), 0);

/** CSV rows become child pages: a row's own exported page when its title matches one, otherwise a page of its properties. */
// Notion drops these characters from file names, so a page known only by its file name still matches its CSV row.
const rowKey = (title: string) => cleanTitle(title).replace(/[/\\:*?"<>|]/g, '').replace(/\s+/g, ' ').trim();


function table(db: Node, id: (n: Node) => string | null): string {
  const [header = []] = parseCsv(readFileSync(db.csv!.abs, 'utf8'));
  const cell = (value: string) => value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
  const rows = db.rows ?? [];
  const lines = [`| ${header.map(cell).join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`];
  for (const [cells, node] of rows) {
    // An excluded row leaves no trace in the table either: not its title, not its properties.
    const target = id(node);
    if (!target) continue;
    const first = `[${cell(node.title).replace(/[[\]]/g, '\\$&')}](#document-${target})`;
    lines.push(`| ${[first, ...header.slice(1).map((_, j) => cell(cells[j + 1] ?? ''))].join(' | ')} |`);
  }
  return lines.join('\n') + '\n';
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let field = ''; let quoted = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) { if (c === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (c === '"') quoted = false; else field += c; }
    else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// ponytail: split at line breaks only; a part may end inside a table or code block. Rare: Notion pages over 100,000 chars.
function split(text: string): string[] {
  const parts: string[] = [];
  while (text.length > MAX_BODY) {
    let at = text.lastIndexOf('\n', MAX_BODY - 1) + 1;
    if (at <= 0) at = MAX_BODY;
    parts.push(text.slice(0, at)); text = text.slice(at);
  }
  return [...parts, text];
}

/** Notion ids (and dashed uuids) cut to 4 characters in anything printed or logged; the mapping file keeps them whole. */
export const maskIds = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}/gi, (id) => `${id.slice(0, 4)}…`);

export function report(p: Plan): string {
  const kinds = (k: Node['kind']) => p.docs.filter((n) => n.kind === k).length;
  const list = (items: string[]) => items.length ? items.map((i) => `  - ${i}`) : ['  - 없음'];
  return [
    `Notion export 점검 (dry-run: 쓰기·네트워크 없음)`,
    `입력: ${p.root}`,
    ...p.allowlist ? [`- root allowlist: 일치 root ${p.allowlist.matched}, 미일치 id ${p.allowlist.unmatched.length}${p.allowlist.unmatched.length ? ` (${p.allowlist.unmatched.join(', ')})` : ''}${p.allowlist.matched ? '' : ' — 경고: 일치하는 root가 없어 --apply 를 거부합니다'}`] : [],
    `- 만들 문서: ${p.docs.length ? p.docs.length + 1 : 0} = 루트 "${ROOT_TITLE}" ${p.docs.length ? 1 : 0} + 페이지 ${kinds('page')} + DB ${kinds('db')} + CSV 전용 행 ${kinds('row')} + 폴더 ${kinds('folder')} + 이어지는 쪽 ${kinds('more')}`,
    `- DB 행(하위 페이지): ${p.docs.filter((n) => n.parent?.kind === 'db').length}`,
    `- 올릴 첨부: ${p.fileRefs.size} (export 안 파일 ${p.totalFiles}, 참조 안 된 파일 ${p.unreferenced})`,
    `- 거부 파일 ${p.rejectedFiles.size}:`, ...list([...p.rejectedFiles].map(([rel, why]) => `${rel} — ${why}`)),
    `- 깨진·거부 링크 ${p.links.length} (원문 그대로 둠):`, ...list(p.links.map((l) => `${l.where}: ${l.what} — ${l.reason}`)),
    `- 제외된 페이지로 가는 링크 ${p.excludedLinks} (원문 그대로 둠)`,
    `- 제목 처리 ${p.titleIssues.length}:`, ...list(p.titleIssues.map((t) => `${t.where} — ${t.reason}`)),
    `- 모호한 DB 행 ${p.ambiguousRows} (표·행 문서·첨부 어디에도 쓰지 않음${p.ambiguousRows ? '; --apply 는 --drop-ambiguous-rows 가 있어야 진행' : ''})`,
    `- 제외(하위 포함, 이름은 표시 안 함): ${Object.entries(p.excluded).map(([why, n]) => `${why} ${n}`).join(', ') || '없음'}`,
    `- 경로 거부 ${p.rejected.length}:`, ...list(p.rejected.map((r) => `${r.where} — ${r.what} ${r.reason}`)),
    `- 풀지 못한 중첩 zip ${p.zips.length}${p.zips.length ? ' (--apply 불가)' : ''}:`, ...list(p.zips.map((z) => `${z.where} — ${z.reason}`)),
    `- 중첩 zip 안에서 이미 있는 경로와 겹친 파일 ${p.clashes} (export 쪽 파일 사용)`,
    `- 가져올 최상위 페이지 ${p.top.length} (남이 소유하고 나에게 공유된 페이지인지 확인 후 --exclude 또는 --root-allowlist 로 빼세요):`,
    ...list(p.top.map((t) => `${t.title} [${t.id}] 하위 포함 ${t.size}`))
  ].map(maskIds).join('\n');
}

type State = { version: 1; target: string; docs: Record<string, { id?: string; nonce?: string; parentId: string | null; title: string; bodyHash?: string }>; files: Record<string, { id: string; documentId: string; done?: boolean }> };

/** Writes the plan through the HTTP API. Every step is recorded before and after it runs, so a rerun picks up where it stopped. */
export async function apply(p: Plan, options: { baseUrl: string; token: string; stateDir: string; newRoot?: boolean; dropAmbiguousRows?: boolean; fetch?: typeof fetch; log?: (line: string) => void }) {
  if (p.zips.length) throw new Error('안전하게 풀 수 없는 중첩 zip이 있습니다. dry-run 보고를 확인하세요.');
  if (inside(p.root, realPathOf(options.stateDir))) throw new Error('매핑 폴더(--state-dir)는 입력 폴더 밖이어야 합니다.');
  if (p.allowlist?.matched === 0) throw new Error('--root-allowlist 와 일치하는 root 페이지가 없습니다. 목록을 확인하세요.');
  if (!p.docs.length) throw new Error('가져올 페이지가 없습니다.');
  if (p.ambiguousRows && !options.dropAmbiguousRows) throw new Error(`CSV 행과 확실히 맞출 수 없는 DB 행이 ${p.ambiguousRows}개 있습니다. 빼고 진행하려면 --drop-ambiguous-rows.`);
  const base = new URL(options.baseUrl);
  const send = options.fetch ?? fetch;
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  const stateFile = join(options.stateDir, 'mapping.json');
  const logFile = join(options.stateDir, 'import.log');
  const log = (raw: string) => { const line = maskIds(raw); appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }); options.log?.(line); };
  const state: State = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { version: 1, target: base.origin, docs: {}, files: {} };
  if (state.target !== base.origin) throw new Error(`이 매핑은 다른 대상(${state.target})용입니다. --state-dir 를 따로 주세요.`);
  const save = () => { writeFileSync(stateFile + '.tmp', JSON.stringify(state, null, 1), { mode: 0o600 }); renameSync(stateFile + '.tmp', stateFile); };

  const call = async (method: string, path: string, body?: unknown) => {
    const form = body instanceof FormData;
    const response = await send(new URL(path, base).toString(), { method, headers: { authorization: `Bearer ${options.token}`, ...(body && !form ? { 'content-type': 'application/json' } : {}) }, body: form ? body : body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) throw Object.assign(new Error(`${method} ${new URL(path, base).pathname} → ${response.status} ${typeof data.error === 'string' ? data.error : ''}`.trim()), { status: response.status, detail: data.error });
    return data;
  };

  // A page is created with a one-off marker recorded in the mapping first, so a page whose reply was lost is found
  // again by that marker, never by its title. The body pass overwrites the marker.
  const marker = (nonce: string) => `<!-- notion-import ${nonce} -->`;
  let live: { id: string; title: string; parentId: string | null; body: string }[] | undefined;
  const listLive = async () => live ??= await call('GET', '/api/documents') as unknown as typeof live;
  const stats = { created: 0, recovered: 0, reused: 0, uploaded: 0, bodies: 0, unchanged: 0 };
  const ensureDoc = async (key: string, title: string, parentId: string | null): Promise<string> => {
    const known = state.docs[key];
    if (known?.id) { stats.reused++; return known.id; }
    if (known?.nonce) {
      const orphan = (await listLive())!.find((d) => d.body.includes(marker(known.nonce!)));
      if (orphan) { state.docs[key] = { parentId, title, id: orphan.id }; save(); stats.recovered++; log(`recovered ${key}`); return orphan.id; }
    }
    const nonce = randomUUID();
    state.docs[key] = { parentId, title, nonce }; save();
    const { id } = await call('POST', '/api/documents', { title, parentId, body: marker(nonce) }) as { id: string };
    state.docs[key] = { parentId, title, id }; save(); stats.created++; log(`created ${key}`);
    return id;
  };

  if (!state.docs['']?.id) {
    // No root in this mapping: a same-named root most likely means a lost mapping folder, and a second full tree.
    const nonce = state.docs['']?.nonce;
    const existing = (await listLive())!.filter((d) => d.parentId === null && d.title === ROOT_TITLE && !(nonce && d.body.includes(marker(nonce))));
    if (existing.length && !options.newRoot) throw new Error(`같은 이름의 최상위 문서 "${ROOT_TITLE}"가 이미 ${existing.length}개 있습니다. 예전 매핑 폴더가 있으면 --state-dir 로 지정하세요. 따로 새 루트를 만들려면 --new-root.`);
    if (existing.length) log(`경고: 같은 이름의 루트 ${existing.length}개가 있지만 --new-root 로 새로 만듭니다`);
  }
  const rootId = await ensureDoc('', ROOT_TITLE, null);
  if (state.docs['']!.bodyHash === undefined) { await call('PATCH', `/api/documents/${rootId}`, { body: '' }); state.docs['']!.bodyHash = sha(''); save(); }
  const ids = new Map<Node, string>();
  for (const node of p.docs) ids.set(node, await ensureDoc(node.key, node.title, node.parent ? ids.get(node.parent)! : rootId));

  for (const node of p.docs) {
    if (node.kind === 'more') continue;
    const page = ids.get(node)!;
    const pending: [string, Entry][] = [];
    const parts = p.render(node, {
      doc: (n) => ids.get(n)!,
      file: (_, file) => {
        const key = `${node.key}\n${file.rel}`;
        state.files[key] ??= { id: randomUUID(), documentId: page };
        if (!state.files[key].done) pending.push([key, file]);
        return state.files[key].id;
      }
    });
    save();
    for (const [key, file] of pending) {
      const entry = state.files[key]!;
      const form = new FormData();
      form.set('id', entry.id);
      form.set('file', new File([readFileSync(file.abs)], posix.basename(file.rel), { type: MIME[ext(file.rel)]! }));
      try { await call('POST', `/api/documents/${entry.documentId}/files`, form); stats.uploaded++; log(`uploaded ${file.rel}`); }
      catch (error) {
        // The id was chosen and recorded by us before the upload, so a duplicate means the earlier attempt landed.
        if ((error as { detail?: unknown }).detail !== 'Duplicate file id') throw error;
        log(`already uploaded ${file.rel}`);
      }
      entry.done = true; save();
    }
    const targets = [node, ...p.docs.filter((d) => d.of === node)];
    for (const [i, body] of parts.entries()) {
      const doc = state.docs[targets[i]!.key]!; const hash = sha(body);
      if (doc.bodyHash === hash) { stats.unchanged++; continue; }
      await call('PATCH', `/api/documents/${doc.id}`, { body }); doc.bodyHash = hash; save(); stats.bodies++;
    }
  }
  log(`done: created ${stats.created}, recovered ${stats.recovered}, reused ${stats.reused}, uploaded ${stats.uploaded}, bodies written ${stats.bodies}, unchanged ${stats.unchanged}`);
  return { ...stats, rootId };
}

const MAX_PAGE_BYTES = 50 * 1024 * 1024;
const MAX_INNER_ZIP_BYTES = 1024 * 1024 * 1024;

/** A small zip reader (stored and deflate, zip64): reads the index, refuses the whole zip on an entry that would land
 *  outside it, a symlink or encryption, then writes only the entries `keep` accepts into a new dir under `base`. */
function extractZip(zip: string, base: string, keep: (name: string) => boolean, oversized: (name: string, size: number) => void): string {
  const fd = openSync(zip, 'r');
  try {
    const size = fstatSync(fd).size;
    const read = (position: number, length: number) => {
      if (position < 0 || length < 0 || position + length > size) throw new Error('zip 손상');
      const buffer = Buffer.alloc(length); readSync(fd, buffer, 0, length, position); return buffer;
    };
    const tail = read(size - Math.min(size, 65_557), Math.min(size, 65_557));
    const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0 || end + 22 > tail.length) throw new Error('zip 형식이 아님');
    let count = tail.readUInt16LE(end + 10); let indexSize = tail.readUInt32LE(end + 12); let indexAt = tail.readUInt32LE(end + 16);
    if (count === 0xffff || indexSize === 0xffffffff || indexAt === 0xffffffff) {
      if (end < 20 || tail.readUInt32LE(end - 20) !== 0x07064b50) throw new Error('zip 손상');
      const record = read(Number(tail.readBigUInt64LE(end - 12)), 56);
      if (record.readUInt32LE(0) !== 0x06064b50) throw new Error('zip 손상');
      count = Number(record.readBigUInt64LE(32)); indexSize = Number(record.readBigUInt64LE(40)); indexAt = Number(record.readBigUInt64LE(48));
    }
    const index = read(indexAt, indexSize);
    const entries: { name: string; flags: number; method: number; crc: number; packed: number; unpacked: number; mode: number; offset: number }[] = [];
    for (let i = 0, at = 0; i < count; i++) {
      if (at + 46 > index.length || index.readUInt32LE(at) !== 0x02014b50) throw new Error('zip 손상');
      const nameLength = index.readUInt16LE(at + 28); const extraLength = index.readUInt16LE(at + 30);
      let packed = index.readUInt32LE(at + 20); let unpacked = index.readUInt32LE(at + 24); let offset = index.readUInt32LE(at + 42);
      // ponytail: names are read as UTF-8 even without the UTF-8 flag (Notion and macOS write UTF-8); CP437 names would garble.
      const name = index.toString('utf8', at + 46, at + 46 + nameLength).normalize('NFC');
      for (let x = at + 46 + nameLength; x + 4 <= at + 46 + nameLength + extraLength;) {
        const id = index.readUInt16LE(x); const length = index.readUInt16LE(x + 2); let y = x + 4;
        if (id === 1) {
          if (unpacked === 0xffffffff) { unpacked = Number(index.readBigUInt64LE(y)); y += 8; }
          if (packed === 0xffffffff) { packed = Number(index.readBigUInt64LE(y)); y += 8; }
          if (offset === 0xffffffff) offset = Number(index.readBigUInt64LE(y));
        }
        x += 4 + length;
      }
      entries.push({ name, flags: index.readUInt16LE(at + 8), method: index.readUInt16LE(at + 10), crc: index.readUInt32LE(at + 16), packed, unpacked, mode: index.readUInt32LE(at + 38) >>> 16, offset });
      at += 46 + nameLength + extraLength + index.readUInt16LE(at + 32);
    }
    for (const entry of entries) {
      const normal = posix.normalize(entry.name);
      if (entry.name.startsWith('/') || entry.name.includes('\\') || /^[a-z]:/i.test(entry.name) || normal === '..' || normal.startsWith('../')) throw new Error('폴더 밖을 가리키는 항목이 있어 풀지 않음');
      if ((entry.mode & 0o170000) === 0o120000) throw new Error('symlink 항목이 있어 풀지 않음');
      if (entry.flags & 1) throw new Error('암호화된 항목이 있어 풀지 않음');
    }
    const dir = mkdtempSync(join(base, 'z-'));
    try {
      for (const entry of entries) {
        const name = posix.normalize(entry.name);
        const leaf = posix.basename(name);
        if (entry.name.endsWith('/') || name.split('/').includes('__MACOSX') || leaf.startsWith('._') || leaf === '.DS_Store' || !keep(name)) continue;
        const target = join(dir, ...name.split('/'));
        if (!inside(dir, target)) throw new Error('폴더 밖을 가리키는 항목이 있어 풀지 않음');
        if (existsSync(target)) continue;
        mkdirSync(join(target, '..'), { recursive: true });
        const kind = /\.(md|csv)$/i.test(name) ? 'page' : /\.zip$/i.test(name) ? 'zip' : 'file';
        // An attachment over the upload limit is only ever refused: it is not extracted, only its size is kept for the report.
        if (kind === 'file' && entry.unpacked > MAX_FILE_BYTES) { oversized(name, entry.unpacked); continue; }
        // ponytail: entries are inflated in memory; a zip inside a zip over 1 GiB must be extracted by hand first.
        if (kind === 'page' && entry.unpacked > MAX_PAGE_BYTES || kind === 'zip' && entry.unpacked > MAX_INNER_ZIP_BYTES) throw new Error(kind === 'zip' ? '안쪽 zip이 1GiB를 넘어 먼저 따로 풀어야 함' : '너무 큰 페이지 항목');
        const local = read(entry.offset, 30);
        if (local.readUInt32LE(0) !== 0x04034b50) throw new Error('zip 손상');
        const raw = read(entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28), entry.packed);
        if (entry.method !== 0 && entry.method !== 8) throw new Error('지원하지 않는 압축 방식');
        // The declared size bounds the output, so a zip bomb fails instead of filling memory.
        const data = entry.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(entry.unpacked, 1) });
        if (data.length !== entry.unpacked || crc32(data) !== entry.crc) throw new Error('zip 손상(크기·CRC 불일치)');
        writeFileSync(target, data);
      }
      return dir;
    } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
  } catch (error) {
    // Out-of-range reads from a damaged index surface as RangeError.
    throw error instanceof RangeError ? new Error('zip 손상') : error;
  } finally { closeSync(fd); }
}

export function readList(file: string, label: string): string[] {
  return readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter(Boolean).map((line, i) => {
    if (label !== 'allowlist') return line;
    const id = notionId(line); if (!id) throw new Error(`--root-allowlist ${i + 1}번째 항목이 32자리 Notion id가 아닙니다`);
    return id;
  });
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    apply: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false },
    exclude: { type: 'string', multiple: true, default: [] }, 'exclude-file': { type: 'string' }, 'root-allowlist': { type: 'string' },
    'state-dir': { type: 'string' }, url: { type: 'string' }, 'new-root': { type: 'boolean', default: false }, 'drop-ambiguous-rows': { type: 'boolean', default: false }
  } });
  const input = positionals[0];
  if (!input || positionals.length > 1 || values.apply && values['dry-run']) throw new Error('사용법: tsx scripts/import-notion.ts <export 폴더> [--dry-run | --apply] [--exclude <제목|id>] [--exclude-file f] [--root-allowlist f] [--state-dir d] [--new-root] [--drop-ambiguous-rows]');
  // Ctrl+C still runs the exit hook that removes extracted nested zips.
  process.once('SIGINT', () => process.exit(130));
  const filters = {
    exclude: [...values.exclude!, ...(values['exclude-file'] ? readList(values['exclude-file'], 'exclude') : [])],
    allowlist: values['root-allowlist'] ? readList(values['root-allowlist'], 'allowlist') : undefined
  };
  const p = plan(input, filters);
  try { await run(p, values); } finally { p.cleanup(); }
}

async function run(p: Plan, values: { apply?: boolean; url?: string; 'state-dir'?: string; 'new-root'?: boolean; 'drop-ambiguous-rows'?: boolean }) {
  console.log(report(p));
  if (!values.apply) { console.log('\n쓰기 없이 끝났습니다. 실제로 가져오려면 YGGDRASIL_URL, YGGDRASIL_PAT 를 두고 --apply 를 붙이세요.'); return; }
  const baseUrl = values.url ?? process.env.YGGDRASIL_URL; const token = process.env.YGGDRASIL_PAT;
  if (!baseUrl || !URL.canParse(baseUrl) || !token) throw new Error('--apply 에는 YGGDRASIL_URL(또는 --url)과 YGGDRASIL_PAT 환경 변수가 필요합니다. 토큰은 인자로 받지 않습니다.');
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('토큰 보호를 위해 localhost 밖은 https 만 허용합니다.');
  const stateDir = values['state-dir'] ?? join(homedir(), '.yggdrasil', 'notion-import', sha(`${p.root}\n${url.origin}`).slice(0, 12));
  console.log(`\n매핑·로그: ${stateDir}`);
  const result = await apply(p, { baseUrl, token, stateDir, newRoot: values['new-root'], dropAmbiguousRows: values['drop-ambiguous-rows'], log: (line) => console.log(line) })
    .catch((error: Error) => { throw new Error(`${error.message}\n같은 명령을 다시 실행하면 이어서 진행합니다.`); });
  console.log(`루트 문서: #document-${result.rootId} (공유 꺼짐)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error: Error) => { console.error(`중단: ${error.message}`); process.exit(1); });
}
