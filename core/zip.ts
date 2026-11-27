// Minimal ZIP reader: central directory (with ZIP64), local headers, and a
// streaming reader for one entry. Works in the browser (File, OPFS) and in
// Node (file descriptor) through the ByteSource interface. No entry is ever
// held in memory as a whole.

export interface ByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
  /** Sequential bytes [offset, offset + length). */
  stream(offset: number, length: number): ReadableStream<Uint8Array>;
}

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipError";
  }
}

export interface ZipEntry {
  name: string;
  method: number; // 0 stored, 8 deflate
  crc32: number;
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
  flags: number;
}

const EOCD_SIG = 0x06054b50;
const EOCD64_LOCATOR_SIG = 0x07064b50;
const EOCD64_SIG = 0x06064b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

function u64(view: DataView, at: number): number {
  const lo = view.getUint32(at, true);
  const hi = view.getUint32(at + 4, true);
  const v = hi * 0x100000000 + lo;
  if (!Number.isSafeInteger(v)) throw new ZipError("64-bit value out of range");
  return v;
}

const utf8 = new TextDecoder("utf-8", { fatal: false });

export async function readCentralDirectory(src: ByteSource): Promise<ZipEntry[]> {
  if (src.size < 22) throw new ZipError("file is too small to be a zip");
  const tailLen = Math.min(src.size, 22 + 0xffff);
  const tailStart = src.size - tailLen;
  const tail = await src.read(tailStart, tailLen);
  const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tv.getUint32(i, true) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("end of central directory not found (not a zip, or truncated)");

  let count = tv.getUint16(eocd + 10, true);
  let cdSize = tv.getUint32(eocd + 12, true);
  let cdOffset = tv.getUint32(eocd + 16, true);

  const needs64 = count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff;
  if (needs64) {
    const locAt = eocd - 20;
    if (locAt < 0 || tv.getUint32(locAt, true) !== EOCD64_LOCATOR_SIG) {
      throw new ZipError("ZIP64 locator missing");
    }
    const eocd64Offset = u64(tv, locAt + 8);
    const e64 = await src.read(eocd64Offset, 56);
    const ev = new DataView(e64.buffer, e64.byteOffset, e64.byteLength);
    if (ev.getUint32(0, true) !== EOCD64_SIG) throw new ZipError("ZIP64 end record missing");
    count = u64(ev, 32);
    cdSize = u64(ev, 40);
    cdOffset = u64(ev, 48);
  }
  if (cdOffset + cdSize > src.size) throw new ZipError("central directory is outside the file (truncated download?)");
  if (count > 10000) throw new ZipError("too many entries");

  const cd = await src.read(cdOffset, cdSize);
  const cv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const entries: ZipEntry[] = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > cd.length || cv.getUint32(p, true) !== CEN_SIG) {
      throw new ZipError("damaged central directory");
    }
    const flags = cv.getUint16(p + 8, true);
    const method = cv.getUint16(p + 10, true);
    const crc32 = cv.getUint32(p + 16, true);
    let compressedSize = cv.getUint32(p + 20, true);
    let size = cv.getUint32(p + 24, true);
    const nameLen = cv.getUint16(p + 28, true);
    const extraLen = cv.getUint16(p + 30, true);
    const commentLen = cv.getUint16(p + 32, true);
    let localHeaderOffset = cv.getUint32(p + 42, true);
    const name = utf8.decode(cd.subarray(p + 46, p + 46 + nameLen));

    // ZIP64 extended information extra field: only the fields that are
    // 0xffffffff in the fixed header are present, in this order.
    let e = p + 46 + nameLen;
    const eEnd = e + extraLen;
    while (e + 4 <= eEnd) {
      const id = cv.getUint16(e, true);
      const len = cv.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff) { size = u64(cv, q); q += 8; }
        if (compressedSize === 0xffffffff) { compressedSize = u64(cv, q); q += 8; }
        if (localHeaderOffset === 0xffffffff) { localHeaderOffset = u64(cv, q); q += 8; }
      }
      e += 4 + len;
    }

    entries.push({ name, method, crc32, compressedSize, size, localHeaderOffset, flags });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Offset of the first byte of the entry's (compressed) data. */
export async function entryDataOffset(src: ByteSource, entry: ZipEntry): Promise<number> {
  const h = await src.read(entry.localHeaderOffset, 30);
  const hv = new DataView(h.buffer, h.byteOffset, h.byteLength);
  if (hv.getUint32(0, true) !== LOC_SIG) throw new ZipError(`damaged local header for ${entry.name}`);
  const nameLen = hv.getUint16(26, true);
  const extraLen = hv.getUint16(28, true);
  const start = entry.localHeaderOffset + 30 + nameLen + extraLen;
  if (start + entry.compressedSize > src.size) throw new ZipError(`${entry.name} runs past the end of the file`);
  return start;
}

/** Uncompressed bytes of one entry, as a stream. */
export async function openEntry(src: ByteSource, entry: ZipEntry): Promise<ReadableStream<Uint8Array>> {
  if (entry.flags & 0x1) throw new ZipError(`${entry.name} is encrypted`);
  const start = await entryDataOffset(src, entry);
  const raw = src.stream(start, entry.compressedSize);
  if (entry.method === 0) return raw;
  if (entry.method === 8) {
    return raw.pipeThrough(new DecompressionStream("deflate-raw") as unknown as TransformStream<Uint8Array, Uint8Array>);
  }
  throw new ZipError(`${entry.name} uses an unsupported compression method (${entry.method})`);
}

/** CRC-32 (IEEE), incremental. */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32Update(crc: number, data: Uint8Array): number {
  let c = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

/** ByteSource over a browser Blob/File (disk-backed; slices are lazy). */
export function blobSource(blob: Blob): ByteSource {
  return {
    size: blob.size,
    async read(offset, length) {
      return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
    },
    stream(offset, length) {
      return blob.slice(offset, offset + length).stream() as ReadableStream<Uint8Array>;
    },
  };
}
