import { crc32, deflateRawSync } from 'node:zlib';

/** A zip written by hand, so tests control every field: deflate, data descriptors, zip64, symlink entries. */
export function zip(entries: { name: string; data?: string | Buffer; symlink?: string; deflate?: boolean; descriptor?: boolean }[], options: { zip64?: boolean } = {}): Buffer {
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
