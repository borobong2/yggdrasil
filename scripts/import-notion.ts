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
// into a temp dir outside it (never under an excluded page), and removed when the run ends. Databases (CSV) are counted
// and skipped, with their rows and row pages: scripts/notion-db-import.ts migrates them.
import { createHash, randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join, posix, resolve as resolvePath, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isAllowedFile, MAX_FILE_BYTES } from '../src/server/storage.js';
import { extractZip, gate, input as fromExport, own, type ZipIndex } from './notion-io.js';
export { ioTrace } from './notion-io.js';

export const ROOT_TITLE = 'Notion 이관';
const UNTITLED = '제목 없음';
const DEFERRED = 'DB 이관 대기';
const MAX_TITLE = 200;
const MAX_BODY = 100_000;
const PLACEHOLDER = '00000000-0000-4000-8000-000000000000';
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf' };
// Notion appends " <32 hex>" to every page's file and folder name.
const HASH = /\s+([0-9a-f]{32})$/i;
// Code spans and fenced blocks are matched first and left alone; otherwise a markdown link or image.
const LINK = /(`+)[\s\S]*?\1|(!?)\[((?:[^\]\\\n]|\\.)*)\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)(\s+"[^"\n]*")?\)/g;

/** `target`: for a symlink, the path inside the export it points to; it is judged along with `rel` on every read.
 *  `linked`: a database attachment opened alone through a row's link (see `linked` in planOnce), judged by that rule. */
type Entry = { rel: string; abs: string; size: number; target?: string; linked?: true };
export type Node = {
  key: string; kind: 'page' | 'db' | 'folder' | 'more'; title: string; rawTitle: string; hash?: string;
  md?: Entry; csv?: Entry; dir: string; children: Node[]; parent?: Node; of?: Node; part?: number;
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


export type Verdict = { why: '제외 규칙' | 'allowlist 밖' | '판정 불가'; unit: string } | null;
/** A split export's part: the only zip opened at the top of the export. */
const PART_ZIP = /(^|[-_ ])Part-\d+\.zip$/i;
const PAGE_FILE = /(_all)?\.(md|csv)$/i;
const titleOf = (name: string) => name.replace(HASH, '').normalize('NFC').trim();

/** Names directly inside each folder of the export, for telling page folders from wrappers by their sibling pages. */
export class NameIndex {
  private dirs = new Map<string, Set<string>>(); private all = new Set<string>();
  /** A path; a folder ends in "/". The folders above it are recorded too. */
  add(rel: string) {
    const parts = rel.replace(/\/$/, '').split('/');
    for (let i = 0; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      if (!this.dirs.has(dir)) this.dirs.set(dir, new Set());
      this.dirs.get(dir)!.add(parts[i]!);
      this.all.add(parts.slice(0, i + 1).join('/') + (i < parts.length - 1 || rel.endsWith('/') ? '/' : ''));
    }
    return this;
  }
  in(dir: string): Iterable<string> { return this.dirs.get(dir) ?? []; }
  paths(): Iterable<string> { return this.all; }
}


/**
 * Rule R, by path alone, before anything is opened: whether a path of the export is left out, and why.
 * - --exclude (an id or title on any part of the path) always wins.
 * - With an allowlist, only the top-level page decides: the first part of the path below the export root, after one
 *   wrapper (an id-less folder right under the root with no page of its name beside it). A top-level "…Part-N.zip" is
 *   only a container. The top-level page is kept when its id is allowlisted, and all under it with it; ids deeper down
 *   never count. An id-less folder takes the id of the one page of its name beside it ("Title <id>.md"); with no such
 *   page or with several it cannot be judged ('판정 불가': left out, counted, --apply refused); a database's CSV and
 *   _all.csv with one id are one page. An id-less page, and any other file or zip in the top-level page's place, is
 *   left out.
 * - Any folder right inside a database's folder (rows' attachments) is never listed, with or without an allowlist: it
 *   is '판정 불가' there, and the database migration opens only the files its rows link to, one by one (planOnce's
 *   `linked`). Its name never decides anything.
 */
export function judgePath(rel: string, names: NameIndex, rules: Set<string>, allowed?: Set<string>): Verdict {
  const isDir = rel.endsWith('/');
  const parts = rel.replace(/\/$/, '').split('/');
  const last = parts.length - 1;
  const isLeaf = (k: number) => k === last && !isDir;
  const base = (k: number) => (isLeaf(k) && PAGE_FILE.test(parts[k]!) ? parts[k]!.replace(PAGE_FILE, '') : parts[k]!);
  const unit = (k: number) => parts.slice(0, k + 1).join('/');
  const dirOf = (k: number) => parts.slice(0, k).join('/');
  // The pages beside folder k that carry its name: "Title <id>.md", "Title.md", "Title <id>.csv", …
  // A database's "Title <id>.csv" and "Title <id>_all.csv" are one page: counted once, by the name they share.
  const pagesFor = (k: number) => [...new Set([...names.in(dirOf(k))].filter((n) => PAGE_FILE.test(n) && titleOf(n.replace(PAGE_FILE, '')) === titleOf(parts[k]!)).map((n) => n.replace(PAGE_FILE, '')))];
  const pageId = (name: string) => name.replace(PAGE_FILE, '').match(HASH)?.[1]?.toLowerCase();
  // A database's folder has its CSV beside it: "Title <id>/" by "Title <id>.csv", or an id-less "Title/" by
  // "Title <id>.csv". A folder right inside one (a row's attachments) is never listed, whatever its name: the
  // database import opens only the files its rows link to (see isDbUnit/linked in planOnce).
  const isDbFolder = (k: number) => [...names.in(dirOf(k))].some((n) => /\.csv$/i.test(n)
    && (n.replace(PAGE_FILE, '') === parts[k] || !HASH.test(parts[k]!) && titleOf(n.replace(PAGE_FILE, '')) === titleOf(parts[k]!)));
  const attachments = parts.findIndex((_, k) => k >= 1 && !isLeaf(k) && isDbFolder(k - 1));
  for (let k = 0; k <= last; k++) {
    if (isLeaf(k) && !PAGE_FILE.test(parts[k]!)) break; // a file's own name is not a page
    const own = base(k).match(HASH)?.[1]?.toLowerCase();
    // An id-less folder carries the ids of the pages of its name beside it: excluded if any of them is.
    const ids = own ? [own] : isLeaf(k) ? [] : pagesFor(k).map(pageId).filter((id): id is string => !!id);
    if (ids.some((id) => rules.has(id)) || rules.has(titleOf(base(k)))) return { why: '제외 규칙', unit: unit(k) };
  }
  if (!allowed) return attachments > 0 ? { why: '판정 불가', unit: unit(attachments) } : null;
  // A folder's own id, or the one it takes from its page: an id, null for an id-less page, or 'unsure'.
  const folderId = (k: number): string | null | 'unsure' => {
    const own = parts[k]!.match(HASH)?.[1]?.toLowerCase();
    if (own) return own;
    const pages = pagesFor(k);
    if (pages.length !== 1) return 'unsure';
    return pageId(pages[0]!) ?? null;
  };
  let top = 0;
  if (last === 0 && isLeaf(0) && PART_ZIP.test(parts[0]!)) return null;
  if (!isLeaf(0) && !HASH.test(parts[0]!) && pagesFor(0).length === 0) { top = 1; if (top > last) return null; }
  const rootId = isLeaf(top) ? (PAGE_FILE.test(parts[top]!) ? base(top).match(HASH)?.[1]?.toLowerCase() ?? null : null) : folderId(top);
  if (rootId === 'unsure') return { why: '판정 불가', unit: unit(top) };
  if (!rootId || !allowed.has(rootId)) return { why: 'allowlist 밖', unit: unit(top) };
  // Below the top-level page: every id-less folder must still belong to exactly one page, and not to an id-less one.
  for (let k = top + 1; k <= last; k++) {
    if (isLeaf(k)) break;
    if (k === attachments) return { why: '판정 불가', unit: unit(k) };
    const id = folderId(k);
    if (id === 'unsure') return { why: '판정 불가', unit: unit(k) };
    if (id === null) return { why: 'allowlist 밖', unit: unit(k) };
  }
  return null;
}

/** Walks the export without leaving it, and without entering what rule R leaves out. A folder's names are recorded
 *  first (they decide how its siblings are judged), then each child is judged: a left-out folder is never listed, a
 *  left-out file never looked at (a left-out page stays as an unread placeholder, as when it is left inside a zip).
 *  A symlink is followed only when its real path stays inside. Extracted nested zips (`overlays`, in a temp dir) are
 *  merged in at the folder that held the zip; on a clash the export's own file wins. */
function walk(inputDir: string, overlays: { abs: string; rel: string }[], judge: (rel: string) => Verdict, names: NameIndex) {
  const root = fromExport.realpath('', inputDir, null);
  if (!fromExport.stat('', root, null).isDirectory()) throw new Error('입력은 Notion export zip을 푼 폴더여야 합니다. zip 파일이면 먼저 압축을 푸세요.');
  const files = new Map<string, Entry>(); const dirs = new Map<string, string[]>([['', []]]);
  // Where each listed folder is: the export, and any extracted zips merged in at the same place.
  const dirAbs = new Map<string, string[]>();
  const zips: Entry[] = []; const rejected: Issue[] = []; const seen = new Set([root]); let clashes = 0;
  const links: { rel: string; abs: string; base: string; baseRel: string }[] = [];
  // `base`: the folder links must stay in (the export, or an extracted zip), and `baseRel` its path in the export.
  const visit = (absDir: string, relDir: string, base: string, baseRel: string) => {
    dirAbs.set(relDir, [...dirAbs.get(relDir) ?? [], absDir]);
    // macOS unzip leftovers: AppleDouble `._x.md` files would otherwise turn into garbage pages.
    const entries = fromExport.list(relDir, absDir, relDir ? judge(relDir + '/') : null)
      .filter((e) => !(e.name === '__MACOSX' || e.name === '.DS_Store' || e.name.startsWith('._')))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) names.add(posix.join(relDir, e.name.normalize('NFC')) + (e.isDirectory() ? '/' : ''));
    for (const e of entries) {
      const rel = posix.join(relDir, e.name.normalize('NFC'));
      const abs = join(absDir, e.name); const isDir = e.isDirectory();
      const placeholder = () => { if (PAGE_FILE.test(rel) && !files.has(rel)) files.set(rel, { rel, abs: '', size: 0 }); };
      if (e.isSymbolicLink()) {
        // Judged as a file (folder links are not followed) and followed only after the walk, below.
        if (judge(rel)) placeholder(); else links.push({ rel, abs, base, baseRel });
        continue;
      } else if (!isDir && !e.isFile()) continue;
      if (isDir) {
        if (judge(rel + '/')) continue;
        if (seen.has(abs)) { rejected.push({ where: rel, what: 'symlink', reason: '순환 또는 중복 폴더' }); continue; }
        seen.add(abs);
        if (!dirs.has(rel)) { dirs.get(relDir)!.push(rel); dirs.set(rel, []); }
        visit(abs, rel, base, baseRel);
        continue;
      }
      if (judge(rel)) { placeholder(); continue; }
      const size = fromExport.stat(rel, abs, null).size;
      if (ext(rel) === '.zip') zips.push({ rel, abs, size });
      else if (files.has(rel) && files.get(rel)!.abs) clashes++;
      else files.set(rel, { rel, abs, size });
    }
  };
  visit(root, '', root, '');
  for (const overlay of overlays) visit(overlay.abs, overlay.rel, overlay.abs, overlay.rel);
  // Links last, once every kept folder is listed: a target is judged with all its folders' names known, whatever
  // order the folders came in. Hop by hop, each judged before it is read, and a target is only ever a file the walk
  // itself listed in plain kept folders, so following a link touches nothing the walk did not.
  const linkAt = new Map(links.map((link) => [link.rel, link]));
  for (const link of links) {
    const toRel = (absPath: string) => posix.join(link.baseRel, posix.relative(link.base, absPath)).normalize('NFC');
    let at = link; let found: Entry | undefined; let why = '';
    for (let hop = 0; hop < 8 && !found && !why; hop++) {
      const text = fromExport.readlink(at.rel, at.abs, null);
      const next = resolvePath(posix.dirname(at.abs), text);
      if (posix.isAbsolute(text) || !inside(link.base, next)) { why = '입력 폴더 밖'; break; }
      const nextRel = toRel(next);
      if (judge(nextRel)) { why = '제외된 경로를 가리킴'; break; }
      const parent = posix.dirname(nextRel) === '.' ? '' : posix.dirname(nextRel);
      if (!dirs.has(parent)) why = '대상 없음 또는 폴더 symlink';
      else if (linkAt.has(nextRel)) at = linkAt.get(nextRel)!;
      else if (files.get(nextRel)?.abs) found = files.get(nextRel);
      else why = dirs.has(nextRel) ? '폴더 symlink 는 따라가지 않음' : '대상 없음';
    }
    if (!found || ext(link.rel) === '.zip') { rejected.push({ where: link.rel, what: 'symlink', reason: why || (found ? 'zip symlink' : '순환 symlink') }); continue; }
    if (files.get(link.rel)?.abs) clashes++;
    else files.set(link.rel, { rel: link.rel, abs: found.abs, size: found.size, target: found.rel });
  }
  return { root, files, dirs, dirAbs, zips, rejected, clashes };
}

// An entry rule R keeps, written out of a zip: through the gate, so tests see it.
const ioTraceExtract = (rel: string, verdict: Verdict) => gate('extract', rel, verdict, () => true);

type Filters = { exclude?: string[]; allowlist?: string[] };
const filterRules = (options: Filters) => new Set((options.exclude ?? []).map((v) => notionId(v) ?? v.normalize('NFC').trim()).filter(Boolean));
const temps = new Set<string>();
process.once('exit', () => { for (const dir of temps) own.remove(dir); });

/** Reads the export into a page tree and works out everything --apply would do. Writes nothing to the input folder:
 *  nested zips that are not under an excluded page are extracted into a temp dir outside it, removed by cleanup()
 *  or at exit. A zip that cannot be extracted safely is listed and blocks --apply. */
export function plan(input: string, options: Filters = {}) {
  let temp: string | undefined;
  const cleanup = () => { if (temp) { own.remove(temp); temps.delete(temp); } };
  const overlays: { abs: string; rel: string }[] = []; const tried = new Set<string>(); const failed: Issue[] = []; const skipped = new Set<string>();
  const oversized = new Map<string, number>(); const unsure = new Set<string>();
  // Zip entries left in their zip because rule R cannot judge their folder: one may still be opened alone, when a
  // database row links to it (see `linked` in planOnce).
  const parked = new Map<string, { zip: Entry; name: string }>();
  try {
    // The indexes of the top-level parts first: whether a top-level folder is a wrapper or a page's folder depends on
    // pages that may sit in any part, so nothing is judged (or read) before all of them are known.
    const rules = filterRules(options); const allowed = options.allowlist && new Set(options.allowlist);
    // Every name seen inside a zip so far, where it lands: pages there decide folders on disk, and the other way round.
    const zipNames: string[] = [];
    const root = fromExport.realpath('', input, null);
    for (const e of fromExport.list('', root, null)) {
      if (!e.isFile() || !PART_ZIP.test(e.name)) continue;
      const rel = e.name.normalize('NFC');
      try {
        const zip = fromExport.zip(rel, join(root, e.name), judgePath(rel, new NameIndex(), rules, allowed));
        zipNames.push(...zip.entries.map((entry) => posix.normalize(entry.name))); zip.close();
      } catch { /* reported when the part is extracted */ }
    }
    for (let round = 0; ; round++) {
      const p = planOnce(input, options, overlays, oversized, skipped, zipNames, parked, () => temp!);
      let todo = p.zips.filter((z) => !tried.has(z.abs));
      if (!todo.length || round === 10) {
        for (const z of todo) failed.push({ where: z.rel, what: 'zip', reason: 'zip 중첩이 너무 깊음' });
        // A page left unread inside a zip must have stayed excluded; importing it would mean an empty page.
        if (p.docs.some((d) => d.md?.abs === '' || d.csv?.abs === '')) throw new Error('zip 안에서 건너뛴 페이지가 가져올 대상에 남았습니다. 제외 규칙을 확인하세요.');
        // Judged against the final tree: a page found in a later zip may have excluded an earlier one.
        // A database's attachment folders are not counted here: their files are opened only through row links.
        return { ...p, undecidable: [...new Set([...p.unsure, ...unsure])].filter((u) => !p.isDbUnit(u)).length, dbUnits: [...new Set([...p.unsure, ...unsure])].filter(p.isDbUnit).length, zips: failed.filter((f) => !p.isExcluded(f.where)).map((f) => ({ ...f, where: maskIds(f.where) })), temp, cleanup };
      }
      // Shallowest first: multi-part zips at the top may hold the pages that decide whether a deeper zip is excluded.
      const depth = (rel: string) => rel.split('/').length;
      const shallowest = Math.min(...todo.map((z) => depth(z.rel)));
      todo = todo.filter((z) => depth(z.rel) === shallowest);
      if (!temp) {
        temp = own.tempDir(join(tmpdir(), 'notion-zip-')); temps.add(temp);
        if (inside(p.root, own.realPathOf(temp))) throw new Error('임시 폴더가 입력 폴더 안에 생깁니다. TMPDIR 을 입력 밖으로 두세요.');
      }
      // Every index of this round first: a page in one part may decide a folder in another.
      const names = p.known; const opened: [Entry, string, ZipIndex][] = [];
      for (const z of todo) {
        tried.add(z.abs);
        const at = posix.dirname(z.rel) === '.' ? '' : posix.dirname(z.rel);
        try {
          const zip = fromExport.zip(z.rel, z.abs, p.nameRule(z.rel));
          for (const entry of zip.entries) { const rel = posix.join(at, posix.normalize(entry.name)); names.add(rel); zipNames.push(rel); }
          opened.push([z, at, zip]);
        } catch (error) { failed.push({ where: z.rel, what: 'zip', reason: (error as Error).message }); }
      }
      for (const [z, at, zip] of opened) {
        // Only entries outside excluded pages are written; the rest are read from the zip's index and skipped.
        const keep = (name: string) => {
          const rel = posix.join(at, name);
          if (!p.isRuledOut(rel, names)) { ioTraceExtract(rel, p.nameRule(rel, names)); return true; }
          const verdict = p.nameRule(rel, names); if (verdict?.why === '판정 불가') { unsure.add(verdict.unit); parked.set(rel, { zip: z, name }); }
          // An unread placeholder, as a folder walk would leave it: only where its own folder would have been listed.
          const dir = posix.dirname(rel) === '.' ? '' : posix.dirname(rel);
          if (/\.(md|csv)$/i.test(name) && (!dir || !p.nameRule(dir + '/', names))) skipped.add(rel);
          return false;
        };
        try { overlays.push({ abs: extractZip(zip, temp, keep, (name, size) => oversized.set(posix.join(at, name), size), MAX_FILE_BYTES), rel: at }); }
        catch (error) { failed.push({ where: z.rel, what: 'zip', reason: (error as Error).message }); }
      }
    }
  } catch (error) { cleanup(); throw error; }
}

function planOnce(input: string, options: Filters, overlays: { abs: string; rel: string }[], oversized = new Map<string, number>(), skipped = new Set<string>(), zipNames: string[] = [],
  parked = new Map<string, { zip: Entry; name: string }>(), tempDir: () => string = () => { throw new Error('zip 없음'); }) {
  const rules = filterRules(options);
  const allowed = options.allowlist && new Set(options.allowlist);
  const known = new NameIndex();
  for (const name of zipNames) known.add(name);
  // Rule R (judgePath). `names` adds what a zip being judged holds, for pages that sit beside their folders in it.
  const nameRule = (rel: string, names?: NameIndex): Verdict => judgePath(rel, names ?? known, rules, allowed);
  const { root, files, dirs, dirAbs, zips, rejected, clashes } = walk(input, overlays, (rel) => nameRule(rel), known);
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
  // Paths rule R cannot judge: counted by their folder, and --apply is refused while there are any.
  const unsure = new Set<string>();
  for (const rel of known.paths()) {
    const verdict = nameRule(rel); if (verdict?.why === '판정 불가') unsure.add(verdict.unit);
  }
  // A file is opened only when its path, and for a symlink the path it points to, are both kept.
  const verdictOf = (file: Entry): Verdict => file.linked ? linkRule(file.rel) : nameRule(file.rel) ?? (file.target ? nameRule(file.target) : null);
  // The folders holding the row pages of the databases the database migration imports (kept, not inside another
  // database), filled in once the tree is known.
  const dbFolders = new Set<string>();
  /** A folder rule R cannot judge, right inside such a database folder: it is never listed, and counts as undecidable
   *  for nothing; only files a row links to are opened in it, one by one (`linked`). */
  const isDbUnit = (unit: string) => dbFolders.has(posix.dirname(unit)) && !nameRule(posix.dirname(unit) + '/');
  /** Rule R for a file opened through a row's link: kept only when its own folder is such a unit, and only for the
   *  path rule R itself finds undecidable there (an excluded or out-of-scope path stays left out). */
  const linkRule = (rel: string): Verdict => {
    const verdict = nameRule(rel);
    return verdict?.why === '판정 불가' && posix.dirname(rel) === verdict.unit && isDbUnit(verdict.unit) ? null : verdict ?? { why: '판정 불가', unit: rel };
  };
  const read = (file: Entry) => fromExport.text(file.rel, file.abs, verdictOf(file));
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
      const node = nodes.get(key) ?? { key, kind: 'page', title: '', rawTitle: name.replace(HASH, ''), hash: name.match(HASH)?.[1]?.toLowerCase(), dir: posix.dirname(file.rel), children: [], parent };
      nodes.set(key, node);
      if (type === '.md') node.md = file; else { node.kind = 'db'; if (all || !node.csv) node.csv = file; }
    }
    for (const sub of dirs.get(dir) ?? []) {
      // A page's folder: "Title <id>/" (older exports), or "Title/" beside exactly one page of that title.
      const named = [...nodes.values()].filter((n) => titleOf(posix.basename(n.key)) === titleOf(posix.basename(sub)));
      const node = nodes.get(sub) ?? (!HASH.test(posix.basename(sub)) && named.length === 1 ? named[0] : undefined);
      if (node) { node.children.push(...build(sub, node)); continue; }
      const folder: Node = { key: sub, kind: 'folder', title: '', rawTitle: posix.basename(sub).replace(HASH, ''), hash: posix.basename(sub).match(HASH)?.[1]?.toLowerCase(), dir: sub, children: [], parent };
      folder.children = build(sub, folder);
      // A folder of attachments only is not a page; its files are reached through the links that point at them.
      if (folder.children.length) nodes.set(sub, folder);
    }
    for (const node of nodes.values()) {
      // A page its path already excludes is never read, in a folder as inside a zip.
      if (node.md?.abs && !nameRule(node.md.rel)) node.rawTitle = read(node.md).replace(/^﻿/, '').match(/^# (.*)/)?.[1] ?? node.rawTitle;
      node.title = cleanTitle(node.rawTitle);
      checkTitle(node);
    }
    return [...nodes.values()].sort((a, b) => a.title.localeCompare(b.title, 'ko') || a.key.localeCompare(b.key));
  };

  const tree = build('');
  const all: Node[] = []; const each = (nodes: Node[]) => { for (const n of nodes) { all.push(n); each(n.children); } }; each(tree);

  // Exclusion: by rule (title or id), or everything outside the allowlisted top-level pages.
  const excluded = new Map<Node, string>();
  const exclude = (node: Node, why: string) => { if (!excluded.has(node)) excluded.set(node, why); node.children.forEach((child) => exclude(child, why)); };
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
  // Databases wait for the database migration: a database, its rows and all under them are counted, not imported.
  let dbRows = 0;
  for (const db of all.filter((n) => n.kind === 'db' && !excluded.has(n))) {
    if (db.csv?.abs) dbRows += parseCsv(read(db.csv)).slice(1).filter((r) => r.some(Boolean)).length;
    exclude(db, DEFERRED);
  }
  for (const [db, why] of excluded) {
    let up = db.parent; while (up && up.kind !== 'db') up = up.parent;
    if (why === DEFERRED && db.kind === 'db' && !up) for (const row of db.children) if (row.kind === 'page' && row.md) dbFolders.add(row.dir);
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
  const isRuledOut = (rel: string, names?: NameIndex) => !!nameRule(rel, names) || ruledOut.some((key) => rel === key || rel.startsWith(key + '/') || rel === `${key}.md` || rel === `${key}.csv` || rel === `${key}_all.csv`);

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
        const head = fromExport.head(file.rel, file.abs, verdictOf(file), 12);
        if (!isAllowedFile(mime, head)) reason = '내용이 형식과 다름';
      }
      verdicts.set(file.rel, reason);
    }
    return verdicts.get(file.rel)!;
  };

  /** A file a database row links to, inside a folder rule R cannot judge (see isDbUnit): opened alone, never by
   *  listing its folder. On disk (the export, or a zip extracted earlier) the path is resolved and must be itself, no
   *  symlink on the way; inside a zip only that one entry is extracted. A reason instead when it cannot be. */
  const admitted = new Map<string, Entry | string>();
  const linked = (rel: string): Entry | string => {
    if (linkRule(rel)) return '제외·범위 밖 경로';
    if (!admitted.has(rel)) admitted.set(rel, (() => {
      const unit = posix.dirname(rel); const folder = posix.dirname(unit); const tail = [posix.basename(unit), posix.basename(rel)];
      for (const base of dirAbs.get(folder) ?? []) {
        const probe: Entry = { rel, abs: join(base, ...tail), size: 0, linked: true };
        let real: string;
        try { real = fromExport.realpath(rel, probe.abs, verdictOf(probe)); } catch (error) { if ((error as { code?: string }).code === 'ENOENT') continue; throw error; }
        const expected = join(fromExport.realpath(folder, base, nameRule(`${folder}/`)), ...tail);
        if (real.normalize('NFC') !== expected.normalize('NFC')) return 'symlink 거부';
        const stat = fromExport.stat(rel, probe.abs, verdictOf(probe));
        return stat.isFile() ? { ...probe, size: stat.size } : '파일 아님';
      }
      const park = parked.get(rel);
      if (!park) return '대상 없음';
      let size = -1;
      const zip = fromExport.zip(park.zip.rel, park.zip.abs, verdictOf(park.zip));
      const dir = extractZip(zip, tempDir(), (name) => name === park.name && ioTraceExtract(rel, linkRule(rel)), (_, bytes) => { size = bytes; }, MAX_FILE_BYTES);
      return size >= 0 ? { rel, abs: '', size, linked: true } : { rel, abs: join(dir, ...park.name.split('/')), size: fromExport.stat(rel, join(dir, ...park.name.split('/')), linkRule(rel)).size, linked: true };
    })());
    return admitted.get(rel)!;
  };

  const included = all.filter((n) => !excluded.has(n));
  const links: Issue[] = []; const fileRefs = new Map<string, Entry>(); const rejectedFiles = new Map<string, string>(); let excludedLinks = 0;

  /** The page's markdown with links to pages and files swapped for the new ids, split into ≤100,000-char parts. */
  const render = (node: Node, ids: { doc(n: Node): string; file(page: Node, file: Entry): string }, issues = false): string[] => {
    let text = node.md ? read(node.md).replace(/^﻿/, '').replace(/^# [^\n]*\n?/, '').replace(/^\s*\n/, '') : '';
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
    root, docs, render, fileRefs, links, excludedLinks, rejectedFiles, allowlist, clashes, isExcluded, isRuledOut, known, nameRule, unsure,
    bytes: (file: Entry) => fromExport.bytes(file.rel, file.abs, verdictOf(file)),
    // The database migration (scripts/notion-db-import.ts) takes over the deferred databases from here: their nodes, and
    // the export's files under them, read only through the same gate and file checks as pages.
    databases: { nodes: [...excluded].filter(([n, why]) => why === DEFERRED && n.kind === 'db').map(([n]) => n), file: (rel: string) => files.get(rel), read, fileVerdict, linked, linkable: (rel: string) => !linkRule(rel), filesUnder: (dir: string) => [...files.values()].filter((f) => f.rel.startsWith(`${dir}/`)) },
    isDbUnit,
    rejected: rejected.filter((r) => !isExcluded(r.where)),
    titleIssues: titleIssues.filter((t) => !excluded.has(t.node!)),
    zips: zips.filter((z) => !isExcluded(z.rel)),
    // Every database counts, also one inside another's row: each is migrated on its own.
    deferred: { dbs: [...excluded].filter(([n, why]) => why === DEFERRED && n.kind === 'db').length, rows: dbRows },
    excluded: [...excluded].filter(([, why]) => why !== DEFERRED).filter(([n, why]) => !n.parent || excluded.get(n.parent) !== why).reduce<Record<string, number>>((counts, [, why]) => ({ ...counts, [why]: (counts[why] ?? 0) + 1 }), {}),
    top: tops.filter((n) => !excluded.has(n)).map((n) => ({ title: n.title, id: n.hash ?? 'id 없음', size: count(n) })),
    unreferenced: [...files.values()].filter((f) => !['.md', '.csv'].includes(ext(f.rel)) && !referenced.has(f.rel) && !rejectedFiles.has(f.rel) && !isExcluded(f.rel)).length,
    totalFiles: [...files.values()].filter((f) => !['.md', '.csv'].includes(ext(f.rel))).length
  };
}
export type Plan = ReturnType<typeof plan>;

const count = (n: Node): number => 1 + n.children.reduce((sum, c) => sum + count(c), 0);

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
    `- 만들 문서: ${p.docs.length ? p.docs.length + 1 : 0} = 루트 "${ROOT_TITLE}" ${p.docs.length ? 1 : 0} + 페이지 ${kinds('page')} + 폴더 ${kinds('folder')} + 이어지는 쪽 ${kinds('more')}`,
    `- DB ${p.deferred.dbs}개·행 ${p.deferred.rows}개: DB 이관 단계에서 처리 (이번에는 DB·행 페이지·행 첨부를 만들지 않음)`,
    `- 올릴 첨부: ${p.fileRefs.size} (export 안 파일 ${p.totalFiles}, 참조 안 된 파일 ${p.unreferenced})`,
    `- 거부 파일 ${p.rejectedFiles.size}:`, ...list([...p.rejectedFiles].map(([rel, why]) => `${rel} — ${why}`)),
    `- 깨진·거부 링크 ${p.links.length} (원문 그대로 둠):`, ...list(p.links.map((l) => `${l.where}: ${l.what} — ${l.reason}`)),
    `- 제외·DB 이관 대기 페이지로 가는 링크 ${p.excludedLinks} (원문 그대로 둠)`,
    `- 제목 처리 ${p.titleIssues.length}:`, ...list(p.titleIssues.map((t) => `${t.where} — ${t.reason}`)),
    `- 판정 불가 폴더 ${p.undecidable}${p.undecidable ? ' (이름 없는 폴더에 같은 이름 페이지가 없거나 여럿: --apply 불가)' : ''}${p.dbUnits ? `, DB 첨부 폴더 ${p.dbUnits} (목록화 안 함: DB 이관이 행 링크가 가리키는 파일만 엶)` : ''}`,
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
export async function apply(p: Plan, options: { baseUrl: string; token: string; stateDir: string; newRoot?: boolean; fetch?: typeof fetch; log?: (line: string) => void }) {
  if (p.zips.length) throw new Error('안전하게 풀 수 없는 중첩 zip이 있습니다. dry-run 보고를 확인하세요.');
  if (inside(p.root, own.realPathOf(options.stateDir))) throw new Error('매핑 폴더(--state-dir)는 입력 폴더 밖이어야 합니다.');
  if (p.allowlist?.matched === 0) throw new Error('--root-allowlist 와 일치하는 root 페이지가 없습니다. 목록을 확인하세요.');
  if (!p.docs.length) throw new Error('가져올 페이지가 없습니다.');
  if (p.undecidable) throw new Error(`어느 페이지에 속하는지 판정할 수 없는 폴더가 ${p.undecidable}개 있습니다. dry-run 보고를 확인하세요.`);
  const base = new URL(options.baseUrl);
  const send = options.fetch ?? fetch;
  own.makeDir(options.stateDir, 0o700);
  const stateFile = join(options.stateDir, 'mapping.json');
  const logFile = join(options.stateDir, 'import.log');
  const log = (raw: string) => { const line = maskIds(raw); own.append(logFile, `${new Date().toISOString()} ${line}\n`); options.log?.(line); };
  const state: State = own.exists(stateFile) ? JSON.parse(own.readText(stateFile)) : { version: 1, target: base.origin, docs: {}, files: {} };
  if (state.target !== base.origin) throw new Error(`이 매핑은 다른 대상(${state.target})용입니다. --state-dir 를 따로 주세요.`);
  const save = () => own.writeAtomic(stateFile, JSON.stringify(state, null, 1));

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
      form.set('file', new File([p.bytes(file)], posix.basename(file.rel), { type: MIME[ext(file.rel)]! }));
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


export function readList(file: string, label: string): string[] {
  return own.readText(file).split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter(Boolean).map((line, i) => {
    if (label !== 'allowlist') return line;
    const id = notionId(line); if (!id) throw new Error(`--root-allowlist ${i + 1}번째 항목이 32자리 Notion id가 아닙니다`);
    return id;
  });
}

// The export's own location, cut from any error the CLI prints: errors show paths relative to it, ids masked.
const inputPaths: string[] = [];
export const maskError = (message: string) => maskIds(inputPaths.reduce((m, root) => m.split(root).join('<입력>'), message));

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    apply: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false },
    exclude: { type: 'string', multiple: true, default: [] }, 'exclude-file': { type: 'string' }, 'root-allowlist': { type: 'string' },
    'state-dir': { type: 'string' }, url: { type: 'string' }, 'new-root': { type: 'boolean', default: false }
  } });
  const input = positionals[0];
  if (!input || positionals.length > 1 || values.apply && values['dry-run']) throw new Error('사용법: tsx scripts/import-notion.ts <export 폴더> [--dry-run | --apply] [--exclude <제목|id>] [--exclude-file f] [--root-allowlist f] [--state-dir d] [--new-root]');
  inputPaths.push(...new Set([own.realPathOf(input), resolvePath(input)]));
  // Ctrl+C still runs the exit hook that removes extracted nested zips.
  process.once('SIGINT', () => process.exit(130));
  const filters = {
    exclude: [...values.exclude!, ...(values['exclude-file'] ? readList(values['exclude-file'], 'exclude') : [])],
    allowlist: values['root-allowlist'] ? readList(values['root-allowlist'], 'allowlist') : undefined
  };
  const p = plan(input, filters);
  try { await run(p, values); } finally { p.cleanup(); }
}

async function run(p: Plan, values: { apply?: boolean; url?: string; 'state-dir'?: string; 'new-root'?: boolean }) {
  console.log(report(p));
  if (!values.apply) { console.log('\n쓰기 없이 끝났습니다. 실제로 가져오려면 YGGDRASIL_URL, YGGDRASIL_PAT 를 두고 --apply 를 붙이세요.'); return; }
  const baseUrl = values.url ?? process.env.YGGDRASIL_URL; const token = process.env.YGGDRASIL_PAT;
  if (!baseUrl || !URL.canParse(baseUrl) || !token) throw new Error('--apply 에는 YGGDRASIL_URL(또는 --url)과 YGGDRASIL_PAT 환경 변수가 필요합니다. 토큰은 인자로 받지 않습니다.');
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('토큰 보호를 위해 localhost 밖은 https 만 허용합니다.');
  const stateDir = values['state-dir'] ?? join(homedir(), '.yggdrasil', 'notion-import', sha(`${p.root}\n${url.origin}`).slice(0, 12));
  console.log(`\n매핑·로그: ${stateDir}`);
  const result = await apply(p, { baseUrl, token, stateDir, newRoot: values['new-root'], log: (line) => console.log(line) })
    .catch((error: Error) => { throw new Error(`${error.message}\n같은 명령을 다시 실행하면 이어서 진행합니다.`); });
  console.log(`루트 문서: #document-${result.rootId} (공유 꺼짐)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error: Error) => { console.error(`중단: ${maskError(error.message)}`); process.exit(1); });
}
