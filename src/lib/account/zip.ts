/**
 * A minimal ZIP writer: stored (uncompressed) entries, UTF-8 names. Enough for an export any
 * operating system can open, without a dependency.
 */
const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  name: string;
  bytes: Uint8Array;
}

const MAX = 0xffffffff;

export function zip(entries: readonly ZipEntry[], at = new Date()): Uint8Array<ArrayBuffer> {
  if (entries.length > 0xffff) throw new Error("Too many files for one export.");
  const encoder = new TextEncoder();
  const files = entries.map(({ name, bytes }) => ({
    name: encoder.encode(name),
    bytes,
    crc: crc32(bytes),
  }));
  const body = files.reduce((n, f) => n + 30 + f.name.length + f.bytes.length, 0);
  const directory = files.reduce((n, f) => n + 46 + f.name.length, 0);
  if (body + directory + 22 > MAX) throw new Error("This export is too large for one file.");

  const time = (at.getHours() << 11) | (at.getMinutes() << 5) | (at.getSeconds() >> 1);
  const date =
    ((Math.max(1980, at.getFullYear()) - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
  const out = new Uint8Array(body + directory + 22);
  const view = new DataView(out.buffer);
  let p = 0;
  const u16 = (v: number) => {
    view.setUint16(p, v, true);
    p += 2;
  };
  const u32 = (v: number) => {
    view.setUint32(p, v, true);
    p += 4;
  };
  const raw = (bytes: Uint8Array) => {
    out.set(bytes, p);
    p += bytes.length;
  };
  /** The fields a local header and a directory entry share. */
  const common = (f: (typeof files)[number]) => {
    u16(20);
    u16(0x0800); // names are UTF-8
    u16(0); // stored
    u16(time);
    u16(date);
    u32(f.crc);
    u32(f.bytes.length);
    u32(f.bytes.length);
    u16(f.name.length);
    u16(0);
  };

  const offsets = files.map((f) => {
    const offset = p;
    u32(0x04034b50);
    common(f);
    raw(f.name);
    raw(f.bytes);
    return offset;
  });
  const start = p;
  files.forEach((f, i) => {
    u32(0x02014b50);
    u16(20);
    common(f);
    u16(0);
    u16(0);
    u16(0);
    u32(0);
    u32(offsets[i]!);
    raw(f.name);
  });
  const size = p - start;
  u32(0x06054b50);
  u16(0);
  u16(0);
  u16(files.length);
  u16(files.length);
  u32(size);
  u32(start);
  u16(0);
  return out;
}
