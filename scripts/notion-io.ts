// The only module of the Notion import that touches the file system.
//
// `input` is the door to the export: listing a folder, following a symlink, a file's size, a file's bytes and a zip's
// index. Every one of them passes gate() first, which refuses any path the caller's rule leaves out, and reports the
// access to `ioTrace`, so tests can prove nothing left out is ever opened. `own` is everything else: the mapping and
// log in the state dir, temp dirs for extracted zips, and the user's own lists, none of them inside the export.
import {
  appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync, type Dirent
} from 'node:fs';
import { join, posix, resolve as resolvePath } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';

/** Why a path is left out, or null when it may be opened. */
type Verdict = { why: string } | null;
type Kind = 'list' | 'stat' | 'read' | 'extract';

export const ioTrace: { log: ((kind: Kind, rel: string) => void) | null } = { log: null };
const mask = (text: string) => text.replace(/[0-9a-f]{32}/gi, (id) => `${id.slice(0, 4)}…`);

export function gate<T>(kind: Kind, rel: string, verdict: Verdict, open: () => T): T {
  if (verdict) throw new Error(`제외된 경로는 열지 않습니다: ${mask(rel)}`);
  ioTrace.log?.(kind, rel);
  return open();
}

const MAX_PAGE_BYTES = 50 * 1024 * 1024;
const MAX_INNER_ZIP_BYTES = 1024 * 1024 * 1024;
const inside = (dir: string, path: string) => path === dir || path.startsWith(dir.endsWith('/') ? dir : dir + '/');

type ZipEntry = { name: string; flags: number; method: number; crc: number; packed: number; unpacked: number; mode: number; offset: number };
export type ZipIndex = { entries: ZipEntry[]; read(position: number, length: number): Buffer; close(): void };

/** The export, read only through gate(). `rel` is the path inside the export, `abs` where it is on disk. */
export const input = {
  list: (rel: string, abs: string, verdict: Verdict): Dirent[] =>
    gate('list', rel, verdict, () => readdirSync(abs, { withFileTypes: true })),
  /** A symlink's own text, not followed: where it points can be judged before anything there is touched. */
  readlink: (rel: string, abs: string, verdict: Verdict) => gate('stat', rel, verdict, () => readlinkSync(abs)),
  /** The path itself, a link not followed. */
  lstat: (rel: string, abs: string, verdict: Verdict) => gate('stat', rel, verdict, () => lstatSync(abs)),
  realpath: (rel: string, abs: string, verdict: Verdict) => gate('stat', rel, verdict, () => realpathSync(abs)),
  stat: (rel: string, abs: string, verdict: Verdict) => gate('stat', rel, verdict, () => statSync(abs)),
  text: (rel: string, abs: string, verdict: Verdict) => gate('read', rel, verdict, () => readFileSync(abs, 'utf8')),
  bytes: (rel: string, abs: string, verdict: Verdict) => gate('read', rel, verdict, () => readFileSync(abs)),
  head: (rel: string, abs: string, verdict: Verdict, length: number) => gate('read', rel, verdict, () => {
    const head = new Uint8Array(length); const fd = openSync(abs, 'r');
    try { readSync(fd, head, 0, length, 0); } finally { closeSync(fd); }
    return head;
  }),
  /** A zip's index (central directory), checked whole before anything is extracted. Close it when done. */
  zip: (rel: string, abs: string, verdict: Verdict): ZipIndex => gate('list', rel, verdict, () => readZip(abs))
};

function readZip(zip: string): ZipIndex {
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
    const entries: ZipEntry[] = [];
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
    return { entries, read, close: () => closeSync(fd) };
  } catch (error) {
    closeSync(fd);
    // Out-of-range reads from a damaged index surface as RangeError.
    throw error instanceof RangeError ? new Error('zip 손상') : error;
  }
}

/** Writes the entries `keep` admits (keep passes each through gate()) into a new folder under `base`, a temp dir of
 *  ours, checking each one's size and CRC. Closes the zip. */
export function extractZip(zip: ZipIndex, base: string, keep: (name: string) => boolean, oversized: (name: string, size: number) => void, maxFileBytes: number): string {
  const { entries, read } = zip;
  try {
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
        if (kind === 'file' && entry.unpacked > maxFileBytes) { oversized(name, entry.unpacked); continue; }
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
    throw error instanceof RangeError ? new Error('zip 손상') : error;
  } finally { zip.close(); }
}

/** Files that are ours, never the export's: the state dir, temp dirs, the user's lists. */
export const own = {
  /** The real path even before the folder exists: resolve symlinks in the part that does exist. */
  realPathOf(path: string): string {
    let at = resolvePath(path); const rest: string[] = [];
    while (!existsSync(at)) { rest.unshift(posix.basename(at)); at = resolvePath(at, '..'); }
    return join(realpathSync(at), ...rest);
  },
  tempDir: (prefix: string) => mkdtempSync(prefix),
  remove: (path: string) => rmSync(path, { recursive: true, force: true }),
  readText: (path: string) => readFileSync(path, 'utf8'),
  exists: (path: string) => existsSync(path),
  makeDir: (path: string, mode: number) => mkdirSync(path, { recursive: true, mode }),
  append: (path: string, text: string) => appendFileSync(path, text, { mode: 0o600 }),
  /** Written whole or not at all: a temp file renamed over the old one, readable by the owner only. */
  writeAtomic: (path: string, text: string) => { writeFileSync(path + '.tmp', text, { mode: 0o600 }); renameSync(path + '.tmp', path); }
};
